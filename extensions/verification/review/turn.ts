import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Key, matchesKey } from '@earendil-works/pi-tui';
import { createLogger } from '@zenone/pi-logger';
import {
	REVIEW_LOOP_START_POLL_MS,
	REVIEW_LOOP_START_TIMEOUT_MS,
	REVIEW_PROMPT_LAND_TIMEOUT_MS,
	REVIEW_SESSION_IDLE_POLL_MS,
	REVIEW_SESSION_IDLE_STABLE_MS,
	REVIEW_SESSION_IDLE_TIMEOUT_MS,
} from './constants.js';
import { isCompacting } from './compaction.js';

const log = createLogger('review');

export type AssistantSnapshot = {
	id: string;
	text: string;
	stopReason?: string;
	/** provider 报错时的原始说明（用于报告与通知里的「精简原因」） */
	errorMessage?: string;
};

/** 把失败原因压成一行：通知与报告都不适合承载原始的堆栈/长句 */
export function clipReason(text: string | undefined, max = 80): string | undefined {
	const normalized = text?.replace(/\s+/g, ' ').trim();
	if (!normalized) return undefined;
	return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
}

export function extractAssistantTextContent(content: unknown): string {
	if (typeof content === 'string') return content.trim();
	if (!Array.isArray(content)) return '';
	const textParts = content
		.filter((part): part is { type: 'text'; text: string } =>
			Boolean(
				part &&
				typeof part === 'object' &&
				'type' in part &&
				part.type === 'text' &&
				'text' in part,
			),
		)
		.map((part) => part.text);
	return textParts.join('\n').trim();
}

export function getLastAssistantSnapshot(ctx: ExtensionContext): AssistantSnapshot | null {
	const entries = ctx.sessionManager.getBranch();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
		const assistantMessage = entry.message as {
			content?: unknown;
			stopReason?: string;
			errorMessage?: string;
		};
		return {
			id: entry.id,
			text: extractAssistantTextContent(assistantMessage.content),
			stopReason: assistantMessage.stopReason,
			errorMessage: assistantMessage.errorMessage,
		};
	}
	return null;
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 失败现场快照：日志里一眼能定位「卡在哪个状态」的字段集合（工单 02） */
export interface TurnFailureSnapshot {
	baselineAssistantId?: string;
	gotAssistantId?: string;
	stopReason?: string;
	errorMessage?: string;
	isIdle: boolean;
	hasPendingMessages: boolean;
	leafType?: string;
	compacting: boolean;
	entryCount: number;
}

function safeBool(fn: () => boolean, fallback = false): boolean {
	try {
		return fn();
	} catch {
		return fallback;
	}
}

/** 收集当前会话的失败现场快照（不抛错；测试与后续文稿评审可复用） */
export function collectTurnSnapshot(
	ctx: ExtensionContext,
	options: {
		baselineAssistantId?: string;
		gotAssistant?: AssistantSnapshot | null;
	} = {},
): TurnFailureSnapshot {
	let lastAssistant = options.gotAssistant ?? null;
	let leafType: string | undefined;
	let entryCount = 0;
	try {
		const entries = ctx.sessionManager.getEntries();
		entryCount = entries.length;
	} catch {
		entryCount = 0;
	}
	try {
		const branch = ctx.sessionManager.getBranch();
		const leaf = branch[branch.length - 1];
		if (leaf) {
			const raw = leaf as { type?: string; customType?: string };
			leafType =
				raw.type === 'custom' && raw.customType
					? `custom:${raw.customType}`
					: (raw.type ?? undefined);
		}
		if (!lastAssistant) {
			const last = branch[branch.length - 1] as
				| {
						type?: string;
						message?: {
							role?: string;
							content?: unknown;
							stopReason?: string;
							errorMessage?: string;
						};
						id?: string;
				  }
				| undefined;
			if (last && last.type === 'message' && last.message?.role === 'assistant') {
				lastAssistant = {
					id: last.id ?? '',
					text: extractAssistantTextContent(last.message.content),
					stopReason: last.message.stopReason,
					errorMessage: last.message.errorMessage,
				};
			}
		}
	} catch {
		leafType = undefined;
	}

	return {
		baselineAssistantId: options.baselineAssistantId,
		gotAssistantId: lastAssistant?.id,
		stopReason: lastAssistant?.stopReason,
		errorMessage: lastAssistant?.errorMessage,
		isIdle: safeBool(() => ctx.isIdle()),
		hasPendingMessages: safeBool(() => ctx.hasPendingMessages()),
		leafType,
		compacting: isCompacting(),
		entryCount,
	};
}

