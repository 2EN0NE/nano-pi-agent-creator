import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import {
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	type ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import { appendFact, isFactRecordingEnabled, makeFact } from '@zenone/pi-journal';
import {
	createState,
	discardOutcome,
	fingerprintOf,
	invalidateFile,
	observeToolCall,
	observeTurnEnd,
	recordOutcome,
	releaseRunScope,
	snapshot,
} from './counters.js';
import { createSpinGuardStore, PLUGIN_NAME } from './config.js';
import { renderStatus } from './render.js';
import { confirmedRead, digestOf, isTruncatedResult } from './result.js';
import type { BlockRecord, ToolCallView } from './types.js';

const log = createLogger(PLUGIN_NAME);

function blockReason(record: BlockRecord): string {
	switch (record.counter) {
		case 'repeat':
			return `同一工具调用已连续 ${record.count} 次得到相同结果（${record.toolName}），请求结束当前 run。请换一种方法，或向用户报告阻塞。`;
		case 'coverage:repeat':
			return `同一文件已连续重复读取（${record.count} 次，无新增内容），请求结束当前 run。`;
		case 'coverage:babystep':
			return `同一文件连续 ${record.count} 次只读取极小窗口，请求结束当前 run。请一次性读取足够范围。`;
		case 'stall':
			return `连续 ${record.count} 轮没有任何工具执行，已拦下本次调用（不终止当前 run）。`;
	}
}

function mutates(toolName: string): boolean {
	return toolName === 'write' || toolName === 'edit';
}

/** Follow relative/absolute paths, symlinks, and hard links without storing path text. */
function fileIdentity(path: string, cwd: string) {
	const normalized = path
		.replace(/^@/, '')
		.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ');
	const expanded =
		normalized === '~' || normalized.startsWith('~/')
			? resolve(homedir(), normalized.slice(2))
			: resolve(cwd, normalized);
	// Do not infer identity for Pi-specific URL or Windows shell-path conversions.
	if (expanded.includes('\0') || normalized.startsWith('file://') || process.platform === 'win32')
		return;
	try {
		const stats = statSync(expanded, { bigint: true, throwIfNoEntry: false });
		if (stats?.isFile()) {
			return {
				fileKey: `${stats.dev}:${stats.ino}`,
				fileRevision: `${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`,
			};
		}
	} catch (err) {
		// Optional evidence only: pass the original call through if its identity cannot be verified.
		const code = (err as NodeJS.ErrnoException).code;
		if (!code) throw err;
		log.debug('无法确认文件身份，跳过该次文件证据：%s', code);
		return undefined;
	}
}

function describeCall(
	toolName: string,
	args: Record<string, unknown>,
	cwd: string,
): ToolCallView | undefined {
	const path = args.path;
	const isRead = toolName === 'read';
	const identity =
		(isRead || mutates(toolName)) && typeof path === 'string'
			? fileIdentity(path, cwd)
			: undefined;
	if (isRead) {
		const start = args.offset ?? 1;
		const limit = args.limit ?? DEFAULT_MAX_LINES;
		if (
			typeof path !== 'string' ||
			typeof start !== 'number' ||
			!Number.isSafeInteger(start) ||
			start < 1 ||
			typeof limit !== 'number' ||
			!Number.isSafeInteger(limit) ||
			limit < 1
		)
			return;
		const end = start + Math.min(limit, DEFAULT_MAX_LINES);
		if (!Number.isSafeInteger(end)) return;
		return {
			toolName,
			...identity,
			read: { start, end },
			fingerprint: fingerprintOf(toolName, {
				...(identity ?? { path }),
				start,
				limit: args.limit,
			}),
		};
	}
	return { toolName, ...identity, fingerprint: fingerprintOf(toolName, args) };
}

export default function (pi: ExtensionAPI) {
	const state = createState();
	const pending = new Map<string, ToolCallView | undefined>();
	let config: ReturnType<typeof loadConfig>;

	function loadConfig(ctx: ExtensionContext) {
		try {
			const store = createSpinGuardStore(ctx.cwd);
			return { cfg: store.get(), source: store.getActiveSource() };
		} catch (err) {
			// At the extension boundary an unreadable/invalid policy disables only this guard.
			const error = err instanceof Error ? err.message : String(err);
			log.error('配置无效，已禁用拦截：%s', error);
			if (ctx.hasUI) ctx.ui.notify(`[spin-guard] 配置无效，已禁用拦截：${error}`, 'warning');
			return { error };
		}
	}

	function enabledConfig() {
		const cfg = config?.cfg;
		return cfg?.enabled && isFactRecordingEnabled() ? cfg : undefined;
	}

	pi.on('session_start', (_event, ctx) => {
		config = loadConfig(ctx);
		log.info(`会话开始 | enabled=${!!enabledConfig()} journal=${isFactRecordingEnabled()}`);
	});

	pi.on('message_start', (event) => {
		// Includes queued user messages when delivered, but not /continue's custom marker.
		if (event.message.role === 'user') state.stallStreak = 0;
	});

	pi.on('session_tree', () => {
		state.stallStreak = 0;
	});

	pi.on('tool_call', (event, ctx) => {
		const cfg = enabledConfig();
		if (!cfg || event.parentToolCallId) return;
		const args = event.input;
		const call =
			args && typeof args === 'object' && !Array.isArray(args)
				? describeCall(event.toolName, args, ctx.cwd)
				: undefined;
		// Other calls in this batch have no outcomes yet; do not infer a continuous repeat.
		const decision = call && observeToolCall(state, call, cfg, pending.size === 0);
		if (!decision?.block) {
			pending.set(event.toolCallId, call);
			return;
		}

		const { record, terminate } = decision;
		appendFact(
			pi,
			makeFact({
				kind: 'hold',
				writer: PLUGIN_NAME,
				channel: 'tool',
				mode: ctx.mode,
				detail: { ...record },
			}),
		);
		log.warn(
			`拦截空转 | counter=${record.counter} tool=${record.toolName} count=${record.count}/${record.threshold} fp=${record.fingerprint}`,
		);
		const reason = blockReason(record);
		if (ctx.hasUI) ctx.ui.notify(`[spin-guard] ${reason}`, 'warning');
		return { block: true, terminate, reason };
	});

	pi.on('turn_end', (event) => {
		const cfg = enabledConfig();
		if (!cfg) return;
		const mutated = new Set<string>();
		for (const result of event.toolResults) {
			const call = pending.get(result.toolCallId);
			if (
				result.durationMs !== undefined &&
				!result.isError &&
				call?.fileKey &&
				mutates(call.toolName)
			) {
				mutated.add(call.fileKey);
				invalidateFile(state, call.fileKey);
			}
		}

		let executed = false;
		for (const result of event.toolResults) {
			const call = pending.get(result.toolCallId);
			pending.delete(result.toolCallId);
			// Pi only attaches durationMs after execute(); preflight refusals also yield transcript results.
			const ran = result.durationMs !== undefined;
			executed ||= ran;
			if (
				!ran ||
				!call ||
				isTruncatedResult(result.details) ||
				(call.read && call.fileKey && mutated.has(call.fileKey))
			) {
				discardOutcome(state, call);
				continue;
			}
			const read =
				call.read && !result.isError ? confirmedRead(result.content, call.read) : undefined;
			if (call.read && !result.isError && !read) {
				discardOutcome(state, call);
				continue;
			}
			recordOutcome(
				state,
				call,
				{ digest: digestOf(result.content), isError: result.isError, read },
				cfg,
			);
		}
		for (const call of pending.values()) discardOutcome(state, call);
		pending.clear();
		if (event.outcome !== 'completed' && !executed) state.stallStreak = 0;
		else observeTurnEnd(state, executed);
	});

	pi.on('agent_settled', () => {
		pending.clear();
		releaseRunScope(state);
	});

	pi.registerCommand('spin-guard', {
		description: '空转检测状态（只读）：三计数器当前值与最近一次拦截',
		handler: async (args, ctx) => {
			const sub = args.trim().toLowerCase();
			if (sub && sub !== 'status') {
				ctx.ui.notify('用法：/spin-guard status', 'info');
				return;
			}
			if (!config?.cfg) {
				ctx.ui.notify(`[spin-guard] 未启用：${config?.error ?? '配置未加载'}`, 'warning');
				return;
			}
			ctx.ui.notify(
				renderStatus(snapshot(state), config.cfg, config.source, isFactRecordingEnabled()),
				'info',
			);
		},
	});
}
