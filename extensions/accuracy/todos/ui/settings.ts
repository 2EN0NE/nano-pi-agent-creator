import {
	type ExtensionContext,
	type Theme,
	getSettingsListTheme,
} from '@earendil-works/pi-coding-agent';
import {
	Key,
	matchesKey,
	SelectList,
	SettingsList,
	type Component,
	type SettingItem,
	truncateToWidth,
} from '@earendil-works/pi-tui';
import {
	getConfig,
	getJudgeConfig,
	normalizeJudgeThreshold,
	reloadConfig,
	saveConfig,
} from '../config.js';
import {
	COMPLETION_JUDGE_MODES,
	JUDGE_THRESHOLD_MAX,
	JUDGE_THRESHOLD_MIN,
	JUDGE_THRESHOLD_STEP,
	type CompletionJudgeMode,
	type TodoPluginConfig,
} from '../types.js';
import { judgeModeLabel, scopeLabel, widgetDisplayLabel } from '../storage.js';
import { resolveClassifier, smokeJudgeModel } from '../completion-judge.js';
import {
	animateModelTakeover,
	modelTakeoverLabel,
	watchModelTakeover,
	type ModelTakeover,
} from '@zenone/pi-tui-helpers';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('todos:settings');

export interface SettingsHandlers {
	onClose: () => void;
	requestRender?: () => void;
	/** 读总控令牌（null = 已由 `/ui-decision` 禁用或状态不可读） */
	readGate?: () => string | null;
}

type SettingsPanelMode = 'main' | 'widget-sub' | 'judge-sub';

/** 阈值可循环的取值：0.70 → 1.00，步进 0.05 */
const THRESHOLD_VALUES = Array.from(
	{ length: Math.round((JUDGE_THRESHOLD_MAX - JUDGE_THRESHOLD_MIN) / JUDGE_THRESHOLD_STEP) + 1 },
	(_, i) => normalizeJudgeThreshold(JUDGE_THRESHOLD_MIN + i * JUDGE_THRESHOLD_STEP),
);

const MODEL_AUTO = 'auto';

/**
 * Settings panel for the todos plugin.
 * Main page: list of setting items.
 * Sub pages: widget 展示设置、完成判定（ADR-0162 D1/D7）。
 */
export class SettingsPanel implements Component {
	private mode: SettingsPanelMode = 'main';
	private mainSettings: SettingsList | null = null;
	private widgetSettings: SelectList | null = null;
	private judgeSettings: SelectList | null = null;
	private theme: Theme;
	private handlers: SettingsHandlers;
	private ctx?: ExtensionContext;
	/** 判定模型可用性的一句话结论（异步探测，先给出「检查中」） */
	private judgeProbe = '检查中…';
	private judgeModels: string[] = [];
	/** 判定页的条目（Space 循环模式时需要直接改 label） */
	private judgeItems: Array<{ value: string; label: string; description: string }> = [];
	private probing = false;
	/** 试调用在途（Space 连按不得并发发起第二次真实请求） */
	private smoking = false;
	/** 判定模型可用性：null = 尚未探明；false = 总控禁用 / 模型不可用（控件弱化，ADR-0162 D7） */
	private judgeUsable: boolean | null = null;
	/** 接管状态轮询（ADR-0140 D4）：只查可用性，不调用模型 */
	private takeover: ReturnType<typeof watchModelTakeover> | null = null;
	private readonly takeoverAnimation = animateModelTakeover(() =>
		this.handlers.requestRender?.(),
	);
	private readonly takeoverStartedAt = performance.now();

	constructor(theme: Theme, handlers: SettingsHandlers, ctx?: ExtensionContext) {
		this.theme = theme;
		this.handlers = handlers;
		this.ctx = ctx;
	}

