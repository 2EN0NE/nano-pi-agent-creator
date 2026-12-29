/**
 * `/pricing` 面板：当前判定 + 本会话计数 + 规则列表，可在面板内编辑（ADR-0150 D10）。
 *
 * TUI 约定（ADR-0084）：纯横线边框、无竖线、禁双宽 emoji、每行过 `truncateToWidth`、
 * 方向键一律 `matchesKey`、字母键用 `data.toLowerCase()`。编辑动作本身由 `actions.ts` 承担，
 * 面板只负责选中项与派发 —— 因此 headless 测试可以直接注入假的动作回调。
 */

import { Key, matchesKey, truncateToWidth, type Component } from '@earendil-works/pi-tui';
import { bottomBorder, topBorder } from '@zenone/pi-tui-helpers';

export interface Styler {
	accent(text: string): string;
	dim(text: string): string;
	muted(text: string): string;
	bold(text: string): string;
}

export interface RuleRow {
	id: string;
	builtin: boolean;
	factor: number;
	/** 匹配摘要，如 `/deepseek/` 或 `/deepseek/ @cli-proxy-api` */
	match: string;
	disabled: boolean;
	/** 编译失败（配置里写得进、运行时被跳过）——列表必须自己说出来，否则「已启用」是谎话 */
	broken?: boolean;
}

export interface PricingCounters {
	/** 实际改写了 `usage.cost` 的次数（高峰与零价目不在这里，见 ADR-0150 D9） */
	rewritten: number;
	missed: number;
	/** 起止两端生效 factor 不同、已在状态行提醒过的消息数（ADR-0150 D13） */
	crossed: number;
}

/**
 * 除规则行以外的固定行数：顶框 / 当前 / 判定 / 计数 / 空行 / 「规则」/ 配置 / 键位 / 底框。
 * 仅供 {@link PricingPanel.visibleRules} 算窗口用。
 */
const FIXED_LINES = 9;

/**
 * 状态词只在这里判一次：面板与文本回显必须同一口径 —— 编译失败的规则说「已启用」就是谎话
 * （ADR-0150 D9/D10）。
 */
export function ruleStateLabel(row: RuleRow): '配置有误' | '已停用' | '已启用' {
	if (row.broken === true) return '配置有误';
	return row.disabled ? '已停用' : '已启用';
}

export interface PricingView {
	/** 规则时区下的当前时刻 */
	local: string;
	/** 判定摘要，如 `空闲 ×0.5` 或 `未命中任何规则` */
	verdict: string;
	/** 判定依据，如 `deepseek-time-of-day · outside-window` */
	detail: string;
	counters: PricingCounters;
	/** 最近一条跨时段消息的摘要（`11:58 ×1 → 12:30 ×0.5`）；不单占一行，接在计数行尾 */
	lastCross?: string;
	rules: RuleRow[];
	configPath: string;
}

export interface PricingPanelDeps {
	view(): PricingView;
	onEdit(rule: RuleRow): Promise<void>;
	onToggle(rule: RuleRow): Promise<void>;
	onDelete(rule: RuleRow): Promise<void>;
	onAdd(): Promise<void>;
	onClose(): void;
	/**
	 * 终端行数（`ctx.ui.custom` 的组件只拿到宽度，行数由调用方注入）。
	 * 缺省或返回非正数时不裁剪，保持 headless 用例与无行数概念的调用方原行为。
	 */
	maxRows?(): number;
	/** 动作完成后重绘（真实 TUI 传 `tui.requestRender`，headless 传 noop） */
	refresh(): void;
	/**
	 * 动作抛异常时的唯一出口。面板不能把异常往上抛：调用点是 `void this.run(...)`，
	 * 冒泡出去就是未捕获 rejection（Node 默认会终止进程），而这里是一个能安全
	 * 把错误转成用户可见提示的边界。
	 */
	onError?(error: unknown): void;
	styler: Styler;
}

export class PricingPanel implements Component {
	private cursor = 0;
	private busy = false;

	constructor(private readonly deps: PricingPanelDeps) {}

	private rows(): RuleRow[] {
		return this.deps.view().rules;
	}

	/**
	 * 规则列表最多显示几行。固定行共 {@link FIXED_LINES} 行，溢出时再固定留 1 行提示 ——
	 * 不做这一步的话，终端装不下的规则会在渲染时被静默截掉，用户看不出「还有几条」。
	 */
	private visibleRules(): number {
		const maxRows = this.deps.maxRows?.();
		if (maxRows === undefined || !Number.isFinite(maxRows) || maxRows <= 0) {
			return Number.POSITIVE_INFINITY;
		}
		return Math.max(1, maxRows - FIXED_LINES - 1);
	}

