/**
 * [pi-model-router patch-60] pi-lab 在线实验接线（ADR-0194）。
 *
 * 在扩展入口挂轻量钩子：
 *  · `session_start` 注册双正交实验并挂载策略臂桥（供上游路由按会话稳定分流）；
 *  · `input` / `session_tree` 采集短间隔重发与分支回退纠正信号；
 *  · `turn_end` 从决策记录读取尚未上报的 `outcome`（关联 `dispatch` 的模型/档位/策略臂/任务信号）
 *    连同工具报错率、GOOD/BAD 标签一起上报样本。
 * 全部 fail-open：任何失败只记 warn，不影响路由本身。
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
	recordRouterRollback,
	recordRouterSample,
	registerRouterLab,
	strategyArmFor,
	type RouterLabHandles,
} from './lab-experiments.ts';
import { isLocalDecisionId, readRecentDecisions } from './upstream/router-decisions.ts';
import { logWarn } from './upstream/logging.ts';

type LooseCtx = {
	sessionManager?: {
		getSessionId?: () => string;
		getBranch?: () => Array<{ type?: string; id?: string }>;
		getLabel?: (id: string) => string | undefined;
	};
};

interface ExperimentArmBridge {
	armFor?: (sessionId: string) => string | undefined;
}

const reportedOutcomeKeys = new Set<string>();
/** 已上报过的 GOOD/BAD 标签键（`session:entry:kind`）：标签持久留在 entry 上，每轮重复扫会放大计数（ADR-0194 D3 幂等） */
const reportedLabelKeys = new Set<string>();
/** 上一回合实际派发的样本目标：下一轮检测到重发/树回退时，把 user_rollback 归因到这些上一轮目标而非本轮 */
const lastTurnTargetsBySession = new Map<
	string,
	Array<{
		model: string;
		tier: string;
		signal: string;
		strategyArm?: string;
		exploreBlocked?: boolean;
	}>
>();
/** 上次回合结束时间（短间隔重发判定） */
const lastTurnEndAtBySession = new Map<string, number>();
/** 本会话当前用户回合的起始时间（ms），用于只上报本回合产生的 outcome */
const turnStartedAtBySession = new Map<string, number>();
/** 上一轮用户输入文本（用于判定是否属于"重发纠正"而非正常追问） */
const lastInputTextBySession = new Map<string, string>();
/** 本会话经 pi-lab `select()` 得到的策略臂（route 侧读取，保证与实验口径一致） */
const selectedArmBySession = new Map<string, string>();
/** 会话级实验句柄（`session_start` 注册后写入，input/turn_end 阶段读取） */
let labHandles: RouterLabHandles | undefined;
/** 每个 pi 实例只注册一次 input 处理器（根入口会先于路由扩展预注册） */
const inputHandlerRegistered = new WeakSet<object>();
const RESEND_WINDOW_MS = 60_000;
const MAX_REPORTED_OUTCOME_KEYS = 5000;
/** `turn_end` 扫分片的尾读上限：只关心本回合新增的尾部记录，避免每回合整文件读入 */
const TURN_DECISION_TAIL_BYTES = 512 * 1024;

function normalizePrompt(text: string): string {
	return text.trim().toLowerCase().replace(/\s+/g, '');
}

function bigrams(value: string): Set<string> {
	const out = new Set<string>();
	for (let i = 0; i < value.length - 1; i++) out.add(value.slice(i, i + 2));
	if (value.length === 1) out.add(value);
	return out;
}

/**
 * 判定本次输入是否更像"对上一轮的短间隔重发/纠正"，而不是新的正常追问。
 * 仅时间接近不足以判定：快速对话的下一轮几乎总是 ≤60s，会污染 user_rollback。
 */
export function isResendCorrection(previous: string | undefined, current: string): boolean {
	if (!previous) return false;
	const a = normalizePrompt(previous);
	const b = normalizePrompt(current);
	if (a.length === 0 || b.length === 0) return false;
	if (a === b) return true;
	// 子串包含判定只对足够长且覆盖过半的输入成立：短输入（如「续」「ok」）被子串命中不足以证明是重发。
	const shorter = a.length <= b.length ? a : b;
	const longer = a.length <= b.length ? b : a;
	if (shorter.length >= 4 && longer.includes(shorter) && shorter.length / longer.length >= 0.5)
		return true;
	// bigram 相似度同样要求最短输入足够长：否则「继续」→「继续吧」这类短追问会被误判成重发。
	if (shorter.length < 4) return false;
	const setA = bigrams(a);
	const setB = bigrams(b);
	if (setA.size === 0 || setB.size === 0) return false;
	let intersection = 0;
	for (const gram of setA) if (setB.has(gram)) intersection++;
	const union = setA.size + setB.size - intersection;
	return union > 0 && intersection / union >= 0.5;
}

