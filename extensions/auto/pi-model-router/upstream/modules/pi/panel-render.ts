// [pi-model-router patch-36] 面板纯渲染层：给定 PanelState 与宽度产出文本行，不持有输入状态。
import {
	foregroundAnsi,
	mixColors,
	parseColor,
	truncateToWidth,
	visibleWidth,
	type TerminalColorMode,
} from "@earendil-works/pi-tui";
import {
	DIMENSION_LABELS,
	MODEL_PROFILE_DIMENSIONS,
	defaultPromptSignals,
	scoresForModel,
} from "../../model-profiles.ts";
import { weightedTotal } from "../../modules/strategies/weighted.ts";
import {
	BODY_ROWS,
	DASH,
	INDENT,
	LABEL_WIDTH,
	PANEL_ROWS,
	PANEL_TITLE,
	STRATEGY_ORDER,
	TAB_LABELS,
	VIEW_ORDER,
	anyModelConfigured,
	configSelected,
	classifierTargets,
	configTargets,
	configViewOf,
	DECISION_KIND_TEXT,
	OUTCOME_TEXT,
	localStamp,
	strategyText,
	tierSourceText,
	withUnknown,
	type PanelData,
	type PanelPicker,
	type PanelProfileEditor,
	type PanelState,
	type PanelTheme,
	type PanelViewName,
	type RouterPanelView,
} from "./panel-model.ts";
export function pad(text: string, width: number): string {
	const gap = width - visibleWidth(text);
	return gap > 0 ? text + " ".repeat(gap) : text;
}

export function topBorder(width: number, theme: PanelTheme, title: string): string {
	const head = `── ${title} `;
	const fill = Math.max(0, width - visibleWidth(head));
	return theme.fg("accent", theme.bold(head)) + theme.fg("borderMuted", "─".repeat(fill));
}

export function separator(width: number, theme: PanelTheme): string {
	const inner = Math.max(0, width - 2);
	return theme.fg("borderMuted", ` ${"─".repeat(inner)} `);
}

export function bottomBorder(width: number, theme: PanelTheme): string {
	return theme.fg("borderMuted", "─".repeat(Math.max(0, width)));
}

/** 顶部 tab 条：四个视图名常驻，当前页用 `[名]` 高亮，其余 dim。 */
export function tabsLine(view: PanelViewName, width: number, theme: PanelTheme): string {
	const parts = VIEW_ORDER.map((name) =>
		name === view
			? theme.fg("accent", theme.bold(`[${TAB_LABELS[name]}]`))
			: theme.fg("dim", ` ${TAB_LABELS[name]} `),
	);
	return truncateToWidth(INDENT + parts.join(" "), width);
}

export const TAKEOVER_TEXT: Record<RouterPanelView["takeover"], string> = {
	auto: "自动（虚拟模型逐请求派发）",
	physical: "原生（Pi 原生模型，仅挑一次）",
	pinned: "钉住（手动钉住，路由不介入）",
	preset: "预设（preset 声明 model，路由退避）",
	off: "关闭（路由关闭）",
};

/** tier 来源的展示名（`config` → 「配置」等）；未知来源原样显示。 */

export function configLines(state: PanelState): { rows: string[]; focus: number } {
	const view = configViewOf(state.data);
	const targets = configTargets(state.data);
	const selected = Math.max(0, Math.min(state.selected, Math.max(0, targets.length - 1)));
	const rows: string[] = [];
	let targetIndex = 0;
	let focus = 0;
	const pushSelectable = (text: string): void => {
		const isSelected = targetIndex === selected;
		if (isSelected) focus = rows.length;
		rows.push(`${isSelected ? "> " : "  "}${text}`);
		targetIndex += 1;
	};
	pushSelectable(`${pad("默认档位", 8)}  ${view.defaultTier || "—"}`);
	pushSelectable(`${pad("策略", 8)}  ${strategyText(view.strategy)}`);
	const signals = state.data.profiles?.promptSignals ?? defaultPromptSignals();
	rows.push(`  ${pad("信号", 8)}  ${signals.map((signal) => `${signal.label} ${signal.enabled ? "开" : "关"}`).join(" · ")}`);
	if (view.tiers.length === 0) {
		rows.push("  （还没有模型池：按 b 生成，或按 n 建档位）");
	}
	for (const tier of view.tiers) {
		const isDefault = tier.tier === view.defaultTier;
		pushSelectable(`[${isDefault ? "x" : " "}] ${tier.tier}  ${tier.models.length} 个模型`);
		for (const model of tier.models) {
			const rated = state.data.profiles ? scoresForModel(state.data.profiles, model).rated : true;
			pushSelectable(`  ${model}${rated ? "" : "  （未评分）"}`);
		}
	}
	return { rows, focus };
}

