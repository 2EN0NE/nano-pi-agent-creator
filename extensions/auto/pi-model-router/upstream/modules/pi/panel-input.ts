// [pi-model-router patch-36] 面板输入状态机：按键路由到选择器/确认/配置 CRUD/状态动作，
// 通过 PanelActions 与宿主交互；渲染与数据形状分别由 panel-render.ts / panel-model.ts 负责。
import { matchesKey } from "@earendil-works/pi-tui";
import {
	STRATEGY_ORDER,
	VIEW_ORDER,
	anyModelConfigured,
	classifierSelected,
	classifierTargets,
	configSelected,
	configTargets,
	configViewOf,
	prefillRatingScores,
	targetTier,
	type PanelActionResult,
	type PanelConfigMutation,
	type PanelData,
	type PanelState,
	type PanelTheme,
	type PanelViewName,
} from "./panel-model.ts";
import { renderPanel } from "./panel-render.ts";
import { logAt, logInfo } from "../../logging.ts";
import {
	MODEL_PROFILE_DIMENSIONS,
	defaultPromptSignals,
	emptyProfiles,
	neutralModelScores,
	scoresForModel,
	weightsForTier,
	type DimensionScores,
} from "../../model-profiles.ts";
/** 项目 TUI 规范：Space 判定必须用原始空格（pi-tui 的 space 键名兼容性不稳定）。 */
function isSpace(data: string): boolean {
	return data === " ";
}

/** 文本输入态：`?` 是输入字符，帮助层必须让位（ADR-0144 D3）。 */
function isTextInputMode(state: PanelState): boolean {
	return (
		(state.editor?.kind === "rating" && state.editor.noteMode) ||
		state.picker?.kind === "input-tier" ||
		state.picker?.kind === "input-criteria" ||
		state.picker?.kind === "input-budget"
	);
}

function panelKeyKind(data: string): string {
	if (isSpace(data)) return "space";
	if (matchesKey(data, "tab")) return "tab";
	if (matchesKey(data, "enter") || matchesKey(data, "return")) return "enter";
	if (matchesKey(data, "escape")) return "escape";
	if (data.startsWith("\x1b[")) return "sequence";
	if (data.length === 1 && data >= " " && data <= "~") return `char:${data}`;
	return "key";
}

export interface PanelActions {
	/** 恢复选中池行的冷却（并留下记录）。返回 Promise 时面板会等它落盘后再重载数据。 */
	recover?: (model: string) => Promise<void> | void;
	/** 状态视图按 `o`：切换路由开关（开/关）。返回 Promise 时等它落盘后再重载。 */
	setEnabled?: (enabled: boolean) => Promise<void> | void;
	/** 状态视图按 `p`：钉住/取消钉住当前模型。返回 Promise 时等它落盘后再重载。 */
	setPinned?: (pinned: boolean) => Promise<void> | void;
	/** 配置视图 CRUD：模型/档位增删、默认档位/策略切换、从 Pi 可用模型生成池。 */
	mutateConfig?: (mutation: PanelConfigMutation) => Promise<PanelActionResult | void> | PanelActionResult | void;
}