/** 把快照拼成 `key=value` 片段（日志与测试共用，避免两处字段名漂移） */
export function formatTurnSnapshot(snapshot: TurnFailureSnapshot): string {
	return [
		`baselineAssistantId=${snapshot.baselineAssistantId ?? '-'}`,
		`gotAssistantId=${snapshot.gotAssistantId ?? '-'}`,
		`stopReason=${snapshot.stopReason ?? '-'}`,
		`errorMessage=${clipReason(snapshot.errorMessage) ?? '-'}`,
		`isIdle=${snapshot.isIdle}`,
		`hasPendingMessages=${snapshot.hasPendingMessages}`,
		`leafType=${snapshot.leafType ?? '-'}`,
		`compacting=${snapshot.compacting}`,
		`entryCount=${snapshot.entryCount}`,
	].join(' ');
}

export interface WaitForTurnOptions {
	/** 发送提示词前已存在的条目 id 集合；出现新的 user 消息即证明本轮提示词已落盘 */
	seenEntryIds?: ReadonlySet<string>;
	timeoutMs?: number;
	pollMs?: number;
}

/**
 * 等本轮（审查轮/修复轮）真正开始。
 *
 * 关键：**不能只凭 `!ctx.isIdle()` 判启动**——压缩进行中 `isIdle` 同样为 false，会把两个
 * 压缩相关窗口误当成本轮已启动（工单 02 的竞态根因）。判据改为：
 *   - 压缩仍在进行 → 继续等（不算启动）；
 *   - 出现了新的 user 消息（`seenEntryIds` 之外）或新的助手消息 → 本轮已启动；
 *   - 或 `hasPendingMessages()` 为真（提示词已排队，真会被派发）。
 */
export async function waitForLoopTurnToStart(
	ctx: ExtensionContext,
	previousAssistantId?: string,
	options: WaitForTurnOptions = {},
): Promise<boolean> {
	const timeoutMs = options.timeoutMs ?? REVIEW_LOOP_START_TIMEOUT_MS;
	const pollMs = options.pollMs ?? REVIEW_LOOP_START_POLL_MS;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (isCompacting()) {
			await sleep(pollMs);
			continue;
		}
		const lastAssistantId = getLastAssistantSnapshot(ctx)?.id;
		if (ctx.hasPendingMessages()) return true;
		if (lastAssistantId && lastAssistantId !== previousAssistantId) return true;
		if (options.seenEntryIds) {
			const entries = ctx.sessionManager.getEntries() as ReadonlyArray<{
				id?: string;
				type?: string;
				message?: { role?: string };
			}>;
			const newUserMessage = entries.some(
				(entry) =>
					entry.type === 'message' &&
					entry.message?.role === 'user' &&
					entry.id !== undefined &&
					!options.seenEntryIds!.has(entry.id),
			);
			if (newUserMessage) return true;
		}
		await sleep(pollMs);
	}
	return false;
}

export interface WaitForSessionIdleOptions {
	timeoutMs?: number;
	pollMs?: number;
	/** 空闲必须连续保持多久才视为可安全发送（避开 agent_settled 派发期的瞬时 isIdle） */
	stableMs?: number;
	onWaitStart?: () => void;
	onWaitTick?: (elapsedMs: number) => void;
	onWaitEnd?: (result: { timedOut: boolean; elapsedMs: number }) => void;
	logLabel?: string;
}

export interface WaitForSessionIdleResult {
	waited: boolean;
	timedOut: boolean;
	elapsedMs: number;
}