function editorLines(editor: PanelProfileEditor): { rows: string[]; focus: number } {
	if (editor.kind === "rating") {
		const rows = [`评分 ${editor.model}`];
		MODEL_PROFILE_DIMENSIONS.forEach((dim, index) => {
			const mark = index === editor.cursor ? "> " : "  ";
			rows.push(`${mark}${pad(DIMENSION_LABELS[dim], 18)} ${editor.scores[dim]}`);
		});
		const noteSelected = editor.cursor === MODEL_PROFILE_DIMENSIONS.length;
		rows.push(`${noteSelected ? "> " : "  "}${pad("备注", 18)} ${editor.note}${editor.noteMode ? "_" : ""}`);
		return { rows, focus: 1 + editor.cursor };
	}
	if (editor.kind === "weights") {
		const rows = [`档位权重 ${editor.tier}（0–5）`];
		MODEL_PROFILE_DIMENSIONS.forEach((dim, index) => {
			const mark = index === editor.cursor ? "> " : "  ";
			rows.push(`${mark}${pad(DIMENSION_LABELS[dim], 18)} ${editor.weights[dim]}`);
		});
		return { rows, focus: 1 + editor.cursor };
	}
	const rows = ["信号开关与 boost（仅内置规则）"];
	editor.signals.forEach((signal, index) => {
		const mark = index === editor.cursor ? "> " : "  ";
		const boost = MODEL_PROFILE_DIMENSIONS
			.filter((dim) => signal.boost[dim] > 0)
			.map((dim) => `${DIMENSION_LABELS[dim]}+${signal.boost[dim]}`)
			.join(" ");
		rows.push(`${mark}[${signal.enabled ? "x" : " "}] ${signal.label}  ${boost || "boost 0"}`);
	});
	return { rows, focus: 1 + editor.cursor };
}

function editorFooter(editor: PanelProfileEditor): string {
	if (editor.kind === "rating") {
		return editor.noteMode
			? "输入备注 · Enter 完成 · Esc 取消"
			: "1–5 打分 · ↑↓/Tab 移动 · t 备注 · Enter 保存 · Esc 取消";
	}
	if (editor.kind === "weights") return "0–5 调权重 · ↑↓/Tab 移动 · Enter 保存 · Esc 取消";
	return "Space 开关 · ←→ 调 boost · Enter 保存 · Esc 取消";
}

const PICKER_KEY_HINTS: Record<PanelPicker["kind"], string> = {
	model: "Space 勾选 · ↑↓ 移动 · Enter 确认 · Esc 取消",
	tier: "↑↓ 选择 · Enter 确认 · Esc 取消",
	strategy: "↑↓ 选择 · Enter 确认 · Esc 取消",
	"input-tier": "Enter 确认 · Esc 取消 · Backspace 删除",
	"classifier-backend": "↑↓ 选择 · Enter 确认 · Esc 取消",
	"classifier-model": "↑↓ 选择 · Enter 确认 · Esc 取消",
	"input-criteria": "Enter 保存 · Esc 取消 · Backspace 删除",
	"input-budget": "Enter 保存 · Esc 取消 · Backspace 删除",
};

const CLASSIFIER_BACKEND_OPTIONS = ["auto", "pi-native", "typesafe", "prompt"] as const;

let takeoverPalette: ReturnType<typeof parseColor>[] | undefined;
/** 仅「模型接管」应用流动彩色标签（ADR-0140 D4 例外 / ADR-0168 D10）；其余原因保持纯文字。 */
function flowModelTakeoverLabel(text: string, theme: PanelTheme): string {
	if (text !== "模型接管") return text;
	const mode: TerminalColorMode | undefined = theme.getColorMode?.() ?? theme.colorMode;
	if (!mode || process.env.NO_COLOR !== undefined) return text;
	const colors = (takeoverPalette ??= ["#4d9abf", "#83ccd2", "#f1be57", "#f09082"].map(parseColor));
	const elapsed = performance.now();
	return (
		Array.from(text, (char, index) => {
			const position = (((index / 3 - elapsed / 700) % 4) + 4) % 4;
			const band = Math.floor(position);
			return foregroundAnsi(mixColors(colors[band]!, colors[(band + 1) % 4]!, position - band, "srgb"), mode) + char;
		}).join("") + "\x1b[39m"
	);
}

