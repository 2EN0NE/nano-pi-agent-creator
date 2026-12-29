/**
 * preset — 治理与锁定项流程的本地底部主视图面板（ADR-0139 D2 / SPEC-0008）。
 *
 * 与 permission-gate 保持同一交互范式：顶边框/页签/选中项用主题色区分，列表 / 当前项详情 /
 * 明确确认，纯横线边框、固定行数、`matchesKey` 键位、逐行 `truncateToWidth`。
 * 治理页按类别分为三个 tab（偏好建议 / 漂移报告 / 撤销），Tab / Shift+Tab / ←→ 切换，
 * 每个 tab 独立记住选中位置；不抽跨插件共享包。
 */

import { Key, matchesKey, truncateToWidth, type Component } from '@earendil-works/pi-tui';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { bottomBorder, topBorder, makeThemeColors, type ThemeColors } from '@zenone/pi-tui-helpers';

const TITLE = '── preset ';

export interface PresetPanelItem {
	value: string;
	label: string;
	detail?: string[];
	/** 选中项上下文（页脚第 2 行）：现在能对它做什么 */
	hint?: string;
}

export interface PresetListPanelOptions {
	title: string;
	items: PresetPanelItem[];
	initialIndex?: number;
	/** 页脚第 1 行：这一页是什么 */
	hint?: string;
	/** 页脚第 3 行：键位 */
	keys?: string;
}

function clamp(value: number, size: number): number {
	if (size <= 0) return 0;
	return Math.max(0, Math.min(value, size - 1));
}

function fitDetail(lines: string[], rows: number): string[] {
	if (rows <= 0) return [];
	if (lines.length <= rows) {
		return [...lines, ...Array.from({ length: rows - lines.length }, () => '')];
	}
	return [...lines.slice(0, rows - 1), `… 还有 ${lines.length - (rows - 1)} 行详情未显示`];
}

function rowFiller(width: number): (content: string) => string {
	const inner = Math.max(1, width - 2);
	return (content: string) => ' ' + truncateToWidth(content, inner);
}

function dividerLine(width: number, colors: ThemeColors): string {
	return truncateToWidth(colors.dim('─'.repeat(Math.max(0, width))), width);
}

export class PresetListPanel implements Component {
	private cursor: number;
	private readonly bodyRows: number;

	constructor(
		private readonly options: PresetListPanelOptions,
		private readonly colors: ThemeColors,
		private readonly done: (value: string | null) => void,
		terminalHeight: () => number = () => 24,
	) {
		this.bodyRows = Math.max(2, Math.min(8, terminalHeight() - 8));
		this.cursor = clamp(options.initialIndex ?? 0, options.items.length);
	}

	invalidate(): void {}

	private frame(
		width: number,
		title: string,
		body: string[],
		description: string,
		context: string,
		keys: string,
	): string[] {
		const row = rowFiller(width);
		const bodyLines = Array.from({ length: this.bodyRows }, (_, i) =>
			i < body.length ? row(body[i] ?? '') : row(''),
		);
		const lines: string[] = [
			truncateToWidth(this.colors.cyan(topBorder(TITLE, width)), width),
			row(this.colors.cyan(this.colors.bold(` ${title}`))),
			dividerLine(width, this.colors),
			...bodyLines,
			dividerLine(width, this.colors),
			row(this.colors.dim(` ${description}`)),
			row(this.colors.cyan(` ${context}`)),
			row(this.colors.dim(` ${keys}`)),
			truncateToWidth(bottomBorder(width), width),
		];
		return lines.map((line) => truncateToWidth(line, width));
	}

	render(width: number): string[] {
		const items = this.options.items;
		if (items.length === 0) {
			return this.frame(
				width,
				this.options.title,
				[this.colors.dim('没有可显示的条目')],
				this.options.hint ?? '没有可显示的条目',
				'当前没有可显示的条目；Esc 返回',
				this.options.keys ?? 'Esc 返回',
			);
		}
		this.cursor = clamp(this.cursor, items.length);
		const selected = items[this.cursor];
		if (!selected) return [];
		const visibleListRows = Math.max(1, Math.min(4, this.bodyRows - 1));
		const start = Math.max(
			0,
			Math.min(
				this.cursor - visibleListRows + 1,
				Math.max(0, items.length - visibleListRows),
			),
		);
		const body: string[] = [];
		for (let i = 0; i < visibleListRows; i++) {
			const index = start + i;
			const item = items[index];
			if (!item) {
				body.push('');
				continue;
			}
			const line = `${index === this.cursor ? '>' : ' '} ${item.label}`;
			body.push(index === this.cursor ? this.colors.cyan(this.colors.bold(line)) : line);
		}
		const detailRows = Math.max(0, this.bodyRows - visibleListRows);
		const detail = selected.detail ?? [];
		for (const line of fitDetail(detail, detailRows)) {
			body.push(line ? this.colors.dim(line) : '');
		}
		return this.frame(
			width,
			`${this.options.title}（${this.cursor + 1}/${items.length}）`,
			body,
			this.options.hint ?? '这里只展示证据与预览；写入前必须经过确认页',
			selected.hint ?? `已选：${selected.label}`,
			this.options.keys ?? '↑↓ 选择 · Enter 打开 · Esc 返回',
		);
	}