/**
 * 等待会话真正空闲且稳定（非压缩、isIdle、无 pending 消息连续保持 `stableMs`）。
 *
 * 为什么不能只看一次 `isIdle()`：
 *   - pi 在 `agent_settled` 事件派发期间会先置 `_isAgentRunActive=false`，但 `prompt()` 会被
 *     延后到 settle 之后，其他扩展的自动续跑（compaction/goal）也可能紧接着起新回合；
 *   - 线上事故：修复轮结束后循环立即发下一轮审查提示词，撞上这个窗口 → 提示词被吞、15s 后
 *     误报 `infra-error: 审查轮次未在超时时间内启动`，报告也因收尾忙落在旁支。
 *
 * 等待期间通过回调给出进度（状态栏 + 日志），超时后返回 `timedOut` 由调用方决定降级。
 */
export async function waitForSessionIdle(
	ctx: ExtensionContext,
	opts: WaitForSessionIdleOptions = {},
): Promise<WaitForSessionIdleResult> {
	const timeoutMs = opts.timeoutMs ?? REVIEW_SESSION_IDLE_TIMEOUT_MS;
	const pollMs = opts.pollMs ?? REVIEW_SESSION_IDLE_POLL_MS;
	const stableMs = opts.stableMs ?? REVIEW_SESSION_IDLE_STABLE_MS;
	const label = opts.logLabel ?? 'review';
	const startedAt = Date.now();
	const deadline = startedAt + timeoutMs;
	const isQuiescent = () =>
		!isCompacting() &&
		// 探针抛错（stale ctx 等）按「忙」处理：fail-closed，宁可等到超时也不放行发送。
		safeBool(() => ctx.isIdle(), false) &&
		safeBool(() => !ctx.hasPendingMessages(), false);

	let waiting = false;
	let stableSince: number | undefined;
	let lastTick = 0;
	let timedOut = false;

	for (;;) {
		if (isQuiescent()) {
			stableSince ??= Date.now();
			if (Date.now() - stableSince >= stableMs) break;
		} else {
			stableSince = undefined;
			if (!waiting) {
				waiting = true;
				log.info('Waiting for session to become idle before continuing (%s)', label);
				opts.onWaitStart?.();
			}
		}
		if (Date.now() >= deadline) {
			timedOut = true;
			break;
		}
		if (waiting) {
			const elapsed = Date.now() - startedAt;
			if (elapsed - lastTick >= 1000) {
				lastTick = elapsed;
				opts.onWaitTick?.(elapsed);
			}
		}
		await sleep(pollMs);
	}

	const elapsedMs = Date.now() - startedAt;
	if (waiting) {
		if (timedOut) {
			log.warn(
				'Waiting for session idle timed out after %dms (%s); session still busy',
				elapsedMs,
				label,
			);
		} else {
			log.info('Session idle again; continuing (%s) after %dms', label, elapsedMs);
		}
		opts.onWaitEnd?.({ timedOut, elapsedMs });
	}
	return { waited: waiting, timedOut, elapsedMs };
}

/**
 * 确认提示词真的进入会话：出现新的 user 消息节点，或已进入 pending 队列（会被派发）。
 *
 * `sendUserMessage` 是异步的且失败可能静默（压缩/会话忙），只看调用返回不足以证明送达。
 */
export async function waitForPromptLanded(
	ctx: ExtensionContext,
	getPromptNodeId: () => string | undefined,
	options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<boolean> {
	const timeoutMs = options.timeoutMs ?? REVIEW_PROMPT_LAND_TIMEOUT_MS;
	const pollMs = options.pollMs ?? REVIEW_SESSION_IDLE_POLL_MS;
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (getPromptNodeId() !== undefined) return true;
		if (safeBool(() => ctx.hasPendingMessages())) return true;
		if (Date.now() >= deadline) return false;
		await sleep(pollMs);
	}
}

/**
 * 按提示词内容识别「本次提示词已落盘的 user 节点」。
 *
 * 重试路径不能用 `findNewUserMessageId` 的「任意新 user 消息」判据：等待会话空闲期间用户
 * 或其他扩展也会产生 user 消息，按 id 集合判断会把别人的消息误判成本轮提示词已落盘。
 */
export function findLandedPromptNodeId(
	ctx: ExtensionContext,
	seenIds: ReadonlySet<string>,
	prompt: string,
): string | undefined {
	const wanted = prompt.trim();
	const entries = ctx.sessionManager.getEntries() as ReadonlyArray<{
		id?: string;
		type?: string;
		message?: { role?: string; content?: unknown };
	}>;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== 'message' || entry.message?.role !== 'user') continue;
		if (typeof entry.id !== 'string' || seenIds.has(entry.id)) continue;
		if (extractAssistantTextContent(entry.message.content).trim() === wanted) return entry.id;
	}
	return undefined;
}

