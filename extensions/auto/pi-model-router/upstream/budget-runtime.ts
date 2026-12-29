/**
 * [pi-model-router patch-59] 日常预算护栏运行期接线（ADR-0193）。
 *
 * 独立于上游选模内核：只负责「账本读写 + 回合费用计量 + 降档判定」，
 * 选模策略仍由上游决定；降档拦截在上游 resolveForTier 入口处生效。
 */
import { statSync } from 'node:fs';
import {
	acquireBudgetLedgerLock,
	budgetNoticeText,
	evaluateBudget,
	loadBudgetLedger,
	pruneBudgetLedger,
	recordBudgetSpend,
	saveBudgetLedger,
	type BudgetConfig,
	type BudgetEvaluation,
	type BudgetLedger,
	type BudgetStatus,
} from './budget-guard.ts';
import { localDayKey } from './zh-copy.ts';
import { logError } from './logging.ts';

export interface BudgetRuntimePaths {
	ledgerPath: () => string;
}

let ledgerPathResolver: (() => string) | undefined;

export function configureBudgetRuntime(resolvePath: () => string): void {
	ledgerPathResolver = resolvePath;
}

function currentLedgerPath(): string {
	return ledgerPathResolver ? ledgerPathResolver() : '';
}

let warnedKeys = new Set<string>();
const degradedNotifiedKeys = new Set<string>();
/** 本回合已发生但尚未随 turn_end 计入账本的已知/未知判定费用 */
interface PendingClassifierCost {
	knownUsd: number;
	hasKnown: boolean;
	unknown: boolean;
}
const pendingClassifierCostBySession = new Map<string, PendingClassifierCost>();

/**
 * 记录本回合一次判定调用（档位判定 / 池内选模）的费用：已知数字累加，null/非法视为未知。
 * 由 turn_end 的 recordBudgetTurn 合并进账本；未调用过判定模型时不产生任何记录。
 */
export function noteClassifierCost(ctx: { sessionManager?: unknown }, costUsd: number | null | undefined): void {
	const sessionId = sessionKeyOf(ctx);
	const pending = pendingClassifierCostBySession.get(sessionId) ?? {
		knownUsd: 0,
		hasKnown: false,
		unknown: false,
	};
	if (typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0) {
		pending.knownUsd += costUsd;
		pending.hasKnown = true;
	} else {
		pending.unknown = true;
	}
	pendingClassifierCostBySession.set(sessionId, pending);
}

export function clearPendingClassifierCost(ctx: { sessionManager?: unknown }): void {
	pendingClassifierCostBySession.delete(sessionKeyOf(ctx));
}

let ledgerCache: { path: string; stamp: string | undefined; ledger: BudgetLedger } | undefined;

function ledgerStamp(path: string): string | undefined {
	try {
		const st = statSync(path);
		return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
	} catch {
		// 账本尚不存在（或 stat 失败）：交给 loadBudgetLedger 走「空账本 / 隔离降级」既有语义。
		return undefined;
	}
}

function ledger(): BudgetLedger {
	const path = currentLedgerPath();
	if (!path) return { version: 1, days: {}, sessions: {} };
	// 账本由多个 pi 进程共享：用 inode/size/mtime 指纹校验缓存，
	// 其他进程写入后指纹变化会立刻重新读盘；同一轮内多次评估（降档判定/归因/状态同步）
	// 不必重复 readFileSync + JSON.parse（审查 P2）。
	const stamp = ledgerStamp(path);
	if (ledgerCache?.path === path && ledgerCache.stamp === stamp) {
		return ledgerCache.ledger;
	}
	const loaded = loadBudgetLedger(path);
	const after = ledgerStamp(path);
	ledgerCache = { path, stamp: after, ledger: loaded };
	return loaded;
}

