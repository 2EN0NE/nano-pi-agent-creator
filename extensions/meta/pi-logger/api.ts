/**
 * pi-logger: Logger API
 *
 * Provides createLogger(name) for extensions to create named loggers.
 * Extensions call logger.info(), logger.debug(), etc. without caring about
 * output destinations or level filtering — all handled centrally by the
 * pi-logger extension via the EventBus.
 *
 * **无 EventBus 的兜底**：当总线还不存在（单元测试、pi-logger 未加载、启动早期），
 * 事件不再只攒在内存缓冲里等一个可能永不到来的总线，而是直接按配置写文件
 * appender，避免日志静默消失。走总线时行为与此前完全一致。
 *
 * Usage in any extension:
 * ```typescript
 * import { createLogger } from '<path>/pi-logger/api.js';
 * const log = createLogger('my-extension');
 * log.info('Hello %s', 'world');
 * log.error('Failed: %s', err.message);
 * log.warn('Something suspicious', { file, line });
 * ```
 */

import type { EventBus } from '@earendil-works/pi-coding-agent';
import type { LogEvent, LogLevel, Logger } from './types.js';
import { LOG_EVENT_CHANNEL } from './types.js';
import { getRuntimeConfig, loadConfiguration, shouldAppend, shouldLog } from './config.js';
import { writeFileLog } from './appenders/file-appender.js';

// ============================================================================
// Global EventBus reference (stored on globalThis to survive jiti module isolation)
//
// jiti loads extensions with moduleCache:false, so each extension gets its own
// module instance of api.ts. Module-level variables are NOT shared across jiti
// instances. We use globalThis so all instances see the same EventBus reference.
// ============================================================================

const GLOBAL_EVENTBUS_KEY = '__pi_logger_eventbus__';

// ============================================================================
// Event buffer: capture log events emitted before initEventBus() is called.
// Fixes the startup ordering issue where other extensions' factories run before
// pi-logger's factory.  Buffered events are flushed on initEventBus().
// ============================================================================

const GLOBAL_BUFFER_KEY = '__pi_logger_pending_events__';

// Upper bound for buffered events. The buffer exists to absorb log calls made
// (a) before initEventBus() and (b) while the globalThis bus still points at a
// stale extension runtime right after a session replacement. Bounding it keeps
// an unbounded flush from growing the process memory.
const MAX_BUFFERED_EVENTS = 2000;

// 缓冲满丢弃的限频告警标志（每个 runtime 只告警一次）
let BUFFER_DROP_WARNED = false;

function getPendingEvents(): LogEvent[] {
	const g = globalThis as Record<string, unknown>;
	if (!g[GLOBAL_BUFFER_KEY]) {
		g[GLOBAL_BUFFER_KEY] = [] as LogEvent[];
	}
	return g[GLOBAL_BUFFER_KEY] as LogEvent[];
}

/**
 * True when the error indicates the EventBus points at an invalidated
 * extension runtime (session replacement or reload).
 *
 * 匹配 pi 的稳定错误措辞（runner.js `invalidate()` / `assertActive()` 抛出的
 * staleMessage 固定以 "This extension ctx is stale after session replacement
 * or reload" 开头），避免用宽泛正则误吞无关错误消息。
 */
function isStaleBusError(err: unknown): boolean {
	return (
		err instanceof Error &&
		err.message.startsWith('This extension ctx is stale after session replacement or reload')
	);
}

/**
 * Initialize the EventBus reference AND flush any buffered events.
 * Called by the pi-logger extension factory (index.ts) at startup.
 */
export function initEventBus(bus: EventBus): void {
	(globalThis as Record<string, unknown>)[GLOBAL_EVENTBUS_KEY] = bus;

	// Flush buffered events
	const pending = getPendingEvents();
	if (pending.length > 0) {
		const events = pending.splice(0, pending.length);
		// ⚠️ 延到微任务再投递：调用方惯例是「先 initEventBus() 再 .on() 订阅」
		//（见 index.ts 的工厂），同步 flush 会在订阅建立**之前**把启动期缓冲日志
		// 投进无人监听的总线 → 整段启动日志静默丢失。延后一个微任务即可让同一
		// 同步块内的订阅先就位，对调用方顺序不再敏感。
		queueMicrotask(() => {
			for (const event of events) {
				try {
					bus.emit(LOG_EVENT_CHANNEL, event);
				} catch {
					// 启动期补投是尽力而为：不能让日志失败阻断启动
				}
			}
		});
	}
}

/**
 * Get the current EventBus reference (for lifecycle-capture etc.).
 * Returns null if initEventBus has not been called yet.
 */
export function getEventBus(): EventBus | null {
	return ((globalThis as Record<string, unknown>)[GLOBAL_EVENTBUS_KEY] as EventBus) ?? null;
}

// ============================================================================
// Message formatting
// ============================================================================

