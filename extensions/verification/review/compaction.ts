/**
 * review / compaction — 上下文压缩状态的共享追踪与等待原语（工单 02）
 *
 * 为什么不能只用 `ctx.isIdle()`：pi 在压缩进行期间 `isIdle` 为 false，且 `ctx.compact()` 的
 * `session_compact` 事件发出时压缩控制器尚未清除（`prompt()` 仍会抛
 * "Cannot submit a prompt while compaction is in progress"）。只判断 `!isIdle()` 会把
 * 「压缩中」误判为「审查轮/修复轮已启动」，进而误报「读不到本轮审查结果」。
 *
 * 因此：
 *   - 监听 `session_before_compact` / `session_compact` / `session_compact_failed` 维护压缩态；
 *   - `session_compact` 后用一次宏任务（`setTimeout 0`）让出，等 `compact()` 的同步收尾
 *     （`_clearManualCompactionState`）跑完再视为可安全发送提示词；
 *   - `waitForCompactionToSettle()` 提供可复用等待原语（后续文稿评审管线共用）。
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('review');

/** 跨扩展压缩态信号通道（与 custom-compaction 的 COMPACTION_STATE_CHANNEL 同名；跨包不共享 import） */
const COMPACTION_STATE_CHANNEL = 'custom-compaction:state';

export interface CompactionState {
	/** 压缩进行中（session_before_compact 之后、收尾之前） */
	active: boolean;
	/** 收到 session_compact 后等待 compact() 同步收尾的短窗口 */
	settlePending: boolean;
	reason?: string;
	startedAt?: number;
	lastSettledAt?: number;
	lastEvent?: 'before' | 'compact' | 'failed';
	lastError?: string;
}

const state: CompactionState = {
	active: false,
	settlePending: false,
};

/** 当前 active 由谁点亮：本扩展自己的 session_before_compact 追踪，还是跨扩展信号 */
let activeSource: 'own' | 'signal' | null = null;

let generation = 0;
const attachedPis = new WeakSet<object>();

/** 是否正处于压缩中（含 session_compact 之后的短暂收尾窗口） */
export function isCompacting(): boolean {
	return state.active || state.settlePending;
}

export function getCompactionState(): Readonly<CompactionState> {
	return state;
}

export function resetCompactionTracking(): void {
	generation++;
	state.active = false;
	state.settlePending = false;
	state.reason = undefined;
	state.startedAt = undefined;
	state.lastEvent = undefined;
	state.lastError = undefined;
}

/** 给 pi 挂压缩生命周期追踪（幂等：同一个 pi 只挂一次） */
export function attachCompactionTracker(pi: ExtensionAPI): void {
	if (attachedPis.has(pi)) return;
	attachedPis.add(pi);
	log.info('Compaction tracker attached: channel=%s', COMPACTION_STATE_CHANNEL);

	pi.on('session_before_compact', (event) => {
		generation++;
		activeSource = 'own';
		state.active = true;
		state.settlePending = false;
		state.reason = event.reason;
		state.startedAt = Date.now();
		state.lastEvent = 'before';
		state.lastError = undefined;
		log.info('Compaction started: reason=%s willRetry=%s', event.reason, event.willRetry);
	});

	// 跨扩展压缩态信号：custom-compaction 的 session_before_compact handler 会阻塞整个摘要
	// （数十秒），且 pi 的 ExtensionRunner.emit 按扩展加载顺序串行 await 各 handler —— 本扩展的
	// session_before_compact 追踪器排在它后面时，整段摘要期间都不会被调用（isCompacting 恒为
	// false）。事件总线在阻塞前广播，才不依赖扩展加载/handler 顺序。
	pi.events?.on?.(COMPACTION_STATE_CHANNEL, (payload) => {
		const data = (payload ?? {}) as { active?: unknown; reason?: unknown };
		const active = Boolean(data.active);
		if (!active) {
			// 只有「由跨扩展信号点亮」的压缩态才由该信号收口。本扩展自己的
			// session_before_compact 已点亮时（own），结束以 pi 的 session_compact /
			// session_compact_failed 为准——其它扩展 handler 返回不等于压缩结束。
			if (activeSource !== 'signal') {
				log.info(
					'Compaction inactive signal ignored (own tracking active): reason=%s',
					state.reason ?? '-',
				);
				return;
			}
			generation++;
			activeSource = null;
			state.active = false;
			state.settlePending = false;
			state.lastSettledAt = Date.now();
			log.info(
				'Compaction inactive (cross-extension signal): reason=%s',
				state.reason ?? '-',
			);
			return;
		}
		generation++;
		activeSource = 'signal';
		state.settlePending = false;
		state.active = true;
		state.reason = typeof data.reason === 'string' ? data.reason : state.reason;
		state.startedAt = Date.now();
		state.lastEvent = 'before';
		state.lastError = undefined;
		log.info('Compaction started (cross-extension signal): reason=%s', state.reason ?? '-');
	});

	pi.on('session_compact', (event) => {
		const settleGeneration = generation;
		state.lastEvent = 'compact';
		state.settlePending = true;
		log.info(
			'session_compact received (reason=%s fromExtension=%s); waiting for compaction controller clear',
			event.reason,
			event.fromExtension,
		);
		// `session_compact` 在 `_clearManualCompactionState()` **之前**触发；同步 handler 返回后
		// `compact()` 还有微任务窗口，此时 `prompt()` 仍会抛错。用宏任务让出，确保控制器已清。
		setTimeout(() => {
			if (settleGeneration !== generation) return;
			activeSource = null;
			state.settlePending = false;
			state.active = false;
			state.lastSettledAt = Date.now();
			const elapsedMs = state.startedAt ? Date.now() - state.startedAt : undefined;
			log.info(
				'Compaction settled: reason=%s elapsedMs=%s',
				state.reason ?? '-',
				elapsedMs ?? '-',
			);
		}, 0);
	});

	pi.on('session_compact_failed', (event) => {
		generation++;
		activeSource = null;
		state.lastEvent = 'failed';
		state.lastError = event.errorMessage;
		state.active = false;
		state.settlePending = false;
		state.lastSettledAt = Date.now();
		log.warn(
			'Compaction failed: reason=%s aborted=%s error=%s',
			event.reason,
			event.aborted,
			event.errorMessage ?? '-',
		);
	});
}

