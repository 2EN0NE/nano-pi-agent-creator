/**
 * project-subpath-context — 按文件访问提取项目子路径上下文（ADR-0115）
 *
 * pi 原生只加载 cwd 及其祖先的 `AGENTS.md` 与 `.agents/skills`。本插件在工具
 * **访问 cwd 之下的某个路径**时，把该路径所在目录链上的后代上下文取进来，
 * 追加到**那一次的工具结果**里（而不改 system prompt）——为的是保住 provider
 * 的前缀缓存：每条指令一生只发一次，不重发整段提示。
 *
 * 来源：fork 自 mkusaka/pi-lazy-agents v0.0.3（MIT），改造点见 README「与原版的差异」。
 *
 * 埋点说明（ADR-0115 D5）：本插件**不写** pi-eventlog 事实。注入文本随 tool result
 * 落 journal，`grep 'directory-instructions' <session>.jsonl` 即可还原「谁在何时被注入了
 * 什么」——按 ADR-0107 D4「能从 journal 既有痕迹读出的不重记」，再写一条事实只是重复。
 * 可观测改由 `/subpath` 与 `log.debug('inject …')` 承担。
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import { createStore } from './config.js';
import { discover } from './discovery.js';
import { reminder } from './injection.js';
import { formatRegistryReport, parseAction } from './command.js';
import { Registry } from './registry.js';
import type { Discovery } from './registry.js';
import { evaluateSkillsPolicy, readSkillsApi, skillsAllowed } from './skills-policy.js';

const log = createLogger('project-subpath-context');

const STATUS_KEY = 'subpath';

export default function projectSubpathContext(pi: ExtensionAPI): void {
	const store = createStore();

	let registry = new Registry();
	let pending = new Map<string, Discovery>();
	/** 已随某条工具结果发出的键（路径+版本 / 技能路径）。 */
	let sent = new Set<string>();
	/** 「策略未就绪」只告警一次，避免每轮刷屏。 */
	let warnedNotReady = false;

	const reset = (): void => {
		registry = new Registry();
		pending = new Map();
		sent = new Set();
		warnedNotReady = false;
	};

	const updateStatus = (ctx: ExtensionContext): void => {
		if (!ctx.hasUI) return;
		const { instructions } = registry.counts();
		ctx.ui.setStatus(STATUS_KEY, instructions > 0 ? `| subctx:${instructions}` : undefined);
	};

	pi.on('session_start', (_event, ctx) => {
		store.reload();
		reset();
		updateStatus(ctx);
	});

	// 压缩会把早先的 reminder 摘要掉；下一条工具结果重发全部在用指令。
	// 顺带清掉 pending：被 block 的工具不会有 tool_result，条目会永久滞留。
	pi.on('session_compact', () => {
		sent = new Set();
		pending.clear();
	});

	// 会话树导航（rewind / 分支切换）只发 session_tree，不发 session_start——历史被改写后
	// 「已发集合」同样失效：带着注入的那条工具结果可能已不在当前分支上。不清空的话，同一文件
	// 再被访问时键命中、不重发，模型在该分支里永久丢失这份目录规范（且无日志可查）。
	pi.on('session_tree', () => {
		sent = new Set();
		pending.clear();
	});

	pi.on('tool_call', async (event, ctx) => {
		const config = store.get();
		if (!config.enabled || !config.tools.includes(event.toolName)) return;

		const path = 'path' in event.input ? (event.input as { path?: unknown }).path : undefined;
		if (typeof path !== 'string' || !path) return;

		const current = registry;
		try {
			const discovery = await discover({
				cwd: ctx.cwd,
				input: path,
				allowMissing: event.toolName !== 'read',
				cached: current.instructions,
				trusted: ctx.isProjectTrusted(),
				maxFileSizeBytes: config.maxFileSizeBytes,
			});
			// 发现期间可能发生了会话替换（registry 已被 reset）。
			if (!discovery || current !== registry) return;
			pending.set(event.toolCallId, discovery);
		} catch {
			// 绝不把文件系统异常（可能含私有路径）交给 pi。
			log.warn('发现失败，工具调用不受影响（discovery-failed）');
		}
	});

	pi.on('tool_result', (event, ctx) => {
		const discovery = pending.get(event.toolCallId);
		pending.delete(event.toolCallId);
		// 一律「成功才并入」（ADR-0115 D3）：失败的操作不该让模型以为规范已看过。
		if (discovery && !event.isError) {
			registry.apply(discovery);
			updateStatus(ctx);
		}

		const config = store.get();
		// 嵌套工具调用的结果只回到调用它的工具，注入到父结果里没有意义。
		if (!config.enabled || event.parentToolCallId) return;

		try {
			const verdict = evaluateSkillsPolicy(readSkillsApi());
			if (verdict === 'deny-not-ready' && !warnedNotReady) {
				warnedNotReady = true;
				log.warn('技能策略未就绪，本次跳过后代技能（skills-policy-not-ready）');
			}
			const rendered = reminder(registry, sent, { includeSkills: skillsAllowed(verdict) });
			if (!rendered) return;
			log.debug(`inject files=${rendered.instructions} skills=${rendered.skills}`);
			updateStatus(ctx);
			return {
				content: [...event.content, { type: 'text' as const, text: rendered.text }],
				structuredContent: event.structuredContent,
			};
		} catch {
			log.warn('注入失败，工具结果保持不变（inject-failed）');
		}
	});

	pi.registerCommand('subpath', {
		description: '查看/切换项目子路径上下文（后代 AGENTS.md 与后代技能）',
		handler: async (args, ctx) => {
			const action = parseAction(args);
			if (action !== 'status') {
				const config = store.get();
				const saved = store.save({ ...config, enabled: action === 'on' }, 'user');
				log.info(`enabled=${action === 'on'}（saved=${saved}）`);
				store.reload();
				// 关闭后状态栏不该继续显示已加载数量；重新打开时按注册表重建（否则要等下一条
				// 新发现才会回来，中间状态栏与 `/subpath` 输出不一致）。
				if (action === 'off') {
					if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
				} else {
					updateStatus(ctx);
				}
			}
			const text = formatRegistryReport({
				registry,
				sent,
				enabled: store.get().enabled,
			});
			log.info(`/subpath ${action} → files=${registry.counts().instructions}`);
			if (ctx.hasUI) ctx.ui.notify(text, 'info');
			else log.info(text);
		},
	});
}