/** 配置视图子模式的行（已选标记/主题由渲染层统一处理）。 */
export function pickerLines(state: PanelState): { rows: string[]; focus: number } {
	const picker = state.picker!;
	const rows: string[] = [];
	let focus = 0;
	if (picker.kind === "input-budget") {
		const label = picker.field === "daily" ? "自然日预算上限（美元）" : "单会话预算上限（美元）";
		rows.push(`编辑${label}：${picker.buffer}_`);
		rows.push("");
		rows.push("  （Enter 保存；留空 = 不设该项上限；Esc 取消）");
		return { rows, focus: 0 };
	}
	if (picker.kind === "input-criteria") {
		rows.push(`编辑 ${picker.tier} criteria：${picker.buffer}_`);
		rows.push("");
		rows.push("  （Enter 保存覆盖；Esc 取消）");
		return { rows, focus: 0 };
	}
	if (picker.kind === "classifier-backend") {
		const current = state.data.classifier?.backend;
		rows.push("  选择分类器后端");
		const cursor = Math.max(0, Math.min(picker.cursor, CLASSIFIER_BACKEND_OPTIONS.length - 1));
		CLASSIFIER_BACKEND_OPTIONS.forEach((option, index) => {
			const mark = index === cursor ? "> " : "  ";
			if (index === cursor) focus = rows.length;
			const label =
				option === "auto"
					? "自动检测（auto）"
					: option === "pi-native"
						? "Pi 原生分类器（pi-native）"
						: option === "typesafe"
							? "TypeSafe（typesafe）"
							: "本地提示模型（prompt）";
			const isCurrent = option === "auto" ? current?.auto : current && !current.auto && current.effective === option;
			rows.push(`${mark}${label}${isCurrent ? "  （当前）" : ""}`);
		});
		return { rows, focus };
	}
	if (picker.kind === "classifier-model") {
		const catalog = picker.backend === "pi-native" ? (state.data.classifierCatalog ?? []) : (state.data.catalog ?? []);
		const options = ["（不设/自动选择）", ...catalog];
		rows.push(`  选择 ${picker.backend} 判定模型`);
		const cursor = Math.max(0, Math.min(picker.cursor, options.length - 1));
		const start = Math.max(0, Math.min(cursor - 3, Math.max(0, options.length - 8)));
		options.slice(start, start + 8).forEach((option, offset) => {
			const index = start + offset;
			const mark = index === cursor ? "> " : "  ";
			if (index === cursor) focus = rows.length;
			rows.push(`${mark}${option}`);
		});
		return { rows, focus };
	}
	if (picker.kind === "input-tier") {
		rows.push(`新建档位名：${picker.buffer}_`);
		rows.push("");
		rows.push("  （字母/数字/_/-/中文；创建后在配置页按 a 添加模型）");
		return { rows, focus: 0 };
	}
	if (picker.kind === "model") {
		const existing = new Set(configViewOf(state.data).tiers.find((tier) => tier.tier === picker.tier)?.models ?? []);
		const catalog = state.data.catalog ?? [];
		rows.push(`  添加模型到 ${picker.tier}（已勾选 ${picker.selected.length}）`);
		if (catalog.length === 0) {
			rows.push("  （Pi 当前没有可用模型：先在 Pi 中配置/登录 provider，再按 r 刷新）");
			return { rows, focus: 0 };
		}
		const cursor = Math.max(0, Math.min(picker.cursor, catalog.length - 1));
		const start = Math.max(0, Math.min(cursor - 3, Math.max(0, catalog.length - 8)));
		const visible = catalog.slice(start, start + 8);
		visible.forEach((model, offset) => {
			const index = start + offset;
			const checked = picker.selected.includes(model);
			const mark = index === cursor ? "> " : "  ";
			if (index === cursor) focus = rows.length;
			const poolTag = existing.has(model) ? "  （已在池）" : "";
			rows.push(`${mark}[${checked ? "x" : " "}] ${model}${poolTag}`);
		});
		return { rows, focus };
	}
	if (picker.kind === "tier") {
		const view = configViewOf(state.data);
		rows.push("  选择默认档位");
		const cursor = Math.max(0, Math.min(picker.cursor, Math.max(0, view.tiers.length - 1)));
		view.tiers.forEach((tier, index) => {
			const mark = index === cursor ? "> " : "  ";
			if (index === cursor) focus = rows.length;
			rows.push(`${mark}${tier.tier}${tier.tier === view.defaultTier ? "  （当前）" : ""}`);
		});
		return { rows, focus };
	}
	const view = configViewOf(state.data);
	rows.push("  选择路由策略");
	const cursor = Math.max(0, Math.min(picker.cursor, STRATEGY_ORDER.length - 1));
	STRATEGY_ORDER.forEach((strategy, index) => {
		const mark = index === cursor ? "> " : "  ";
		if (index === cursor) focus = rows.length;
		rows.push(`${mark}${strategyText(strategy)}${strategy === view.strategy ? "  （当前）" : ""}`);
	});
	return { rows, focus };
}