	private selected(): RuleRow | undefined {
		const rows = this.rows();
		if (rows.length === 0) return undefined;
		return rows[Math.min(this.cursor, rows.length - 1)];
	}

	/** 无缓存渲染状态：主题变更时 pi 调它，这里只需让它能返回（`Component` 契约） */
	invalidate(): void {
		// 面板每次 render 现算，没有需要丢弃的缓存
	}

	render(width: number): string[] {
		const { styler } = this.deps;
		const view = this.deps.view();
		const lines: string[] = [];

		lines.push(topBorder('动态定价', width));
		lines.push(`  当前 ${view.local}`);
		lines.push(
			`  判定 ${styler.accent(view.verdict)}${view.detail ? ` · ${styler.dim(view.detail)}` : ''}`,
		);
		const crossNote = view.lastCross
			? ` ${styler.dim(`· 跨时段 ${view.lastCross}（按开始时刻计）`)}`
			: '';
		lines.push(
			`  计数 改写 ${view.counters.rewritten} / 未命中 ${view.counters.missed} / 跨时段 ${view.counters.crossed}${crossNote}`,
		);
		lines.push('');
		lines.push(`  ${styler.bold('规则')}`);

		const rows = view.rules;
		const limit = this.visibleRules();
		if (rows.length === 0) {
			lines.push(`  ${styler.muted('（没有规则：内置规则被禁用，配置里也没有自定义规则）')}`);
		} else {
			const selectedIndex = Math.min(this.cursor, rows.length - 1);
			// 窗口跟着选中项走：否则按 ↓ 到底后光标会跑出可视区，用户看不到自己在哪一行
			const start = Number.isFinite(limit)
				? Math.min(
						Math.max(0, selectedIndex - Math.floor(limit / 2)),
						Math.max(0, rows.length - limit),
					)
				: 0;
			const end = Number.isFinite(limit) ? Math.min(rows.length, start + limit) : rows.length;
			for (const [offset, row] of rows.slice(start, end).entries()) {
				const index = start + offset;
				const cursor = index === selectedIndex ? '>' : ' ';
				const tag = row.builtin ? '[内置]' : '[自定义]';
				const state = ruleStateLabel(row);
				const muted = state !== '已启用';
				const line =
					`  ${cursor} ${tag} ${row.id}  ${row.match}  ×${row.factor}` +
					(muted ? `  ${styler.muted(state)}` : `  ${styler.dim(state)}`);
				lines.push(index === selectedIndex ? styler.accent(line) : line);
			}
			if (start > 0 || end < rows.length) {
				lines.push(
					`  ${styler.muted(`… 第 ${start + 1}-${end} 条 / 共 ${rows.length} 条（↑↓ 翻动）`)}`,
				);
			}
		}

		// 配置行在前、键位行在后：`withPluginHelp` 把 `? 帮助` 注在底框上一行（即键位行）
		lines.push(`  ${styler.muted(`配置 ${view.configPath}`)}`);
		lines.push(
			`  ${styler.muted('↑↓ 选择  Enter 编辑  Space 启停  n 新增  d 删除  Esc 关闭')}`,
		);
		lines.push(bottomBorder(width));

		return lines.map((line) => truncateToWidth(line, width));
	}

	handleInput(data: string): void {
		if (matchesKey(data, 'escape') || matchesKey(data, 'esc')) {
			this.deps.onClose();
			return;
		}

		const rows = this.rows();
		if (matchesKey(data, 'up')) {
			if (rows.length > 0) this.cursor = (this.cursor - 1 + rows.length) % rows.length;
			return;
		}
		if (matchesKey(data, 'down')) {
			if (rows.length > 0) this.cursor = (this.cursor + 1) % rows.length;
			return;
		}

		const key = data.toLowerCase();
		const selected = this.selected();

		if (key === 'n') {
			void this.run(() => this.deps.onAdd());
			return;
		}
		if (matchesKey(data, Key.space) && selected) {
			void this.run(() => this.deps.onToggle(selected));
			return;
		}
		if (key === 'd' && selected) {
			void this.run(() => this.deps.onDelete(selected));
			return;
		}
		if ((matchesKey(data, 'enter') || matchesKey(data, 'return')) && selected) {
			void this.run(() => this.deps.onEdit(selected));
		}
	}

	/** 动作期间屏蔽重复按键（避免连按弹出多层对话框）；完成后重绘并夹住光标 */
	private async run(action: () => Promise<void>): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		try {
			await action();
		} catch (error) {
			// 边界转换：动作失败不能静默，也不能变成进程退出——交给出错出口呈现
			this.deps.onError?.(error);
		} finally {
			this.busy = false;
			const rows = this.rows();
			if (rows.length === 0) this.cursor = 0;
			else this.cursor = Math.min(this.cursor, rows.length - 1);
			this.deps.refresh();
		}
	}
}
