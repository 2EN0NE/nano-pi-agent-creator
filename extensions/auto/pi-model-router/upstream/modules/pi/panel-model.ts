// [pi-model-router patch-36] 面板类型与纯数据映射（从 router-panel.ts 拆出，行为不变）。
// 公开面由 router-panel.ts 统一再导出，旧调用方无需改 import。
import type { TerminalColorMode } from "@earendil-works/pi-tui";
import { neutralModelScores, type DimensionScores, type ModelProfiles, type PromptSignal } from "../../model-profiles.ts";
import type { WeightedSelectionRecord } from "../../modules/strategies/weighted.ts";
export interface RouterPanelView {
	/** 路由开关（`/model-router off` 后为 false） */
	enabled: boolean;
	/** 接管方：auto（逐请求派发）/ physical（Pi 原生模型）/ pinned（手动钉住）/ preset（preset 声明了 model）/ off */
	takeover: "auto" | "physical" | "pinned" | "preset" | "off";
	/** preset 接管时的展示名 */
	presetLabel?: string | null;
	/** 当前生效模型键 `<provider>/<id>` */
	model: string;
	/** 当前配置的默认档位 */
	tier: string;
	/** 默认档位来源（固定为 config） */
	tierSource: string;
	/** 最近一条决策的档位与来源（只读参考，不覆盖当前默认档位） */
	recent?: { tier: string; tierSource: string };
	/** 候选挑选策略 */
	strategy: string;
	/** classifier 状态短句 */
	classifier: string;
	/** 钉住的模型；未钉住为 null */
	pinned: string | null;
}

/** 池里的一行：熔断区看「冷却 / 最近失败」，结果区看真实 `outcome` 派生的成功/尝试。 */
export interface PoolRow {
	model: string;
	/** 熔断：可靠性窗口内的最近失败次数 */
	recentFailures: number;
	/** 冷却剩余分钟；未冷却为 null（渲染成 `—`） */
	cooldownMinutes: number | null;
	/** provider 级冷却剩余分钟（票 16 遗留项）；未冷却或未启用 provider 冷却为 null */
	providerCooldownMinutes?: number | null;
	/** 结果：来自 `outcome` 记录的真实成功/尝试；尚未采集时缺省（ADR-0177 D4） */
	result?: { success: number; attempts: number };
}

export interface PoolTier {
	tier: string;
	rows: PoolRow[];
}