/** 池视图的可视行：tier 标题行 + 模型行；选中索引只覆盖模型行，按模型居中开窗。 */
export function poolLines(state: PanelState): string[] {
	const tiers = state.data.pool;
	const flat: string[] = [];
	let modelIndex = 0;
	for (const tier of tiers) {
		flat.push(`[${tier.tier}] ${tier.rows.length === 0 ? "（空池）" : ""}`.trimEnd());
		for (const row of tier.rows) {
			const mark = modelIndex === state.selected ? "> " : "  ";
			const cool = row.cooldownMinutes === null ? DASH : `${row.cooldownMinutes}m`;
			const providerCool =
				row.providerCooldownMinutes != null ? `  provider冷却 ${row.providerCooldownMinutes}m` : "";
			const resultText = row.result ? `成功 ${row.result.success}/${row.result.attempts}` : "结果 尚未采集";
			flat.push(`${mark}${row.model}  冷却 ${cool} · 最近失败 ${row.recentFailures} · ${resultText}${providerCool}`);
			modelIndex += 1;
		}
	}
	if (flat.length === 0)
		return [
			"（池为空：没有配置任何档位模型）",
			"按 a 添加模型，或按 b 从 Pi 可用模型一键生成",
		];
	const allCooling =
		tiers.length > 0 &&
		tiers.every((tier) => tier.rows.length > 0 && tier.rows.every((row) => row.cooldownMinutes !== null));
	if (allCooling) flat.push("（全部模型冷却中，按 c 恢复选中行）");
	return flat;
}

function selectionBreakdownLines(selection: NonNullable<PanelState["data"]["decisions"][number]["selection"]>, selectedModel: string): string[] {
	const lines: string[] = [];
	const effective = Object.fromEntries(
		MODEL_PROFILE_DIMENSIONS.map((dim) => [dim, selection.weights[dim] + selection.boosts[dim]]),
	) as Record<(typeof MODEL_PROFILE_DIMENSIONS)[number], number>;
	for (const [model, scores] of Object.entries(selection.scores)) {
		const total = weightedTotal(scores, effective);
		const marker = model === selectedModel ? "→" : " ";
		lines.push(`     ${marker} ${model} 加权 ${total !== undefined ? total.toFixed(2) : "—"}`);
		if (model === selectedModel) {
			const breakdown = MODEL_PROFILE_DIMENSIONS.map(
				(dim) => `${DIMENSION_LABELS[dim]}${scores[dim]}×${effective[dim]}`,
			).join(" ");
			lines.push(`       贡献: ${breakdown}`);
		}
	}
	if (selection.contextWindowFallback) lines.push("     上下文窗口全部超出：回退未过滤池（context_window）");
	return lines;
}

/** 决策视图：一行一条记录；展开时把选中记录的候选全表就地铺开。 */
export function decisionLines(state: PanelState): string[] {
	if (state.data.decisions.length === 0) return ["（暂无决策记录）"];
	const lines: string[] = [];
	state.data.decisions.forEach((record, index) => {
		const selected = index === state.selected;
		const mark = selected ? "> " : "  ";
		const time = localStamp(record.ts);
		const kind = record.kind ?? "dispatch";
		if (kind === "dispatch") {
			const badge = record.outcome ? ` · ${OUTCOME_TEXT[record.outcome.status] ?? record.outcome.status}` : "";
			lines.push(`${mark}${time}  ${record.tier}（来源 ${tierSourceText(record.tierSource)}） → ${record.model}${badge}`);
		} else {
			const label = DECISION_KIND_TEXT[kind] ?? kind;
			lines.push(`${mark}${time}  ${label} · ${record.model}`);
		}
		if (selected && state.expanded) {
			if (record.skipped.length === 0 && record.selection === undefined) lines.push("     （无被剔除候选）");
			for (const skip of record.skipped) {
				lines.push(`     - ${skip.model} · ${skip.reason} · ${skip.evidence}`);
			}
			if (record.selection !== undefined) {
				lines.push(...selectionBreakdownLines(record.selection, record.model));
			}
		}
	});
	return lines;
}

function classifierLines(state: PanelState, theme: PanelTheme): { rows: string[]; focus: number } {
	const classifier = state.data.classifier;
	if (!classifier) return { rows: ["（分类器数据不可用）"], focus: 0 };
	const targets = classifierTargets(state.data);
	const selectedIndex = targets.length === 0 ? -1 : Math.max(0, Math.min(state.selected, targets.length - 1));
	const rows: string[] = [];
	let targetIndex = 0;
	let focus = 0;
	const pushSelectable = (text: string): void => {
		const isSelected = targetIndex === selectedIndex;
		if (isSelected) focus = rows.length;
		rows.push(`${isSelected ? "> " : "  "}${text}`);
		targetIndex += 1;
	};
	const usableHint = classifier.usable
		? (classifier.effectiveEnabled ? "" : " · 可用，Space 开启")
		: (classifier.usableLabel ? ` · ${classifier.usableLabel}` : "");
	pushSelectable(`${pad("开关", 8)}  [${classifier.effectiveEnabled ? "x" : " "}] ${classifier.stateLabel}${usableHint}`);
	pushSelectable(
		`${pad("后端", 8)}  ${classifier.backend.effective}${classifier.backend.auto ? `（auto：${classifier.backend.reason}）` : "（显式配置）"}`,
	);
	pushSelectable(`${pad("判定模型", 8)}  ${classifier.modelLabel}`);
	rows.push(`  ${pad("接管状态", 8)}  ${flowModelTakeoverLabel(classifier.takeoverLabel, theme)}（总控由 /ui-decision 管理）`);
	if (classifier.configErrors.length > 0) {
		rows.push(`  ${pad("错误", 8)}  ${classifier.configErrors[0]}`);
	}
	for (const tier of Object.keys(classifier.criteria)) {
		pushSelectable(`${pad("criteria", 8)}  [${tier}] ${classifier.criteria[tier]}`);
	}
	if (classifier.canRepairLegacy) {
		pushSelectable("旧状态冲突：按 Enter 清理 legacy classifierEnabled");
	}
	const pool = state.data.poolSelection;
	if (pool) pushSelectable(`${pad("池内选模", 8)}  [${pool.enabled ? "x" : " "}] ${pool.label}`);
	return { rows, focus };
}