	handleInput(data: string): void {
		if (matchesKey(data, Key.ctrl('c'))) {
			this.done(null);
			return;
		}
		const items = this.options.items;
		if (items.length === 0) {
			if (
				matchesKey(data, Key.escape) ||
				matchesKey(data, Key.enter) ||
				matchesKey(data, Key.return)
			) {
				this.done(null);
			}
			return;
		}
		if (matchesKey(data, Key.up)) {
			this.cursor = (this.cursor - 1 + items.length) % items.length;
			return;
		}
		if (matchesKey(data, Key.down)) {
			this.cursor = (this.cursor + 1) % items.length;
			return;
		}
		if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
			const item = items[this.cursor];
			if (item) this.done(item.value);
			return;
		}
		if (matchesKey(data, Key.escape)) this.done(null);
	}
}

export interface PresetConfirmPanelOptions {
	title: string;
	details: string[];
	hint: string;
	/** 页脚第 2 行：确认的对象/后果 */
	context?: string;
	confirmLabel?: string;
	keys?: string;
}

/** 预览确认：默认焦点在「返回修改」，明确下移到确认项再 Enter 才会写入。 */
export class PresetConfirmPanel implements Component {
	private readonly bodyRows: number;
	private choice = 0;

	constructor(
		private readonly options: PresetConfirmPanelOptions,
		private readonly colors: ThemeColors,
		private readonly done: (confirmed: boolean) => void,
		terminalHeight: () => number = () => 24,
	) {
		this.bodyRows = Math.max(4, Math.min(8, terminalHeight() - 8));
	}

	invalidate(): void {}

	render(width: number): string[] {
		const row = rowFiller(width);
		const detailRows = Math.max(0, this.bodyRows - 2);
		const body = fitDetail(this.options.details, detailRows).map((line) =>
			line ? row(line) : row(''),
		);
		const options = ['返回修改', this.options.confirmLabel ?? '确认'].map((label, i) => {
			const line = `${i === this.choice ? '>' : ' '} ${label}`;
			return row(i === this.choice ? this.colors.cyan(this.colors.bold(line)) : line);
		});
		const lines = [
			truncateToWidth(this.colors.cyan(topBorder(TITLE, width)), width),
			row(this.colors.cyan(this.colors.bold(` ${this.options.title}`))),
			dividerLine(width, this.colors),
			...body,
			...options,
			dividerLine(width, this.colors),
			row(this.colors.dim(` ${this.options.hint}`)),
			row(this.colors.cyan(` ${this.options.context ?? `确认对象：${this.options.title}`}`)),
			row(
				this.colors.dim(` ${this.options.keys ?? '↑↓ 选择 · Enter 执行所选项 · Esc 返回'}`),
			),
			truncateToWidth(bottomBorder(width), width),
		];
		return lines.map((line) => truncateToWidth(line, width));
	}

	handleInput(data: string): void {
		if (matchesKey(data, Key.ctrl('c'))) {
			this.done(false);
			return;
		}
		if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
			this.choice = this.choice === 0 ? 1 : 0;
			return;
		}
		if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
			this.done(this.choice === 1);
			return;
		}
		if (matchesKey(data, Key.escape)) this.done(false);
	}
}

export type GovernanceTabId = 'prefs' | 'drifts' | 'undos';

export interface PresetGovernanceData {
	prefs: PresetPanelItem[];
	drifts: PresetPanelItem[];
	undos: PresetPanelItem[];
}

/** 顶部页签上的治理提示只统计可看的建议与漂移，不把旧撤销记录当待办。 */
export function governanceBadge(data: PresetGovernanceData): string {
	const parts: string[] = [];
	if (data.prefs.length > 0) parts.push(`建议 ${data.prefs.length}`);
	if (data.drifts.length > 0) parts.push(`漂移 ${data.drifts.length}`);
	return parts.join(' / ');
}

export interface PresetGovernanceView {
	tab: GovernanceTabId;
	cursors: Record<GovernanceTabId, number>;
}

