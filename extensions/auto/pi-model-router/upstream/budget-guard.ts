/**
 * [pi-model-router patch-59] 日常运行态预算账本与软降级判定（ADR-0193）。
 *
 * 独立低耦合子模块（纯函数 + 本地 JSON 账本读写），不侵入上游选模策略。
 * 口径：按本机时区自然日累计 + 单会话累计；未知费用单独计数不当零；按日滚动留存。
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { localDayKey } from './zh-copy.ts';
import { logError, logWarn } from './logging.ts';

export interface BudgetConfig {
	readonly enabled: boolean;
	/** 本机时区自然日美元上限（未设或 <=0 表示不启用日上限） */
	readonly dailyUsdLimit?: number;
	/** 单会话美元上限（未设或 <=0 表示不启用会话上限） */
	readonly sessionUsdLimit?: number;
	/** 预警比例（默认 0.8） */
	readonly warnRatio?: number;
}

export interface BudgetLedgerDay {
	readonly spentUsd: number;
	readonly unknownCount: number;
	readonly turns: number;
	/** 会话条目最近记账的本机时区自然日键（用于按保留期剪枝 sessions） */
	readonly lastSeen?: string;
}

export interface BudgetLedger {
	version: 1;
	/** dayKey(本机时区 YYYY-MM-DD) → 当日累计 */
	days: Record<string, BudgetLedgerDay>;
	/** 会话 id → 当会话累计（不跨日归档，随会话结束丢弃/覆盖） */
	sessions: Record<string, BudgetLedgerDay>;
	/**
	 * 账本文件不可读（损坏/形状不符）时置位：按已达上限处理（degraded），
	 * 而不是当作当日 $0 悄悄解除护栏。修复或删除账本文件后恢复。
	 */
	unreadable?: true;
}

export type BudgetStatus = 'ok' | 'warn' | 'degraded';

export interface BudgetEvaluation {
	readonly status: BudgetStatus;
	readonly dailyUsd: number;
	readonly sessionUsd: number;
	readonly unknownCount: number;
	readonly reason?: string;
}

/** 账本按日滚动保留天数（防止磁盘无限增长） */
export const BUDGET_LEDGER_RETENTION_DAYS = 30;

const LEDGER_LOCK_STALE_MS = 10_000;
// 异步等待：预算账本写入发生在 turn_end，不阻塞主线程事件循环；等待上限放到 1s 以覆盖
// 多进程并发时对方 read+write+rename（30 天留存 + 多 session）超过 80ms 的常规耗时。
const LEDGER_LOCK_WAIT_MS = 1000;
const LEDGER_LOCK_RETRY_MS = 10;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 跨进程账本写锁（读-改-写期间独占），避免多 pi 进程沿用内存快照互相覆盖。
 * 超时返回 undefined（调用方记告警后继续）；锁文件陈旧（持锁进程崩溃）超过 10s 可回收。
 */
export async function acquireBudgetLedgerLock(path: string): Promise<(() => void) | undefined> {
  const lockPath = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true });
  const deadline = Date.now() + LEDGER_LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx');
      writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, 'utf8');
      closeSync(fd);
      return () => {
        try {
          unlinkSync(lockPath);
        } catch (releaseError) {
          // 锁已被回收/删除（ENOENT）属正常竞态；其他错误必须留痕，不能静默吞掉。
          if ((releaseError as NodeJS.ErrnoException).code !== 'ENOENT') {
            logError('[budget] failed to release ledger lock', {
              path: lockPath,
              error: releaseError instanceof Error ? releaseError.message : String(releaseError),
            });
          }
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LEDGER_LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch (probeError) {
        // 锁在检查间隙消失（ENOENT）：立即重试；其他错误留痕后继续重试。
        if ((probeError as NodeJS.ErrnoException).code !== 'ENOENT') {
          logWarn('[budget] failed to inspect ledger lock', {
            path: lockPath,
            error: probeError instanceof Error ? probeError.message : String(probeError),
          });
        }
      }
      if (Date.now() >= deadline) return undefined;
      await sleep(LEDGER_LOCK_RETRY_MS);
    }
  }
}