/** 成本视图：执行/判定/合计分列；unknown 绝不写成 0。含日常预算护栏区（ADR-0193）。 */
export function costLines(state: PanelState): string[] {
	const { execution, classifier, total } = state.data.cost;
	const lines = [
		`执行（turn）    ${withUnknown(execution)}`,
		`判定（classifier）${withUnknown(classifier)}`,
		`合计            ${withUnknown(total)}`,
	];
	const unknownParts = [
		execution.unknown > 0 ? `执行 ${execution.unknown}` : null,
		classifier.unknown > 0 ? `判定 ${classifier.unknown}` : null,
	].filter((part): part is string => part !== null);
	if (unknownParts.length > 0) {
		lines.push("");
		lines.push(`unknown = provider 未上报金额的次数（${unknownParts.join(" / ")}）`);
		lines.push("合计因此不等于直接相加。");
	}
	if (execution.cost === null && classifier.cost === null && total.cost === null && unknownParts.length === 0) {
		lines.push("（本会话尚无成本记录）");
	}
	const budget = state.data.budget;
	if (budget) {
		const statusText = budget.enabled
			? budget.status === "degraded"
				? budget.reason === "ledger-unreadable"
					? "账本不可读·已降档"
					: "已达上限·已降档"
				: budget.status === "warn"
					? "接近上限"
					: "正常"
			: "已关闭";
		const limit = (value: number | undefined) => (value === undefined ? "未设" : `$${value.toFixed(2)}`);
		const mark = (index: number) => (state.selected === index ? "> " : "  ");
		lines.push("");
		lines.push(`预算            ${statusText}`);
		lines.push(`${mark(0)}当日 ${limit(budget.dailyUsdLimit)}：$${budget.dailyUsd.toFixed(2)}`);
		lines.push(`${mark(1)}会话 ${limit(budget.sessionUsdLimit)}：$${budget.sessionUsd.toFixed(2)}`);
		if (budget.unknownCount > 0) lines.push(`  未知费用 ${budget.unknownCount} 次`);
	}
	const ab = state.data.abSummary;
	if (ab && ab.length > 0) {
		lines.push("");
		lines.push("A/B 效果摘要");
		for (const line of ab) lines.push(`  ${line}`);
	}
	return lines;
}

const VIEW_DESCRIPTIONS: Record<PanelViewName, string> = {
	status: "说明  看当前谁在决定模型；o 开关路由，p 钉住/取消，改动影响后续请求",
	pool: "说明  熔断（冷却/最近失败）与结果（成功/尝试）；c 只恢复当前选中模型",
	decisions: "说明  最近路由决策；↑↓ 选行，Enter 或 ^⇧O 展开候选与加权明细",
	cost: "说明  本会话成本估算（执行/判定/合计）；unknown 表示 provider 未上报",
	config: "说明  模型池与评分/权重/信号；Space 把选中档位设为默认，Enter 进入编辑",
	classifier: "说明  分类器开关/后端/判定模型/criteria；Space 开关，Enter 进入编辑；总控见 /ui-decision",
};

function editorDescription(editor: PanelProfileEditor): string {
	if (editor.kind === "rating") return "说明  给模型 7 维打分（1–5）；数字键填分，t 写备注，Enter 保存";
	if (editor.kind === "weights") return "说明  给档位设 7 维权重（0–5）；全 0 不允许保存";
	return "说明  内置提示信号开关与加权 boost；Space 开关，←→ 调 boost";
}

const PICKER_DESCRIPTIONS: Record<PanelPicker["kind"], string> = {
	model: "说明  Space 勾选要加入档位的模型，Enter 提交；已在池的不可重复添加",
	tier: "说明  选择默认档位；当前默认已标出，Enter 确认",
	strategy: "说明  选择路由策略；weighted 按评分与权重选模型",
	"input-tier": "说明  输入新档位名，创建空档后按 a 添加模型",
	"classifier-backend": "说明  选择分类器后端；auto 按凭证可用性自动选择",
	"classifier-model": "说明  选择判定模型；第一项为自动选择",
	"input-criteria": "说明  编辑该档位给分类器的 criteria（中文判断标准）",
	"input-budget": "说明  编辑预算上限（美元）；留空表示不设该项上限",
};