export const COMPACTION_WAIT_POLL_MS = 25;
export const COMPACTION_WAIT_TIMEOUT_MS = 120_000;

export interface WaitForCompactionOptions {
	timeoutMs?: number;
	pollMs?: number;
	/** 进入等待时回调（用于状态栏进度提示） */
	onWaitStart?: () => void;
	/** 等待过程中周期性回调（传入已等待毫秒数） */
	onWaitTick?: (elapsedMs: number) => void;
	/** 等待结束时回调（成功或超时；用于恢复/清理状态栏） */
	onWaitEnd?: (result: { timedOut: boolean; elapsedMs: number }) => void;
	logLabel?: string;
}

export interface WaitForCompactionResult {
	waited: boolean;
	timedOut: boolean;
	elapsedMs: number;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 若压缩进行中则等待其收尾；未在压缩则立即返回。
 *
 * 只以 `isCompacting()` 为门：压缩控制器清除后即可安全 `sendUserMessage(..., followUp)`
 * （排队）。不额外等 `isIdle()`——压缩后的自动续跑轮次可能仍在跑，等它会把别的轮次
 * 当成审查轮。
 */
export async function waitForCompactionToSettle(
	opts: WaitForCompactionOptions = {},
): Promise<WaitForCompactionResult> {
	if (!isCompacting()) return { waited: false, timedOut: false, elapsedMs: 0 };

	const timeoutMs = opts.timeoutMs ?? COMPACTION_WAIT_TIMEOUT_MS;
	const pollMs = opts.pollMs ?? COMPACTION_WAIT_POLL_MS;
	const startedAt = Date.now();
	const deadline = startedAt + timeoutMs;
	const label = opts.logLabel ?? 'review';
	let lastTick = 0;

	log.info(
		'Waiting for compaction to settle before continuing (%s): reason=%s elapsedBudgetMs=%d',
		label,
		state.reason ?? '-',
		timeoutMs,
	);
	opts.onWaitStart?.();

	let timedOut = false;
	while (isCompacting()) {
		const elapsed = Date.now() - startedAt;
		if (Date.now() >= deadline) {
			timedOut = true;
			break;
		}
		if (elapsed - lastTick >= 1000) {
			lastTick = elapsed;
			opts.onWaitTick?.(elapsed);
		}
		await sleep(pollMs);
	}

	const elapsedMs = Date.now() - startedAt;
	if (timedOut) {
		log.warn(
			'Waiting for compaction timed out after %dms (%s): reason=%s; compaction still active',
			elapsedMs,
			label,
			state.reason ?? '-',
		);
	} else {
		log.info('Compaction settled; continuing loop (%s) after %dms', label, elapsedMs);
	}
	opts.onWaitEnd?.({ timedOut, elapsedMs });
	return { waited: true, timedOut, elapsedMs };
}