/** 存储是 UTC ISO（分片也按 UTC 日）；面板显示本机时区 `MM-DD HH:MM`（原先 slice(11,16) 显示 UTC 时刻）。 */
export function localStamp(ts: string): string {
	const date = new Date(ts);
	if (Number.isNaN(date.getTime())) return ts;
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 决策记录的 kind 展示名；旧记录没有 kind 字段时按 `dispatch` 对待。 */
export const DECISION_KIND_TEXT: Record<string, string> = {
	dispatch: "派发",
	"paused-by-preset": "预设接管",
	"not-opted-in": "未开启",
	"cooldown-reset": "恢复冷却",
	"pool-judgment": "池判定",
	"tier-judgment": "档位判定",
	pinned: "钉住",
	disabled: "已关闭",
};

/** outcome 展示名（ADR-0177 D3）。 */
export const OUTCOME_TEXT: Record<string, string> = {
	success: "成功",
	failure: "失败",
	cancelled: "取消",
};

/** 一条决策记录（来自 decisions/*.jsonl，不解析日志文案）。 */
export interface DecisionRecordView {
	ts: string;
	/** 记录种类（dispatch / paused-by-preset / cooldown-reset / pool-judgment / tier-judgment）；缺省视为 dispatch */
	kind?: string;
	tier: string;
	tierSource: string;
	model: string;
	skipped: { model: string; reason: string; evidence: string }[];
	selection?: WeightedSelectionRecord;
	/** 按 `decisionId` 合入的 outcome（ADR-0177 D3）；缺省 = 尚无结果记录 */
	outcome?: { status: string; durationMs?: number };
}

/** 分类器 tab 的数据（真实状态 + 可操作项）。 */
export interface PanelClassifierView {
	configuredEnabled: boolean;
	effectiveEnabled: boolean;
	enablementSource: string;
	stateLabel: string;
	ready: boolean;
	usable: boolean;
	usableLabel?: string;
	backend: { configured?: string; effective: string; auto: boolean; reason: string };
	modelBackend: "prompt" | "pi-native" | "typesafe" | "none";
	promptModel: string;
	piNativeModel: string;
	modelLabel: string;
	criteria: Record<string, string>;
	configErrors: string[];
	legacyConflict?: { saved: boolean; configured: boolean };
	runtimeStateIssue?: string;
	takeover: "model" | "none";
	takeoverLabel: string;
	takeoverReason: string;
	canRepairLegacy: boolean;
}

export interface CostBucket {
	/** 金额；null = provider 未上报（渲染成 unknown，绝不显示成 0） */
	cost: number | null;
	/** unknownCost 计数 */
	unknown: number;
}

/** 配置视图数据：default/strategy + 按配置顺序的档位模型池。 */
export interface PanelConfigView {
	defaultTier: string;
	strategy: string;
	tiers: Array<{ tier: string; models: string[] }>;
}

/** 配置视图的一次显式修改（写用户级 config.json，校验失败自动恢复）。 */
export type PanelConfigMutation =
	| { kind: "add-models"; tier: string; models: string[] }
	| { kind: "create-tier"; tier: string }
	| { kind: "remove-model"; tier: string; model: string }
	| { kind: "remove-tier"; tier: string }
	| { kind: "set-default"; tier: string }
	| { kind: "set-strategy"; strategy: string }
	| { kind: "generate-from-catalog" }
	| { kind: "save-model-profile"; model: string; scores: DimensionScores; note?: string }
	| { kind: "save-tier-weights"; tier: string; weights: DimensionScores }
	| { kind: "save-prompt-signals"; signals: PromptSignal[] }
	| { kind: "set-classifier-enabled"; enabled: boolean }
	| { kind: "set-pool-selection-enabled"; enabled: boolean }
	| { kind: "set-classifier-backend"; backend: "auto" | "pi-native" | "typesafe" | "prompt" }
	| { kind: "set-classifier-model"; backend: "prompt" | "pi-native"; model: string | null }
	| { kind: "set-classifier-criteria"; tier: string; text: string }
	| { kind: "regenerate-classifier-criteria" }
	| { kind: "repair-legacy-classifier-state" }
	| {
			kind: "set-budget";
			enabled: boolean;
			dailyUsdLimit?: number | null;
			sessionUsdLimit?: number | null;
	  };

export interface PanelActionResult {
	ok: boolean;
	message?: string;
}

export interface PanelData {
	status: RouterPanelView;
	pool: PoolTier[];
	/** 池健康的数据源不可用时的原因（可靠性快照读不出）；缺省 = 正常 */
	poolHealthIssue?: string;
	decisions: DecisionRecordView[];
	cost: { execution: CostBucket; classifier: CostBucket; total: CostBucket };
	/** 配置视图数据（缺省时从 pool/status 只读推导，兼容旧调用）。 */
	config?: PanelConfigView;
	/** Pi 当前可用模型键（添加模型选择器用）。 */
	catalog?: string[];
	/** 用户级 model-profiles.json（缺省时不展示评分向导/未评分标记，兼容旧调用）。 */
	profiles?: ModelProfiles;
	/** 评分档案读取发现的问题（仅提示，不阻塞面板）。 */
	profilesIssues?: string[];
	/** 分类器 tab 数据（缺省时分类器页显示不可用）。 */
	classifier?: PanelClassifierView;
	poolSelection?: { enabled: boolean; label: string };
	/** 可用于 pi-native 判定模型选择的分类器模型键。 */
	classifierCatalog?: string[];
	/** Pi registry 元数据（评分向导的离线预填参考：cost 为 input+output 合计） */
	catalogMeta?: Record<string, { cost?: number; contextWindow?: number }>;
	/** 日常预算护栏快照（ADR-0193）：缺省时不展示预算区（兼容旧调用） */
	budget?: PanelBudgetView;
	/** A/B 效果摘要行（ADR-0194）：由 pi-lab 公共 API 拉取，缺失时降级提示 */
	abSummary?: readonly string[];
}

export interface PanelBudgetView {
	readonly enabled: boolean;
	readonly status: "ok" | "warn" | "degraded";
	readonly dailyUsd: number;
	readonly sessionUsd: number;
	readonly unknownCount: number;
	readonly dailyUsdLimit?: number;
	readonly sessionUsdLimit?: number;
	readonly reason?: string;
}

export type PanelViewName = "status" | "pool" | "decisions" | "cost" | "config" | "classifier";
export const VIEW_ORDER: readonly PanelViewName[] = ["status", "pool", "decisions", "cost", "config", "classifier"];
export const PANEL_TITLE = "模型路由器";
export const TAB_LABELS: Record<PanelViewName, string> = {
	status: "状态",
	pool: "池健康",
	decisions: "决策记录",
	cost: "成本",
	config: "配置",
	classifier: "分类器",
};

export type PanelPicker =
	| { kind: "model"; tier: string; cursor: number; selected: string[] }
	| { kind: "tier"; cursor: number }
	| { kind: "strategy"; cursor: number }
	| { kind: "input-tier"; buffer: string; afterCreate: "pick-models" | null }
	| { kind: "classifier-backend"; cursor: number }
	| { kind: "classifier-model"; backend: "prompt" | "pi-native"; cursor: number }
	| { kind: "input-criteria"; tier: string; buffer: string }
	| { kind: "input-budget"; buffer: string; field: "daily" | "session" };

export type PanelConfirm = { kind: "generate" } | { kind: "delete-tier"; tier: string };

export type PanelProfileEditor =
	| {
			kind: "rating";
			model: string;
			scores: DimensionScores;
			note: string;
			cursor: number;
			noteMode: boolean;
			queue: string[];
	  }
	| { kind: "weights"; tier: string; weights: DimensionScores; cursor: number }
	| { kind: "signals"; signals: PromptSignal[]; cursor: number };

export interface PanelState {
	view: PanelViewName;
	data: PanelData;
	/** 当前视图内的选中行（池/决策/配置视图有效） */
	selected: number;
	/** 决策视图的候选全表是否展开（Ctrl+Shift+O） */
	expanded: boolean;
	/** 配置视图子模式：模型多选 / 默认档位选择 / 策略选择 / 新建档位输入 */
	picker?: PanelPicker | null;
	/** 危险操作二次确认（b 覆盖模型池 / d 删除非空档位） */
	pendingConfirm?: PanelConfirm | null;
	/** 最近一次操作反馈（显示在 footer，下一次按键清除） */
	feedback?: { ok: boolean; message: string } | null;
	/** 评分/权重/信号编辑子模式（配置视图） */
	editor?: PanelProfileEditor | null;
}

export interface PanelTheme {
	fg(tone: string, text: string): string;
	bold(text: string): string;
	getColorMode?: () => TerminalColorMode | undefined;
	colorMode?: TerminalColorMode;
}

/** 固定行数：顶边框 + tab 条 + 8 行正文 + 分隔线 + 三行自解释页脚 + 底边框。 */
export const PANEL_ROWS = 15;
export const BODY_ROWS = 8;
export const LABEL_WIDTH = 4; // 中文标签两字 = 可见宽度 4
export const INDENT = "   ";
export const DASH = "—";


export const TIER_SOURCE_TEXT: Record<string, string> = {
	config: "配置",
	classifier: "分类器",
	regex: "正则",
	fallback: "回退",
	cache: "缓存",
	unclassified: "未分类",
	preset: "预设",
	"opt-in:none": "未开启",
	"paused-by-preset": "预设接管",
};

export function tierSourceText(source: string): string {
	if (source.startsWith("preset:")) return `预设 ${source.slice("preset:".length)}`;
	return TIER_SOURCE_TEXT[source] ?? source;
}

/** 挑选策略的展示名（中文优先，括号保留配置里的英文标识）。 */
export const STRATEGY_TEXT: Record<string, string> = {
	first: "顺序",
	cheapest: "最便宜",
	cheapest_input: "输入最便宜",
	cheapest_output: "输出最便宜",
	largest_context: "上下文最大",
	random: "随机",
	best_value: "性价比",
	fastest: "最快",
	weighted: "加权评分",
};

export function strategyText(strategy: string): string {
	const label = STRATEGY_TEXT[strategy];
	return label ? `${label}（${strategy}）` : strategy;
}

export function money(bucket: CostBucket): string {
	// 金额为 null = provider 未上报（或本会话无记录）；绝写成 $0.00。
	if (bucket.cost === null) return "unknown";
	return `$${bucket.cost.toFixed(4)}`;
}

export function withUnknown(bucket: CostBucket): string {
	return bucket.unknown > 0 ? `${money(bucket)}（unknown ${bucket.unknown} 次）` : money(bucket);
}

export const STRATEGY_ORDER = [
	"first",
	"cheapest",
	"cheapest_input",
	"cheapest_output",
	"largest_context",
	"random",
	"best_value",
	"fastest",
	"weighted",
] as const;

/** 配置视图数据：优先用 data.config；旧调用未提供时从 pool/status 只读推导。 */
export function configViewOf(data: PanelData): PanelConfigView {
	if (data.config) return data.config;
	return {
		defaultTier: data.status.tier,
		strategy: data.status.strategy,
		tiers: data.pool.map((tier) => ({ tier: tier.tier, models: tier.rows.map((row) => row.model) })),
	};
}

export type ConfigTarget =
	| { kind: "default" }
	| { kind: "strategy" }
	| { kind: "tier"; tier: string }
	| { kind: "model"; tier: string; model: string };

/** 配置视图的可选行（0=默认档位, 1=策略, 之后按档位/模型顺序）。 */
export function configTargets(data: PanelData): ConfigTarget[] {
	const view = configViewOf(data);
	const targets: ConfigTarget[] = [{ kind: "default" }, { kind: "strategy" }];
	for (const tier of view.tiers) {
		targets.push({ kind: "tier", tier: tier.tier });
		for (const model of tier.models) targets.push({ kind: "model", tier: tier.tier, model });
	}
	return targets;
}

export function targetTier(target: ConfigTarget | undefined): string | null {
	if (target?.kind === "tier" || target?.kind === "model") return target.tier;
	return null;
}

export function configSelected(state: PanelState): ConfigTarget | undefined {
	const targets = configTargets(state.data);
	const index = Math.max(0, Math.min(state.selected, targets.length - 1));
	return targets[index];
}

export function anyModelConfigured(data: PanelData): boolean {
	return configViewOf(data).tiers.some((tier) => tier.models.length > 0);
}

/** 评分向导的离线预填：cost 越便宜分越高、contextWindow 越大分越高（按可用目录分位，1–5）。 */
export function prefillRatingScores(data: PanelData, model: string): DimensionScores {
	const scores = neutralModelScores();
	const meta = data.catalogMeta?.[model];
	if (!meta) return scores;
	const all = Object.values(data.catalogMeta ?? {});
	const costs = [...new Set(all.map((item) => item.cost).filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0))].sort((a, b) => a - b);
	const windows = [...new Set(all.map((item) => item.contextWindow).filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0))].sort((a, b) => a - b);
	if (meta.cost !== undefined && costs.length > 1) {
		const rank = costs.indexOf(meta.cost);
		if (rank >= 0) scores.cost = 1 + Math.round((4 * (costs.length - 1 - rank)) / (costs.length - 1));
	}
	if (meta.contextWindow !== undefined && windows.length > 1) {
		const rank = windows.indexOf(meta.contextWindow);
		if (rank >= 0) scores.contextWindow = 1 + Math.round((4 * rank) / (windows.length - 1));
	}
	return scores;
}

export type ClassifierTarget =
	| { kind: "toggle" }
	| { kind: "pool-toggle" }
	| { kind: "backend" }
	| { kind: "model" }
	| { kind: "criteria"; tier: string }
	| { kind: "repair" };

/** 分类器页的可选行（接管状态只读，不进入 target）。 */
export function classifierTargets(data: PanelData): ClassifierTarget[] {
	const classifier = data.classifier;
	if (!classifier) return [];
	const targets: ClassifierTarget[] = [{ kind: "toggle" }, { kind: "backend" }, { kind: "model" }];
	for (const tier of Object.keys(classifier.criteria)) targets.push({ kind: "criteria", tier });
	if (classifier.canRepairLegacy) targets.push({ kind: "repair" });
	if (data.poolSelection) targets.push({ kind: "pool-toggle" });
	return targets;
}

export function classifierSelected(state: PanelState): ClassifierTarget | undefined {
	const targets = classifierTargets(state.data);
	if (targets.length === 0) return undefined;
	const index = Math.max(0, Math.min(state.selected, targets.length - 1));
	return targets[index];
}

/** 配置列表行（已带选中标记）；focus 是选中行在 rows 里的下标，供开窗定位。 */
