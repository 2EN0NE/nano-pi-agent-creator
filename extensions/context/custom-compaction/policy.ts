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

import { existsSync, copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
	promptSource?: 'pi';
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
	minCompressibleTokens?: number;
	projectedRemainingAtMost?: number;
}

/** 无条件行的 `use` 保留字：这次不压 */
export const USE_WAIT = 'wait';

export interface ConditionRow {
	/** 稳定规则身份；旧配置缺失时由 normalizePolicy 按语义指纹补全 */
	id?: string;
	/** 省略 = 无条件（只允许末行，且至多一行） */
	when?: Condition;
	/** 方法 id 或 USE_WAIT */
	use: string;
	alternatives?: string[];
}

type CanonicalRuleValue =
	string | number | boolean | null | CanonicalRuleValue[] | { [key: string]: CanonicalRuleValue };

function canonicalRuleValue(value: unknown): CanonicalRuleValue {
	if (Array.isArray(value)) return value.map(canonicalRuleValue);
	if (value && typeof value === 'object') {
		const out: { [key: string]: CanonicalRuleValue } = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)
			.filter(([, item]) => item !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
			out[k] = canonicalRuleValue(v);
		}
		return out;
	}
	if (value === undefined) return null;
	return value as string | number | boolean | null;
}

/** 规则语义指纹：条件、目标方法与替补构成，不含列表位置。 */
export function ruleSemanticFingerprint(row: ConditionRow): string {
	const payload = JSON.stringify(
		canonicalRuleValue({
			when: row.when ?? {},
			use: row.use,
			alternatives: row.alternatives ?? [],
		}),
	);
	return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/** 规则稳定身份：显式 id 优先；旧配置无 id 时用语义指纹生成。 */
export function ruleIdentity(row: ConditionRow): string {
	const explicit = typeof row.id === 'string' ? row.id.trim() : '';
	return explicit || `rule-${ruleSemanticFingerprint(row)}`;
}

/**
 * 给一组规则行补稳定 id（副本，不改入参）。同一数组内语义相同的重复行按出现顺序追加
 * `-2`/`-3` 后缀。
 *
 * 读路径（`normalizePolicy`）与「直接解析磁盘原文定位规则」（`rule-promotion.ts` 的
 * 预览/撤销）必须用同一个分配算法，否则文件里没有显式 id 的行在内存里拿到的后缀 id
 * 永远对不上原文推导出的 id。
 */
export function assignStableRuleIds(rows: readonly ConditionRow[]): ConditionRow[] {
	const used = new Set<string>();
	return rows.map((row) => {
		const base = ruleIdentity(row);
		let id = base;
		let n = 2;
		while (used.has(id)) {
			id = `${base}-${n++}`;
		}
		used.add(id);
		return row.id === id ? row : { ...row, id };
	});
}

export interface ModelRuleGroup {
	model?: string;
	rows: ConditionRow[];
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
	modelGroups?: ModelRuleGroup[];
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
	compressibleTokens?: Record<string, number>;
	projectedRemaining?: number;
}

export interface MatchedRuleRef {
	id: string;
	fingerprint: string;
	use: string;
	index: number;
	alternatives?: string[];
	group?: string;
}

export interface Decision {
	kind: 'compact' | 'wait';
	plan: string[];
	/** 命中的行索引（0 基）；无命中 = undefined */
	rowIndex?: number;
	rowText?: string;
	/** 实际命中的规则身份、语义指纹与当时使用的方法（fallback 无此字段） */
	matchedRule?: MatchedRuleRef;
	reason: string;
	group?: string;
	skipped?: Array<{ index: number; reason: string }>;
	/** 在给定状态下永远走不到的行索引（首命中的遮蔽效应） */
	maskedRows: number[];
}

function matchedRuleRef(row: ConditionRow, index: number, group?: string): MatchedRuleRef {
	return {
		id: ruleIdentity(row),
		fingerprint: ruleSemanticFingerprint(row),
		use: row.use,
		index,
		...(row.alternatives ? { alternatives: [...row.alternatives] } : {}),
		...(group ? { group } : {}),
	};
}

function modelMatches(pattern: string, spec: string): boolean {
	const p = pattern.toLowerCase();
	const t = spec.toLowerCase();
	return p === t || t.startsWith(p) || t.includes(p);
}

/** 条件维度（与 `Condition` 的字段一一对应；面板逐项展示用同一份清单） */
export const CONDITION_FIELDS = [
	'minPercent',
	'maxPercent',
	'minTokens',
	'maxTokens',
	'remainingBelow',
	'minCompressibleTokens',
	'projectedRemainingAtMost',
	'complexity',
	'model',
	'eventAccelerated',
] as const;

export type ConditionField = (typeof CONDITION_FIELDS)[number];

export type ConditionStatus = 'met' | 'unmet' | 'unknown';

/**
 * 单个条件维度的求值（**唯一实现**）：决定器与面板/详情共用，避免两处判据漂移。
 *
 * `undefined` = 该维度缺必需证据（未知），不是「不满足」——调用方自行决定如何呈现。
 * `methodId` 只在 `minCompressibleTokens`（方法相关量）时会用到。
 */
export function evaluateConditionField(
	field: ConditionField,
	value: unknown,
	input: DecideInput,
	methodId?: string,
): boolean | undefined {
	const { usage } = input;
	switch (field) {
		case 'minPercent':
			if (usage.percent === null) return undefined;
			return usage.percent >= Number(value);
		case 'maxPercent':
			if (usage.percent === null) return undefined;
			return usage.percent <= Number(value);
		case 'minTokens':
			return usage.tokens >= Number(value);
		case 'maxTokens':
			return usage.tokens <= Number(value);
		case 'remainingBelow': {
			if (usage.window === undefined || usage.window <= 0) return undefined;
			return usage.window - usage.tokens <= Number(value);
		}
		case 'minCompressibleTokens': {
			if (!methodId) return undefined;
			const known = input.compressibleTokens?.[methodId];
			if (known === undefined) return undefined;
			return known >= Number(value);
		}
		case 'projectedRemainingAtMost':
			if (input.projectedRemaining === undefined) return undefined;
			return input.projectedRemaining <= Number(value);
		case 'complexity':
			if (input.complexity === undefined) return undefined;
			return input.complexity === value;
		case 'model':
			if (!input.modelSpec) return undefined;
			return modelMatches(String(value), input.modelSpec);
		case 'eventAccelerated':
			if (input.eventAccelerated === undefined) return undefined;
			return input.eventAccelerated === value;
		default:
			return undefined;
	}
}

/** 条件维度 → 三态（面板详情用：未知与不满足必须可区分） */
export function conditionFieldStatus(
	field: ConditionField,
	value: unknown,
	input: DecideInput,
	methodId?: string,
): ConditionStatus {
	const verdict = evaluateConditionField(field, value, input, methodId);
	return verdict === undefined ? 'unknown' : verdict ? 'met' : 'unmet';
}

/**
 * 行内全部条件求值。**未知按不满足处理**（ADR-0133 D2「依赖该输入的条件不命中」）。
 */
export function rowConditionsPass(
	when: Condition | undefined,
	input: DecideInput,
	methodId?: string,
): { pass: boolean; unmet: ConditionField[]; unknown: ConditionField[] } {
	const unmet: ConditionField[] = [];
	const unknown: ConditionField[] = [];
	if (when) {
		for (const field of CONDITION_FIELDS) {
			const value = (when as Record<string, unknown>)[field];
			if (value === undefined) continue;
			const status = conditionFieldStatus(field, value, input, methodId);
			if (status === 'unmet') unmet.push(field);
			if (status === 'unknown') unknown.push(field);
		}
	}
	return { pass: unmet.length === 0 && unknown.length === 0, unmet, unknown };
}

let warnedGroupOnlyConditions = false;

/**
 * 分组策略专用维度：非分组路径既没有「目标方法」也没有增长预测输入，求不出值。
 *
 * `projectedRemainingAtMost` 与 `minCompressibleTokens` 同属这一类——只告一个会有盲区：
 * 另一条条件会变成永远不命中的死行且无任何留痕。
 */
const GROUP_ONLY_CONDITIONS = ['minCompressibleTokens', 'projectedRemainingAtMost'] as const;

/** 一次性告警：分组专用条件在非分组策略里无法求值。 */
function warnGroupOnlyConditionsIgnored(fields: readonly ConditionField[]): void {
	if (warnedGroupOnlyConditions) return;
	warnedGroupOnlyConditions = true;
	log.warn(
		'condition(s) %s ignored: they need a model-group policy (v=2 + policy.modelGroups). Migrate the policy or remove the condition.',
		fields.map((f) => `\`${f}\``).join(', '),
	);
}

/** 条件求值（AND 组合）。任一维度没有输入 → 该维度不参与（视为满足）。 */
export function conditionMatches(condition: Condition | undefined, input: DecideInput): boolean {
	if (!condition) return true;
	// 旧路径求不出这些维度；静默当成满足会让手写配置里的条件凭空失效，所以至少大声告一次（ADR-0133 D2）。
	const ignored = GROUP_ONLY_CONDITIONS.filter((field) => condition[field] !== undefined);
	if (ignored.length > 0) warnGroupOnlyConditionsIgnored(ignored);
	return rowConditionsPass(
		{ ...condition, minCompressibleTokens: undefined, projectedRemainingAtMost: undefined },
		input,
	).pass;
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
/**
 * 无条件行判据（**唯一实现**）：`when` 缺失，或清空条件后留下的空对象。
 *
 * `when: {}` 的条件求值恒真，行为上就是无条件行；若这里只判 `undefined`，
 * 遮蔽检测与 D5 告警都会漏报（后续行实际永远走不到却显示"没有被遮蔽"）。
 */
function isUnconditionalRow(row: ConditionRow): boolean {
	return row.when === undefined || Object.keys(row.when).length === 0;
}

export function computeUnreachableRows(policy: CompactionPolicy): Set<number> {
	const unreachable = new Set<number>();
	let seenUnconditional = false;
	policy.rows.forEach((row, i) => {
		if (seenUnconditional) unreachable.add(i);
		if (isUnconditionalRow(row)) seenUnconditional = true;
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
	if (policy.modelGroups) return decideModelGroup(policy, methods, input);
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
		const matchedRule = matchedRuleRef(row, hitIndex);
		if (row.use === USE_WAIT) {
			return {
				kind: 'wait',
				plan: [],
				rowIndex: hitIndex,
				rowText,
				matchedRule,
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
				matchedRule,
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
			matchedRule,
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

export function selectModelGroup(
	groups: ModelRuleGroup[],
	model?: string,
): ModelRuleGroup | undefined {
	return (
		(model ? groups.find((group) => group.model === model) : undefined) ??
		groups.find((group) => group.model === undefined)
	);
}

/**
 * 组内静态不可达行：位于「无条件行」之后的每一行永远走不到。
 *
 * 与 `computeUnreachableRows` 同一判据（ADR-0109 D5），只是作用在组内行而非全局表；
 * 分组路径的 `maskedRows` 必须由它给出，否则面板/记录会一致地显示「没有遮蔽」。
 */
function maskedGroupRows(rows: readonly ConditionRow[]): number[] {
	const masked: number[] = [];
	let seenUnconditional = false;
	for (const [i, row] of rows.entries()) {
		if (seenUnconditional) masked.push(i);
		if (isUnconditionalRow(row)) seenUnconditional = true;
	}
	return masked;
}

function decideModelGroup(
	policy: CompactionPolicy,
	methods: PolicyConfig['methods'],
	input: DecideInput,
): Decision {
	const selected = selectModelGroup(policy.modelGroups ?? [], input.modelSpec);
	const group = selected?.model ?? '*';
	const skipped: NonNullable<Decision['skipped']> = [];
	const rows = selected?.rows ?? [];
	// 启用集与执行前提是两个独立判据（ADR-0133 D5）：合并成一个布尔会把
	// 「方法库未启用」误报成「方法不可用」。
	const usable = (id: string) =>
		Object.hasOwn(methods, id) &&
		policy.candidates.includes(id) &&
		input.available.includes(id);
	const blocked = (id: string): string | undefined => {
		if (!Object.hasOwn(methods, id)) return 'method-missing';
		if (!policy.candidates.includes(id)) return 'method-not-enabled';
		return input.available.includes(id) ? undefined : 'method-unavailable';
	};
	const maskedRows = maskedGroupRows(rows);
	for (const [index, row] of rows.entries()) {
		const w = row.when;
		// 替补必须用**自身**的方法相关输入验证（ADR-0133 D5）。
		const historyMatches = (id: string) =>
			rowConditionsPass({ minCompressibleTokens: w?.minCompressibleTokens }, input, id).pass;
		// 方法缺失/未启用/执行体不可用必须在求值条件**之前**判定：这类行即便条件
		// 也不满足，真实原因仍是「引用失效」（改条件修不好），报成 `condition-unknown`
		// 会把用户指向错误的方向。
		const blockedReason = row.use === USE_WAIT ? undefined : blocked(row.use);
		let reason: string | undefined;
		if (w?.model !== undefined || w?.eventAccelerated !== undefined) {
			reason = 'legacy-condition';
		} else if (blockedReason) {
			reason = blockedReason;
		} else {
			const verdict = rowConditionsPass(w, input, row.use);
			if (!verdict.pass)
				reason = verdict.unmet.length > 0 ? 'condition-unmet' : 'condition-unknown';
		}
		if (reason) {
			skipped.push({ index, reason });
			continue;
		}
		const plan =
			row.use === USE_WAIT
				? []
				: [
						...new Set([
							row.use,
							...(row.alternatives ?? []).filter(
								(id) => id !== USE_WAIT && usable(id) && historyMatches(id),
							),
						]),
					];
		return {
			kind: plan.length ? 'compact' : 'wait',
			plan,
			group,
			skipped,
			rowIndex: index,
			rowText: describeRow(row),
			matchedRule: matchedRuleRef(row, index, group),
			reason: `row:${row.use}`,
			maskedRows,
		};
	}
	return { kind: 'wait', plan: [], group, skipped, reason: 'fallback:wait', maskedRows };
}

/**
 * 行身份判据：面板展示的行来自**生效层**，编辑落在**编辑目标层**同下标行。
 * 两层内容可以不同，按索引直接改会改到另一条语义不同的规则——
 * 同一行的判据是「人类可读描述相等」，两个面板共用这一个实现。
 */
export function sameRowIdentity(
	displayed: ConditionRow | undefined,
	live: ConditionRow | undefined,
): boolean {
	return (
		displayed !== undefined &&
		live !== undefined &&
		describeRow(displayed) === describeRow(live)
	);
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
		if (w.minCompressibleTokens !== undefined)
			parts.push(`可压历史 ≥ ${w.minCompressibleTokens}`);
		if (w.projectedRemainingAtMost !== undefined)
			parts.push(`预计下一轮剩余 ≤ ${w.projectedRemainingAtMost}`);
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
			...(m.executor.promptSource === 'pi' && !m.executor.prompt?.trim()
				? { nativePrompt: true }
				: {}),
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
/**
 * `policy.modelGroups` 存在但 `v` 不是 2：手写配置最容易漏版本号。
 *
 * 不能静默丢弃（那样专用组会变成全局阈值），也不能静默改写文件——告警后按 v2 解读，
 * 下一次保存会把 `v: 2` 补上。判据与 `warnInvalidRows` 同一风格：大声、可查。
 */
function warnSchemaVersion(raw: PolicyConfig): void {
	const grouped = Array.isArray(raw.policy?.modelGroups);
	if (grouped && raw.v !== 2) {
		log.warn(
			'policy.modelGroups present but v=%s (expected 2) — reading as v2 model-group policy; saving will write v: 2',
			String(raw.v),
		);
	}
	// 反向缺口：写了 v=2 却没写 modelGroups。v2 的语义由 modelGroups 定义，这里按 v1 读，
	// 但版本号会被下一次保存改写成 1——这条不能静默发生。
	if (!grouped && raw.v === 2) {
		log.warn(
			'v=2 but policy.modelGroups is absent — reading as v1 row policy; saving will write v: 1',
		);
	}
}

function warnInvalidRows(policy: CompactionPolicy): void {
	const check = (rows: readonly ConditionRow[], where: string): void => {
		rows.forEach((row, i) => {
			if (!isUnconditionalRow(row) || i === rows.length - 1) return;
			log.warn(
				'%s row %d has no `when` but is not the last row — it masks every later row (ADR-0109 D5)',
				where,
				i + 1,
			);
		});
	};
	check(policy.rows, 'policy');
	// 分组行受同一条 D5 约束：首命中语义下组内中间的无条件行同样遮蔽后续行，
	// 只是它不在 `policy.rows` 里——漏检就等于分组策略永远不告警。
	for (const group of policy.modelGroups ?? []) check(group.rows, `group ${group.model ?? '*'}`);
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
			warnSchemaVersion(raw);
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

/**
 * 外部适配器 ID：既当文件名（`adapters/<id>.ts`）又当 TS 标识符，只允许标识符形态。
 * 校验必须在**写入路径**一侧再做一次——配置可能是手写的或来自旧版本。
 */
export const ADAPTER_ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export type PolicyForWrite =
	| { ok: true; config: PolicyConfig; file: string; created: boolean }
	| { ok: false; error: string; file: string };

/**
 * 读取**可写目标层**的配置。
 *
 * 与 `loadPolicy` 的区别：目标层文件不存在时用 `fallback` 初始化（首次建该层）；
 * 文件存在但读不出来/不是策略形状时**报错**，绝不拿 `fallback` 顶上——
 * 否则随后的保存会把另一层的策略整份覆盖进这一层（跨层污染 + 原文件内容丢失）。
 */
export function loadPolicyForWrite(
	scope: 'user' | 'project',
	fallback: PolicyConfig,
): PolicyForWrite {
	const paths = policyPaths();
	const file = scope === 'project' ? paths.projectFile : paths.userFile;
	if (!existsSync(file)) return { ok: true, config: fallback, file, created: true };
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, 'utf8'));
	} catch (e) {
		return {
			ok: false,
			file,
			error: `配置无法解析：${e instanceof Error ? e.message : String(e)}`,
		};
	}
	if (looksLikeLegacy(raw))
		return { ok: false, file, error: '配置还是旧形状（profiles），请先走迁移' };
	if (!looksLikePolicy(raw))
		return { ok: false, file, error: '配置不是策略形状（缺 methods/policy）' };
	warnSchemaVersion(raw as PolicyConfig);
	return { ok: true, config: normalizePolicy(raw as PolicyConfig), file, created: false };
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
export function savePolicy(
	config: PolicyConfig,
	scope?: 'user' | 'project',
	options?: { backupBeforeWrite?: boolean },
): boolean {
	const { userFile, projectFile } = policyPaths();
	const target = scope ?? activePolicyScope();
	const file = target === 'project' ? projectFile : userFile;
	try {
		warnInvalidRows(config.policy);
		if (options?.backupBeforeWrite && existsSync(file) && !backup(file)) return false;
		mkdirSync(dirname(file), { recursive: true });
		writeJsonAtomic(file, config);
		cached = target === 'user' && activePolicyScope() === 'project' ? null : config;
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
	// 写了 `policy.modelGroups` 就是 v2 的意图：丢字段等于把用户的专用规则静默换成全局阈值
	// （ADR-0133 要消除的正是这种提前压缩）。缺 `v` 只在读取处大声告警，不在归一化里改写语义。
	const grouped = Array.isArray(p.modelGroups);
	const rows = assignStableRuleIds(Array.isArray(p.rows) ? p.rows : base.policy.rows);
	const modelGroups = Array.isArray(p.modelGroups)
		? p.modelGroups.map((group) => ({
				...group,
				rows: assignStableRuleIds(group.rows ?? []),
			}))
		: undefined;
	return {
		v: grouped ? 2 : POLICY_SCHEMA_VERSION,
		methods,
		policy: {
			...(modelGroups ? { modelGroups } : {}),
			id: p.id ?? 'policy',
			label: p.label ?? '策略',
			gates: { ...base.policy.gates, ...(p.gates ?? {}) },
			rows,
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