function editorContext(editor: PanelProfileEditor): string {
	if (editor.kind === "rating") {
		if (editor.cursor === MODEL_PROFILE_DIMENSIONS.length || editor.noteMode) {
			return `选中：备注${editor.noteMode ? "（输入中）" : ""} · 当前 ${editor.note || "（空）"}`;
		}
		const dim = MODEL_PROFILE_DIMENSIONS[editor.cursor]!;
		return `选中：${DIMENSION_LABELS[dim]} = ${editor.scores[dim]}`;
	}
	if (editor.kind === "weights") {
		const dim = MODEL_PROFILE_DIMENSIONS[Math.max(0, Math.min(editor.cursor, MODEL_PROFILE_DIMENSIONS.length - 1))]!;
		return `选中：${editor.tier} 的 ${DIMENSION_LABELS[dim]} = ${editor.weights[dim]}`;
	}
	const signal = editor.signals[editor.cursor];
	if (!signal) return "当前没有信号项";
	const boosts = MODEL_PROFILE_DIMENSIONS.filter((dim) => signal.boost[dim] > 0)
		.map((dim) => `${DIMENSION_LABELS[dim]}+${signal.boost[dim]}`)
		.join(" ");
	return `选中：[${signal.enabled ? "x" : " "}] ${signal.label} · ${boosts || "无 boost"}`;
}

function pickerContext(state: PanelState): string {
	const picker = state.picker!;
	if (picker.kind === "input-budget") {
		return `当前输入：${picker.buffer || "（空）"} · ${picker.field === "daily" ? "自然日上限" : "单会话上限"}`;
	}
	if (picker.kind === "input-tier") return `当前输入：${picker.buffer || "（空）"}`;
	if (picker.kind === "input-criteria") return `当前 ${picker.tier} criteria：${picker.buffer.length} 字`;
	if (picker.kind === "model") {
		const catalog = state.data.catalog ?? [];
		const model = catalog[Math.max(0, Math.min(picker.cursor, Math.max(0, catalog.length - 1)))];
		return `选中：${model ?? "（无可用模型）"} · 已勾选 ${picker.selected.length} 个`;
	}
	if (picker.kind === "tier") {
		const view = configViewOf(state.data);
		const tier = view.tiers[Math.max(0, Math.min(picker.cursor, Math.max(0, view.tiers.length - 1)))];
		return `选中：${tier?.tier ?? "（无档位）"}${tier?.tier === view.defaultTier ? "（当前默认）" : ""}`;
	}
	if (picker.kind === "strategy") {
		const view = configViewOf(state.data);
		const strategy = STRATEGY_ORDER[Math.max(0, Math.min(picker.cursor, STRATEGY_ORDER.length - 1))]!;
		return `选中：${strategyText(strategy)}${strategy === view.strategy ? "（当前）" : ""}`;
	}
	if (picker.kind === "classifier-backend") {
		const options = ["auto", "pi-native", "typesafe", "prompt"] as const;
		return `选中：${options[Math.max(0, Math.min(picker.cursor, options.length - 1))]}`;
	}
	const catalog = picker.backend === "pi-native" ? (state.data.classifierCatalog ?? []) : (state.data.catalog ?? []);
	const model =
		picker.cursor === 0
			? "（不设/自动选择）"
			: (catalog[Math.max(0, Math.min(picker.cursor - 1, Math.max(0, catalog.length - 1)))] ?? "（无模型）");
	return `选中：${model} · ${picker.backend}`;
}

function configContext(state: PanelState): string {
	const target = configSelected(state);
	const view = configViewOf(state.data);
	if (target === undefined || target.kind === "default") {
		return `选中：默认档位 ${view.defaultTier || "—"} → Enter 选择`;
	}
	if (target.kind === "strategy") return `选中：策略 ${strategyText(view.strategy)} → Enter 选择`;
	if (target.kind === "tier") {
		const tier = view.tiers.find((item) => item.tier === target.tier);
		const mark = target.tier === view.defaultTier ? "当前默认" : "Space 设为默认";
		return `选中：${target.tier}（${tier?.models.length ?? 0} 个模型，${mark}）→ Enter 改权重`;
	}
	const rated = state.data.profiles ? scoresForModel(state.data.profiles, target.model).rated : true;
	return `选中：${target.model}（${target.tier}${rated ? "" : "，未评分"}）→ Enter 评分 · Space 设默认`;
}

function classifierContext(state: PanelState): string {
	const classifier = state.data.classifier;
	if (!classifier) return "分类器数据不可用";
	const targets = classifierTargets(state.data);
	const target = targets[Math.max(0, Math.min(state.selected, Math.max(0, targets.length - 1)))];
	if (!target) return "无可操作项";
	if (target.kind === "pool-toggle") return "选中：池内选模 → Space 独立切换";
	if (target.kind === "toggle") return `选中：开关 ${classifier.stateLabel} → Space 切换`;
	if (target.kind === "backend") return `选中：后端 ${classifier.backend.effective} → Enter 选择`;
	if (target.kind === "model") return `选中：判定模型 ${classifier.modelLabel} → Enter 选择`;
	if (target.kind === "repair") return "选中：旧状态冲突 → Enter 清理";
	return `选中：criteria [${target.tier}] → Enter 编辑`;
}