function sessionIdOf(ctx: unknown): string {
	return (ctx as LooseCtx)?.sessionManager?.getSessionId?.() ?? 'unknown-session';
}

function toolErrorRateOf(event: unknown): number | undefined {
	const results = (event as { toolResults?: Array<{ isError?: unknown }> } | undefined)
		?.toolResults;
	if (!Array.isArray(results) || results.length === 0) return undefined;
	const errors = results.filter((r) => r?.isError === true).length;
	return errors / results.length;
}

function labelSignalsOf(
	sessionId: string,
	ctx: unknown,
	messageEntryId: string | undefined,
): { userGood?: boolean; userBad?: boolean; keys: string[] } {
	try {
		const manager = (ctx as LooseCtx)?.sessionManager;
		if (!manager?.getLabel) return { keys: [] };
		const ids: string[] = [];
		if (messageEntryId) ids.push(messageEntryId);
		const branch = manager.getBranch?.() ?? [];
		for (const entry of branch.slice(-20)) {
			if (entry?.id) ids.push(entry.id);
		}
		let userGood = false;
		let userBad = false;
		const keys: string[] = [];
		for (const id of ids) {
			const label = manager.getLabel(id);
			if (!label) continue;
			if (/\bGOOD\b/i.test(label)) {
				const key = `${sessionId}:${id}:GOOD`;
				if (!reportedLabelKeys.has(key) && !keys.includes(key)) {
					keys.push(key);
					userGood = true;
				}
			}
			if (/\bBAD\b/i.test(label)) {
				const key = `${sessionId}:${id}:BAD`;
				if (!reportedLabelKeys.has(key) && !keys.includes(key)) {
					keys.push(key);
					userBad = true;
				}
			}
		}
		return {
			...(userGood ? { userGood: true } : {}),
			...(userBad ? { userBad: true } : {}),
			keys,
		};
	} catch (error) {
		// 边界：标签采集属遥测，失败不阻断回合；但必须留痕，以区分「确实没有标签」与「采集报错」。
		warnTelemetryFailureOnce(
			'labels',
			'[pi-model-router] label signal collection failed; GOOD/BAD labels skipped this turn',
			error,
		);
		return { keys: [] };
	}
}

/** 遥测采集异常去重留痕（有界）：fail-open 但不允许静默吞错（ADR-0194 D3 归因污染排查） */
const warnedTelemetryFailures = new Set<string>();
function warnTelemetryFailureOnce(key: string, message: string, error: unknown): void {
	if (warnedTelemetryFailures.has(key) || warnedTelemetryFailures.size >= 200) return;
	warnedTelemetryFailures.add(key);
	logWarn(message, { error: error instanceof Error ? error.message : String(error) });
}

/** 只在确实上报了样本后才把标签键记为已消费，避免中间 turn_end / 无 outcome 回合把标签静默吃掉 */
function consumeLabelKeys(keys: readonly string[]): void {
	for (const key of keys) reportedLabelKeys.add(key);
	while (reportedLabelKeys.size > MAX_REPORTED_OUTCOME_KEYS) {
		const oldest = reportedLabelKeys.values().next().value;
		if (oldest === undefined) break;
		reportedLabelKeys.delete(oldest);
	}
}

/** 把「上一轮被否决」的纠正信号归因到上一回合派发的模型/策略臂；一次性消费目标避免重复计数 */
async function emitRollbackForLastTurn(
	handles: RouterLabHandles | undefined,
	sessionId: string,
): Promise<void> {
	const targets = lastTurnTargetsBySession.get(sessionId);
	lastTurnTargetsBySession.delete(sessionId);
	if (!targets || targets.length === 0 || !handles) return;
	for (const target of targets) {
		await recordRouterRollback(handles, { sessionId, ...target });
	}
}

/**
 * 只注册 `input` 处理器：根入口需在路由扩展之前调用——Pi 的 `emitInput` 遇到任一处理器
 * 返回 `action: "handled"` 会立即返回并跳过后续处理器，而路由在严格失败时返回 handled。
 * 同一 pi 实例重复调用为 no-op。
 */
