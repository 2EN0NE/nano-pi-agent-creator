/**
 * pi-logger: Lifecycle capture
 *
 * Automatically generates structured log events from pi's lifecycle events.
 * This provides "free" logging for ALL extensions (including npm-installed ones)
 * without requiring any changes to their source code.
 *
 * Covers 15+ event types: tool execution, turns, messages, agent lifecycle,
 * model selection, session events, bash commands, etc.
 *
 * All lifecycle logs use source="__lifecycle__" which can be independently
 * controlled in the config file:
 *   { "loggers": { "__lifecycle__": "info" } }
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { LOG_EVENT_CHANNEL, LIFECYCLE_SOURCE } from './types.js';
import type { LogEvent, LogLevel } from './types.js';
import { getRuntimeConfig } from './config.js';
import { takeAttendedWait, clearAttendedWaits } from './api.js';

// ============================================================================
// Helpers
// ============================================================================

function now(): number {
	return Date.now();
}

/** 单调时钟（ms）：只用于算耗时，避免 NTP/改时让 wall 时长跳变 */
function monotonicNow(): number {
	return performance.now();
}

/** Abbreviate a value for log display. */
function summarizeValue(value: unknown, maxLen = 80): string {
	if (typeof value === 'string') {
		return value.length <= maxLen ? value : value.slice(0, maxLen - 3) + '...';
	}
	try {
		const json = JSON.stringify(value);
		return json.length <= maxLen ? json : json.slice(0, maxLen - 3) + '...';
	} catch {
		return String(value).slice(0, maxLen);
	}
}

/** Extract a summary of tool arguments suitable for logging (omit large payloads). */
function summarizeArgs(args: unknown): string {
	if (!args || typeof args !== 'object') return String(args);
	const obj = args as Record<string, unknown>;
	const safe: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(obj)) {
		if (['code', 'content', 'file_text', 'fileContent', 'newText', 'oldText'].includes(key)) {
			safe[key] = `<${typeof value === 'string' ? value.length : '?'} bytes>`;
		} else {
			safe[key] = value;
		}
	}
	return summarizeValue(safe, 120);
}

// ============================================================================
// Timing tracking
// ============================================================================

const turnStartTimes = new Map<number, number>();
const toolStartTimes = new Map<string, number>();
/** 当前在飞的工具调用（用于标注是否并发批） */
const activeToolCalls = new Set<string>();
/** 与其它顶层调用重叠过的工具调用 id（并发批标记在 start 时确定） */
const concurrentToolCalls = new Set<string>();

// ============================================================================
// Emit a log event to the EventBus
// ============================================================================

function emit(pi: ExtensionAPI, level: LogLevel, message: string, details?: unknown): void {
	const event: LogEvent = {
		level,
		source: LIFECYCLE_SOURCE,
		message,
		details,
		timestamp: now(),
	};
	pi.events.emit(LOG_EVENT_CHANNEL, event);
}

/**
 * 落一条 session 启动记录。
 *
 * 必须在 session_start 处理器里**直接调用**，不能靠订阅 session_start 实现——
 * runner 派发事件时对处理器列表做快照，处理函数内部新注册的同事件监听收不到本次派发。
 */
export function emitSessionStart(pi: ExtensionAPI, ctx: ExtensionContext, reason: string): void {
	emit(pi, 'info', `[session] →  reason=${reason}`, {
		sessionId: ctx.sessionManager.getSessionId(),
		reason,
	});
}

// ============================================================================
// Setup: register all lifecycle hooks
// ============================================================================

/**
 * Register all lifecycle event handlers.
 *
 * @param pi - ExtensionAPI for accessing events
 * @param _ctx - ExtensionContext for session info
 * @returns A cleanup function (currently a no-op, as pi manages disposable handlers)
 */
