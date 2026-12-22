import type { MemoryKind, SleepConfig } from './types.ts';

/**
 * 记忆生命周期的经验常量（ADR-0185 D1 / D8 / D5 / D9）。
 * 单点定义、不进配置：这些阈值改一次就够，进配置会让每处分判断都要读配置。
 */

/** 一类记忆「多久没人再学到算过时 / 多久没被会话取用算闲置」的周数。 */
export const KIND_STALE_WEEKS: Record<MemoryKind, number> = {
	fact: 4,
	preference: 13,
	procedure: 8,
	warning: 52,
};

export const KIND_UNUSED_WEEKS: Record<MemoryKind, number> = {
	fact: 8,
	preference: 26,
	procedure: 12,
	warning: 52,
};

/** 一次整理最多给模型看的采集材料条数 / 已有候选摘要条数（ADR-0185 D5）。 */
export const CONSOLIDATION_WINDOW = 120;
export const SUMMARY_WINDOW = 120;

/** 候选在库里待满这么久且从未被任何会话取用，就点名一次（ADR-0185 D1）。 */
export const NEVER_SERVED_DAYS = 14;

/** 被服务过至少这么多**不同会话**且无任何重新学习，才算「被服务却无回应」。 */
export const SERVED_IGNORED_MIN_SESSIONS = 2;

/** 夜间自动整理的门：记录下限永不豁免，最小间隔可被紧急度豁免（ADR-0185 D8）。 */
export const MIN_RECORDS = 3;
export const MIN_INTERVAL_HOURS = 6;
/** 紧急度达到此分数才豁免最小间隔；`--min-urgency 0` / `--no-doctor-gate` 恢复平坦策略。 */
export const DEFAULT_MIN_URGENCY = 2;

/** 暂缓默认窗口（周）与「拒绝判定」相似度阈值。 */
export const KEEP_DEFAULT_WEEKS = 8;
export const DOCTOR_DUPLICATE_THRESHOLD = 0.45;
export const DOCTOR_CONTRADICTION_THRESHOLD = 0.3;
export const MINE_SIMILARITY_THRESHOLD = 0.8;

/** 注入块默认上限与长记忆的索引指针阈值（ADR-0185 D4）。 */
export const INJECT_MAX_DEFAULT = 10;
export const INJECT_LINE_CHARS = 120;

export const DAY_MS = 86400_000;
export const WEEK_MS = 7 * DAY_MS;
/**
 * 自动上限（`callsPerNight: 0` / `maxInputChars: 0`）的推导参数。
 * 单点定义、不进配置：显式 >0 的值永远优先，0 才走这里推导。
 */

/** 单次输入上限自动：取模型上下文窗口的这一比例，再扣掉提示词与摘要回喂的预留。 */
export const AUTO_INPUT_CONTEXT_RATIO = 0.3;
export const AUTO_INPUT_PROMPT_RESERVE_CHARS = 4000;
/** 模型上下文窗口未知（手填模型 / 旧配置）时的回退值，等于旧默认。 */
export const AUTO_INPUT_FALLBACK_CHARS = 12000;
export const AUTO_INPUT_MIN_CHARS = 2000;
export const AUTO_INPUT_MAX_CHARS = 100000;
/** 每晚调用上限自动：按本次有待整理材料的项目数取，封顶 AUTO_CALLS_MAX。 */
export const AUTO_CALLS_MAX = 8;

/** 「单次输入上限」生效值：显式 >0 直接用；0 = 按模型上下文窗口推导，未知回退 12000。 */
export function effectiveMaxInputChars(
	llm: Pick<SleepConfig['llm'], 'maxInputChars' | 'contextWindow'>,
): number {
	if (llm.maxInputChars > 0) return Math.trunc(llm.maxInputChars);
	const contextWindow =
		typeof llm.contextWindow === 'number' && Number.isFinite(llm.contextWindow)
			? llm.contextWindow
			: 0;
	if (contextWindow <= 0) return AUTO_INPUT_FALLBACK_CHARS;
	const derived =
		Math.floor(contextWindow * AUTO_INPUT_CONTEXT_RATIO) - AUTO_INPUT_PROMPT_RESERVE_CHARS;
	return Math.min(AUTO_INPUT_MAX_CHARS, Math.max(AUTO_INPUT_MIN_CHARS, derived));
}

/** 「每晚调用上限」生效值：显式 >0 直接用；0 = 按待整理项目数，1..AUTO_CALLS_MAX。 */
export function effectiveCallsPerNight(
	llm: Pick<SleepConfig['llm'], 'callsPerNight'>,
	pendingProjects: number,
): number {
	if (llm.callsPerNight > 0) return Math.trunc(llm.callsPerNight);
	return Math.min(AUTO_CALLS_MAX, Math.max(1, Math.trunc(pendingProjects)));
}