	handleInput(data: string): void {
		// Esc always exits to caller (calling component or main mode)
		if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc)) {
			if (this.mode !== 'main') {
				this.mode = 'main';
				this.mainSettings = null;
				return;
			}
			this.handlers.onClose();
			return;
		}
		if (this.mode === 'main') {
			this.mainSettings?.handleInput(data);
		} else if (this.mode === 'widget-sub') {
			this.widgetSettings?.handleInput(data);
		} else {
			// 完成判定二级页：§3.6【强制】Enter 只进下一级，状态切换在 Space 上。
			// Space 只对**当前条目**生效：焦点在阈值/模型行时不许顺手拨总开关（那会绕过
			// Enter 的编辑语义，还可能触发一次真实试调用）；其余行收到 Space 什么都不做。
			if (
				matchesKey(data, Key.space) &&
				this.judgeSettings?.getSelectedItem()?.value === 'mode'
			) {
				this.cycleJudgeMode();
				return;
			}
			this.judgeSettings?.handleInput(data);
		}
	}

	render(width: number): string[] {
		const lines: string[] = [];
		// 动效只在标签可见时播放：先停，判定页按状态重新开启（ADR-0140 D4）
		this.takeoverAnimation.set(false);

		if (this.mode === 'main') {
			if (!this.mainSettings) this.buildMainSettings();
			// 主设置页的「完成判定」行显示接管状态（ADR-0140 D4）：只有真的在接管时才彩色
			this.ensureTakeoverMonitor();
			const status = this.takeover?.get() ?? '检查模型中';
			const colorMode = this.theme.getColorMode?.();
			this.mainSettings?.updateValue(
				'completionJudge',
				mainJudgeRowText(
					status,
					getJudgeConfig().mode,
					performance.now() - this.takeoverStartedAt,
					colorMode,
				),
			);
			this.takeoverAnimation.set(status === '模型接管' && Boolean(colorMode));
			lines.push(...(this.mainSettings?.render(width) ?? []));
		} else if (this.mode === 'widget-sub') {
			if (!this.widgetSettings) this.buildWidgetSubmenu();
			lines.push(truncateToWidth(this.theme.fg('dim', 'Esc 返回'), width));
			lines.push(...(this.widgetSettings?.render(width) ?? []));
		} else {
			if (!this.judgeSettings) this.buildJudgeSubmenu();
			// §3.6【强制】底部提示按键分列写清两类动作
			lines.push(
				truncateToWidth(
					this.theme.fg('dim', 'Esc 返回 · Enter 修改阈值/模型 · Space 切换模式'),
					width,
				),
			);
			lines.push(this.renderTakeoverLine(width));
			lines.push(truncateToWidth(this.theme.fg('dim', `  ${this.judgeProbe}`), width));
			lines.push(...(this.judgeSettings?.render(width) ?? []));
		}

		return lines;
	}

	/**
	 * 「模型是否真的在接管」这一行（ADR-0140 D4 / ADR-0162 D7）。
	 *
	 * 只有「总控允许 + 本地 judge + 模型可用」才显示带动效的「模型接管」；其余状态
	 * 一律用文字区分原因且不用彩色（颜色不表示授权，也不能是唯一信息载体）。
	 */
	private renderTakeoverLine(width: number): string {
		this.ensureTakeoverMonitor();
		const status = this.takeover?.get() ?? '检查模型中';
		const colorMode = this.theme.getColorMode?.();
		// 只有标签可见时才跑动效，离开即停（ADR-0140 D4）
		this.takeoverAnimation.set(status === '模型接管' && Boolean(colorMode));
		return truncateToWidth(
			this.theme.fg('dim', '完成判定：') +
				modelTakeoverLabel(status, performance.now() - this.takeoverStartedAt, colorMode),
			width,
		);
	}

	private ensureTakeoverMonitor(): void {
		this.takeover ??= watchModelTakeover(
			() => readJudgeTakeover(this.ctx, this.handlers.readGate),
			() => this.handlers.requestRender?.(),
			// 边界：定时器不能把异常抛回去，只负责留痕（失败仍折成「状态不可读取」文案）
			(error) => log.warn('判定模型接管状态读取失败: %s', String(error)),
		);
	}

	/** 释放轮询与动效：面板重建 / 退出设置时必须调用，否则每进一次设置就多一个 500ms 定时器 */
	dispose(): void {
		this.takeover?.dispose();
		this.takeover = null;
		this.takeoverAnimation.stop();
	}

	invalidate(): void {
		this.mainSettings = null;
		this.widgetSettings = null;
		this.judgeSettings = null;
	}

	private buildMainSettings(): void {
		const cfg = getConfig();

		const items: SettingItem[] = [
			{
				id: 'sortField',
				label: '排序字段',
				currentValue: cfg.sortField === 'created-at' ? '创建时间' : '标题',
				values: ['创建时间', '标题'],
			},
			{
				id: 'sortDirection',
				label: '排序方向',
				currentValue: cfg.sortDirection === 'desc' ? '降序' : '升序',
				values: ['降序', '升序'],
			},
			{
				id: 'compactView',
				label: '紧凑列表视图',
				currentValue: cfg.compactView ? '是' : '否',
				values: ['是', '否'],
			},
			{
				id: 'completionJudge',
				label: '完成判定',
				currentValue: judgeModeLabel(getJudgeConfig(cfg).mode),
				// 只走二级页：三态里的 judge 必须先通过真实试调用，值循环会绕过这个门槛
				submenu: (_value: string, _done: (v?: string) => void) => {
					this.mode = 'judge-sub';
					this.judgeSettings = null;
					void this.probeJudgeModels();
					return this;
				},
			},
			{
				id: 'widget',
				label: '组件设置',
				currentValue: '>',
				submenu: (_value: string, _done: (v?: string) => void) => {
					this.mode = 'widget-sub';
					this.widgetSettings = null;
					return this;
				},
			},
		];

		// pi-tui 的 SettingsList 内置 hint（"Enter/Space to change · Esc to cancel"）为英文，
		// 通过覆盖 theme.hint 翻译为中文（不改 pi-tui 源码）。
		const listTheme = getSettingsListTheme();
		const localizedTheme = {
			...listTheme,
			hint: (text: string) =>
				listTheme.hint(
					text
						.replace(
							'Type to search · Enter/Space to change · Esc to cancel',
							'输入搜索 · 回车/空格 修改 · Esc 取消',
						)
						.replace(
							'Enter/Space to change · Esc to cancel',
							'回车/空格 修改 · Esc 取消',
						),
				),
		};

		this.mainSettings = new SettingsList(
			items,
			10,
			localizedTheme,
			(id, newValue) => {
				this.handleMainChange(id, newValue);
			},
			() => this.handlers.onClose(),
			{ enableSearch: false },
		);
	}

	private handleMainChange(id: string, newValue: string): void {
		const updates: Partial<TodoPluginConfig> = {};
		switch (id) {
			case 'sortField':
				updates.sortField = newValue === '创建时间' ? 'created-at' : 'title';
				break;
			case 'sortDirection':
				updates.sortDirection = newValue === '降序' ? 'desc' : 'asc';
				break;
			case 'compactView':
				updates.compactView = newValue === '是';
				break;
		}
		if (Object.keys(updates).length > 0) {
			saveConfig(updates);
			reloadConfig();
			this.handlers.requestRender?.();
		}
	}

	// ── 完成判定二级页 ───────────────────────────────

	private buildJudgeSubmenu(): void {
		const judge = getJudgeConfig();

		const currentModel =
			judge.provider && judge.id ? `${judge.provider}/${judge.id}` : MODEL_AUTO;

		const displayThreshold = (value: number) => this.weaken(`阈值: ${value.toFixed(2)}`);
		const displayModel = (value: string) =>
			this.weaken(`判定模型: ${value === MODEL_AUTO ? '自动选择' : value}`);

		const items: Array<{ value: string; label: string; description: string }> = [
			{
				value: 'mode',
				label: this.modeLabel(judge.mode),
				description: '关闭 | 提醒 | 判定模型（Space 切换）',
			},
			{
				value: 'threshold',
				label: displayThreshold(judge.threshold),
				description: '判定概率达到阈值才自动完成（0.70 - 1.00）',
			},
			{
				value: 'model',
				label: displayModel(currentModel),
				description:
					currentModel === MODEL_AUTO
						? '自动：优先本机可用的内置判定模型'
						: 'Enter 切换到下一个可用判定模型',
			},
		];

		this.judgeItems = items;
		this.judgeSettings = new SelectList(items, items.length, {
			selectedPrefix: (text) => this.theme.fg('accent', text),
			selectedText: (text) => this.theme.fg('accent', text),
			description: (text) => this.theme.fg('muted', text),
			scrollInfo: (text) => this.theme.fg('dim', text),
			noMatch: (text) => this.theme.fg('warning', text),
		});

		this.judgeSettings.onSelect = (item) => {
			const current = getJudgeConfig();
			// §3.6【强制】：状态切换在 Space 上，Enter 不改状态（模式行也无可进的下一级）
			if (item.value === 'mode') return;
			if (item.value === 'threshold') {
				const next = nextThreshold(current.threshold);
				saveConfig({ completionJudgeThreshold: next });
				item.label = displayThreshold(next);
			} else if (item.value === 'model') {
				const values = [MODEL_AUTO, ...this.judgeModels];
				const currentValue =
					current.provider && current.id
						? `${current.provider}/${current.id}`
						: MODEL_AUTO;
				const index = values.indexOf(currentValue);
				const next = values[(index + 1) % values.length];
				const [provider, id] = next === MODEL_AUTO ? ['', ''] : next.split('/');
				saveConfig({ completionJudgeProvider: provider, completionJudgeId: id });
				item.label = displayModel(next);
				void this.probeJudgeModels();
			}
			reloadConfig();
			void this.judgeSettings?.invalidate();
			this.handlers.requestRender?.();
		};

		this.judgeSettings.onCancel = () => {
			this.mode = 'main';
			this.mainSettings = null;
		};
	}

	/**
	 * 控件弱化（ADR-0162 D7）：判定模型不可用时把判定相关的行降级显示。
	 * 颜色只是叠加——原因始终由「完成判定：…」状态行与 `judgeProbe` 文案说清，去掉颜色仍可读。
	 */
	private weaken(text: string): string {
		return this.judgeUsable === false ? this.theme.fg('dim', text) : text;
	}

	/** 模式行文案（三个写入入口共用，避免某条路径忘掉弱化状态） */
	private modeLabel(mode: CompletionJudgeMode): string {
		return this.weaken(`模式: ${judgeModeLabel(mode)}`);
	}

	/** 模式行的三态循环（Space）：开启 `judge` 必须先通过真实试调用 */
	private cycleJudgeMode(): void {
		const item = this.judgeItems.find((entry) => entry.value === 'mode');
		if (!item) return;
		const next = nextJudgeMode(getJudgeConfig().mode);
		if (next === 'judge') {
			// ADR-0162 D5：开启判定模型必须先通过真实试调用，否则保留原设置
			void this.enableJudgeWithSmoke(item);
			return;
		}
		saveConfig({ completionJudge: next });
		item.label = this.modeLabel(next);
		reloadConfig();
		void this.judgeSettings?.invalidate();
		this.handlers.requestRender?.();
	}

	/** 开启 `judge`：先真实试调用，成功才落盘（失败保留原设置并说原因） */
	private async enableJudgeWithSmoke(item: { label: string }): Promise<void> {
		// 试调用在途时连按 Space：不得并发发出第二次真实请求（每次都是一次真实 classifier 调用）
		if (this.smoking) return;
		// ADR-0162 D5：总控停用时不得发起新请求——试调用也是请求（README 的「零请求」承诺住在里）
		if (this.handlers.readGate && this.handlers.readGate() === null) {
			this.judgeProbe = '未开启：已由 /ui-decision 禁用；仍可用「提醒」模式';
			this.judgeUsable = false;
			this.handlers.requestRender?.();
			return;
		}
		const registry = this.ctx?.modelRegistry;
		if (!registry) {
			this.judgeProbe = '未开启：没有可用的模型上下文';
			this.judgeUsable = false;
			this.handlers.requestRender?.();
			return;
		}
		const judge = getJudgeConfig();
		this.smoking = true;
		this.judgeProbe = '正在试调用判定模型…';
		this.handlers.requestRender?.();
		try {
			const smoke = await smokeJudgeModel({
				registry,
				provider: judge.provider,
				id: judge.id,
			});
			if (!smoke.ok) {
				// 保留原模式：不许「开关看起来开了、其实用不了」
				this.judgeProbe = `未开启：${smoke.reason ?? '试调用失败'}；仍可用「提醒」模式`;
				this.judgeUsable = false;
				this.judgeSettings = null;
				return;
			}
			// ADR-0140 D2 / ADR-0162 D5：采纳结果前再确认一次总控——试调用最长 3s，
			// 期间被 /ui-decision 停用则这次成功结果作废（不许开关显示成已开启）。
			if (this.handlers.readGate && this.handlers.readGate() === null) {
				this.judgeProbe = '未开启：试调用期间已被 /ui-decision 禁用；仍可用「提醒」模式';
				this.judgeSettings = null;
				return;
			}
			saveConfig({ completionJudge: 'judge' });
			reloadConfig();
			this.judgeUsable = true;
			item.label = this.modeLabel('judge');
			this.judgeProbe = '试调用通过；判定命中会直接把待办标为完成';
		} finally {
			this.smoking = false;
			void this.judgeSettings?.invalidate();
			this.handlers.requestRender?.();
		}
	}

	/** 探测可用性（只读目录与凭证，不发请求）；顺带刷新可选模型清单 */
	private async probeJudgeModels(): Promise<void> {
		if (this.probing) return;
		this.probing = true;
		try {
			// ADR-0162 D7：总控停用与模型不可用要分开说（不同原因、同一条人工路径）
			if (this.handlers.readGate && this.handlers.readGate() === null) {
				this.judgeProbe = '不可用：已由 /ui-decision 禁用；仍可用「提醒」模式';
				this.judgeUsable = false;
				return;
			}
			const registry = this.ctx?.modelRegistry;
			if (!registry) {
				this.judgeProbe = '无可用的模型上下文；判定模型模式不会生效';
				this.judgeUsable = false;
				return;
			}
			const judge = getJudgeConfig();
			// 枚举失败 ≠ 本机没有可用模型：失败时保留上一次清单并把原因写进提示，不静默降级成空列表
			let modelsError: string | null = null;
			try {
				this.judgeModels = (await registry.getAvailableOfType('classifier')).map(
					(m) => `${m.provider}/${m.id}`,
				);
			} catch (err) {
				modelsError = err instanceof Error ? err.message : String(err);
			}
			const resolution = await resolveClassifier(registry, judge);
			this.judgeUsable = resolution.ok;
			if (resolution.ok) {
				this.judgeProbe =
					judge.mode === 'judge'
						? `可用：${resolution.provider}/${resolution.id}`
						: `判定模型可用：${resolution.provider}/${resolution.id}（当前模式：${judgeModeLabel(judge.mode)}）`;
			} else {
				this.judgeProbe = `不可用：${resolution.reason}；仍可用「提醒」模式`;
			}
			if (modelsError) {
				this.judgeProbe += `；模型清单读取失败：${modelsError}`;
			}
		} finally {
			this.probing = false;
			this.judgeSettings = null;
			this.handlers.requestRender?.();
		}
	}

	// ── 组件二级页 ─────────────────────────────────

	private buildWidgetSubmenu(): void {
		const cfg = getConfig();

		const widgetItems: Array<{
			value: string;
			label: string;
			description: string;
		}> = [
			{
				value: 'widgetShow',
				label: cfg.widgetShow ? '显示组件' : '隐藏组件',
				description: '切换组件可见性',
			},
			{
				value: 'widgetScope',
				label: `范围: ${scopeLabel(cfg.widgetScope)}`,
				description: '会话 | 项目 | 全局',
			},
			{
				value: 'widgetDisplay',
				label: `显示: ${widgetDisplayLabel(cfg.widgetDisplay)}`,
				description: '摘要 | 详情',
			},
		];

		const cycleValues: Record<string, string[]> = {
			widgetShow: ['true', 'false'],
			widgetScope: ['session', 'project', 'global'],
			widgetDisplay: ['summary', 'details'],
		};

		const displayLabels: Record<string, (val: string) => string> = {
			widgetShow: (v: string) => (v === 'true' ? '显示组件' : '隐藏组件'),
			widgetScope: (v: string) => `范围: ${scopeLabel(v)}`,
			widgetDisplay: (v: string) => `显示: ${widgetDisplayLabel(v)}`,
		};

		const updateWidgetConfig = (key: string, newValue: string) => {
			const cur = getConfig();
			saveConfig({
				widgetShow: key === 'widgetShow' ? newValue === 'true' : cur.widgetShow,
				widgetScope:
					key === 'widgetScope'
						? (newValue as TodoPluginConfig['widgetScope'])
						: cur.widgetScope,
				widgetDisplay:
					key === 'widgetDisplay'
						? (newValue as TodoPluginConfig['widgetDisplay'])
						: cur.widgetDisplay,
			});
		};

		this.widgetSettings = new SelectList(widgetItems, widgetItems.length, {
			selectedPrefix: (text) => this.theme.fg('accent', text),
			selectedText: (text) => this.theme.fg('accent', text),
			description: (text) => this.theme.fg('muted', text),
			scrollInfo: (text) => this.theme.fg('dim', text),
			noMatch: (text) => this.theme.fg('warning', text),
		});

		this.widgetSettings.onSelect = (item) => {
			const key = item.value;
			const values = cycleValues[key];
			if (!values) return;
			// Read FRESH values each time — not from captured cfg
			const cur = getConfig();
			// SAFETY: getConfig() 返回 TodoPluginConfig，此处按 key 动态读取可选字段；
			// 窄化为 Record 后 String() 包装，缺失字段得 "undefined"，不影响 cycleValues 查找。
			const currentValue = String((cur as unknown as Record<string, unknown>)[key]);
			const idx = values.indexOf(currentValue);
			const nextValue = values[(idx + 1) % values.length];
			const label = displayLabels[key]?.(nextValue) ?? nextValue;
			item.label = label;
			updateWidgetConfig(key, nextValue);
			void (this.widgetSettings as SelectList | null)?.invalidate();
		};

		this.widgetSettings.onCancel = () => {
			this.mode = 'main';
			this.mainSettings = null;
		};
	}
}

