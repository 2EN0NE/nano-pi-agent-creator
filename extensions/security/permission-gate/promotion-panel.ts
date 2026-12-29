/**
 * permission-gate — 提升建议列表与撤销确认的底部主视图面板（ADR-0139 D2 / SPEC-0008）。
 *
 * 与提升卡片一致：顶边框/标题/当前页签/选中项用主题强调色，次要说明 dim；
 * 纯横线边框、固定行数、`matchesKey` 键位、逐行 `truncateToWidth`；
 * 不使用 `pi-selector` 的悬浮选择框/确认框。写配置仍由调用方在确认后执行。
 */

import { Key, matchesKey, truncateToWidth, type Component } from '@earendil-works/pi-tui';
import { bottomBorder, topBorder, type ThemeColors } from '@zenone/pi-tui-helpers';

export interface PromotionListItem {
	id: string;
	label: string;
	detail: string[];
	/** 选中项上下文（页脚第 2 行）：现在能对它做什么 */
	hint?: string;
}

export type PromotionTabId = 'pending' | 'promoted';

export interface PromotionListData {
	pending: PromotionListItem[];
	promoted: PromotionListItem[];
}

export interface PromotionView {
	tab: PromotionTabId;
	cursors: Record<PromotionTabId, number>;
}

export type PromotionListResult =
	| { action: 'select'; id: string; view: PromotionView }
	| { action: 'close'; view: PromotionView };

const TITLE = '── permission-gate · 提升建议 ';
const TABS: Array<{ id: PromotionTabId; label: string }> = [
	{ id: 'pending', label: '待看' },
	{ id: 'promoted', label: '已采纳' },
];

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

function emptyPromotionView(initial?: Partial<PromotionView>): PromotionView {
	return {
		tab: initial?.tab ?? 'pending',
		cursors: {
			pending: initial?.cursors?.pending ?? 0,
			promoted: initial?.cursors?.promoted ?? 0,
		},
	};
}

export class PromotionListPanel implements Component {
	private readonly bodyRows: number;
	private readonly view: PromotionView;

	constructor(
		private readonly data: PromotionListData,
		private readonly colors: ThemeColors,
		private readonly done: (result: PromotionListResult) => void,
		terminalHeight: () => number = () => 24,
		initial?: Partial<PromotionView>,
	) {
		this.bodyRows = Math.max(2, Math.min(8, terminalHeight() - 8));
		this.view = emptyPromotionView(initial);
	}

	invalidate(): void {}

	getView(): PromotionView {
		return { tab: this.view.tab, cursors: { ...this.view.cursors } };
	}

	private snapshot(): PromotionView {
		return this.getView();
	}

	private currentItems(): PromotionListItem[] {
		return this.data[this.view.tab];
	}

	private cursor(): number {
		const items = this.currentItems();
		const clamped = clamp(this.view.cursors[this.view.tab], items.length);
		this.view.cursors[this.view.tab] = clamped;
		return clamped;
	}

	private cycleTab(delta: number): void {
		const index = TABS.findIndex((t) => t.id === this.view.tab);
		const next = TABS[(index + delta + TABS.length) % TABS.length]!;
		this.view.tab = next.id;
		this.cursor();
	}

	private tabBar(): string {
		const parts = TABS.map((tab) => {
			const label = `${tab.label}(${this.data[tab.id].length})`;
			return tab.id === this.view.tab
				? this.colors.cyan(this.colors.bold(`[${label}]`))
				: this.colors.dim(label);
		}).join('  ');
		return parts;
	}

	render(width: number): string[] {
		const row = rowFiller(width);
		const active = TABS.find((t) => t.id === this.view.tab) ?? TABS[0]!;
		const items = this.currentItems();
		const cursor = this.cursor();
		const selected = items[cursor];
		const visibleListRows = Math.max(1, Math.min(4, this.bodyRows - 1));
		const body: string[] = [];
		if (items.length === 0) {
			body.push(
				this.colors.dim(
					active.id === 'pending'
						? '当前没有待看建议（Tab/←→ 查看「已采纳」）'
						: '还没有已采纳条目（Tab/←→ 返回「待看」）',
				),
			);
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
			: `当前没有${active.label}条目；Tab/←→ 切换页签`;
		const lines: string[] = [
			truncateToWidth(this.colors.cyan(topBorder(TITLE, width)), width),
			row(` 提升建议  ${this.tabBar()}`),
			dividerLine(width, this.colors),
			...bodyLines,
			dividerLine(width, this.colors),
			row(this.colors.dim(' 重复放行只是证据，不代表已授权未来请求。')),
			row(this.colors.cyan(` ${context}`)),
			row(this.colors.dim(' ↑↓ 选择 · Enter 详情 · Tab/←→ 切页 · Esc 返回设置')),
			truncateToWidth(bottomBorder(width), width),
		];
		return lines.map((line) => truncateToWidth(line, width));
	}

	handleInput(data: string): void {
		if (matchesKey(data, Key.ctrl('c'))) {
			this.done({ action: 'close', view: this.snapshot() });
			return;
		}
		if (matchesKey(data, 'shift+tab') || matchesKey(data, Key.left)) {
			this.cycleTab(-1);
			return;
		}
		if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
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
			if (item) this.done({ action: 'select', id: item.id, view: this.snapshot() });
			return;
		}
		if (matchesKey(data, Key.escape)) {
			this.done({ action: 'close', view: this.snapshot() });
		}
	}
}

export interface PromotionConfirmOptions {
	title: string;
	details: string[];
	hint: string;
	/** 页脚第 2 行：确认的对象/后果 */
	context?: string;
	confirmLabel?: string;
	keys?: string;
}

/** 预览确认：默认焦点在「返回修改」，明确下移到确认项再 Enter 才会写入。 */
export class PromotionConfirmPanel implements Component {
	private readonly bodyRows: number;
	private choice = 0;

	constructor(
		private readonly options: PromotionConfirmOptions,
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
		const confirmLabel = this.options.confirmLabel ?? '确认';
		const options = ['返回修改', confirmLabel].map((label, i) => {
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