export function emptyBudgetLedger(): BudgetLedger {
	return { version: 1, days: {}, sessions: {} };
}

/** 账本不可读：隔离损坏文件为 `.corrupt-<日期>[-n]`，并把带 `unreadable` 标记的账本立即写回原路径。
 *  落盘这一步是必需的：否则下一次读取会把「文件不存在」当成干净账本，静默解除降档护栏
 *  （ADR-0193 D1）。用户删除或修复该文件后自动恢复。 */
function quarantinedLedger(path: string, reason: string, error?: unknown): BudgetLedger {
	const day = localDayKey();
	const flagged: BudgetLedger = { ...emptyBudgetLedger(), unreadable: true };
	let quarantined = true;
	let quarantinedTarget: string | undefined;
	try {
		if (existsSync(path)) {
			let target = `${path}.corrupt-${day}`;
			for (let index = 1; existsSync(target) && index < 1000; index += 1) {
				target = `${path}.corrupt-${day}-${index}`;
			}
			renameSync(path, target);
			quarantinedTarget = target;
		}
	} catch (renameError) {
		// 隔离失败时不覆盖原文件（保留损坏原文供人工检查），本次仍返回带标记的账本。
		quarantined = false;
		logError('[budget] failed to quarantine unreadable ledger', {
			path,
			error: renameError instanceof Error ? renameError.message : String(renameError),
		});
	}
	if (quarantined) {
		try {
			saveBudgetLedger(path, flagged);
		} catch (persistError) {
			const persistMessage = persistError instanceof Error ? persistError.message : String(persistError);
			if (quarantinedTarget) {
				// 回滚隔离 rename：让损坏文件留在原路径，下一次读取仍能识别为不可读并保持降档，
				// 而不是因原路径缺失被 loadBudgetLedger 当作干净账本静默解除护栏。
				try {
					renameSync(quarantinedTarget, path);
					logError('[budget] failed to persist unreadable ledger marker; restored quarantined ledger so degrade persists', {
						path,
						error: persistMessage,
					});
				} catch (restoreError) {
					logError('[budget] failed to persist unreadable ledger marker and restore quarantined ledger', {
						path,
						error: persistMessage,
						restoreError: restoreError instanceof Error ? restoreError.message : String(restoreError),
					});
				}
			} else {
				logError('[budget] failed to persist unreadable ledger marker; degrade lasts one read only', {
					path,
					error: persistMessage,
				});
			}
		}
	}
	logError('[budget] ledger unreadable; budget treated as degraded until the ledger is repaired', {
		path,
		reason,
		...(error !== undefined ? { error: error instanceof Error ? error.message : String(error) } : {}),
	});
	return flagged;
}

export function loadBudgetLedger(path: string): BudgetLedger {
	try {
		if (!existsSync(path)) return emptyBudgetLedger();
		const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<BudgetLedger>;
		if (!raw || raw.version !== 1 || typeof raw.days !== 'object' || raw.days === null) {
			return quarantinedLedger(path, 'unexpected-shape');
		}
		const days: Record<string, BudgetLedgerDay> = {};
		for (const [key, value] of Object.entries(raw.days)) {
			if (!isValidLedgerDay(value)) return quarantinedLedger(path, 'invalid-day-entry');
			days[key] = value;
		}
		const sessions: Record<string, BudgetLedgerDay> = {};
		if (typeof raw.sessions === 'object' && raw.sessions !== null) {
			for (const [id, value] of Object.entries(raw.sessions)) {
				if (!isValidLedgerDay(value)) return quarantinedLedger(path, 'invalid-session-entry');
				sessions[id] = value;
			}
		}
		return {
			version: 1,
			days,
			sessions,
			...(raw.unreadable === true ? { unreadable: true as const } : {}),
		};
	} catch (error) {
		// 边界：账本损坏不能阻塞路由，但必须显式降级（unreadable → degraded），
		// 不能当作当日 $0 悄悄解除护栏（ADR-0193 D1：未知/异常显式提示）。
		return quarantinedLedger(path, 'parse-or-io-error', error);
	}
}