export function nextJudgeMode(current: CompletionJudgeMode): CompletionJudgeMode {
	const index = COMPLETION_JUDGE_MODES.indexOf(current);
	return COMPLETION_JUDGE_MODES[(index + 1) % COMPLETION_JUDGE_MODES.length];
}

export function nextThreshold(current: number): number {
	const index = THRESHOLD_VALUES.indexOf(normalizeJudgeThreshold(current));
	return THRESHOLD_VALUES[(index + 1) % THRESHOLD_VALUES.length];
}

/**
 * 主设置页「完成判定」行的右列文案（ADR-0140 D4 / ADR-0162 D7）。
 *
 * 只有「总控允许 + 本地 judge + 模型可用」时才给带动效的「模型接管」；其余状态全部
 * 用文字说明（颜色不表示授权，也不能是唯一信息载体，去掉颜色仍要能读懂）。
 */
/** 未接管时的原因短名（不显示动效，只给文字；未知一律当「未接管」） */
const NOT_TAKEOVER_REASON: Record<string, string> = {
	总控禁用或不可读取: '总控禁用',
	模型不可用: '模型不可用',
	检查模型中: '检查中',
};

export function mainJudgeRowText(
	status: ModelTakeover,
	mode: CompletionJudgeMode,
	elapsedMs: number,
	colorMode?: Parameters<typeof modelTakeoverLabel>[2],
): string {
	if (mode !== 'judge') return judgeModeLabel(mode);
	if (status === '模型接管') return modelTakeoverLabel(status, elapsedMs, colorMode);
	return `判定模型（${NOT_TAKEOVER_REASON[status] ?? '未接管'}）`;
}

/**
 * 「模型是否真的在接管」（ADR-0140 D4 / ADR-0162 D7）：总控允许 + 本地 judge + 模型可用。
 *
 * 只查可用性，不调用模型（`resolveClassifier` 只看目录与凭证，且自己把异常折算成原因）；
 * 读不到状态与「模型不可用」是两件事——前者交给 `watchModelTakeover` 折成「状态不可读取」。
 */
export async function readJudgeTakeover(
	ctx: ExtensionContext | undefined,
	readGate: (() => string | null) | undefined,
): Promise<ModelTakeover> {
	const judge = getJudgeConfig();
	if (judge.mode !== 'judge') return '本地关闭';
	if (readGate && readGate() === null) return '总控禁用或不可读取';
	const registry = ctx?.modelRegistry;
	if (!registry) return '模型不可用';
	return (await resolveClassifier(registry, judge)).ok ? '模型接管' : '模型不可用';
}
