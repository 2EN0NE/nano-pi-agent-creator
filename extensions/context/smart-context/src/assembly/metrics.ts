/**
 * 装配的度量（ADR-0130）。
 *
 * 两条容易踩的坑，在这里被显式处理：
 *   ① **样本单位 = 轮次**（采集在 `turn_end`，避开 `session_shutdown` 的 flush 顺序问题）；
 *   ② **分量缺失语义**：`pi-lab` 的 `weighted-sum` 对未上报分量是**跳过**而不是记 0
 *      ——负权重主指标一旦缺采集，惩罚会静默消失、`composite_score` 系统性偏高。
 *      所以四个主指标分量必须「全有或全无」，缺一个就只报 `assembly_degraded`。
 */

export interface MetricDef {
	id: string;
	type: 'binary' | 'continuous' | 'count';
	direction: 'maximize' | 'minimize';
	isGuardrail?: boolean;
	description?: string;
	derived?: {
		kind: 'weighted-sum' | 'any-fail';
		components: { metricId: string; weight?: number }[];
	};
}

/** 主指标分量（参与 `composite_score`） */
export const MAIN_METRICS = [
	'good_baseline',
	'bad_rollback',
	'bad_spin',
	'tool_error_rate',
] as const;

export const ASSEMBLY_METRICS: MetricDef[] = [
	{
		id: 'good_baseline',
		type: 'binary',
		direction: 'maximize',
		description: '恒定 1，给复合一个正基准',
	},
	{
		id: 'bad_rollback',
		type: 'binary',
		direction: 'minimize',
		description: '本轮发生了回退（用户回到之前节点）',
	},
	{
		id: 'bad_spin',
		type: 'binary',
		direction: 'minimize',
		description: '连续第 6 次「继续」——模型在打转',
	},
	{
		id: 'tool_error_rate',
		type: 'continuous',
		direction: 'minimize',
		description: '本轮工具调用失败比例',
	},
	{
		id: 'composite_score',
		type: 'continuous',
		direction: 'maximize',
		description: '本轮装配效果（主指标加权和，权重可回溯重算）',
		derived: {
			kind: 'weighted-sum',
			components: [
				{ metricId: 'good_baseline', weight: 1.0 },
				{ metricId: 'bad_rollback', weight: -1.0 },
				{ metricId: 'bad_spin', weight: -0.8 },
				{ metricId: 'tool_error_rate', weight: -5.0 },
			],
		},
	},
	// 只采集、不进主指标（一期）
	{
		id: 'bad_retry',
		type: 'binary',
		direction: 'minimize',
		description: '本轮是上一条指令的重试（BM25 判定）',
	},
	{
		id: 'bad_fork',
		type: 'count',
		direction: 'minimize',
		description: '会话级 fork 次数（不落在轮次边界；与护栏 fork_count 同源，只作历史留存）',
	},
	// 护栏：只告警，不选赢家
	{
		id: 'guidance_chars',
		type: 'continuous',
		direction: 'minimize',
		isGuardrail: true,
		description: '装载的指导体积',
	},
	{
		id: 'assembly_fallback',
		type: 'count',
		direction: 'minimize',
		isGuardrail: true,
		description: '六类最终失败计数',
	},
	{
		id: 'assembly_degraded',
		type: 'binary',
		direction: 'minimize',
		isGuardrail: true,
		description: '本轮主指标不完整',
	},
	{
		id: 'decider_latency_ms',
		type: 'continuous',
		direction: 'minimize',
		isGuardrail: true,
		description: '决策耗时',
	},
	{
		id: 'fork_count',
		type: 'count',
		direction: 'minimize',
		isGuardrail: true,
		description: 'fork 次数（已知偏差暴露）',
	},
	{
		id: 'assembly_applied',
		type: 'binary',
		direction: 'maximize',
		description: '本轮是否真的装了非默认包',
	},
];

/** 「继续」类白名单：`trim().length ≤ 6` 且命中，才算打转计数（避免「继续实现 X」误报） */
const CONTINUE_WORDS = ['继续', '继续吧', '继续啊', '接着', '继续搞', 'go on', 'continue'];

export function isContinueOnly(text: string): boolean {
	const t = (text ?? '').trim().toLowerCase();
	if (!t || t.length > 6) return false;
	return CONTINUE_WORDS.includes(t);
}

export interface TurnMetricsInput {
	/** 本轮工具调用数 / 失败数 */
	tools: { total: number; failed: number };
	/** 连续「继续」次数（滚动） */
	spinStreak: number;
	/** 回退检测是否可用（`pi-session-tree` 缺失时不可用） */
	rollbackAvailable: boolean;
	/** 本轮是否回退 */
	rolledBack: boolean;
	/** 本轮重试（BM25），可选 */
	retried?: boolean;
	/** 会话级 fork 次数 */
	forkCount: number;
	/** 装配侧 */
	guidanceChars: number;
	fallbackCount: number;
	deciderLatencyMs: number;
	applied: boolean;
}

export interface TurnMetricsOutput {
	/** 主指标 + 护栏（可直接上报）；主指标缺失时**不含任何主指标分量** */
	metrics: Record<string, number>;
	/** 本轮主指标是否完整 */
	complete: boolean;
}

/**
 * 汇总一条轮次 event。
 *
 * 当 `rollbackAvailable === false`（拿不到回退信号）时：四个主指标分量**一项也不报**，
 * 只报 `assembly_degraded=1` 与护栏 —— 这样 `weighted-sum` 返回 undefined，
 * 该轮自然不参与主指标比较（ADR-0130 D2「分量缺失语义」）。
 */
export function buildTurnMetrics(input: TurnMetricsInput): TurnMetricsOutput {
	const guards: Record<string, number> = {
		guidance_chars: input.guidanceChars,
		assembly_fallback: input.fallbackCount,
		decider_latency_ms: input.deciderLatencyMs,
		fork_count: input.forkCount,
		// bad_retry 只在调用方真的做了 BM25 重试判定时才报（一期只采集、不进主指标）
		...(input.retried === undefined ? {} : { bad_retry: input.retried ? 1 : 0 }),

		assembly_applied: input.applied ? 1 : 0,
	};

	if (!input.rollbackAvailable) {
		return { metrics: { ...guards, assembly_degraded: 1 }, complete: false };
	}

	const errorRate = input.tools.total === 0 ? 0 : input.tools.failed / input.tools.total;
	return {
		metrics: {
			...guards,
			assembly_degraded: 0,
			good_baseline: 1,
			bad_rollback: input.rolledBack ? 1 : 0,
			// ADR-0130 D1：只在「第 6 次连续」那一轮记 1，第 7 次起不再重复扣权
			bad_spin: input.spinStreak === 6 ? 1 : 0,
			tool_error_rate: errorRate,
		},
		complete: true,
	};
}