export type PresetGovernancePanelResult =
	| { action: 'select'; value: string; view: PresetGovernanceView }
	| { action: 'open-preset'; view: PresetGovernanceView }
	| { action: 'close'; view: PresetGovernanceView };

const GOVERNANCE_TABS: Array<{ id: GovernanceTabId; label: string }> = [
	{ id: 'prefs', label: '建议' },
	{ id: 'drifts', label: '漂移' },
	{ id: 'undos', label: '撤销' },
];

const TAB_DESCRIPTION: Record<GovernanceTabId, string> = {
	prefs: '预设治理 · 偏好建议：只展示证据与预览；写入前必须确认',
	drifts: '预设治理 · 漂移报告：只展示差异与来源证据；仅可归因且可控时可停用',
	undos: '预设治理 · 撤销：只撤销该次改动，保留后续编辑；无法安全判断会拒绝',
};

function emptyGovernanceView(initial?: Partial<PresetGovernanceView>): PresetGovernanceView {
	return {
		tab: initial?.tab ?? 'prefs',
		cursors: {
			prefs: initial?.cursors?.prefs ?? 0,
			drifts: initial?.cursors?.drifts ?? 0,
			undos: initial?.cursors?.undos ?? 0,
		},
	};
}

/** preset 治理主视图：三个 tab 分别放偏好建议 / 漂移报告 / 撤销记录。 */
export class PresetGovernancePanel implements Component {
	private readonly bodyRows: number;
	private readonly view: PresetGovernanceView;

	constructor(
		private readonly data: PresetGovernanceData,
		private readonly colors: ThemeColors,
		private readonly done: (result: PresetGovernancePanelResult) => void,
		terminalHeight: () => number = () => 24,
		initial?: Partial<PresetGovernanceView>,
	) {
		this.bodyRows = Math.max(2, Math.min(8, terminalHeight() - 9));
		this.view = emptyGovernanceView(initial);
		if (!initial?.tab) {
			const firstNonEmpty = GOVERNANCE_TABS.find((t) => data[t.id].length > 0);
			this.view.tab = firstNonEmpty?.id ?? 'prefs';
		}
	}

	invalidate(): void {}

	getView(): PresetGovernanceView {
		return { tab: this.view.tab, cursors: { ...this.view.cursors } };
	}

	private snapshot(): PresetGovernanceView {
		return this.getView();
	}

	private currentItems(): PresetPanelItem[] {
		return this.data[this.view.tab];
	}

	private cursor(): number {
		const items = this.currentItems();
		const clamped = clamp(this.view.cursors[this.view.tab], items.length);
		this.view.cursors[this.view.tab] = clamped;
		return clamped;
	}

	private cycleTab(delta: number): void {
		const index = GOVERNANCE_TABS.findIndex((t) => t.id === this.view.tab);
		const next =
			GOVERNANCE_TABS[(index + delta + GOVERNANCE_TABS.length) % GOVERNANCE_TABS.length]!;
		this.view.tab = next.id;
		this.cursor();
	}

	private tabBar(): string {
		return GOVERNANCE_TABS.map((tab) => {
			const count = this.data[tab.id].length;
			const label = `${tab.label}(${count})`;
			return tab.id === this.view.tab
				? this.colors.cyan(this.colors.bold(`[${label}]`))
				: this.colors.dim(label);
		}).join('  ');
	}

	render(width: number): string[] {
		const row = rowFiller(width);
		const active = GOVERNANCE_TABS.find((t) => t.id === this.view.tab) ?? GOVERNANCE_TABS[0]!;
		const items = this.currentItems();
		const cursor = this.cursor();
		const selected = items[cursor];
		const visibleListRows = Math.max(1, Math.min(4, this.bodyRows - 1));
		const body: string[] = [];
		if (items.length === 0) {
			body.push(this.colors.dim(`当前没有${active.label}（Tab/←→ 查看其他页）`));
		} else {
			const start = Math.max(
				0,
				Math.min(cursor - visibleListRows + 1, Math.max(0, items.length - visibleListRows)),
			);
			for (let i = 0; i < visibleListRows; i++) {
				const item = items[start + i];
				if (!item) {
					body.push('');
					continue;
				}
				const line = `${start + i === cursor ? '>' : ' '} ${item.label}`;
				body.push(start + i === cursor ? this.colors.cyan(this.colors.bold(line)) : line);
			}
			const detailRows = Math.max(0, this.bodyRows - visibleListRows);
			for (const line of fitDetail(selected?.detail ?? [], detailRows)) {
				body.push(line ? this.colors.dim(line) : '');
			}
		}
		const bodyLines = Array.from({ length: this.bodyRows }, (_, i) =>
			i < body.length ? row(body[i] ?? '') : row(''),
		);
		const context = selected
			? `（${cursor + 1}/${items.length}）${selected.hint ?? `已选：${selected.label}`}`
			: `当前没有${active.label}；Tab/←→ 切换其他页`;
		const lines: string[] = [
			truncateToWidth(this.colors.cyan(topBorder(TITLE, width)), width),
			row(` ${this.topTabBar(false)}`),
			row(` ${this.tabBar()}`),
			dividerLine(width, this.colors),
			...bodyLines,
			dividerLine(width, this.colors),
			row(this.colors.dim(` ${TAB_DESCRIPTION[this.view.tab]}`)),
			row(this.colors.cyan(` ${context}`)),
			row(this.colors.dim(' ↑↓ 选择 · Enter 打开 · ←→ 分类 · Tab 主页面 · Esc 关闭')),
			truncateToWidth(bottomBorder(width), width),
		];
		return lines.map((line) => truncateToWidth(line, width));
	}