function selectedContextFor(state: PanelState): string {
	if (state.editor) return editorContext(state.editor);
	if (state.picker) return pickerContext(state);
	if (state.pendingConfirm) {
		if (state.pendingConfirm.kind === "generate") return "待确认：再按 b 确认覆盖现有模型池 · Esc 取消";
		const name = state.pendingConfirm.tier;
		const count = configViewOf(state.data).tiers.find((tier) => tier.tier === name)?.models.length ?? 0;
		return `待确认：再按 d 确认删除档位 ${name}（${count} 个模型） · Esc 取消`;
	}
	switch (state.view) {
		case "status": {
			if (!anyModelConfigured(state.data)) return "还没有模型池：按 b 生成，或按 a 加模型";
			const view = state.data.status;
			const takeover = view.takeover === "preset" && view.presetLabel
				? `${TAKEOVER_TEXT.preset} · ${view.presetLabel}`
				: TAKEOVER_TEXT[view.takeover];
			return `当前：${takeover} · 模型 ${view.model}`;
		}
		case "pool": {
			if (state.data.poolHealthIssue) return `可靠性数据不可用（${state.data.poolHealthIssue}）：成功/尝试与冷却不可信`;
			let index = 0;
			for (const tier of state.data.pool) {
				for (const row of tier.rows) {
					if (index === state.selected) {
						const cool = row.cooldownMinutes === null ? DASH : `${row.cooldownMinutes}m`;
						return `选中：${row.model}（${tier.tier}）冷却 ${cool} · 最近失败 ${row.recentFailures} → c 恢复冷却`;
					}
					index += 1;
				}
			}
			return anyModelConfigured(state.data) ? "无选中模型" : "池为空 → a 加模型，或 b 从 Pi 生成";
		}
		case "decisions": {
			const record = state.data.decisions[state.selected];
			if (!record) return "暂无决策记录";
			const time = localStamp(record.ts);
			return `选中：${time} ${record.tier}（${tierSourceText(record.tierSource)}）→ ${record.model} · ${state.expanded ? "折叠" : "展开"}`;
		}
		case "cost": {
			const budget = state.data.budget;
			if (!budget) return "只读汇总（无选中项）；数据来自本会话记录";
			const label = state.selected === 0 ? "当日上限" : "单会话上限";
			const limit = state.selected === 0 ? budget.dailyUsdLimit : budget.sessionUsdLimit;
			return `选中：${label} ${limit === undefined ? "未设" : `$${limit.toFixed(2)}`} · Space 开关护栏 · Enter 编辑`;
		}
		case "config":
			return configContext(state);
		case "classifier":
			return classifierContext(state);
	}
}

export function pageDescriptionFor(state: PanelState): string {
	if (state.editor) return editorDescription(state.editor);
	if (state.picker) return PICKER_DESCRIPTIONS[state.picker.kind];
	return VIEW_DESCRIPTIONS[state.view];
}

/** 页脚第三行（键位）：按键分列，Enter/Space 分工与项目 TUI 规范一致。 */
export function footerFor(state: PanelState): string {
	if (state.editor) return editorFooter(state.editor);
	if (state.picker) return PICKER_KEY_HINTS[state.picker.kind];
	if (state.pendingConfirm) {
		if (state.pendingConfirm.kind === "generate") return "再按 b 确认覆盖 · Esc 取消";
		return "再按 d 确认删除 · Esc 取消";
	}
	switch (state.view) {
		case "status":
			return "Tab/←→ 切页 · o 开关路由 · p 钉住/取消 · r 刷新 · q 关闭";
		case "pool":
			return anyModelConfigured(state.data)
				? "Tab/←→ 切页 · ↑↓ 选择 · c 恢复冷却 · r 刷新 · q 关闭"
				: "Tab/←→ 切页 · a 加模型 · b 从 Pi 生成 · r 刷新 · q 关闭";
		case "decisions":
			return "Tab/←→ 切页 · ↑↓ 选择 · Enter/^⇧O 展开 · r 刷新 · q 关闭";
		case "cost":
			return state.data.budget
				? "Tab/←→ 切页 · ↑↓ 选择 · d/s 改上限 · t 开关护栏 · r 刷新 · q 关闭"
				: "Tab/←→ 切页 · r 刷新 · q 关闭";
		case "classifier":
			return "Tab/←→ · ↑↓ · Space 开关 · Enter 操作 · g 重生成 · q 关";
		case "config": {
			const target = configSelected(state);
			if (target === undefined || target.kind === "default" || target.kind === "strategy") {
				return "Tab/←→·Enter 选·a 加·n 新档·b 生成·g 信号·q 关";
			}
			if (target.kind === "tier") {
				return "Space 设默认·Enter 权重·a 加·d 删档·w 权重·q 关";
			}
			return "Space 设默认·Enter 评分·a 加·d 删·w 权重·q 关";
		}
	}
}

