import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { createLogger } from '@zenone/pi-logger';
import { registerAssembly } from './assembly/register.js';
import { createCompressor, isWindowTight } from './compression/pipeline.js';
import { initExperiments, runCompressionWithExperiment, recordRecoverContext } from './lab.js';
import { createContentStore } from './compression/store.js';
import { createSummarizer } from './compression/haiku-summarize.js';
import { resolveToolResultsMode, configFilePath } from './config.js';
import { readAssemblyConfig } from './assembly/config.js';
import { repoRootFor } from './assembly/paths.js';

const log = createLogger('smart-context');

export default function (pi: ExtensionAPI) {
	// 装配器（ADR-0127 D1）：独立钩子集，不改动下面的旧路由与压缩流程
	registerAssembly(pi);
	const store = createContentStore();
	const summarizer = createSummarizer();
	// 配置锚会话 cwd；`tool_result` 事件不带 ctx，只能记最近一次的 cwd
	let activeCwd = process.cwd();
	const compressor = createCompressor({
		store,
		summarizer,
		toolResultsMode: () => resolveToolResultsMode(activeCwd),
	});

	/**
	 * 压缩是独立子能力，默认关（ADR-0127 D1：装配器身份下它是「运行期体积治理」）。
	 * `repoRootFor` 会 spawn `git rev-parse`：按 cwd 缓存，别在每次 `context` /
	 * `tool_result` 上都付一次（那两个事件一轮里能来十几次）。
	 */
	let rootCwd = '';
	let rootForCwd = '';
	const compressionEnabled = (cwd: string): boolean => {
		if (process.env.SMART_CONTEXT_COMPRESSION === '1') return true;
		if (cwd !== rootCwd || !rootForCwd) {
			rootCwd = cwd;
			rootForCwd = repoRootFor(cwd);
		}
		return readAssemblyConfig(rootForCwd).compression.enabled;
	};

	// ── pi-lab 实验注册（compression-aggression，压缩维度 A）──
	pi.on('session_start', async (_event, ctx) => {
		initExperiments(ctx);
		// 新会话重置「摘要不可用」提示状态（ADR-0103 D5：每会话可提示一次）
		summarizer.resetSession();
	});

	// ── 首次安装：输出默认配置文件，让用户可以看到完整策略并可编辑 ──
	pi.on('session_start', async (_event, ctx) => {
		activeCwd = ctx.cwd;
		const cfgPath = configFilePath(ctx.cwd);
		if (!cfgPath) return;
		try {
			const [fs, path] = await Promise.all([import('node:fs'), import('node:path')]);
			if (!fs.existsSync(cfgPath)) {
				const defaultCfg = {
					activeProfile: 'balanced',
					profiles: {
						balanced: {
							classifier: { provider: 'deepseek', model: 'deepseek-v4-flash' },
							routing: {
								trivial: { provider: 'deepseek', model: 'deepseek-v4-flash' },
								simple: { provider: 'deepseek', model: 'deepseek-v4-flash' },
								medium: { provider: 'deepseek', model: 'deepseek-v4-pro' },
								complex: { provider: 'deepseek', model: 'deepseek-v4-pro' },
							},
							largeContext: {
								thresholdTokens: 500_000,
								model: { provider: 'deepseek', model: 'deepseek-v4-pro' },
							},
						},
					},
				};
				fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
				fs.writeFileSync(cfgPath, JSON.stringify(defaultCfg, null, 2) + '\n');
				log.info('Default config written | path=%s', cfgPath);
			}
		} catch (err) {
			log.warn('Failed to write default config', { error: String(err) });
		}
	});

	pi.on('context', async (event, ctx) => {
		activeCwd = ctx.cwd;
		// 关闭时不碰 provider 请求（ADR-0103 D6：单开关同时管路由与压缩）
		if (!compressionEnabled(activeCwd)) {
			log.debug('Compression skipped (disabled)');
			return;
		}
		ctx.ui.setWorkingMessage('压缩中...');
		try {
			const windowTight = isWindowTight(ctx);
			const run = await runCompressionWithExperiment(
				compressor,
				event.messages as unknown[],
				ctx,
				windowTight,
			);
			if (run.saved > 0) {
				// forms：替换成了什么形态（ADR-0103 D5）。没有「正文全丢」这种形态，
				// 所以这行里不会出现 omitted —— 修好后的监视口径就是它。
				const f = compressor.getStats().forms;
				log.info(
					'Context compressed | arm=%s before=%s after=%s saved=%s ratio=%s%% forms=%s',
					run.armId,
					run.before,
					run.after,
					run.saved,
					Math.round((run.saved / run.before) * 100),
					`summary:${f.summary},lowRel:${f.lowRelevance},stub:${f.stub},trim:${f.trim},delta:${f.delta}`,
				);
			}
			return { messages: run.messages } as any;
		} finally {
			ctx.ui.setWorkingMessage();
		}
	});

	pi.on('tool_result', async (event) => {
		// 开关必须覆盖所有压缩入口（ADR-0103 D6）：「压缩已禁用」不能被工具结果悄悄改写
		if (!compressionEnabled(activeCwd)) return;
		if (event.toolName !== 'bash' && event.toolName !== 'read' && event.toolName !== 'grep') {
			return;
		}
		const compressed = compressor.compressToolResult(event.toolName, event.content as any[]);
		if (compressed) {
			log.debug('Tool result compressed on the fly', {
				tool: event.toolName,
			});
			return { content: compressed } as any;
		}
	});

	pi.registerTool({
		name: 'recover_context',
		label: '恢复上下文',
		description:
			'恢复会话上下文中被压缩/摘要的消息的完整原始内容。传入 recover_context("id") 提示中显示的 id。',
		promptSnippet: '按 id 恢复被压缩消息的完整原始文本',
		promptGuidelines: [
			'当被压缩或摘要的消息缺少你需要的细节并显示 recover_context("id") 提示时，使用 recover_context。',
		],
		parameters: Type.Object({
			id: Type.String({
				description: '来自 recover_context("id") 提示的内容 id',
			}),
		}),
		async execute(
			_toolCallId,
			params,
		): Promise<{
			content: { type: 'text'; text: string }[];
			details: Record<string, unknown>;
		}> {
			const stored = store.get(params.id);
			if (!stored) {
				return {
					content: [{ type: 'text', text: `没有 id 为 "${params.id}" 的存储内容。` }],
					details: {},
				};
			}
			// 上报恢复信号（压缩过度 → agent 频繁恢复原文），异步不阻塞工具返回
			void recordRecoverContext();
			return {
				content: [{ type: 'text', text: stored.original }],
				details: { id: stored.id, chars: stored.chars, role: stored.role },
			};
		},
	});
}
