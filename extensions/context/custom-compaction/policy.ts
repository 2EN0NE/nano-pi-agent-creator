/**
 * Policy model for custom-compaction（ADR-0109）。
 *
 * 概念分层：
 *   Method（方法）= 执行体 + 参数 + 画像 + 善后   ← 一个可被选择的压法
 *   Policy（策略）= 硬门 + 触发条件（条件表）+ 候选集 + 决定器   ← 每会话一份
 *
 * 本模块只放**纯函数与存储**，不碰 pi API：决定器（decide）是纯的，
 * 迁移（migrateLegacyConfig）是纯的，便于 vitest 直接断言。
 */

import { existsSync, copyFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { readJsonFile, resolveConfigPaths, writeJsonAtomic } from '@zenone/pi-config';
import { createLogger } from '@zenone/pi-logger';
import type { CompactionConfig, CompactionProfile, ComplexityLevel } from './types.js';
import { methodLabel } from './labels.js';

const log = createLogger('custom-compaction:policy');

export const POLICY_PLUGIN_NAME = 'custom-compaction';
export const POLICY_SCHEMA_VERSION = 1;

// ── 方法 ────────────────────────────────────────────────────────

/** 执行体：谁来压 */
export type ExecutorKind = 'llm' | 'external' | 'passthrough';

export interface MethodExecutor {
	kind: ExecutorKind;
	/** kind='llm' 时使用；'current' 表示当前模型 */
	model?: 'current' | `${string}/${string}`;
	/** kind='llm' 时的摘要提示词（空 = 内置默认） */
	prompt?: string;
	/** kind='external' 时使用 */
	adapterId?: string;
	adapterConfig?: Record<string, unknown>;
}

/** 损失档（ADR-0109 D6；`unknown` 不进默认序） */
export type LossClass = 'structural' | 'summarize' | 'aggressive' | 'unknown';
/** 成本档 */
export type CostClass = 'free' | 'cheap' | 'expensive';

export interface MethodProfileDecl {
	loss: LossClass;
	cost: CostClass;
	/** 保留了什么（只给展示与判定模型的题面用，不参与排序） */
	keeps?: string;
	/** 一句话说明何时用它（同样只给展示/题面） */
	note?: string;
}

export interface MethodAftermath {
	autoContinue?: boolean;
	injectContinueText?: boolean;
	message?: string;
}

export interface CompactionMethod {
	id: string;
	label: string;
	executor: MethodExecutor;
	profile: MethodProfileDecl;
	aftermath: MethodAftermath;
}

// ── 策略 ────────────────────────────────────────────────────────

/** 条件维度白名单（全部可选、AND 组合；ADR-0109 D5） */
export interface Condition {
	minPercent?: number;
	maxPercent?: number;
	minTokens?: number;
	maxTokens?: number;
	remainingBelow?: number;
	model?: string;
	complexity?: ComplexityLevel;
	eventAccelerated?: boolean;
}

/** 无条件行的 `use` 保留字：这次不压 */
export const USE_WAIT = 'wait';

export interface ConditionRow {
	/** 省略 = 无条件（只允许末行，且至多一行） */
	when?: Condition;
	/** 方法 id 或 USE_WAIT */
	use: string;
}

export interface PolicyGates {
	/** G3 会话级总开关 */
	enabled: boolean;
	/** G4 结构性间隔：距上次压缩至少这么多条消息 */
	minMessagesSinceCompact: number;
	/** G5 失败冷却（毫秒） */
	cooldownMs: number;
	/** G5 连续无效压缩上限 */
	maxConsecutiveIneffective: number;
}

export interface AdvisorConfig {
	/** 默认关闭（ADR-0111 D2） */
	enabled: boolean;
	provider?: string;
	id?: string;
	minConfidence: number;
}

export interface CompactionPolicy {
	id: string;
	label: string;
	gates: PolicyGates;
	/** 有序条件表：首命中生效 */
	rows: ConditionRow[];
	/** 无行命中时的动作：'wait'（默认）/ 'default-order' / 方法 id */
	fallback: 'wait' | 'default-order' | string;
	/** 候选方法集（顺序仅在默认序并列时作为稳定键） */
	candidates: string[];
	advisor: AdvisorConfig;
}

export interface PolicyConfig {
	v: number;
	methods: Record<string, CompactionMethod>;
	policy: CompactionPolicy;
}

// ── 默认值 ──────────────────────────────────────────────────────

const LOSS_RANK: Record<LossClass, number> = {
	structural: 0,
	summarize: 1,
	aggressive: 2,
	unknown: Number.POSITIVE_INFINITY,
};
const COST_RANK: Record<CostClass, number> = { free: 0, cheap: 1, expensive: 2 };

/** 内置方法：直通（不拦截，交给 pi 默认） */
export function createPassthroughMethod(): CompactionMethod {
	return {
		id: 'passthrough',
		label: '直通（交给 pi 默认摘要）',
		executor: { kind: 'passthrough' },
		// pi 的默认压缩同样是"用一条 summary 替换被压区间"⇒ 有损
		profile: { loss: 'summarize', cost: 'free', keeps: '结构由 pi 默认摘要决定' },
		// 压缩完默认隐形续跑（与 /continue 同一实现：content:[] + display:false，模型看不到新增文本）
		aftermath: { autoContinue: true, injectContinueText: false },
	};
}

export function createDefaultPolicyConfig(): PolicyConfig {
	const method: CompactionMethod = {
		id: 'default',
		label: '默认摘要',
		executor: { kind: 'llm', model: 'current' },
		profile: { loss: 'summarize', cost: 'cheap', keeps: '目标、主要结论与未完成项' },
		aftermath: { autoContinue: true, injectContinueText: false },
	};
	return {
		v: POLICY_SCHEMA_VERSION,
		methods: { default: method, passthrough: createPassthroughMethod() },
		policy: {
			id: 'policy',
			label: '默认策略',
			gates: {
				enabled: true,
				minMessagesSinceCompact: 2,
				cooldownMs: 60_000,
				maxConsecutiveIneffective: 2,
			},
			rows: [{ when: { minPercent: 20 }, use: 'default' }],
			fallback: 'wait',
			candidates: ['default', 'passthrough'],
			advisor: { enabled: false, minConfidence: 0.7 },
		},
	};
}

// ── 方法画像登记（adapter 自述，ADR-0109 D6）─────────────────────

const adapterProfiles = new Map<string, MethodProfileDecl>();

/** 由 `registerAdapter` 调用：adapter 作者声明自己的代价与损失档 */
export function registerMethodProfile(adapterId: string, profile: MethodProfileDecl): void {
	adapterProfiles.set(adapterId, profile);
}

export function getMethodProfileDecl(adapterId: string): MethodProfileDecl | undefined {
	return adapterProfiles.get(adapterId);
}

// ── 迁移（ADR-0109 D11）─────────────────────────────────────────

/** 旧 `TriggerCondition` → 新 `Condition` */
function conditionFromLegacyTrigger(trigger: {
	type?: string;
	threshold?: number;
}): Condition | undefined {
	const t = trigger.type ?? 'context_percent';
	const raw = typeof trigger.threshold === 'number' ? trigger.threshold : undefined;
	if (raw === undefined) return undefined;
	switch (t) {
		case 'context_percent':
			return { minPercent: raw };
		case 'fixed':
			return { minTokens: raw };
		case 'reserve':
			return { remainingBelow: raw };
		default:
			return undefined;
	}
}

/**
 * 「永不自动触发」的条件（旧语义里 threshold 缺失 = `shouldTrigger()` 恒 false）。
 *
 * 用 `minPercent: 100` 而不是"不生成行"：与 `deriveLegacyView` 的 `minPercent ?? 100` 同口径，
 * 迁移↔派生可以来回投影而不漂移；同时该方法仍留在表里、可在面板上改阈值。
 */
const NEVER_AUTO_TRIGGER: Condition = { minPercent: 100 };

/** 旧 profile 的触发条件（无有效 trigger 时为 undefined） */
function triggerConditionOf(
	p: { trigger?: { type?: string; threshold?: number } } | undefined,
): Condition | undefined {
	if (!p) return undefined;
	return conditionFromLegacyTrigger(p.trigger ?? {});
}

/**
 * 旧配置 → 新结构（纯函数）。
 *
 * 关键点：
 * 1. 行按**阈值降序**生成，以保持旧 tiebreak（阈值大者优先）下的既有行为。
 * 2. `loss` 由旧 mechanism 推导：summarize → 'summarize'；pass_through/adapter → adapter 未自述时为 'unknown'。
 * 3. 旧 `routingRules` / `matchModel` 变成**前置行**（保持"路由优先"次序）。
 * 4. `fallback = 'wait'`：旧语义下没有触发条件满足时不压。
 */
export function migrateLegacyConfig(
	legacy: CompactionConfig,
	opts: { lossOverride?: Record<string, LossClass> } = {},
): PolicyConfig {
	const methods: Record<string, CompactionMethod> = {};
	const profileRows: Array<{ row: ConditionRow; threshold: number; order: number }> = [];
	let order = 0;

	// 启用集是旧语义的**第一道闸**：未启用的 profile 不生成条件行、也不进 candidates。
	// 否则用户显式关掉的方法会被自己的条件行选中（阈值降序后可能排在最前），
	// 直接顶替用户真正想用的方法——迁移等价性破裂（ADR-0109 D11）。
	const allProfiles = Object.entries(legacy.profiles ?? {});
	const enabledIds = (legacy.enabledProfileIds ?? allProfiles.map(([id]) => id)).filter(
		(id) => legacy.profiles?.[id] !== undefined,
	);
	const enabledSet = new Set(enabledIds);

	for (const [id, p] of allProfiles) {
		const mechanism = p.mechanism ?? { type: 'summarize' as const };
		const executor: MethodExecutor =
			mechanism.type === 'adapter'
				? {
						kind: 'external',
						adapterId: mechanism.adapterId,
						adapterConfig: mechanism.adapterConfig,
					}
				: mechanism.type === 'pass_through'
					? { kind: 'passthrough' }
					: { kind: 'llm', model: p.model ?? 'current', prompt: p.prompt ?? '' };

		const declared =
			mechanism.type === 'adapter' && mechanism.adapterId
				? getMethodProfileDecl(mechanism.adapterId)
				: undefined;
		const loss: LossClass =
			opts.lossOverride?.[id] ??
			declared?.loss ??
			(mechanism.type === 'summarize'
				? 'summarize'
				: mechanism.type === 'pass_through'
					? 'summarize'
					: 'unknown');

		methods[id] = {
			id,
			label: p.name || id,
			executor,
			profile: {
				loss,
				cost:
					declared?.cost ??
					(executor.kind === 'external'
						? 'expensive'
						: executor.kind === 'passthrough'
							? 'free'
							: 'cheap'),
				keeps: declared?.keeps,
				note: declared?.note,
			},
			aftermath: {
				autoContinue: p.autoContinue,
				injectContinueText: p.injectContinueText,
				message: p.autoContinueMessage,
			},
		};

		if (!enabledSet.has(id)) continue;
		// 无有效 trigger（字段缺失/阈值非数/未知类型）= 旧语义的「永不自动触发」（`trigger.ts: shouldTrigger` 返回 false）。
		// 不能写成无条件行：那会把它变成「每次都压」，且阈值降序后落在末尾、`warnInvalidRows` 只报"非末尾"故静默。
		const when = triggerConditionOf(p) ?? NEVER_AUTO_TRIGGER;
		const threshold = typeof p.trigger?.threshold === 'number' ? p.trigger.threshold : 0;
		profileRows.push({ row: { when, use: id }, threshold, order: order++ });
	}

	profileRows.sort((a, b) => b.threshold - a.threshold || a.order - b.order);
	const rows: ConditionRow[] = profileRows.map((r) => r.row);

	// 路由规则与 matchModel 变成前置行（旧语义：路由层先于 tiebreak）。
	//
	// 两个都必须照抄旧实现的约束（`trigger.ts: selectProfileFromTriggered`）：
	// ① 只在**启用集**内选目标（否则会生成指向未启用方法的行 → `usable()` 失败 → wait，
	//    首命中语义下把后面所有阈值行一起遮蔽，该模型下自动压缩永久失效）；
	// ② 目标方法**自身的阈值仍然生效**（旧实现是"在已触发的方法里选"），所以要 AND 进去；
	//    否则路由行变成无阈值行，该模型下任何用量都会压。
	const prefixed: ConditionRow[] = [];
	for (const rule of legacy.routingRules ?? []) {
		if (!enabledSet.has(rule.targetProfileId)) continue;
		if (rule.model === undefined && rule.complexity === undefined) continue;
		const when: Condition = {
			...(triggerConditionOf(legacy.profiles?.[rule.targetProfileId]) ?? NEVER_AUTO_TRIGGER),
		};
		if (rule.model !== undefined) when.model = rule.model;
		if (rule.complexity !== undefined) when.complexity = rule.complexity;
		prefixed.push({ when, use: rule.targetProfileId });
	}
	const matchModelRows: Array<{ row: ConditionRow; len: number }> = [];
	for (const p of Object.values(legacy.profiles ?? {})) {
		if (!p.matchModel || !enabledSet.has(p.id)) continue;
		matchModelRows.push({
			row: {
				when: { ...(triggerConditionOf(p) ?? NEVER_AUTO_TRIGGER), model: p.matchModel },
				use: p.id,
			},
			len: p.matchModel.length,
		});
	}
	matchModelRows.sort((a, b) => b.len - a.len);

	const candidates = enabledIds.filter((id) => methods[id] !== undefined);

	return {
		v: POLICY_SCHEMA_VERSION,
		methods,
		policy: {
			id: 'policy',
			label: '迁移策略',
			gates: {
				enabled: true,
				minMessagesSinceCompact: 2,
				cooldownMs: 60_000,
				maxConsecutiveIneffective: 2,
			},
			rows: [...prefixed, ...matchModelRows.map((m) => m.row), ...rows],
			fallback: 'wait',
			// 显式空候选集必须保留为空（意图 = 不自动压缩）：静默改成"全部方法"会把
			// 用户手写的 `candidates: []` 反向执行，且无任何提示（与 ADR-0071 空数组语义一致）。
			candidates: candidates.length > 0 ? candidates : [],
			advisor: { enabled: false, minConfidence: 0.7 },
		},
	};
}

// ── 决定器（ADR-0109 D3/D5/D6）──────────────────────────────────

export interface DecideInput {
	usage: { tokens: number; percent: number | null; window?: number };
	modelSpec?: string;
	complexity?: ComplexityLevel;
	eventAccelerated?: boolean;
	/** 运行期可用的方法 id（过滤掉未注册的 adapter 等） */
	available: string[];
}

export interface Decision {
	kind: 'compact' | 'wait';
	plan: string[];
	/** 命中的行索引（0 基）；无命中 = undefined */
	rowIndex?: number;
	rowText?: string;
	reason: string;
	/** 在给定状态下永远走不到的行索引（首命中的遮蔽效应） */
	maskedRows: number[];
}

function modelMatches(pattern: string, spec: string): boolean {
	const p = pattern.toLowerCase();
	const t = spec.toLowerCase();
	return p === t || t.startsWith(p) || t.includes(p);
}

/** 条件求值（AND 组合）。任一维度没有输入 → 该维度不参与（视为满足）。 */
export function conditionMatches(condition: Condition | undefined, input: DecideInput): boolean {
	if (!condition) return true;
	const { usage } = input;

	if (condition.minPercent !== undefined) {
		if (usage.percent === null || usage.percent < condition.minPercent) return false;
	}
	if (condition.maxPercent !== undefined) {
		if (usage.percent === null || usage.percent > condition.maxPercent) return false;
	}
	if (condition.minTokens !== undefined && usage.tokens < condition.minTokens) return false;
	if (condition.maxTokens !== undefined && usage.tokens > condition.maxTokens) return false;
	if (condition.remainingBelow !== undefined) {
		if (usage.window === undefined || usage.window <= 0) return false;
		if (usage.window - usage.tokens > condition.remainingBelow) return false;
	}
	if (condition.model !== undefined) {
		if (!input.modelSpec || !modelMatches(condition.model, input.modelSpec)) return false;
	}
	if (condition.complexity !== undefined) {
		if (input.complexity !== condition.complexity) return false;
	}
	if (condition.eventAccelerated !== undefined) {
		if ((input.eventAccelerated === true) !== condition.eventAccelerated) return false;
	}
	return true;
}

/** 默认全序：loss 升序 → cost 升序 → 候选顺序（`unknown` 不参与；ADR-0109 D6） */
export function defaultOrder(
	policy: CompactionPolicy,
	methods: Record<string, CompactionMethod>,
): string[] {
	const declared = policy.candidates.filter((id) => {
		const m = methods[id];
		return m !== undefined && m.profile.loss !== 'unknown';
	});
	return [...declared].sort((a, b) => {
		const ma = methods[a];
		const mb = methods[b];
		const byLoss = LOSS_RANK[ma.profile.loss] - LOSS_RANK[mb.profile.loss];
		if (byLoss !== 0) return byLoss;
		const byCost = COST_RANK[ma.profile.cost] - COST_RANK[mb.profile.cost];
		if (byCost !== 0) return byCost;
		return policy.candidates.indexOf(a) - policy.candidates.indexOf(b);
	});
}

/**
 * 遮蔽行（决策时）：命中行**之后的无条件行**不可达（首命中语义）。
 *
 * 与 `computeUnreachableRows` 的区别：这里以「已命中某行」为前提，只看命中行之外的遮蔽；
 * 后者是静态可达性，用于面板展示。两套判据都在本模块，避免两处算法给出互相矛盾的证据。
 */
function computeMaskedRows(policy: CompactionPolicy, hitIndex: number | undefined): number[] {
	if (hitIndex === undefined) return [];
	const masked: number[] = [];
	for (let i = 0; i < policy.rows.length; i++) {
		if (i <= hitIndex) continue;
		const row = policy.rows[i];
		// 无条件的后继行必然被遮蔽
		if (!row.when) masked.push(i);
	}
	return masked;
}

/**
 * 静态不可达行（展示用）：任何位于「无条件行」之后的行永远走不到。
 *
 * 面板与决策记录共用同一个判据来源，避免「面板说被遮蔽、记录里没遮蔽」。
 */
export function computeUnreachableRows(policy: CompactionPolicy): Set<number> {
	const unreachable = new Set<number>();
	let seenUnconditional = false;
	policy.rows.forEach((row, i) => {
		if (seenUnconditional) unreachable.add(i);
		if (!row.when) seenUnconditional = true;
	});
	return unreachable;
}

/**
 * 联合评估（纯函数）：首命中行 → `use`；无命中 → `fallback`。
 *
 * 注意：`rows` 同时承担"叫进评估"的语义——没有行命中即视为"nothing to do"，
 * 因此默认 `fallback='wait'`（与旧语义"无触发条件满足则不压"一致）。
 */
export function decide(
	policy: CompactionPolicy,
	methods: Record<string, CompactionMethod>,
	input: DecideInput,
): Decision {
	// 候选集是 D1 的第一道闸：adapter 不可用 / 用户未启用都不进计划。
	const usable = (id: string) =>
		policy.candidates.includes(id) && input.available.includes(id) && methods[id] !== undefined;

	let hitIndex: number | undefined;
	for (let i = 0; i < policy.rows.length; i++) {
		const row = policy.rows[i];
		if (!conditionMatches(row.when, input)) continue;
		hitIndex = i;
		break;
	}

	const maskedRows = computeMaskedRows(policy, hitIndex);

	if (hitIndex !== undefined) {
		const row = policy.rows[hitIndex];
		const rowText = describeRow(row);
		if (row.use === USE_WAIT) {
			return {
				kind: 'wait',
				plan: [],
				rowIndex: hitIndex,
				rowText,
				reason: 'row:wait',
				maskedRows,
			};
		}
		if (!usable(row.use)) {
			return {
				kind: 'wait',
				plan: [],
				rowIndex: hitIndex,
				rowText,
				reason: `row:${row.use}:unavailable`,
				maskedRows,
			};
		}
		const rest = defaultOrder(policy, methods).filter((id) => id !== row.use && usable(id));
		return {
			kind: 'compact',
			plan: [row.use, ...rest],
			rowIndex: hitIndex,
			rowText,
			reason: `row:${row.use}`,
			maskedRows,
		};
	}

	// 无行命中 → fallback
	if (policy.fallback === USE_WAIT) {
		return { kind: 'wait', plan: [], reason: 'fallback:wait', maskedRows: [] };
	}
	if (policy.fallback === 'default-order') {
		const plan = defaultOrder(policy, methods).filter(usable);
		return plan.length > 0
			? { kind: 'compact', plan, reason: 'fallback:default-order', maskedRows: [] }
			: { kind: 'wait', plan: [], reason: 'fallback:no-eligible-method', maskedRows: [] };
	}
	if (usable(policy.fallback)) {
		return {
			kind: 'compact',
			plan: [policy.fallback],
			reason: `fallback:${policy.fallback}`,
			maskedRows: [],
		};
	}
	return { kind: 'wait', plan: [], reason: 'fallback:unavailable', maskedRows: [] };
}

/** 行的人类可读描述（面板/日志/决策记录共用） */
export function describeRow(row: ConditionRow): string {
	const parts: string[] = [];
	const w = row.when;
	if (w) {
		if (w.minPercent !== undefined) parts.push(`用量 ≥ ${w.minPercent}%`);
		if (w.maxPercent !== undefined) parts.push(`用量 ≤ ${w.maxPercent}%`);
		if (w.minTokens !== undefined) parts.push(`token ≥ ${w.minTokens}`);
		if (w.maxTokens !== undefined) parts.push(`token ≤ ${w.maxTokens}`);
		if (w.remainingBelow !== undefined) parts.push(`剩余 < ${w.remainingBelow}`);
		if (w.model !== undefined) parts.push(`模型 ~ ${w.model}`);
		if (w.complexity !== undefined) parts.push(`复杂度 ${w.complexity}`);
		if (w.eventAccelerated !== undefined)
			parts.push(w.eventAccelerated ? '事件加速中' : '无事件加速');
	}
	const when = parts.length > 0 ? parts.join(' + ') : '任意';
	return `${when} → ${methodLabel(row.use)}`;
}

// ── 派生视图（expand 期的桥；后续票删除）──────────────────────

/**
 * 把策略投影成旧的 `CompactionConfig`，让 compactor / 面板 / 状态栏在过渡期继续工作。
 *
 * `profiles[i].trigger` 由"第一条指向该方法的条件行"合成；无对应行时退化为
 * `context_percent 100`（等价于"永不自动触发"，但手动指定仍可用）。
 */
export function deriveLegacyView(config: PolicyConfig): CompactionConfig {
	const profiles: Record<string, CompactionProfile> = {};
	for (const [id, m] of Object.entries(config.methods)) {
		const row = config.policy.rows.find((r) => r.use === id);
		const when = row?.when ?? {};
		const trigger =
			when.minTokens !== undefined
				? { type: 'fixed' as const, threshold: when.minTokens }
				: when.remainingBelow !== undefined
					? { type: 'reserve' as const, threshold: when.remainingBelow }
					: { type: 'context_percent' as const, threshold: when.minPercent ?? 100 };
		profiles[id] = {
			id,
			name: m.label,
			model: m.executor.model ?? 'current',
			trigger,
			mechanism:
				m.executor.kind === 'external'
					? {
							type: 'adapter' as const,
							adapterId: m.executor.adapterId,
							adapterConfig: m.executor.adapterConfig,
						}
					: m.executor.kind === 'passthrough'
						? { type: 'pass_through' as const }
						: { type: 'summarize' as const },
			prompt: m.executor.prompt ?? '',
			autoContinue: m.aftermath.autoContinue ?? true,
			injectContinueText: m.aftermath.injectContinueText ?? false,
			autoContinueMessage: m.aftermath.message ?? '',
			matchModel: row?.when?.model,
		};
	}
	return {
		profiles,
		enabledProfileIds: config.policy.candidates,
		// 评估点固定（ADR-0110 D4）：该字段只为旧视图完整而保留
		triggerGranularity: 'agent_turn',
		routingRules: config.policy.rows
			.filter((r) => r.when?.model !== undefined || r.when?.complexity !== undefined)
			.map((r) => ({
				model: r.when?.model,
				complexity: r.when?.complexity,
				targetProfileId: r.use,
			})),
	};
}

// ── 存储：迁移 + 读写（ADR-0109 D11）────────────────────────────

let cached: PolicyConfig | null = null;

/** 仅供测试注入隔离路径；生产代码不要调用 */
let injectedPaths: { userFile: string; projectFile: string; decisionsDir: string } | null = null;

export function __setPolicyPathsForTest(
	paths: { userFile: string; projectFile: string; decisionsDir: string } | null,
): void {
	injectedPaths = paths;
	cached = null;
}

/**
 * 解析 homeDir：显式传入优先；否则跟随 pi 的 agent 目录（`PI_CODING_AGENT_DIR`）。
 *
 * 为什么必须跟随：e2e 的 pi-home-guard 只重定向 pi 内核目录，`os.homedir()` 仍指向真实 HOME。
 * 本扩展会**写盘**（迁移、决策记录），不跟随就会把测试数据写进用户的真实 extensions-data。
 */
function resolveHomeDir(opts?: { homeDir?: string }): string | undefined {
	if (opts?.homeDir) return opts.homeDir;
	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim();
	if (agentDir) return dirname(dirname(agentDir));
	return undefined;
}

/**
 * 仓库根（worktree 内也指向主仓库）：`--git-common-dir` 的父目录。
 *
 * 为什么必须锚仓库根：`.pi/` 通常被 gitignore，**每个 worktree 各有一份 `.pi/`**；
 * 锚在会话 cwd 会让"项目级策略"变成"当前目录策略"，主仓库里配的策略在成员 worktree 不可见，
 * 面板却宣称"本仓库所有 worktree 共享"（ADR-0112 D7 / pi-config README「项目级配置的解析锚点」）。
 * 非 git 目录返回 undefined → 回落到 cwd（保持原有行为，不抛错）。
 */
function repoRootFor(cwd?: string): string | undefined {
	try {
		const out = execFileSync(
			'git',
			['rev-parse', '--path-format=absolute', '--git-common-dir'],
			{ cwd: cwd ?? process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
		).trim();
		return out ? dirname(out) : undefined;
	} catch {
		// 非 git 目录 / 无 git 可执行文件：项目级层退化为 cwd 作用域，行为与旧版一致
		return undefined;
	}
}

function withHome(opts?: { cwd?: string; homeDir?: string }): { cwd?: string; homeDir?: string } {
	const homeDir = resolveHomeDir(opts);
	return homeDir ? { ...opts, homeDir } : { ...opts };
}

export function policyPaths(opts?: { cwd?: string; homeDir?: string }): {
	userFile: string;
	projectFile: string;
} {
	if (injectedPaths) {
		return { userFile: injectedPaths.userFile, projectFile: injectedPaths.projectFile };
	}
	// 项目级层锚仓库根（ADR-0112 D7）：显式 cwd 优先，否则 repoRoot → cwd。
	// `cwd:` 实参的值必须是**已推导好的锚点**，不能直接写 `ctx.cwd` ——
	// `scripts/check-config-compliance.ts` 的门禁（REPO_SCOPED_CONFIG_CONSUMERS）按调用点
	// 可见的 `cwd:` 实参判定，写成 `{ cwd: ctx.cwd }` 会被判成会话级锚点。
	const anchor = opts?.cwd ?? repoRootFor() ?? process.cwd();
	const paths = resolveConfigPaths(POLICY_PLUGIN_NAME, withHome({ ...opts, cwd: anchor }));
	return { userFile: paths.userFile, projectFile: paths.projectFile };
}

function looksLikePolicy(raw: unknown): raw is PolicyConfig {
	if (!raw || typeof raw !== 'object') return false;
	const r = raw as Record<string, unknown>;
	return typeof r.methods === 'object' && typeof r.policy === 'object';
}

/** 旧结构判定：含 `profiles` / `enabledProfileIds` 任一即视为 legacy 层 */
function looksLikeLegacy(raw: unknown): boolean {
	if (!raw || typeof raw !== 'object') return false;
	const r = raw as Record<string, unknown>;
	return 'profiles' in r || 'enabledProfileIds' in r;
}

/**
 * 「活跃层」= 读的时候真正生效的那一层，也是写回去的那一层。
 *
 * `loadPolicy` 按 `[projectFile, userFile]` 首命中**整份采用**，所以写路径必须与它同判据：
 * 否则项目级策略存在时，面板编辑写进用户级文件，重启后被项目级整体遮蔽——编辑静默消失
 * （`GLOSSARY.md`「活跃层 / 分层最小写入」）。
 */
export function activePolicyScope(
	opts: { cwd?: string; homeDir?: string } = {},
): 'user' | 'project' {
	const { projectFile } = policyPaths(opts);
	const projectRaw: unknown = readJsonFile(projectFile);
	if (looksLikePolicy(projectRaw) || looksLikeLegacy(projectRaw)) return 'project';
	return 'user';
}

/**
 * 迁移结果写回哪一层（ADR-0109 D11：写回**发现旧键的那一层**）。
 *
 * 一律写 userFile 会把项目级 legacy 配置迁移成**全局**策略（跨项目污染），
 * 而原项目文件仍是旧形状、此后永远被忽略。
 */
function legacyLayer(opts: { cwd?: string; homeDir?: string }): {
	file: string;
	scope: 'user' | 'project';
} {
	const { userFile, projectFile } = policyPaths(opts);
	if (injectedPaths) return { file: injectedPaths.userFile, scope: 'user' };
	const projectRaw: unknown = readJsonFile(projectFile);
	if (looksLikeLegacy(projectRaw)) return { file: projectFile, scope: 'project' };
	return { file: userFile, scope: 'user' };
}

/**
 * D5 约束检查：无条件行至多一行且必须位于末尾。
 *
 * 违反时不修改数据（避免静默丢弃用户配置），只大声告警——首命中语义下，
 * 中间的无条件行会把后面所有行变成永远走不到的"被遮蔽行"。
 */
function warnInvalidRows(policy: CompactionPolicy): void {
	policy.rows.forEach((row, i) => {
		if (row.when !== undefined || i === policy.rows.length - 1) return;
		log.warn(
			'policy row %d has no `when` but is not the last row — it masks every later row (ADR-0109 D5)',
			i + 1,
		);
	});
}

function backup(file: string): string | undefined {
	if (!existsSync(file)) return undefined;
	const target = `${file}.bak-${Date.now()}`;
	try {
		copyFileSync(file, target);
		return target;
	} catch (e) {
		log.warn('config backup failed:', e instanceof Error ? e.message : String(e));
		return undefined;
	}
}

/**
 * 读取策略配置（首次读取时执行一次性迁移）。
 *
 * @param legacyLoader 旧配置加载器（由 config.ts 注入，避免循环依赖）
 */
export function loadPolicy(
	legacyLoader: () => CompactionConfig,
	opts: { cwd?: string; homeDir?: string } = {},
): PolicyConfig {
	if (cached) return cached;
	const { userFile, projectFile } = policyPaths(opts);
	const layers = [projectFile, userFile]; // 高层优先
	for (const file of layers) {
		if (!existsSync(file)) continue;
		const raw: unknown = readJsonFile(file);
		if (looksLikePolicy(raw)) {
			const loaded = normalizePolicy(raw);
			// 手写的 `config.json` 也要过 D5 约束检查：这条路是 D5 最容易被违反的入口
			// （无条件行放进中间 → 后续行永久遮蔽），不在这里告警就等于永不告警。
			warnInvalidRows(loaded.policy);
			cached = loaded;
			return cached;
		}
	}
	// 没有新形状 → 用旧配置迁移一次；结果写回发现旧键的那一层（ADR-0109 D11）
	const legacy = legacyLoader();
	const migrated = normalizePolicy(migrateLegacyConfig(legacy));
	warnInvalidRows(migrated.policy);
	const target = legacyLayer(opts);
	const backupFile = backup(target.file);
	try {
		mkdirSync(dirname(target.file), { recursive: true });
		writeJsonAtomic(target.file, migrated);
		log.info(
			'policy migrated from legacy config → %s (backup: %s)',
			target.file,
			backupFile ?? 'none',
		);
	} catch (e) {
		log.error('policy migration write failed:', e instanceof Error ? e.message : String(e));
	}
	cached = migrated;
	return cached;
}

export function reloadPolicy(): void {
	cached = null;
}

/**
 * 保存策略，并刷新缓存。
 *
 * `scope` 省略时写回**活跃层**（读到哪一层就写回哪一层），而不是固定用户级——
 * 固定用户级会让项目级策略存在时的面板编辑在下次启动被整体遮蔽。
 */
export function savePolicy(config: PolicyConfig, scope?: 'user' | 'project'): boolean {
	const { userFile, projectFile } = policyPaths();
	const target = scope ?? activePolicyScope();
	const file = target === 'project' ? projectFile : userFile;
	try {
		warnInvalidRows(config.policy);
		mkdirSync(dirname(file), { recursive: true });
		writeJsonAtomic(file, config);
		cached = config;
		log.info('policy saved to %s', file);
		return true;
	} catch (e) {
		log.error('policy save failed:', e instanceof Error ? e.message : String(e));
		return false;
	}
}

/** 测试注入用 */
export function __setPolicyForTest(config: PolicyConfig | null): void {
	cached = config;
}

export function getCachedPolicy(): PolicyConfig | null {
	return cached;
}

/** 补齐缺省字段，容忍手写配置遗漏 */
export function normalizePolicy(raw: PolicyConfig): PolicyConfig {
	const base = createDefaultPolicyConfig();
	const methods: Record<string, CompactionMethod> = { ...base.methods, ...(raw.methods ?? {}) };
	const p = raw.policy ?? base.policy;
	return {
		v: POLICY_SCHEMA_VERSION,
		methods,
		policy: {
			id: p.id ?? 'policy',
			label: p.label ?? '策略',
			gates: { ...base.policy.gates, ...(p.gates ?? {}) },
			rows: Array.isArray(p.rows) ? p.rows : base.policy.rows,
			fallback: p.fallback ?? 'wait',
			// 显式空数组 = "不自动压缩"（与 ADR-0071 的空集语义一致）：
			// 只有**缺字段**时才回落默认候选集，不能把用户手写的 `[]` 静默改成"全部方法"。
			candidates: Array.isArray(p.candidates)
				? p.candidates.filter((id) => methods[id] !== undefined)
				: Object.keys(methods),
			advisor: { ...base.policy.advisor, ...(p.advisor ?? {}) },
		},
	};
}

/** 决策记录目录（`extensions-data/custom-compaction/decisions/`） */
export function decisionsDir(opts?: { cwd?: string; homeDir?: string }): string {
	if (injectedPaths) return injectedPaths.decisionsDir;
	// 走 policyPaths（已锚仓库根）取用户级目录，避免这里再出现一个「未锚定」的
	// resolveConfigPaths 调用点（门禁只看调用点可见的 cwd: 实参）。
	return join(dirname(policyPaths(opts).userFile), 'decisions');
}