/** 纯函数：给定面板状态与宽度渲染面板行。测试直接用它做快照断言。 */
export function renderPanel(state: PanelState, width: number, theme: PanelTheme): string[] {
	const row = (label: string, value: string, tone = "text"): string => {
		const head = INDENT + theme.fg("dim", pad(label, LABEL_WIDTH)) + "  ";
		const room = Math.max(0, width - visibleWidth(head));
		return truncateToWidth(head + theme.fg(tone, truncateToWidth(value, room)), width);
	};
	const styled = (lines: string[]): string[] =>
		lines.map((line) => truncateToWidth(INDENT + theme.fg(line.startsWith(">") ? "accent" : "text", line), width));

	let body: string[];
	let focus = state.selected;
	if (state.editor) {
		const edited = editorLines(state.editor);
		body = styled(edited.rows);
		focus = edited.focus;
	} else if (state.picker) {
		const picked = pickerLines(state);
		body = styled(picked.rows);
		focus = picked.focus;
	} else if (state.view === "status") {
		const view = state.data.status;
		body = [
			row(
				"接管",
				view.takeover === "preset" && view.presetLabel
					? `${TAKEOVER_TEXT.preset} · ${view.presetLabel}`
					: TAKEOVER_TEXT[view.takeover],
				view.takeover === "off" || view.takeover === "preset" ? "warning" : "accent",
			),
			row("模型", view.model),
			row("档位", `${view.tier}（默认档位）`),
			...(view.recent
				? [row("最近判定", `${view.recent.tier}（来源 ${tierSourceText(view.recent.tierSource)}）`)]
				: []),
			row("策略", strategyText(view.strategy)),
			row("分类", view.classifier),
			row("钉住", view.pinned ?? "无", view.pinned ? "warning" : "dim"),
			row("开关", view.enabled ? "开" : "关", view.enabled ? "success" : "warning"),
		];
		focus = 0;
	} else if (state.view === "pool") {
		body = styled(poolLines(state));
	} else if (state.view === "decisions") {
		body = styled(decisionLines(state));
		focus = state.selected;
	} else if (state.view === "config") {
		const config = configLines(state);
		body = styled(config.rows);
		focus = config.focus;
	} else if (state.view === "classifier") {
		const classifier = classifierLines(state, theme);
		body = styled(classifier.rows);
		focus = classifier.focus;
	} else {
		const cost = costLines(state);
		body = styled(cost);
		const selectedLine = cost.findIndex((line) => line.startsWith(">"));
		// 选中会话上限时锚定底部，保证预算尾部与 A/B 摘要可达；选中当日上限时跟随该行。
		focus = selectedLine < 0 ? 0 : state.selected === 1 ? cost.length - 1 : selectedLine;
	}

	// 视窗裁剪：正文恒为 BODY_ROWS 行，超出部分按聚焦行居中开窗。
	const overflow = body.length > BODY_ROWS;
	const start = overflow ? Math.max(0, Math.min(focus - Math.floor(BODY_ROWS / 2), body.length - BODY_ROWS)) : 0;
	const windowed = body.slice(start, start + BODY_ROWS);
	while (windowed.length < BODY_ROWS) windowed.push("");

	const description = truncateToWidth(INDENT + theme.fg("dim", pageDescriptionFor(state)), width);
	const contextTone = state.feedback
		? (state.feedback.ok ? "success" : "warning")
		: state.pendingConfirm
			? "warning"
			: state.view === "status" && !anyModelConfigured(state.data)
				? "warning"
				: "dim";
	const contextText = state.feedback ? state.feedback.message : selectedContextFor(state);
	const context = truncateToWidth(INDENT + theme.fg(contextTone, contextText), width);
	const keys = truncateToWidth(INDENT + theme.fg("dim", footerFor(state)), width);

	const lines: string[] = [
		topBorder(width, theme, PANEL_TITLE),
		tabsLine(state.view, width, theme),
		...windowed,
		separator(width, theme),
		description,
		context,
		keys,
		bottomBorder(width, theme),
	];
	while (lines.length < PANEL_ROWS) lines.push("");
	return lines.slice(0, Math.max(PANEL_ROWS, lines.length)).map((line) => truncateToWidth(line, width));
}

/** 兼容单视图调用（状态视图）。 */
export function renderRouterStatus(view: RouterPanelView, width: number, theme: PanelTheme): string[] {
	return renderPanel(
		{ view: "status", data: { status: view, pool: [], decisions: [], cost: emptyCost() }, selected: 0, expanded: false },
		width,
		theme,
	);
}

export function emptyCost(): PanelData["cost"] {
	return {
		execution: { cost: null, unknown: 0 },
		classifier: { cost: null, unknown: 0 },
		total: { cost: null, unknown: 0 },
	};
}