function isFiniteNonNegative(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isValidLedgerDay(value: unknown): value is BudgetLedgerDay {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const entry = value as Record<string, unknown>;
	return (
		isFiniteNonNegative(entry.spentUsd) &&
		isFiniteNonNegative(entry.unknownCount) &&
		isFiniteNonNegative(entry.turns) &&
		(entry.lastSeen === undefined || typeof entry.lastSeen === 'string')
	);
}

export function saveBudgetLedger(path: string, ledger: BudgetLedger, now: number = Date.now()): void {
	const pruned = pruneBudgetLedger(ledger, now);
	mkdirSync(dirname(path), { recursive: true });
	// 原子写（tmp + rename）：账本每个 turn_end 都落盘，截断 JSON 会触发隔离 + 永久降档
	// （unreadable 标记会被写回账本），不能靠半写文件被读到。
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(pruned, null, 2) + '\n', 'utf8');
	renameSync(tmp, path);
}

/** 只保留最近 retentionDays 天的自然日条目与会话条目 */
export function pruneBudgetLedger(ledger: BudgetLedger, now: number = Date.now(), retentionDays = BUDGET_LEDGER_RETENTION_DAYS): BudgetLedger {
	const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
	const days: Record<string, BudgetLedgerDay> = {};
	for (const [key, value] of Object.entries(ledger.days)) {
		const t = Date.parse(`${key}T00:00:00`);
		if (Number.isFinite(t) && t >= cutoff) days[key] = value;
	}
	const sessions: Record<string, BudgetLedgerDay> = {};
	for (const [id, value] of Object.entries(ledger.sessions)) {
		const lastSeen = typeof value?.lastSeen === 'string' ? Date.parse(`${value.lastSeen}T00:00:00`) : NaN;
		// 无 lastSeen 的历史条目保留（无法判定年龄），有新时间戳的按保留期剪枝
		if (!Number.isFinite(lastSeen) || lastSeen >= cutoff) sessions[id] = value;
	}
	return {
		version: 1,
		days,
		sessions,
		// 损坏标记随剪枝保留：否则一次落盘就会悄悄解除降档护栏。
		...(ledger.unreadable ? { unreadable: true as const } : {}),
	};
}

/** 记一笔回合费用到账本（按本机时区自然日 + 会话）。costUsd 为 null/非有限/负值视为未知，只计 unknownCount；合法 0 记为已知 0 */
export function recordBudgetSpend(
	ledger: BudgetLedger,
	input: { dayKey?: string; sessionId: string; costUsd: number | null | undefined; unknown?: boolean; now?: number },
): BudgetLedger {
	const now = input.now ?? Date.now();
	const key = input.dayKey ?? localDayKey(now);
	const valid = typeof input.costUsd === 'number' && Number.isFinite(input.costUsd) && input.costUsd >= 0;
	const known = valid ? (input.costUsd as number) : 0;
	const unknown = input.unknown === true || !valid ? 1 : 0;
	const bump = (entry: BudgetLedgerDay | undefined): BudgetLedgerDay => ({
		spentUsd: (entry?.spentUsd ?? 0) + known,
		unknownCount: (entry?.unknownCount ?? 0) + unknown,
		turns: (entry?.turns ?? 0) + 1,
		lastSeen: key,
	});
	return {
		version: 1,
		days: { ...ledger.days, [key]: bump(ledger.days[key]) },
		sessions: { ...ledger.sessions, [input.sessionId]: bump(ledger.sessions[input.sessionId]) },
		// 损坏标记随记账保留：不能在用户不知情时因一次记账就悄悄解除降档护栏。
		...(ledger.unreadable ? { unreadable: true as const } : {}),
	};
}