export function initRouterLabInput(pi: ExtensionAPI): void {
	if (inputHandlerRegistered.has(pi)) return;
	inputHandlerRegistered.add(pi);
	pi.on('input', async (event: unknown, ctx: unknown) => {
		const sid = sessionIdOf(ctx);
		// 用户回合起点：turn_end 只上报本回合（ts >= 起点）产生的 outcome，
		// 不写入会让起点恒等于 turn_end 当下从而静默丢弃全部样本。
		turnStartedAtBySession.set(sid, Date.now());
		const text = (event as { text?: unknown } | undefined)?.text;
		const previous = lastInputTextBySession.get(sid);
		if (typeof text === 'string' && text.length > 0) {
			const lastEnd = lastTurnEndAtBySession.get(sid);
			if (
				lastEnd !== undefined &&
				Date.now() - lastEnd <= RESEND_WINDOW_MS &&
				isResendCorrection(previous, text)
			) {
				// 归因到上一轮实际派发的模型/策略臂（而非本轮待派发的目标）
				await emitRollbackForLastTurn(labHandles, sid);
			}
			lastInputTextBySession.set(sid, text);
		}
		// ADR-0192 D4：input 阶段（turn_start 之前）调用 select()，让 pi-lab TurnAttributor
		// 登记本回合活跃臂（通用指标 turn_token_usage / tool_latency_ms 才会归因到 router 实验）。
		if (labHandles?.strategy?.select) {
			try {
				const arm = await labHandles.strategy.select({ sessionId: sid, tier: 'input' });
				if (typeof arm === 'string' && arm.length > 0) selectedArmBySession.set(sid, arm);
			} catch (error) {
				// 边界：实验遥测 fail-open，选臂失败不阻断用户输入（armFor 会退回本地稳定分桶）。
				logWarn(
					'[pi-model-router] lab strategy select failed; falling back to local stable bucketing',
					{
						sessionId: sid,
						error: error instanceof Error ? error.message : String(error),
					},
				);
			}
		}
	});
}

