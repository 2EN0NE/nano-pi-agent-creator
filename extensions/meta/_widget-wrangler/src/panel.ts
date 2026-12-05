/**
 * `/wrangle` 面板 —— Panel + List + Empty（ADR-0139 D1/D2/D6）。
 *
 * 键位（§3.6 硬规矩）：`Space` 切换显示、`↑↓` 选择、`/` 进过滤、`Esc` 关闭；
 * `Enter` 不绑定动作（本面板没有下一层），避免「Enter 被当成开关」。
 * 过滤态下 `Esc` 先清过滤，退到普通态仍是 `Esc` 关闭。
 */
import { Key, matchesKey, truncateToWidth, type Component } from '@earendil-works/pi-tui';
import {
	bottomBorder,
	renderLabeledRow,
	topBorder,
	type LabeledRow,
	type PanelTheme,
} from '@zenone/pi-tui-helpers';

/** 一行：名字 / 类别 / 状态词（已启用 / 已停用 / 不可用），行形态见 `renderLabeledRow`。 */
export interface WranglerRow extends LabeledRow {
	key: string;
}

const PANEL_TITLE = '── Widget Wrangler ';
const NAME_WIDTH_MAX = 22;
const CATEGORY_WIDTH = 14;

export class WranglerPanel implements Component {
	private selected = 0;
	private filter = '';
	private filtering = false;
	private rows: WranglerRow[] = [];

	constructor(
		private readonly tui: { requestRender: () => void; terminal: { rows: number } },
		private readonly theme: PanelTheme,
		private readonly readRows: () => WranglerRow[],
		private readonly onToggle: (key: string) => void,
		private readonly onClose: () => void,
	) {}

	invalidate(): void {}

	/** 供帮助面板判定是否让出 `?`（过滤输入中，`?` 是文字）。 */
	helpAvailable(): boolean {
		return !this.filtering;
	}

	render(width: number): string[] {
		const th = this.theme;
		this.rows = this.visible();
		this.selected = Math.min(this.selected, Math.max(0, this.rows.length - 1));

		const lines: string[] = [];
		lines.push(truncateToWidth(th.fg('accent', th.bold(topBorder(PANEL_TITLE, width))), width));
		if (this.filtering) {
			lines.push(truncateToWidth(` ${th.fg('muted', '过滤：')}${this.filter}`, width));
		}

		const viewport = Math.max(3, Math.min(this.rows.length, this.tui.terminal.rows - 7));
		const total = this.readRows().length;
		if (total === 0) {
			lines.push(truncateToWidth(` ${th.fg('dim', '没有注册的小组件或状态栏')}`, width));
		} else if (this.rows.length === 0) {
			lines.push(
				truncateToWidth(` ${th.fg('dim', `没有匹配「${this.filter}」的条目`)}`, width),
			);
		} else {
			const first = Math.max(0, Math.min(this.selected, this.rows.length - viewport));
			const nameWidth = Math.min(NAME_WIDTH_MAX, Math.max(8, Math.floor(width * 0.35)));
			for (let i = first; i < Math.min(first + viewport, this.rows.length); i++) {
				const selected = i === this.selected;
				const line = renderLabeledRow(this.rows[i], {
					nameWidth,
					categoryWidth: CATEGORY_WIDTH,
					selected,
				});
				lines.push(truncateToWidth(selected ? th.fg('accent', line) : line, width));
			}
		}

		lines.push('');
		// 动作标记在前（窄宽度先保动作，再保导航键）
		const mark = th.fg('accent', 'Space 显示/隐藏');
		const nav = this.filtering
			? th.fg('dim', ' · Esc 清过滤')
			: th.fg('dim', ' · / 过滤 · Esc 关闭');
		lines.push(truncateToWidth(` ${mark}${nav}`, width));
		lines.push(truncateToWidth(th.fg('accent', bottomBorder(width)), width));
		return lines;
	}

	handleInput(data: string): void {
		this.rows = this.visible();
		if (this.filtering) {
			if (matchesKey(data, Key.escape)) {
				this.filter = '';
				this.filtering = false;
				this.selected = 0;
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, Key.backspace) || matchesKey(data, Key.delete)) {
				this.filter = this.filter.slice(0, -1);
				this.selected = 0;
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
				this.move(data);
				return;
			}
			// 可打印字符进过滤串（含空格，空格在过滤态是文字而非切换）
			if (data.length === 1 && data >= ' ' && data !== '\x7f') {
				this.filter += data;
				this.selected = 0;
				this.tui.requestRender();
			}
			return;
		}

		if (matchesKey(data, Key.escape)) {
			this.onClose();
			return;
		}
		if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
			this.move(data);
			return;
		}
		if (data === '/') {
			this.filtering = true;
			this.filter = '';
			this.selected = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.space)) {
			const row = this.rows[this.selected];
			if (row) this.onToggle(row.key);
			this.tui.requestRender();
		}
	}

	private move(data: string): void {
		if (matchesKey(data, Key.up)) this.selected = Math.max(0, this.selected - 1);
		else this.selected = Math.min(Math.max(0, this.rows.length - 1), this.selected + 1);
		this.tui.requestRender();
	}

	private visible(): WranglerRow[] {
		const all = this.readRows();
		if (!this.filter) return all;
		const needle = this.filter.toLowerCase();
		return all.filter(
			(row) =>
				row.name.toLowerCase().includes(needle) ||
				row.category.toLowerCase().includes(needle),
		);
	}
}