/** 降级原因：账本不可读 / 日上限 / 会话上限，命中返回原因（未命中 undefined） */
function degradedReasonOf(
	ledger: BudgetLedger,
	config: BudgetConfig,
	dailyUsd: number,
	sessionUsd: number,
): BudgetEvaluation['reason'] | undefined {
	// 账本不可读：显式按已达上限处理，不把未知当 $0（ADR-0193 D1）。
	if (ledger.unreadable) return 'ledger-unreadable';
	if (typeof config.dailyUsdLimit === 'number' && config.dailyUsdLimit > 0 && dailyUsd >= config.dailyUsdLimit) {
		return 'daily-limit-reached';
	}
	if (typeof config.sessionUsdLimit === 'number' && config.sessionUsdLimit > 0 && sessionUsd >= config.sessionUsdLimit) {
		return 'session-limit-reached';
	}
	return undefined;
}

/** 评估预算状态：ok / warn（>=warnRatio）/ degraded（>=1.0） */
export function evaluateBudget(
	ledger: BudgetLedger,
	config: BudgetConfig | undefined,
	input: { sessionId: string; now?: number; dayKey?: string },
): BudgetEvaluation {
	const now = input.now ?? Date.now();
	const key = input.dayKey ?? localDayKey(now);
	const daily = ledger.days[key];
	const session = ledger.sessions[input.sessionId];
	const dailyUsd = daily?.spentUsd ?? 0;
	const sessionUsd = session?.spentUsd ?? 0;
	// 未知次数只按当日口径取，避免 days 与 sessions 对同一回合各计一次导致翻倍。
	const unknownCount = daily?.unknownCount ?? 0;
	if (!config?.enabled) return { status: 'ok', dailyUsd, sessionUsd, unknownCount };

	const degradedReason = degradedReasonOf(ledger, config, dailyUsd, sessionUsd);
	if (degradedReason) return { status: 'degraded', dailyUsd, sessionUsd, unknownCount, reason: degradedReason };

	const warnRatio = typeof config.warnRatio === 'number' && config.warnRatio > 0 && config.warnRatio <= 1 ? config.warnRatio : 0.8;
	const warnDaily = typeof config.dailyUsdLimit === 'number' && config.dailyUsdLimit > 0 && dailyUsd >= config.dailyUsdLimit * warnRatio;
	const warnSession = typeof config.sessionUsdLimit === 'number' && config.sessionUsdLimit > 0 && sessionUsd >= config.sessionUsdLimit * warnRatio;
	if (warnDaily || warnSession) return { status: 'warn', dailyUsd, sessionUsd, unknownCount, reason: warnDaily ? 'daily-warn' : 'session-warn' };
	return { status: 'ok', dailyUsd, sessionUsd, unknownCount };
}

/**
 * 从失效选模原因生成中文预算通知（面板与通知共用）。
 * `downgrade.resolved=false` 表示配置中无法判定更省的能力档（保留请求档，仅切最省策略），
 * 此时文案不得谎称已换档（ADR-0193 D2）。
 */
export function budgetNoticeText(
	evaluation: BudgetEvaluation,
	downgrade?: { readonly tier: string; readonly resolved: boolean },
): string {
	const downgradePhrase = downgrade
		? downgrade.resolved
			? `已降档到 ${downgrade.tier} 并切换为最省策略。`
			: `已切换为最省策略（保留当前能力档 ${downgrade.tier}：配置中无法判定更省的能力档）。`
		: '已切换为成本最低的档位与选择策略。';
	if (evaluation.status === 'degraded') {
		if (evaluation.reason === 'ledger-unreadable') {
			return `预算账本无法读取（已隔离损坏文件），按已达上限处理：${downgradePhrase}修复或删除预算账本文件后重启或运行 /model-router reload 恢复。`;
		}
		return `预算已达上限（当日 $${evaluation.dailyUsd.toFixed(2)} / 会话 $${evaluation.sessionUsd.toFixed(2)}），${downgradePhrase}`;
	}
	if (evaluation.status === 'warn') {
		return `预算接近上限（当日 $${evaluation.dailyUsd.toFixed(2)} / 会话 $${evaluation.sessionUsd.toFixed(2)}），请注意控制花费。`;
	}
	return '';
}