/**
 * Simple printf-style format supporting standard specifiers.
 *
 * - %s → String(arg)
 * - %d → Number(arg)
 * - %j / %o → JSON.stringify(arg)
 * - %% → literal "%"
 *
 * If no format specifiers are present, args are space-appended to the message.
 * The last positional arg that is a plain object becomes the `details` field.
 */
function formatMessage(template: string, args: unknown[]): { message: string; details?: unknown } {
	if (args.length === 0) {
		return { message: template };
	}

	// Check for format specifiers
	if (/%(?:[sdjoO]|%)/.test(template)) {
		let idx = 0;
		const formatted = template.replace(/%(?:[sdjoO%])/g, (match) => {
			if (match === '%%') return '%';
			if (idx >= args.length) return match;
			const arg = args[idx++];
			switch (match) {
				case '%s':
					return String(arg);
				case '%d':
					return String(Number(arg));
				case '%j':
				case '%O':
				case '%o':
					try {
						return JSON.stringify(arg, null, 2);
					} catch {
						return String(arg);
					}
				default:
					return String(arg);
			}
		});

		const remaining = args.slice(idx);
		const details =
			remaining.length === 1 && typeof remaining[0] === 'object' && remaining[0] !== null
				? remaining[0]
				: remaining.length > 0
					? remaining
					: undefined;

		return { message: formatted, details };
	}

	// No format specifiers: append non-object args as space-separated suffix
	const nonObject = args.filter((a) => typeof a !== 'object' || a === null);
	const objects = args.filter((a) => typeof a === 'object' && a !== null);
	const suffix = nonObject.length > 0 ? ' ' + nonObject.join(' ') : '';
	const details = objects.length === 1 ? objects[0] : objects.length > 0 ? objects : undefined;

	return { message: template + suffix, details };
}

// ============================================================================
// Internal: emit a structured LogEvent onto the EventBus
// ============================================================================

/**
 * Buffer a log event with an upper bound. Shared by both buffering windows:
 * (a) before initEventBus() has run, and (b) while the globalThis bus points
 * at a stale extension runtime right after a session replacement. Bounding
 * keeps an unbounded flush from growing the process memory; when full, later
 * events are dropped with a once-per-runtime warning instead of silently.
 */
function bufferEvent(event: LogEvent): void {
	const pending = getPendingEvents();
	if (pending.length < MAX_BUFFERED_EVENTS) {
		pending.push(event);
	} else if (!BUFFER_DROP_WARNED) {
		// 缓冲满后丢弃后续事件：有界设计防内存膨胀，但静默丢弃会让日志
		// 缺失无从排查——限频告警一次。
		BUFFER_DROP_WARNED = true;
		console.error(
			'[pi-logger] event buffer full (' +
				MAX_BUFFERED_EVENTS +
				'), dropping log events until initEventBus() re-points the bus',
		);
	}
}

function emitLogEvent(level: LogLevel, source: string, message: string, details?: unknown): void {
	const bus = getEventBus();
	const event: LogEvent = {
		level,
		source,
		message,
		details,
		timestamp: Date.now(),
	};
	if (bus) {
		try {
			bus.emit(LOG_EVENT_CHANNEL, event);
		} catch (err) {
			// The globalThis bus may still point at a stale extension runtime
			// right after a session replacement (resume/newSession/fork/
			// switchSession/reload), before pi-logger's factory re-runs and
			// re-points it at the current runtime's events. Buffer instead of
			// throwing so a single stale reference cannot take down unrelated
			// extensions; buffered events flush on the next initEventBus().
			if (isStaleBusError(err)) {
				bufferEvent(event);
				return;
			}
			// Not a stale-bus error: log the throw for diagnosis (e.g. if pi
			// ever rewords the stale message, this surfaces the mismatch)
			// before propagating — a failing log call must not be silently
			// absorbed, but the caller should see why it happened.
			console.error('[pi-logger] bus.emit failed (non-stale error)', {
				error: err instanceof Error ? err.message : String(err),
			});
			throw err;
		}
	} else if (!deliverWithoutBus(event)) {
		// 无 bus 且兜底不可用（或它拒绝处理）→ 保持原有缓冲语义，等 initEventBus 后投递
		bufferEvent(event);
	}
}

// ============================================================================
// 无 bus 兜底：直接落盘
// ============================================================================

// 首次兜底投递时按 cwd 解析一次配置（与 pi-logger 在 session_start 所做的一致），
// 以取得正确的相对路径 base；模块级标志在 jiti 下按扩展实例各一份，重复调用幂等。
let SOLO_CONFIG_LOADED = false;

/**
 * 没有事件总线时直接写文件 appender（见文件头「无 bus 兜底」说明）。
 *
 * @returns true = 事件已处理（写入，或按级别有意丢弃）；false = 兜底不可用
 *          （文件 appender 关闭 / 配置读取异常）→ 调用方保持缓冲语义
 */