export function initRouterLab(pi: ExtensionAPI): void {
	const bridge = globalThis as { __piModelRouterExperiment?: ExperimentArmBridge };
	// 兜底：调用方未预先注册 input 处理器时仍在此注册（重复注册由 WeakSet 拦下）。
	initRouterLabInput(pi);
	pi.on('session_start', (_event: unknown, ctx: unknown) => {
		reportedOutcomeKeys.clear();
		reportedLabelKeys.clear();
		lastTurnTargetsBySession.clear();
		lastTurnEndAtBySession.clear();
		lastInputTextBySession.clear();
		turnStartedAtBySession.clear();
		selectedArmBySession.clear();
		labHandles = undefined;
		const registry = (ctx as { modelRegistry?: { getAvailable?: () => unknown } } | undefined)
			?.modelRegistry;
		const available = registry?.getAvailable?.();
		try {
			labHandles = registerRouterLab(
				process.cwd(),
				Array.isArray(available) ? available : [],
			);
		} catch (error) {
			// 边界：实验接线 fail-open，但注册异常必须留痕（区分「pi-lab 缺失」与「注册失败」）。
			labHandles = undefined;
			logWarn('[pi-model-router] lab experiment registration failed; experiments disabled', {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		bridge.__piModelRouterExperiment = {
			armFor: (sessionId: string) => {
				// 优先用 pi-lab `select()` 的返回值（同时触发 turn 归因 observer）；
				// 若本轮 input 尚未完成选臂（极少数早于首轮输入的调用），退回同算法的稳定分桶。
				const selected = selectedArmBySession.get(sessionId);
				if (selected !== undefined) return selected;
				return labHandles?.strategy ? strategyArmFor(sessionId) : undefined;
			},
		};
	});
	pi.on('session_tree', async (_event: unknown, ctx: unknown) => {
		await emitRollbackForLastTurn(labHandles, sessionIdOf(ctx));
	});
	pi.on('turn_end', async (event: unknown, ctx: unknown) => {
		const sid = sessionIdOf(ctx);
		const toolErrorRate = toolErrorRateOf(event);
		const messageEntryId = (event as { messageEntryId?: string } | undefined)?.messageEntryId;
		const labels = labelSignalsOf(sid, ctx, messageEntryId);
		lastTurnEndAtBySession.set(sid, Date.now());
		const handles = labHandles;
		if (!handles) return;
		const labelFields = {
			...(labels.userGood ? { userGood: true } : {}),
			...(labels.userBad ? { userBad: true } : {}),
		};
		let recordedSamples = 0;
		const targets: Array<{
			model: string;
			tier: string;
			signal: string;
			strategyArm?: string;
			exploreBlocked?: boolean;
		}> = [];
		try {
			const records = readRecentDecisions(undefined, 200, new Date(), undefined, undefined, {
				tailBytes: TURN_DECISION_TAIL_BYTES,
			});
			const turnStartedAt = turnStartedAtBySession.get(sid);
			const dispatches = new Map<string, (typeof records)[number]>();
			for (const r of records) {
				if (r.kind === 'dispatch' && r.decisionId) dispatches.set(r.decisionId, r);
			}
			for (const r of records) {
				if (r.kind !== 'outcome' || !r.decisionId || !r.outcome) continue;
				// 只上报本进程派发过的 decisionId：decisions 目录是用户级共享的，并发 pi 进程
				// 写下的 outcome 不属于本会话（ADR-0194 D3 严格归因与幂等）。
				if (!isLocalDecisionId(r.decisionId)) continue;
				// 只上报本回合内的 outcome：历史/其他会话的 outcome 早已在各自回合上报过，
				// 重新上报会重复计入样本（record 无 dedupKey）。
				// 未经过 input 事件的回合（恢复会话/程序化触发）没有起点记录，不做时间过滤，避免静默丢样本。
				const outcomeAt = Date.parse(r.ts);
				if (!Number.isFinite(outcomeAt)) continue;
				if (turnStartedAt !== undefined && outcomeAt < turnStartedAt) continue;
				const key = `${r.decisionId}:${r.outcome}`;
				if (reportedOutcomeKeys.has(key)) continue;
				const dispatch = dispatches.get(r.decisionId);
				if (!dispatch) continue;
				reportedOutcomeKeys.add(key);
				if (reportedOutcomeKeys.size > MAX_REPORTED_OUTCOME_KEYS) {
					// 有界去重集合：超限时丢弃最早记录（仅影响同一 decisionId 的重复上报判定）
					const oldest = reportedOutcomeKeys.values().next().value;
					if (oldest !== undefined) reportedOutcomeKeys.delete(oldest);
				}
				// 仅「分配的探索臂被权威/预算阻断」时禁止策略实验归因（ADR-0194 D2）；
				// 对照臂（weighted）与取消回合仍按契约上报，取消回合在 recordRouterSample 里省略 task_success。
				const blocked = dispatch.experiment?.blocked === true;
				await recordRouterSample(handles, {
					sessionId: sid,
					tier: dispatch.tier ?? 'general',
					model: dispatch.model ?? r.model ?? 'unknown',
					signal: dispatch.taskSignal ?? 'general',
					outcome: r.outcome,
					...(r.attribution === 'model-mismatch'
						? { attribution: 'model-mismatch' as const }
						: {}),
					costUsd: r.usage?.costUsd ?? null,
					...(typeof r.durationMs === 'number' ? { durationMs: r.durationMs } : {}),
					...(typeof toolErrorRate === 'number' ? { toolErrorRate } : {}),
					...labelFields,
					...(dispatch.experiment?.arm ? { strategyArm: dispatch.experiment.arm } : {}),
					exploreBlocked: blocked,
				});
				recordedSamples++;
				targets.push({
					model: dispatch.model ?? r.model ?? 'unknown',
					tier: dispatch.tier ?? 'general',
					signal: dispatch.taskSignal ?? 'general',
					...(dispatch.experiment?.arm ? { strategyArm: dispatch.experiment.arm } : {}),
					exploreBlocked: blocked,
				});
			}
			// 只有真正上报了样本才消费标签去重键：中间 toolUse 轮或无 outcome 回合不得把标签吃掉
			if (recordedSamples > 0) consumeLabelKeys(labels.keys);
			// 保存本回合上报目标，供下一轮检测到重发/树回退时把 user_rollback 归因到本轮派发
			if (targets.length > 0) lastTurnTargetsBySession.set(sid, targets);
			else lastTurnTargetsBySession.delete(sid);
		} catch (error) {
			// fail-open：实验采集失败不影响路由，但必须留痕便于排查。
			logWarn('[pi-model-router] lab turn sample collection failed; routing unaffected', {
				sessionId: sid,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	});
}