/** 打开面板（主视图，不用浮窗；ADR-0139 D3）。`load` 每次切换/刷新重新取数。 */
export function openRouterPanel(
	ctx: {
		mode: string;
		ui: {
			custom: (factory: (
				tui: { requestRender(): void },
				theme: PanelTheme,
				keybindings: unknown,
				done: (value: undefined) => void,
			) => {
				render(width: number): string[];
				invalidate(): void;
				handleInput(data: string): void;
			}) => Promise<unknown>;
		};
	},
	load: () => PanelData,
	actions: PanelActions = {},
): Promise<void> {
	if (ctx.mode !== "tui") return Promise.resolve();

	// dialog-source: human /model-router 无参面板由人工键入触发（ADR-0161 B 类）
	return ctx.ui.custom((tui, theme, _keybindings, done) => {
		let state: PanelState = { view: "status", data: load(), selected: 0, expanded: false };
		// §3.7：每个 tab 各自记住选中位置，切走再切回不回到第一行。
		const selections: Record<PanelViewName, number> = {
			status: 0,
			pool: 0,
			decisions: 0,
			cost: 0,
			config: 0,
			classifier: 0,
		};
		logInfo(
			`[panel] open status tiers=${Object.keys(state.data.config?.tiers ?? []).length} decisions=${state.data.decisions.length}`,
		);
		const clampSelection = (): void => {
			const size =
				state.view === "pool"
					? state.data.pool.reduce((sum, tier) => sum + tier.rows.length, 0)
					: state.view === "config"
						? configTargets(state.data).length
						: state.view === "classifier"
							? classifierTargets(state.data).length
							: state.view === "decisions"
								? state.data.decisions.length
								: state.view === "cost"
									? state.data.budget
										? 2
										: 1
									: 1;
			state.selected = Math.max(0, Math.min(state.selected, Math.max(0, size - 1)));
			selections[state.view] = state.selected;
		};
		const selectedModel = (): string | null => {
			let cursor = 0;
			for (const tier of state.data.pool) {
				for (const row of tier.rows) {
					if (cursor === state.selected) return row.model;
					cursor += 1;
				}
			}
			return null;
		};

		const reload = (): void => {
			state = { ...state, data: load() };
			clampSelection();
			tui.requestRender();
		};
		/** 执行一次状态动作：同步完成立即重载；异步等落盘再重载（失败保持现视图）。 */
		const runAction = (label: string, action: (() => Promise<void> | void) | undefined): void => {
			if (!action) return;
			logInfo(`[panel] action ${label}`);
			try {
				const result = action();
				if (result && typeof (result as PromiseLike<void>).then === "function") {
					void Promise.resolve(result).then(reload, (error) => {
						// 面板边界：动作失败时不重载、保持当前视图（失败由动作实现自己记录）。
						logAt("warn", [`[panel] action ${label} failed: ${error instanceof Error ? error.message : String(error)}`]);
					});
					return;
				}
				reload();
			} catch (error) {
				// 同异步失败分支：面板按键不得把 TUI 打崩。
				logAt("warn", [`[panel] action ${label} failed: ${error instanceof Error ? error.message : String(error)}`]);
			}
		};

		/** 执行一次配置变更：成功重载并清掉子模式；失败显示原因（下一次按键清除）。 */
		const runMutation = (
			mutation: PanelConfigMutation,
			options: { successMessage?: string; after?: (ok: boolean) => void } = {},
		): void => {
			const mutate = actions.mutateConfig;
			logInfo(`[panel] mutation start ${mutation.kind}`);
			const finish = (result: PanelActionResult | void): void => {
				const failed = result !== undefined && result !== null && result.ok === false;
				if (failed) {
					logInfo(`[panel] mutation ${mutation.kind} rejected: ${result.message ?? "保存失败"}`);
					state = {
						...state,
						picker: null,
						pendingConfirm: null,
						editor: null,
						feedback: { ok: false, message: result.message ?? "保存失败" },
					};
					options.after?.(false);
					tui.requestRender();
					return;
				}
				const message = result?.message ?? options.successMessage ?? "已保存";
				logInfo(`[panel] mutation ${mutation.kind} ok: ${message}`);
				state = {
					...state,
					picker: null,
					pendingConfirm: null,
					editor: null,
					feedback: {
						ok: true,
						message,
					},
				};
				reload();
				options.after?.(true);
				tui.requestRender();
			};
			if (!mutate) {
				finish({ ok: false, message: "配置写入未接线" });
				return;
			}
			try {
				const result = mutate(mutation);
				if (result && typeof (result as PromiseLike<PanelActionResult>).then === "function") {
					void Promise.resolve(result).then(finish, () => finish({ ok: false, message: "保存失败" }));
					return;
				}
				finish(result as PanelActionResult | void);
			} catch {
				finish({ ok: false, message: "保存失败" });
			}
		};

		const openRatingEditor = (model: string, queue: string[] = []): void => {
			logInfo(`[panel] open rating editor model=${model} queue=${queue.length}`);
			const profiles = state.data.profiles;
			const current = profiles ? scoresForModel(profiles, model) : { scores: neutralModelScores(), rated: false };
			const note = profiles?.models[model]?.note ?? "";
			const initialScores = current.rated ? current.scores : prefillRatingScores(state.data, model);
			state = {
				...state,
				editor: {
					kind: "rating",
					model,
					scores: { ...initialScores },
					note,
					cursor: 0,
					noteMode: false,
					queue: [...queue],
				},
				picker: null,
				pendingConfirm: null,
				feedback: null,
			};
			tui.requestRender();
		};
		const openWeightsEditor = (tier: string): void => {
			logInfo(`[panel] open weights editor tier=${tier}`);
			const weights = weightsForTier(state.data.profiles ?? emptyProfiles(), tier);
			state = {
				...state,
				editor: { kind: "weights", tier, weights: { ...weights }, cursor: 0 },
				picker: null,
				pendingConfirm: null,
				feedback: null,
			};
			tui.requestRender();
		};
		const openSignalsEditor = (): void => {
			logInfo(`[panel] open signals editor`);
			const signals = (state.data.profiles?.promptSignals ?? defaultPromptSignals()).map((signal) => ({
				...signal,
				boost: { ...signal.boost },
			}));
			state = {
				...state,
				editor: { kind: "signals", signals, cursor: 0 },
				picker: null,
				pendingConfirm: null,
				feedback: null,
			};
			tui.requestRender();
		};
		const openRatingForUnscored = (models?: readonly string[]): void => {
			const profiles = state.data.profiles;
			if (!profiles) return;
			const candidates = models ?? configViewOf(state.data).tiers.flatMap((tier) => tier.models);
			const unscored = [...new Set(candidates)].filter((model) => !scoresForModel(profiles, model).rated);
			if (unscored.length === 0) return;
			openRatingEditor(unscored[0]!, unscored.slice(1));
		};
		const openModelPicker = (tier: string): void => {
			logInfo(`[panel] open model picker tier=${tier}`);
			state = { ...state, picker: { kind: "model", tier, cursor: 0, selected: [] }, pendingConfirm: null };
			tui.requestRender();
		};
		const openTierPicker = (): void => {
			const view = configViewOf(state.data);
			if (view.tiers.length === 0) {
				state = { ...state, feedback: { ok: false, message: "还没有档位，先按 n 新建档位" } };
				tui.requestRender();
				return;
			}
			logInfo(`[panel] open tier picker tiers=${view.tiers.length}`);
			const current = view.tiers.findIndex((tier) => tier.tier === view.defaultTier);
			state = { ...state, picker: { kind: "tier", cursor: Math.max(0, current) }, pendingConfirm: null };
			tui.requestRender();
		};
		const openStrategyPicker = (): void => {
			const view = configViewOf(state.data);
			logInfo(`[panel] open strategy picker current=${view.strategy}`);
			const current = STRATEGY_ORDER.indexOf(view.strategy as (typeof STRATEGY_ORDER)[number]);
			state = { ...state, picker: { kind: "strategy", cursor: Math.max(0, current) }, pendingConfirm: null };
			tui.requestRender();
		};
		const openTierInput = (buffer: string, afterCreate: "pick-models" | null): void => {
			logInfo(`[panel] open tier input after=${afterCreate ?? "none"}`);
			state = {
				...state,
				picker: { kind: "input-tier", buffer, afterCreate },
				pendingConfirm: null,
				editor: null,
			};
			tui.requestRender();
		};
		const startAddFlow = (): void => {
			const view = configViewOf(state.data);
			const target = configSelected(state);
			const tier =
				targetTier(target) ??
				(view.tiers.find((item) => item.tier === view.defaultTier)?.tier ?? view.tiers[0]?.tier ?? null);
			if (!tier) {
				openTierInput("general", "pick-models");
				return;
			}
			openModelPicker(tier);
		};
		const startGenerateFlow = (): void => {
			if (anyModelConfigured(state.data)) {
				state = { ...state, pendingConfirm: { kind: "generate" }, picker: null };
				tui.requestRender();
				return;
			}
			runMutation(
				{ kind: "generate-from-catalog" },
				{
					successMessage: "已从 Pi 可用模型生成模型池",
					after: (ok) => {
						if (ok) openRatingForUnscored();
					},
				},
			);
		};

		const handlePickerInput = (data: string): void => {
			const picker = state.picker;
			if (!picker) return;
			if (matchesKey(data, "escape")) {
				state = { ...state, picker: null, feedback: null };
				tui.requestRender();
				return;
			}
			if (picker.kind === "input-budget") {
				if (matchesKey(data, "enter")) {
					const rawValue = picker.buffer.trim();
					const parsed = rawValue.length === 0 ? null : Number(rawValue);
					if (parsed !== null && (!Number.isFinite(parsed) || parsed < 0)) {
						state = { ...state, picker: null, feedback: { ok: false, message: "预算上限必须是非负数字" } };
						tui.requestRender();
						return;
					}
					const current = state.data.budget;
					const enabled = current?.enabled ?? false;
					runMutation(
						{
							kind: "set-budget",
							enabled,
							...(picker.field === "daily"
								? { dailyUsdLimit: parsed }
								: { sessionUsdLimit: parsed }),
						},
						{
							successMessage: enabled
								? "预算上限已保存"
								: "预算上限已保存（护栏仍关闭，按 t 开启）",
						},
					);
					return;
				}
				if (matchesKey(data, "ctrl+u")) {
					state = { ...state, picker: { ...picker, buffer: "" } };
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "backspace") || matchesKey(data, "delete")) {
					state = { ...state, picker: { ...picker, buffer: picker.buffer.slice(0, -1) } };
					tui.requestRender();
					return;
				}
				if (
					matchesKey(data, "up") ||
					matchesKey(data, "down") ||
					matchesKey(data, "left") ||
					matchesKey(data, "right") ||
					matchesKey(data, "tab")
				) {
					return;
				}
				const text = data.replace(/[\u0000-\u001f\u007f]/g, "");
				if (text.length > 0 && /^[0-9.]*$/.test(text)) {
					state = { ...state, picker: { ...picker, buffer: picker.buffer + text } };
					tui.requestRender();
				}
				return;
			}
			if (picker.kind === "input-criteria") {
				if (matchesKey(data, "enter")) {
					const text = picker.buffer.trim();
					if (text.length === 0) {
						state = { ...state, picker: null, feedback: { ok: false, message: "criteria 不能为空" } };
						tui.requestRender();
						return;
					}
					runMutation({ kind: "set-classifier-criteria", tier: picker.tier, text }, { successMessage: "criteria 已保存" });
					return;
				}
				if (matchesKey(data, "ctrl+u")) {
					state = { ...state, picker: { ...picker, buffer: "" } };
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "backspace") || matchesKey(data, "delete")) {
					state = { ...state, picker: { ...picker, buffer: picker.buffer.slice(0, -1) } };
					tui.requestRender();
					return;
				}
				if (
					matchesKey(data, "up") ||
					matchesKey(data, "down") ||
					matchesKey(data, "left") ||
					matchesKey(data, "right") ||
					matchesKey(data, "tab")
				) {
					return;
				}
				const text = data.replace(/[\u0000-\u001f\u007f]/g, "");
				if (text.length > 0) {
					state = { ...state, picker: { ...picker, buffer: picker.buffer + text } };
					tui.requestRender();
				}
				return;
			}
			if (picker.kind === "input-tier") {
				if (matchesKey(data, "enter")) {
					const name = picker.buffer.trim();
					if (name.length === 0) {
						state = { ...state, picker: null };
						tui.requestRender();
						return;
					}
					if (configViewOf(state.data).tiers.some((tier) => tier.tier === name)) {
						state = { ...state, picker: null, feedback: { ok: false, message: `档位已存在：${name}` } };
						tui.requestRender();
						return;
					}
					const afterCreate = picker.afterCreate;
					runMutation(
						{ kind: "create-tier", tier: name },
						{
							successMessage: `已新建档位 ${name}`,
							after: (ok) => {
								if (ok && afterCreate === "pick-models") {
									state = { ...state, picker: { kind: "model", tier: name, cursor: 0, selected: [] } };
								}
							},
						},
					);
					return;
				}
				if (matchesKey(data, "backspace") || matchesKey(data, "delete")) {
					state = { ...state, picker: { ...picker, buffer: picker.buffer.slice(0, -1) } };
					tui.requestRender();
					return;
				}
				if (
					matchesKey(data, "up") ||
					matchesKey(data, "down") ||
					matchesKey(data, "left") ||
					matchesKey(data, "right") ||
					matchesKey(data, "tab")
				) {
					return;
				}
				const text = data.replace(/[\u0000-\u001f\u007f]/g, "");
				if (text.length > 0) {
					state = { ...state, picker: { ...picker, buffer: picker.buffer + text } };
					tui.requestRender();
				}
				return;
			}

			if (matchesKey(data, "up") || matchesKey(data, "down")) {
				const delta = matchesKey(data, "down") ? 1 : -1;
				if (picker.kind === "model") {
					const size = (state.data.catalog ?? []).length;
					state = { ...state, picker: { ...picker, cursor: Math.max(0, Math.min(picker.cursor + delta, Math.max(0, size - 1))) } };
				} else if (picker.kind === "tier") {
					const size = configViewOf(state.data).tiers.length;
					state = { ...state, picker: { ...picker, cursor: Math.max(0, Math.min(picker.cursor + delta, Math.max(0, size - 1))) } };
				} else if (picker.kind === "classifier-backend") {
					state = { ...state, picker: { ...picker, cursor: Math.max(0, Math.min(picker.cursor + delta, 3)) } };
				} else if (picker.kind === "classifier-model") {
					const catalog = picker.backend === "pi-native" ? (state.data.classifierCatalog ?? []) : (state.data.catalog ?? []);
					const size = catalog.length + 1;
					state = { ...state, picker: { ...picker, cursor: Math.max(0, Math.min(picker.cursor + delta, size - 1)) } };
				} else if (picker.kind === "strategy") {
					state = {
						...state,
						picker: { ...picker, cursor: Math.max(0, Math.min(picker.cursor + delta, STRATEGY_ORDER.length - 1)) },
					};
				}
				tui.requestRender();
				return;
			}
			if (picker.kind === "model") {
				const catalog = state.data.catalog ?? [];
				if (isSpace(data) && catalog.length > 0) {
					const model = catalog[Math.max(0, Math.min(picker.cursor, catalog.length - 1))]!;
					const existing = new Set(
						configViewOf(state.data).tiers.find((tier) => tier.tier === picker.tier)?.models ?? [],
					);
					if (existing.has(model)) return;
					const selected = picker.selected.includes(model)
						? picker.selected.filter((entry) => entry !== model)
						: [...picker.selected, model];
					state = { ...state, picker: { ...picker, selected } };
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "enter")) {
					const existing = new Set(
						configViewOf(state.data).tiers.find((tier) => tier.tier === picker.tier)?.models ?? [],
					);
					const chosen = picker.selected.filter((model) => !existing.has(model));
					if (chosen.length === 0) {
						state = { ...state, feedback: { ok: false, message: "未勾选任何模型（Space 勾选，Esc 取消）" } };
						tui.requestRender();
						return;
					}
					runMutation(
						{ kind: "add-models", tier: picker.tier, models: chosen },
						{
							successMessage: `已向 ${picker.tier} 添加 ${chosen.length} 个模型`,
							after: (ok) => {
								if (ok) openRatingForUnscored(chosen);
							},
						},
					);
				}
				return;
			}
			if (picker.kind === "classifier-backend") {
				if (matchesKey(data, "enter")) {
					const options = ["auto", "pi-native", "typesafe", "prompt"] as const;
					const backend = options[Math.max(0, Math.min(picker.cursor, options.length - 1))]!;
					runMutation({ kind: "set-classifier-backend", backend }, { successMessage: "分类器后端已更新" });
				}
				return;
			}
			if (picker.kind === "classifier-model") {
				if (matchesKey(data, "enter")) {
					const catalog = picker.backend === "pi-native" ? (state.data.classifierCatalog ?? []) : (state.data.catalog ?? []);
					const model = picker.cursor === 0 ? null : (catalog[Math.max(0, Math.min(picker.cursor - 1, catalog.length - 1))] ?? null);
					runMutation(
						{ kind: "set-classifier-model", backend: picker.backend, model },
						{ successMessage: "判定模型已更新" },
					);
				}
				return;
			}
			if (matchesKey(data, "enter")) {
				if (picker.kind === "tier") {
					const view = configViewOf(state.data);
					const tier = view.tiers[Math.max(0, Math.min(picker.cursor, view.tiers.length - 1))];
					if (tier) runMutation({ kind: "set-default", tier: tier.tier }, { successMessage: "默认档位已更新" });
					return;
				}
				const strategy = STRATEGY_ORDER[Math.max(0, Math.min(picker.cursor, STRATEGY_ORDER.length - 1))];
				runMutation({ kind: "set-strategy", strategy }, { successMessage: "策略已更新" });
			}
		};

		const runEditorMutation = (
			mutation: PanelConfigMutation,
			after?: (ok: boolean) => void,
		): void => {
			runMutation(mutation, { after });
		};

		const handleEditorInput = (data: string): void => {
			const editor = state.editor;
			if (!editor) return;
			if (matchesKey(data, "escape")) {
				state = { ...state, editor: null, feedback: null };
				tui.requestRender();
				return;
			}
			if (editor.kind === "rating") {
				if (editor.noteMode) {
					if (matchesKey(data, "enter")) {
						state = { ...state, editor: { ...editor, noteMode: false } };
						tui.requestRender();
						return;
					}
					if (matchesKey(data, "backspace") || matchesKey(data, "delete")) {
						state = { ...state, editor: { ...editor, note: editor.note.slice(0, -1) } };
						tui.requestRender();
						return;
					}
					const text = data.replace(/[\u0000-\u001f\u007f]/g, "");
					if (text.length > 0) {
						state = { ...state, editor: { ...editor, note: editor.note + text } };
						tui.requestRender();
					}
					return;
				}
				if (matchesKey(data, "up") || matchesKey(data, "down") || matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
					const delta = matchesKey(data, "up") || matchesKey(data, "shift+tab") ? -1 : 1;
					const maxCursor = MODEL_PROFILE_DIMENSIONS.length;
					state = {
						...state,
						editor: { ...editor, cursor: Math.max(0, Math.min(editor.cursor + delta, maxCursor)) },
					};
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "t")) {
					state = {
						...state,
						editor: { ...editor, cursor: MODEL_PROFILE_DIMENSIONS.length, noteMode: true },
					};
					tui.requestRender();
					return;
				}
				if (data.length === 1 && data >= "1" && data <= "5" && editor.cursor < MODEL_PROFILE_DIMENSIONS.length) {
					const dim = MODEL_PROFILE_DIMENSIONS[editor.cursor]!;
					const scores: DimensionScores = { ...editor.scores, [dim]: Number(data) };
					state = {
						...state,
						editor: { ...editor, scores, cursor: Math.min(editor.cursor + 1, MODEL_PROFILE_DIMENSIONS.length) },
					};
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "enter")) {
					const { model, scores, note, queue } = editor;
					runEditorMutation(
						{
							kind: "save-model-profile",
							model,
							scores,
							...(note.trim().length > 0 ? { note: note.trim() } : {}),
						},
						(ok) => {
							if (ok && queue.length > 0) openRatingEditor(queue[0]!, queue.slice(1));
						},
					);
				}
				return;
			}
			if (editor.kind === "weights") {
				if (matchesKey(data, "up") || matchesKey(data, "down") || matchesKey(data, "tab")) {
					const delta = matchesKey(data, "up") ? -1 : 1;
					state = {
						...state,
						editor: {
							...editor,
							cursor: Math.max(0, Math.min(editor.cursor + delta, MODEL_PROFILE_DIMENSIONS.length - 1)),
						},
					};
					tui.requestRender();
					return;
				}
				if (data.length === 1 && data >= "0" && data <= "5" && editor.cursor < MODEL_PROFILE_DIMENSIONS.length) {
					const dim = MODEL_PROFILE_DIMENSIONS[editor.cursor]!;
					const weights: DimensionScores = { ...editor.weights, [dim]: Number(data) };
					state = {
						...state,
						editor: {
							...editor,
							weights,
							cursor: Math.min(editor.cursor + 1, MODEL_PROFILE_DIMENSIONS.length - 1),
						},
					};
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "enter")) {
					runEditorMutation({ kind: "save-tier-weights", tier: editor.tier, weights: editor.weights });
				}
				return;
			}
			if (matchesKey(data, "up") || matchesKey(data, "down")) {
				const delta = matchesKey(data, "down") ? 1 : -1;
				state = {
					...state,
					editor: {
						...editor,
						cursor: Math.max(0, Math.min(editor.cursor + delta, Math.max(0, editor.signals.length - 1))),
					},
				};
				tui.requestRender();
				return;
			}
			if (isSpace(data)) {
				const signals = editor.signals.map((signal, index) =>
					index === editor.cursor ? { ...signal, enabled: !signal.enabled } : signal,
				);
				state = { ...state, editor: { ...editor, signals } };
				tui.requestRender();
				return;
			}
			if (matchesKey(data, "left") || matchesKey(data, "right")) {
				const delta = matchesKey(data, "right") ? 1 : -1;
				const signals = editor.signals.map((signal, index) => {
					if (index !== editor.cursor) return signal;
					const boost = { ...signal.boost };
					for (const dim of MODEL_PROFILE_DIMENSIONS) {
						if (boost[dim] > 0) boost[dim] = Math.max(0, Math.min(5, boost[dim] + delta));
					}
					return { ...signal, boost };
				});
				state = { ...state, editor: { ...editor, signals } };
				tui.requestRender();
				return;
			}
			if (matchesKey(data, "enter")) {
				runEditorMutation({ kind: "save-prompt-signals", signals: editor.signals });
			}
		};

		const handleConfigInput = (data: string): void => {
			const targets = configTargets(state.data);
			if (matchesKey(data, "up") || matchesKey(data, "down")) {
				const delta = matchesKey(data, "down") ? 1 : -1;
				state = { ...state, selected: Math.max(0, Math.min(state.selected + delta, Math.max(0, targets.length - 1))) };
				tui.requestRender();
				return;
			}
			const target = configSelected(state);
			if (matchesKey(data, "enter")) {
				if (target?.kind === "default") openTierPicker();
				else if (target?.kind === "strategy") openStrategyPicker();
				else if (target?.kind === "model") openRatingEditor(target.model);
				else if (target?.kind === "tier") openWeightsEditor(target.tier);
				return;
			}
			if (isSpace(data)) {
				const tier = targetTier(target);
				if (tier === null) {
					state = { ...state, feedback: { ok: false, message: "请先选择档位或模型" } };
					tui.requestRender();
					return;
				}
				runMutation({ kind: "set-default", tier }, { successMessage: `默认档位已设为 ${tier}` });
				return;
			}
			if (matchesKey(data, "a")) {
				startAddFlow();
				return;
			}
			if (matchesKey(data, "n")) {
				openTierInput("", null);
				return;
			}
			if (matchesKey(data, "d")) {
				if (target?.kind === "model") {
					runMutation(
						{ kind: "remove-model", tier: target.tier, model: target.model },
						{ successMessage: `已从 ${target.tier} 删除 ${target.model}` },
					);
					return;
				}
				if (target?.kind === "tier") {
					const tier = configViewOf(state.data).tiers.find((item) => item.tier === target.tier);
					if (!tier) return;
					if (tier.models.length === 0) {
						runMutation({ kind: "remove-tier", tier: target.tier }, { successMessage: `已删除空档位 ${target.tier}` });
					} else {
						state = { ...state, pendingConfirm: { kind: "delete-tier", tier: target.tier } };
						tui.requestRender();
					}
					return;
				}
				state = { ...state, feedback: { ok: false, message: "请先选择模型或档位" } };
				tui.requestRender();
				return;
			}
			if (matchesKey(data, "e")) {
				if (target?.kind === "model") openRatingEditor(target.model);
				else {
					state = { ...state, feedback: { ok: false, message: "请先选择模型" } };
					tui.requestRender();
				}
				return;
			}
			if (matchesKey(data, "w")) {
				const tier = targetTier(target);
				if (tier === null) {
					state = { ...state, feedback: { ok: false, message: "请先选择档位或模型" } };
					tui.requestRender();
					return;
				}
				openWeightsEditor(tier);
				return;
			}
			if (matchesKey(data, "g")) {
				openSignalsEditor();
				return;
			}
			if (matchesKey(data, "b")) {
				startGenerateFlow();
			}
		};

		const toggleClassifier = (): void => {
			const classifier = state.data.classifier;
			if (!classifier) return;
			const enabled = !classifier.effectiveEnabled;
			runMutation(
				{ kind: "set-classifier-enabled", enabled },
				{ successMessage: enabled ? "分类器已开启" : "分类器已关闭" },
			);
		};

		const handleClassifierInput = (data: string): void => {
			const classifier = state.data.classifier;
			if (!classifier) return;
			const targets = classifierTargets(state.data);
			if (matchesKey(data, "up") || matchesKey(data, "down")) {
				const delta = matchesKey(data, "down") ? 1 : -1;
				state = {
					...state,
					selected: Math.max(0, Math.min(state.selected + delta, Math.max(0, targets.length - 1))),
				};
				tui.requestRender();
				return;
			}
			if (isSpace(data)) {
				const target = classifierSelected(state);
				if (target?.kind === "toggle") toggleClassifier();
				if (target?.kind === "pool-toggle" && state.data.poolSelection) {
					const enabled = !state.data.poolSelection.enabled;
					runMutation({ kind: "set-pool-selection-enabled", enabled }, { successMessage: enabled ? "池内选模已开启" : "池内选模已关闭" });
				}
				return;
			}
			if (matchesKey(data, "g")) {
				runMutation({ kind: "regenerate-classifier-criteria" }, { successMessage: "criteria 已从评分档案重新生成" });
				return;
			}
			const target = classifierSelected(state);
			if (matchesKey(data, "enter") && target) {
				if (target.kind === "toggle") {
					// §3.6：Enter 不改变状态；开关只由 Space 切换。
					return;
				}
				if (target.kind === "backend") {
					const options = ["auto", "pi-native", "typesafe", "prompt"] as const;
					const currentIndex = classifier.backend.auto
						? 0
						: Math.max(0, options.indexOf(classifier.backend.effective as (typeof options)[number]));
					logAt("debug", [`[panel] open classifier-backend picker`]);
					state = { ...state, picker: { kind: "classifier-backend", cursor: currentIndex }, pendingConfirm: null };
					tui.requestRender();
					return;
				}
				if (target.kind === "model") {
					const backend = classifier.modelBackend;
					if (backend === "prompt" || backend === "pi-native") {
						const catalog = backend === "pi-native" ? (state.data.classifierCatalog ?? []) : (state.data.catalog ?? []);
						const currentModel = backend === "pi-native" ? classifier.piNativeModel : classifier.promptModel;
						const currentIndex = currentModel ? catalog.indexOf(currentModel) : -1;
						logAt("debug", [`[panel] open classifier-model picker backend=${backend}`]);
						state = {
							...state,
							picker: { kind: "classifier-model", backend, cursor: currentIndex >= 0 ? currentIndex + 1 : 0 },
							pendingConfirm: null,
						};
						tui.requestRender();
						return;
					}
					state = { ...state, feedback: { ok: false, message: `当前后端 ${backend} 的判定模型不在此处选择` } };
					tui.requestRender();
					return;
				}
				if (target.kind === "criteria") {
					state = {
						...state,
						picker: { kind: "input-criteria", tier: target.tier, buffer: classifier.criteria[target.tier] ?? "" },
						pendingConfirm: null,
					};
					tui.requestRender();
					return;
				}
				if (target.kind === "repair") {
					runMutation({ kind: "repair-legacy-classifier-state" }, { successMessage: "已清理旧 state 冲突" });
				}
			}
		};

		return {
			render: (width: number) => renderPanel(state, width, theme),
			invalidate: () => {},
			// 帮助层（`?`）在文本输入态让位，见 isTextInputMode / ADR-0144 D3
			helpAvailable: () => !isTextInputMode(state),
			handleInput: (data: string) => {
				const mode = state.editor
					? `editor:${state.editor.kind}`
					: state.picker
						? `picker:${state.picker.kind}`
						: state.pendingConfirm
							? `confirm:${state.pendingConfirm.kind}`
							: `view:${state.view}`;
				const textInput = isTextInputMode(state);
				logAt("debug", [`[panel] key mode=${mode} key=${textInput ? "text" : panelKeyKind(data)}`]);
				if (state.editor) {
					handleEditorInput(data);
					return;
				}
				if (state.picker) {
					handlePickerInput(data);
					return;
				}
				if (state.pendingConfirm) {
					if (matchesKey(data, "escape")) {
						state = { ...state, pendingConfirm: null };
						tui.requestRender();
						return;
					}
					if (state.pendingConfirm.kind === "generate" && matchesKey(data, "b")) {
						runMutation(
							{ kind: "generate-from-catalog" },
							{
								successMessage: "已从 Pi 可用模型生成模型池",
								after: (ok) => {
									if (ok) openRatingForUnscored();
								},
							},
						);
						return;
					}
					if (state.pendingConfirm.kind === "delete-tier" && matchesKey(data, "d")) {
						const tier = state.pendingConfirm.tier;
						runMutation({ kind: "remove-tier", tier }, { successMessage: `已删除档位 ${tier}` });
						return;
					}
					state = { ...state, pendingConfirm: null };
				}
				if (matchesKey(data, "escape") || matchesKey(data, "q")) {
					logInfo(`[panel] close view=${state.view}`);
					done(undefined);
					return;
				}
				if (state.feedback) state = { ...state, feedback: null };
				if (matchesKey(data, "r")) {
					logInfo(`[panel] reload view=${state.view}`);
					reload();
					return;
				}
				if (matchesKey(data, "tab") || matchesKey(data, "shift+tab") || matchesKey(data, "right") || matchesKey(data, "left")) {
					const delta = matchesKey(data, "left") || matchesKey(data, "shift+tab") ? -1 : 1;
					const index = VIEW_ORDER.indexOf(state.view);
					const next = VIEW_ORDER[(index + delta + VIEW_ORDER.length) % VIEW_ORDER.length]!;
					selections[state.view] = state.selected;
					state = {
						...state,
						view: next,
						selected: selections[next] ?? 0,
						expanded: false,
						picker: null,
						pendingConfirm: null,
					};
					clampSelection();
					logInfo(`[panel] view ${state.view} selected=${state.selected}`);
					tui.requestRender();
					return;
				}
				if (state.view === "config") {
					handleConfigInput(data);
					return;
				}
				if (state.view === "classifier") {
					handleClassifierInput(data);
					return;
				}
				if (state.view === "cost" && state.data.budget) {
					const budget = state.data.budget;
					if (isSpace(data)) {
						runMutation(
							{
								kind: "set-budget",
								enabled: !budget.enabled,
								...(budget.dailyUsdLimit !== undefined ? { dailyUsdLimit: budget.dailyUsdLimit } : {}),
								...(budget.sessionUsdLimit !== undefined ? { sessionUsdLimit: budget.sessionUsdLimit } : {}),
							},
							{ successMessage: budget.enabled ? "预算护栏已关闭" : "预算护栏已开启" },
						);
						return;
					}
					if (matchesKey(data, "enter")) {
						const field = state.selected === 0 ? "daily" : "session";
						state = {
							...state,
							picker: {
								kind: "input-budget",
								field,
								buffer: field === "daily"
									? budget.dailyUsdLimit !== undefined ? String(budget.dailyUsdLimit) : ""
									: budget.sessionUsdLimit !== undefined ? String(budget.sessionUsdLimit) : "",
							},
							pendingConfirm: null,
						};
						tui.requestRender();
						return;
					}
					if (matchesKey(data, "d")) {
						state = {
							...state,
							picker: {
								kind: "input-budget",
								field: "daily",
								buffer: budget.dailyUsdLimit !== undefined ? String(budget.dailyUsdLimit) : "",
							},
							pendingConfirm: null,
						};
						tui.requestRender();
						return;
					}
					if (matchesKey(data, "s")) {
						state = {
							...state,
							picker: {
								kind: "input-budget",
								field: "session",
								buffer: budget.sessionUsdLimit !== undefined ? String(budget.sessionUsdLimit) : "",
							},
							pendingConfirm: null,
						};
						tui.requestRender();
						return;
					}
					if (matchesKey(data, "t")) {
						runMutation(
							{
								kind: "set-budget",
								enabled: !budget.enabled,
								...(budget.dailyUsdLimit !== undefined ? { dailyUsdLimit: budget.dailyUsdLimit } : {}),
								...(budget.sessionUsdLimit !== undefined ? { sessionUsdLimit: budget.sessionUsdLimit } : {}),
							},
							{ successMessage: budget.enabled ? "预算护栏已关闭" : "预算护栏已开启" },
						);
						return;
					}
				}
				if (state.view === "pool" && (matchesKey(data, "a") || matchesKey(data, "b"))) {
					selections[state.view] = state.selected;
					state = { ...state, view: "config", selected: 0 };
					clampSelection();
					logInfo(`[panel] view pool->config selected=${state.selected}`);
					if (matchesKey(data, "a")) startAddFlow();
					else startGenerateFlow();
					return;
				}
				if (state.view === "decisions" && (matchesKey(data, "ctrl+shift+o") || matchesKey(data, "enter"))) {
					state = { ...state, expanded: !state.expanded };
					tui.requestRender();
					return;
				}
				if (matchesKey(data, "o") && state.view === "status") {
					const enabled = state.data.status.enabled;
					const setEnabled = actions.setEnabled;
					runAction("toggle-route", setEnabled ? () => setEnabled(!enabled) : undefined);
					return;
				}
				if (matchesKey(data, "p") && state.view === "status") {
					const pinned = state.data.status.pinned !== null;
					const setPinned = actions.setPinned;
					runAction("toggle-pin", setPinned ? () => setPinned(!pinned) : undefined);
					return;
				}
				if (matchesKey(data, "c") && state.view === "pool") {
					const model = selectedModel();
					const recover = actions.recover;
					// 清除是异步落盘（clearScopeCooldown 先拿锁再写）；不等它完成就 load() 会读到旧状态，
					// 选中行仍显示旧冷却（票 16 验收：恢复后该行随即变 `—`）。
					runAction("recover-cooldown", model && recover ? () => recover(model) : undefined);
					return;
				}
				if ((matchesKey(data, "down") || matchesKey(data, "up")) && (state.view === "pool" || state.view === "decisions" || (state.view === "cost" && state.data.budget))) {
					const delta = matchesKey(data, "down") ? 1 : -1;
					// 焦点换行即折叠：展开的候选只属于当前选中行（票 17）。
					state = { ...state, selected: state.selected + delta, expanded: false };
					clampSelection();
					tui.requestRender();
				}
			},
		};
	}).then(() => undefined);
}