function deliverWithoutBus(event: LogEvent): boolean {
	try {
		if (!SOLO_CONFIG_LOADED) {
			SOLO_CONFIG_LOADED = true;
			loadConfiguration(process.cwd());
		}
		const config = getRuntimeConfig();
		if (!config.appenders.file.enabled) return false;
		// 级别被过滤 = 有意不写，仍算已处理（不该进缓冲等下次再投）
		if (!shouldLog(event.source, event.level)) return true;
		if (!shouldAppend(config.appenders.file.level, event.level)) return true;
		void writeFileLog(event, config).catch(() => {
			// 写失败不打断调用方（与 appender 的静默策略一致）
		});
		return true;
	} catch {
		return false;
	}
}

// ============================================================================
// Logger Name Tracking (for childLogger support)
// ============================================================================

const LOGGER_NAMES = new WeakMap<Logger, string>();

/** Retrieve the stored name of a Logger (used by childLogger). */
export function getLoggerName(logger: Logger): string | undefined {
	return LOGGER_NAMES.get(logger);
}

// ============================================================================
// Logger creation
// ============================================================================

/**
 * Create a named logger instance.
 *
 * @param name - Logger name (e.g., "review", "review.file-scanner", "sandbox")
 * @returns A Logger object with .trace(), .debug(), .info(), .warn(), .error()
 *
 * @example
 * ```typescript
 * const log = createLogger('my-ext');
 * log.info('processing file %s', path);
 * log.error('failed: %s', err.message, { code: err.code });
 * ```
 */
export function createLogger(name: string): Logger {
	if (!name || typeof name !== 'string') {
		throw new Error(`createLogger requires a non-empty string name, got ${typeof name}`);
	}

	const logger: Logger = {
		trace(message: string, ...args: unknown[]): void {
			const { message: msg, details } = formatMessage(message, args);
			emitLogEvent('trace', name, msg, details);
		},
		debug(message: string, ...args: unknown[]): void {
			const { message: msg, details } = formatMessage(message, args);
			emitLogEvent('debug', name, msg, details);
		},
		info(message: string, ...args: unknown[]): void {
			const { message: msg, details } = formatMessage(message, args);
			emitLogEvent('info', name, msg, details);
		},
		warn(message: string, ...args: unknown[]): void {
			const { message: msg, details } = formatMessage(message, args);
			emitLogEvent('warn', name, msg, details);
		},
		error(message: string, ...args: unknown[]): void {
			const { message: msg, details } = formatMessage(message, args);
			emitLogEvent('error', name, msg, details);
		},
	};

	LOGGER_NAMES.set(logger, name);
	return logger;
}

// ============================================================================
// Attended wait accounting (shared via globalThis, like the EventBus)
//
// 有些扩展在 `tool_call` 钩子内**等待外部**（人工确认框 / 模型背书 LLM）——那段时间
// 计入 tool_execution_start→end 的 wall，但不是「钩子链自身开销」。扩展用 noteAttendedWait
// 报告这段耗时，lifecycle-capture 的 hook overhead 告警会把它从 wall 中扣除并单列 attendedMs。
// ============================================================================

const GLOBAL_ATTENDED_WAIT_KEY = '__pi_logger_attended_wait__';

function attendedWaitMap(): Map<string, number> {
	const g = globalThis as Record<string, unknown>;
	let map = g[GLOBAL_ATTENDED_WAIT_KEY] as Map<string, number> | undefined;
	if (!map) {
		map = new Map<string, number>();
		g[GLOBAL_ATTENDED_WAIT_KEY] = map;
	}
	return map;
}

/** 累加一次「非钩子自身开销」的等待（毫秒）：人工确认框等待、模型背书 LLM 调用等。 */
export function noteAttendedWait(toolCallId: string, ms: number): void {
	if (!toolCallId || !(ms > 0)) return;
	const map = attendedWaitMap();
	map.set(toolCallId, (map.get(toolCallId) ?? 0) + ms);
}

/** 取走并清空某次工具调用的 attended 等待累计（毫秒） */
export function takeAttendedWait(toolCallId: string): number {
	const map = attendedWaitMap();
	const ms = map.get(toolCallId) ?? 0;
	map.delete(toolCallId);
	return ms;
}

/** 清空全部 attended 等待累计（session_shutdown 时调用，避免残留） */
export function clearAttendedWaits(): void {
	attendedWaitMap().clear();
}

/**
 * Create a child logger whose name inherits the parent's prefix.
 *
 * @example
 * ```typescript
 * const log = createLogger('review');
 * const scanLog = childLogger(log, 'file-scanner');
 * scanLog.info('scanning...');   // source = "review.file-scanner"
 * ```
 */
export function childLogger(parent: Logger, childName: string): Logger {
	const parentName = LOGGER_NAMES.get(parent);
	if (!parentName) {
		throw new Error('childLogger: parent logger was not created by createLogger()');
	}
	return createLogger(`${parentName}.${childName}`);
}