/** 在跨进程锁内执行读-改-写，避免多进程用各自内存快照互相覆盖。 */
async function updateLedger(mutate: (current: BudgetLedger) => BudgetLedger): Promise<BudgetLedger> {
	const path = currentLedgerPath();
	if (!path) return mutate({ version: 1, days: {}, sessions: {} });
	const release = await acquireBudgetLedgerLock(path);
	if (!release) {
		logError('[budget] ledger lock timeout; writing without inter-process lock', { path });
	}
	try {
		// 基准用 ledger()（带 stat 指纹校验的缓存）：写盘失败时缓存里是较新的内存账本，
		// 直接读盘会把上一回合未落盘的花费丢掉；其他进程写入导致指纹变化时 ledger() 会重读。
		const next = mutate(ledger());
		try {
			saveBudgetLedger(path, next);
		} catch (error) {
			// 边界：写盘失败保持内存态不阻塞路由，但记录告警便于排查（进程退出后当日累计会丢失）。
			logError('[budget] failed to persist ledger; keeping in-memory state', {
				path,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		// 以当前磁盘指纹为键缓存（写盘失败时磁盘指纹未变，后续回合继续用内存账本，
		// 其他进程写入后指纹变化会重读磁盘）。
		ledgerCache = { path, stamp: ledgerStamp(path), ledger: next };
		return next;
	} finally {
		release?.();
	}
}

export function sessionKeyOf(ctx: { sessionManager?: unknown }): string {
	const manager = ctx?.sessionManager as
		| { getSessionId?: () => string; getHeader?: () => { id?: string } | undefined }
		| undefined;
	return manager?.getSessionId?.() ?? manager?.getHeader?.()?.id ?? 'unknown-session';
}

/** 每回合结束记一笔费用（覆盖 preset 接管 / 钉住等所有回合，不只 router 派发） */
export async function recordBudgetTurn(
	ctx: { sessionManager?: unknown },
	usage: { costUsd?: number | null; unknown?: boolean } | undefined,
	config: BudgetConfig | undefined,
	now = Date.now(),
): Promise<BudgetEvaluation | undefined> {
	const sessionId = sessionKeyOf(ctx);
	const pending = pendingClassifierCostBySession.get(sessionId);
	pendingClassifierCostBySession.delete(sessionId);
	// 未配置 budget 时不产生任何账本 IO；已配置但暂时关闭时仍记账（ADR-0193 D1
	// 账本监听全部 turn_end 费用），这样当日中途开启护栏不会漏计此前已花费。
	if (!config) return undefined;
	const usageCost = usage?.costUsd;
	const usageKnown = typeof usageCost === 'number' && Number.isFinite(usageCost) && usageCost >= 0;
	let costUsd: number | null = usageKnown ? (usageCost as number) : null;
	let unknown = usage?.unknown === true;
	if (pending) {
		const combinedKnown = (usageKnown ? (usageCost as number) : 0) + pending.knownUsd;
		const hasKnown = usageKnown || pending.hasKnown;
		costUsd = hasKnown ? combinedKnown : null;
		unknown = !usageKnown || unknown || pending.unknown;
	} else if (!usageKnown) {
		unknown = true;
	}
	const updated = await updateLedger((current) =>
		recordBudgetSpend(current, {
			sessionId,
			costUsd,
			...(unknown ? { unknown: true } : {}),
			now,
		}),
	);
	if (!config.enabled) return undefined;
	return evaluateBudget(updated, config, { sessionId, now });
}

/** 预算降档判定：仅在未被 pin/preset 接管时生效。
 *  返回 `downgraded` 作为布尔标记；具体降档到哪个档位由调用方用 `resolveDowngradeTier` 解析（配置可能无 general）。 */
export function budgetDowngradeTier(
	ctx: { sessionManager?: unknown },
	config: BudgetConfig | undefined,
	authority: { pinned: boolean; presetTakeover: boolean },
	now = Date.now(),
): { downgraded: boolean; evaluation: BudgetEvaluation; notice?: string } | undefined {
	if (!config?.enabled) return undefined;
	const sessionId = sessionKeyOf(ctx);
	const evaluation = evaluateBudget(ledger(), config, { sessionId, now });
	if (authority.pinned || authority.presetTakeover) return { downgraded: false, evaluation };
	if (evaluation.status !== 'degraded') return { downgraded: false, evaluation };
	const dayKey = localDayKey(now);
	const noticeKey = `${dayKey}:${sessionId}`;
	return {
		downgraded: true,
		evaluation,
		...(degradedNotifiedKeys.has(noticeKey) ? {} : { notice: budgetNoticeText(evaluation) }),
	};
}

/** 只保留当日去重键：跨日后昨日键无意义，避免长驻进程无界增长 */
function pruneOtherDayKeys(keys: Set<string>, dayKey: string): void {
	const prefix = `${dayKey}:`;
	for (const key of keys) {
		if (!key.startsWith(prefix)) keys.delete(key);
	}
}

/** 80% 预警一次性去重：首次达阈值返回 true */
export function shouldEmitBudgetWarn(sessionId: string, now = Date.now()): boolean {
	const dayKey = localDayKey(now);
	pruneOtherDayKeys(warnedKeys, dayKey);
	const key = `${dayKey}:${sessionId}`;
	if (warnedKeys.has(key)) return false;
	warnedKeys.add(key);
	return true;
}

export function markDegradedNotified(sessionId: string, now = Date.now()): void {
	const dayKey = localDayKey(now);
	pruneOtherDayKeys(degradedNotifiedKeys, dayKey);
	degradedNotifiedKeys.add(`${dayKey}:${sessionId}`);
}

/** 面板预算快照（ADR-0193）：读内存/磁盘账本并评估当前会话 */
export function currentBudgetSnapshot(
	ctx: { sessionManager?: unknown },
	config: BudgetConfig | undefined,
	now = Date.now(),
): {
	enabled: boolean;
	status: BudgetStatus;
	dailyUsd: number;
	sessionUsd: number;
	unknownCount: number;
	dailyUsdLimit?: number;
	sessionUsdLimit?: number;
	reason?: string;
} {
	const sessionId = sessionKeyOf(ctx);
	const evaluation = evaluateBudget(ledger(), config, { sessionId, now });
	return {
		enabled: config?.enabled === true,
		status: evaluation.status,
		dailyUsd: evaluation.dailyUsd,
		sessionUsd: evaluation.sessionUsd,
		unknownCount: evaluation.unknownCount,
		...(typeof config?.dailyUsdLimit === 'number' ? { dailyUsdLimit: config.dailyUsdLimit } : {}),
		...(typeof config?.sessionUsdLimit === 'number' ? { sessionUsdLimit: config.sessionUsdLimit } : {}),
		...(evaluation.reason ? { reason: evaluation.reason } : {}),
	};
}

export function resetBudgetRuntimeForTest(): void {
	warnedKeys.clear();
	degradedNotifiedKeys.clear();
	pendingClassifierCostBySession.clear();
	ledgerCache = undefined;
	ledgerPathResolver = undefined;
}

export { budgetNoticeText, evaluateBudget, pruneBudgetLedger };