/** 重试前的迟到落盘复查：只认内容匹配的新 user 节点，不把 pending 队列当成已送达 */
export async function waitForLandedPromptNode(
	ctx: ExtensionContext,
	seenIds: ReadonlySet<string>,
	prompt: string,
	options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<boolean> {
	const deadline = Date.now() + (options.timeoutMs ?? REVIEW_PROMPT_LAND_TIMEOUT_MS);
	const pollMs = options.pollMs ?? REVIEW_SESSION_IDLE_POLL_MS;
	for (;;) {
		if (findLandedPromptNodeId(ctx, seenIds, prompt) !== undefined) return true;
		if (Date.now() >= deadline) return false;
		await sleep(pollMs);
	}
}

export interface CooldownWaitResult {
	aborted: boolean;
	sessionChanged: boolean;
	elapsedMs: number;
}

function subscribeEscapeAbort(ctx: ExtensionContext, onEscape: () => void): () => void {
	if (ctx.mode !== 'tui' || !ctx.hasUI || typeof ctx.ui?.onTerminalInput !== 'function') {
		return () => {};
	}
	return ctx.ui.onTerminalInput((data) => {
		if (!matchesKey(data, Key.escape)) return undefined;
		onEscape();
		return { consume: true };
	});
}

function waitSlice(ms: number, registerWake: (wake: () => void) => void): Promise<void> {
	return new Promise<void>((resolve) => {
		let settled = false;
		const done = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(done, ms);
		registerWake(done);
	});
}

/**
 * 同分支重试前的可取消冷却等待。
 *
 * 期间通过 `onTick` 每秒上报剩余秒数（由调用方更新状态栏），并在 TUI 下监听 `Esc`
 * 立即中止冷却；若外部会话发生切换（`isSessionValid()` 返回 false），同样立刻退出，
 * 避免向新会话继续发送提示词。
 */
export async function waitForRetryCooldown(
	ctx: ExtensionContext,
	delayMs: number,
	options: {
		logLabel: string;
		isSessionValid?: () => boolean;
		onTick?: (remainingMs: number) => void;
		onEnd?: (result: CooldownWaitResult) => void;
	},
): Promise<CooldownWaitResult> {
	const startedAt = Date.now();
	const targetMs = Math.max(0, Math.floor(delayMs));
	const finish = (aborted: boolean, sessionChanged: boolean): CooldownWaitResult => {
		const result: CooldownWaitResult = {
			aborted,
			sessionChanged,
			elapsedMs: Date.now() - startedAt,
		};
		options.onEnd?.(result);
		return result;
	};
	if (options.isSessionValid?.() === false) return finish(false, true);
	if (targetMs === 0) return finish(false, false);

	let aborted = false;
	let sessionChanged = false;
	let wake: (() => void) | undefined;
	const unsubscribe = subscribeEscapeAbort(ctx, () => {
		aborted = true;
		const fn = wake;
		wake = undefined;
		fn?.();
	});

	const deadline = startedAt + targetMs;
	let lastReportedSec = -1;
	try {
		while (!aborted) {
			if (options.isSessionValid?.() === false) {
				sessionChanged = true;
				break;
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			const sec = Math.ceil(remaining / 1000);
			if (sec !== lastReportedSec) {
				lastReportedSec = sec;
				options.onTick?.(remaining);
			}
			await waitSlice(Math.min(100, remaining), (fn) => {
				wake = fn;
			});
			wake = undefined;
		}
	} finally {
		unsubscribe();
	}

	const result = finish(aborted, sessionChanged);
	if (aborted) {
		log.info(
			'Retry cooldown aborted by Esc after %dms (%s)',
			result.elapsedMs,
			options.logLabel,
		);
	} else if (sessionChanged) {
		log.warn(
			'Retry cooldown stopped after %dms (%s): session changed',
			result.elapsedMs,
			options.logLabel,
		);
	} else {
		log.info('Retry cooldown completed after %dms (%s)', result.elapsedMs, options.logLabel);
	}
	return result;
}