	private topTabBar(activePreset: boolean): string {
		const badge = governanceBadge(this.data);
		const governance = badge ? `治理 · ${badge}` : '治理';
		const presetLabel = activePreset ? `[预设]` : '预设';
		const governanceLabel = activePreset ? governance : `[${governance}]`;
		return [presetLabel, governanceLabel]
			.map((label, i) => {
				const active = (i === 1) === !activePreset;
				return active ? this.colors.cyan(this.colors.bold(label)) : this.colors.dim(label);
			})
			.join('  ');
	}

	handleInput(data: string): void {
		if (matchesKey(data, Key.ctrl('c'))) {
			this.done({ action: 'close', view: this.snapshot() });
			return;
		}
		if (matchesKey(data, 'shift+tab') || matchesKey(data, Key.tab)) {
			this.done({ action: 'open-preset', view: this.snapshot() });
			return;
		}
		if (matchesKey(data, Key.left)) {
			this.cycleTab(-1);
			return;
		}
		if (matchesKey(data, Key.right)) {
			this.cycleTab(1);
			return;
		}
		const items = this.currentItems();
		const cursor = this.cursor();
		if (matchesKey(data, Key.up)) {
			if (items.length > 0) {
				this.view.cursors[this.view.tab] = (cursor - 1 + items.length) % items.length;
			}
			return;
		}
		if (matchesKey(data, Key.down)) {
			if (items.length > 0) {
				this.view.cursors[this.view.tab] = (cursor + 1) % items.length;
			}
			return;
		}
		if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) {
			const item = items[cursor];
			if (item) {
				this.done({ action: 'select', value: item.value, view: this.snapshot() });
			}
			return;
		}
		if (matchesKey(data, Key.escape)) {
			this.done({ action: 'close', view: this.snapshot() });
		}
	}
}

/** 底部主视图列表：返回选中值；Esc / 免确认收口返回 null。 */
export async function showPresetListPanel(
	ctx: ExtensionContext,
	options: PresetListPanelOptions,
): Promise<string | null> {
	// dialog-source: human preset 治理/锁定项面板入口，仅人类主动调用（ADR-0161 B 类）
	const picked = await ctx.ui.custom<string | null>(
		(tui, theme, _kb, done) =>
			new PresetListPanel(options, makeThemeColors(theme), done, () => tui.terminal.rows),
	);
	return picked ?? null;
}

/** 底部主视图确认：Enter 确认，Esc / 取消 / 免确认收口返回 false。 */
export async function showPresetConfirmPanel(
	ctx: ExtensionContext,
	options: PresetConfirmPanelOptions,
): Promise<boolean> {
	// dialog-source: human preset 治理确认入口，仅人类主动调用（ADR-0161 B 类）
	const confirmed = await ctx.ui.custom<boolean>(
		(tui, theme, _kb, done) =>
			new PresetConfirmPanel(options, makeThemeColors(theme), done, () => tui.terminal.rows),
	);
	return confirmed === true;
}

/** 治理主视图（带 tab），返回选中值/打开预设/关闭与最新视图状态。 */
export async function showPresetGovernancePanel(
	ctx: ExtensionContext,
	data: PresetGovernanceData,
	initial?: Partial<PresetGovernanceView>,
): Promise<PresetGovernancePanelResult | null> {
	// dialog-source: human preset 治理入口，仅人类主动调用（ADR-0161 B 类）
	const result = await ctx.ui.custom<PresetGovernancePanelResult>(
		(tui, theme, _kb, done) =>
			new PresetGovernancePanel(
				data,
				makeThemeColors(theme),
				done,
				() => tui.terminal.rows,
				initial,
			),
	);
	return result ?? null;
}