export function setupLifecycleCapture(
	pi: ExtensionAPI,
	_ctx: ExtensionContext,
	reason = 'startup',
): () => void {
	// ── Session（启动记录必须在这里直接落）───────────────────────────────
	// 不能靠 pi.on('session_start') 订阅：pi 的 ExtensionRunner 在派发事件时会**快照**该事件的
	// 处理器列表，因此在 session_start 处理函数内部新注册的 session_start 监听对本次派发不可见，
	// 启动记录将永远不落（历史缺陷）。启动记录由调用方（session_start 处理器）直接触发。
	emitSessionStart(pi, _ctx, reason);

	// ── Tool Execution ──────────────────────────────────────────────────

	pi.on(
		'tool_execution_start',
		(event: {
			toolCallId: string;
			toolName: string;
			args: unknown;
			parentToolCallId?: string;
		}) => {
			toolStartTimes.set(event.toolCallId, monotonicNow());
			// 嵌套调用（codemode 等）挂在父工具执行内部，不计入并发批判定
			if (!event.parentToolCallId) {
				// 并发批在 start 阶段就确定：与已在飞的顶层调用重叠的双方都标记，
				// 这样批内最后一个结束的调用不会被误判为独立调用。
				if (activeToolCalls.size > 0) {
					for (const id of activeToolCalls) concurrentToolCalls.add(id);
					concurrentToolCalls.add(event.toolCallId);
				}
				activeToolCalls.add(event.toolCallId);
			}
			emit(pi, 'trace', `[tool] → ${event.toolName}`, {
				toolCallId: event.toolCallId,
				args: summarizeArgs(event.args),
			});
		},
	);

	pi.on(
		'tool_execution_end',
		(event: {
			toolCallId: string;
			toolName: string;
			result: unknown;
			isError: boolean;
			durationMs?: number;
			parentToolCallId?: string;
		}) => {
			const startTime = toolStartTimes.get(event.toolCallId);
			const duration = startTime ? monotonicNow() - startTime : 0;
			toolStartTimes.delete(event.toolCallId);
			const nested = Boolean(event.parentToolCallId);
			const concurrent = !nested && concurrentToolCalls.has(event.toolCallId);
			activeToolCalls.delete(event.toolCallId);
			concurrentToolCalls.delete(event.toolCallId);
			// 扩展在钩子里等待人/模型的时间（如 permission-gate 确认框、模型背书 LLM）：
			// 它计入 wall 但不属于「钩子链自身开销」，必须从 hook overhead 中扣除。
			const attendedMs = takeAttendedWait(event.toolCallId);

			const level: LogLevel = event.isError ? 'warn' : 'info';
			emit(
				pi,
				level,
				`[tool] ← ${event.toolName}  ${duration}ms  ${event.isError ? '✗' : '✓'}`,
				{
					toolCallId: event.toolCallId,
					duration,
					isError: event.isError,
					resultPreview: summarizeValue(event.result),
				},
			);

			// 钩子链开销告警：端到端 wall − 纯执行 durationMs − 外部等待（attended）= 钩子自身耗时。
			// attended 是扩展在 tool_call/tool_result 钩子里等人或等模型的时间（确认框、模型背书 LLM），
			// 属于约定内的交互等待，不是「拖慢钩子链的扩展」，扣除后再与阈值比较。
			// 嵌套调用的墙钟落在父工具 execute() 内部，只报顶层调用，避免同一段开销被重复归因。
			if (!nested && typeof event.durationMs === 'number') {
				const thresholdMs = getRuntimeConfig().lifecycle.hookOverheadWarnMs;
				const hookOverheadMs = Math.max(0, duration - event.durationMs - attendedMs);
				if (thresholdMs > 0 && hookOverheadMs > thresholdMs) {
					emit(
						pi,
						'warn',
						`[tool] hook overhead ${event.toolName} ${hookOverheadMs}ms (wall=${duration}ms exec=${event.durationMs}ms${attendedMs > 0 ? ` attended=${attendedMs}ms` : ''}) exceeds ${thresholdMs}ms`,
						{
							toolCallId: event.toolCallId,
							toolName: event.toolName,
							wallMs: duration,
							execMs: event.durationMs,
							attendedMs,
							hookOverheadMs,
							thresholdMs,
							concurrent,
						},
					);
				}
			}
		},
	);

	// ── Turns ────────────────────────────────────────────────────────────

	pi.on('turn_start', (event: { turnIndex: number }) => {
		turnStartTimes.set(event.turnIndex, monotonicNow());
		emit(pi, 'trace', `[turn] → #${event.turnIndex}`, {
			turnIndex: event.turnIndex,
		});
	});

	pi.on('turn_end', (event: { turnIndex: number; toolResults?: unknown[] }) => {
		const startTime = turnStartTimes.get(event.turnIndex);
		const duration = startTime ? monotonicNow() - startTime : 0;
		turnStartTimes.delete(event.turnIndex);

		emit(pi, 'info', `[turn] ← #${event.turnIndex}  ${duration}ms`, {
			turnIndex: event.turnIndex,
			duration,
			toolResults: event.toolResults?.length ?? 0,
		});
	});

	// ── Messages ──────────────────────────────────────────────────────────

	pi.on('message_start', (event: { message: { role?: string } }) => {
		const role = event.message?.role ?? 'unknown';
		emit(pi, 'trace', `[msg] → ${role}`, { role });
	});

	pi.on(
		'message_end',
		(event: {
			message: {
				role?: string;
				stopReason?: string;
				usage?: unknown;
				content?: string | { type?: string }[];
			};
		}) => {
			const role = event.message?.role ?? 'unknown';
			const usage = event.message?.usage;
			const stopReason = event.message?.stopReason;
			const contentTypes = Array.isArray(event.message?.content)
				? event.message.content
						.map((c) => c.type)
						.filter(Boolean)
						.join(',')
				: undefined;
			emit(pi, 'info', `[msg] ← ${role}`, {
				role,
				stopReason: stopReason ?? undefined,
				contentTypes: contentTypes || undefined,
				usage: usage ?? undefined,
			});
		},
	);

	// ── Agent ────────────────────────────────────────────────────────────

	pi.on('agent_start', () => {
		emit(pi, 'info', '[agent] →');
	});

	pi.on('agent_end', (event: { messages?: unknown[] }) => {
		emit(pi, 'info', '[agent] ←', { messages: event.messages?.length ?? 0 });
	});

	// ── Model / Thinking ─────────────────────────────────────────────────

	pi.on(
		'model_select',
		(event: {
			model?: { id?: string; provider?: string };
			previousModel?: { id?: string };
		}) => {
			const modelId = event.model?.id ?? 'unknown';
			const provider = event.model?.provider ?? '?';
			emit(pi, 'info', `[model] ${provider}/${modelId}`, {
				provider,
				modelId,
				previousModel: event.previousModel?.id,
			});
		},
	);

	// ── Session ──────────────────────────────────────────────────────────

	pi.on('session_shutdown', (event: { reason: string }) => {
		// 清空跨会话残留：缺失 tool_execution_end 的 id 若不丢弃，会让后续会话的
		// 每次工具调用都被标成 concurrent:true；attended 等待同理。
		activeToolCalls.clear();
		concurrentToolCalls.clear();
		toolStartTimes.clear();
		turnStartTimes.clear();
		clearAttendedWaits();
		emit(pi, 'info', `[session] ←  reason=${event.reason}`, {
			reason: event.reason,
		});
	});

	pi.on(
		'session_compact',
		(event: { compactionEntry?: { tokensBefore?: number; summary?: string } }) => {
			const entry = event.compactionEntry;
			emit(pi, 'info', `[session] compact  tokens=${entry?.tokensBefore ?? '?'}`, {
				tokensBefore: entry?.tokensBefore,
				summary: entry?.summary ? summarizeValue(entry.summary, 80) : undefined,
			});
		},
	);

	// ── Bash ─────────────────────────────────────────────────────────────

	pi.on('user_bash', (event: { command: string; excludeFromContext: boolean; cwd: string }) => {
		emit(
			pi,
			'info',
			`[bash] ${event.excludeFromContext ? '!! ' : '! '}${summarizeValue(event.command, 80)}`,
			{
				command: event.command,
				excludeFromContext: event.excludeFromContext,
				cwd: event.cwd,
			},
		);
	});

	// Return cleanup (pi.on returns void, so this is a no-op)
	return () => {
		// Cleanup handled by pi's session lifecycle on session_shutdown
	};
}
