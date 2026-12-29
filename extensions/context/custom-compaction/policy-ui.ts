/**
 * 策略面板（ADR-0109 D12 / ADR-0112）：三个一级页 + 条件行详情二级页。
 *
 * 纯渲染 + 键盘导航（无 Pi 运行时依赖，可 headless 测试）。交互契约：
 *  - ←/→ 切换 tab（决策表 / 方法库 / 设置），↑/↓ 选择条目，Esc/q 关闭
 *  - 键位语义（docs/ui/template-ui/tui-interaction-patterns.md §3.6）：**Enter 只负责「进入/编辑」，
 *    改变状态一律用 Space**（方法入库/出库、自动压缩开关）
 *  - 重入保持视图（§3.7）：`getView()` / 构造参数 `initial`，含二级页栈
 *  - 自解释页脚（§3.8）：说明 / 选中项上下文 / 键位；**条目行只写"是什么+当前值"**（ADR-0112 D9）
 *
 * 遵守 TUI 铁律（docs/ui/template-ui/AGENTS.md）：
 *  - 标题行固定文案；内容行每行 truncateToWidth + visibleWidth；单页高度恒定（滚动视口）
 *  - 纯横线边框；无 emoji / 双宽图标；键位判定一律 matchesKey
 */

import {
	Key,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
} from '@earendil-works/pi-tui';
import { bottomBorder, makeThemeColors, topBorder } from '@zenone/pi-tui-helpers';
import type { Theme } from '@earendil-works/pi-coding-agent';
import { deleteMethodCommand, type MethodScope } from './delete-method-menu.js';

export type PolicyTab = 'table' | 'methods' | 'settings';

/** 条件行可编辑的维度（ADR-0112 D6：8 维 + 目标方法） */
export type ConditionDim =
	| 'minPercent'
	| 'maxPercent'
	| 'minTokens'
	| 'maxTokens'
	| 'remainingBelow'
	| 'model'
	| 'complexity'
	| 'eventAccelerated';

export type ConditionWhen = Partial<Record<ConditionDim, string | number | boolean>>;

export interface PolicyRowView {
	index: number;
	text: string;
	/** 被前面的命中行遮蔽（永远走不到） */
	masked: boolean;
	/** 引用的方法不可用/不在候选集：这条规则现在等于哑弹，必须在界面上说清 */
	missing?: boolean;
	/** 目标方法 id（详情页要用） */
	use: string;
	/** 生效层的方法名；方法库可能正在编辑另一层。 */
	methodLabel?: string;
	/** 原始条件（详情页要逐维展示/编辑） */
	when?: ConditionWhen;
}

export interface PolicyMethodView {
	id: string;
	label: string;
	executor: string;
	loss: string;
	cost: string;
	candidate: boolean;
	/** 一句话说明"这个方法到底怎么压"（面板里"Smart 压缩是啥"就靠它） */
	desc?: string;
	/** 被多少条条件行引用（决策表 ←→ 方法库 的可见关联） */
	usedBy?: number;
	/** 执行体缺失（外部适配器没装）：选了也压不了 */
	unavailable?: boolean;
	/** 执行体类型：external 时在选中行给出 adapter 出口（ADR-0112 D8） */
	kind?: 'llm' | 'passthrough' | 'external';
	promptPreview?: string;
	deleteScope?: MethodScope;
}

export interface PolicyPanelData {
	grouped?: boolean;
	/** 决策链预览：用量 → 命中行 → base plan → 判定模型 → 门 */
	preview: string;
	rows: PolicyRowView[];
	fallback: string;
	methods: PolicyMethodView[];
	methodsReadOnly?: boolean;
	settings: Array<{ key: string; label: string; value: string }>;
	advisorSummary: string;
	enabled: boolean;
	/** 内嵌 adapter 技能是否可见（ADR-0112 D8：两态文案） */
	adapterSkill?: { name: string; available: boolean };
	/** 规则提升待看数量；有值时规则页提供可选中入口 */
	promotionCount?: number;
}

export type PolicyAction =
	| { type: 'close' }
	| { type: 'edit-threshold'; index: number }
	| { type: 'edit-target'; index: number }
	| { type: 'edit-condition'; index: number; dim: ConditionDim }
	| { type: 'clear-condition'; index: number; dim: ConditionDim }
	| { type: 'repair-row'; index: number }
	| { type: 'jump-to-method'; methodId: string }
	| { type: 'reorder-row'; index: number; delta: -1 | 1 }
	| { type: 'delete-row'; index: number }
	| { type: 'add-row' }
	| { type: 'toggle-candidate'; methodId: string }
	| { type: 'edit-method'; methodId: string }
	| { type: 'create-method' }
	| { type: 'show-delete-command'; command: string }
	| { type: 'advisor'; toggle?: boolean }
	| { type: 'advisor-help' }
	| { type: 'migrate-model-groups' }
	| { type: 'toggle-enabled' }
	| {
			type: 'set-gate';
			key: 'minMessagesSinceCompact' | 'cooldownMs' | 'maxConsecutiveIneffective';
	  }
	| { type: 'set-fallback' }
	| { type: 'switch-layer' }
	| { type: 'history' }
	| { type: 'open-promotion' }
	| { type: 'adapter-template'; methodId: string };

/** 二级页栈条目（ADR-0112 D6）：目前只有"条件行详情" */
export interface RowDetailEntry {
	kind: 'row-detail';
	index: number;
	selected: number;
}

/**
 * 视图状态（跨面板重入保留，docs/ui/template-ui/tui-interaction-patterns.md §3.7）：
 * 每次动作后 `openPolicyPanel` 会重新 `ctx.ui.custom()` 构造组件，
 * 不带上这个状态就会「按一下 Space 跳回第一个 tab、光标回到第一行」。
 */
export interface PolicyPanelView {
	tab: PolicyTab;
	/** 每个 tab 各记一份选中下标（切回来时不该丢位置） */
	selected: Record<PolicyTab, number>;
	/** 二级页栈：保留"从哪进、选到第几项" */
	stack?: RowDetailEntry[];
	/** 一次性焦点：进方法库时选中该方法（ADR-0112 D4 双向定位），消费后丢弃 */
	focusMethodId?: string;
	browseEffectiveMethods?: boolean;
}

export function defaultPanelView(): PolicyPanelView {
	return { tab: 'table', selected: { table: 0, methods: 0, settings: 0 }, stack: [] };
}

const TABS: Array<{ tab: PolicyTab; label: string }> = [
	{ tab: 'table', label: '决策表' },
	{ tab: 'methods', label: '方法库' },
	{ tab: 'settings', label: '设置' },
];

/** 详情页的维度顺序与显示名（ADR-0112 D6：8 维；行内不写操作提示） */
const DIMS: Array<{ dim: ConditionDim; label: string }> = [
	{ dim: 'minPercent', label: '用量 ≥' },
	{ dim: 'maxPercent', label: '用量 ≤' },
	{ dim: 'minTokens', label: 'token ≥' },
	{ dim: 'maxTokens', label: 'token ≤' },
	{ dim: 'remainingBelow', label: '剩余窗口 <' },
	{ dim: 'model', label: '模型 ~' },
	{ dim: 'complexity', label: '复杂度' },
	{ dim: 'eventAccelerated', label: '事件加速' },
];

/** 视口上限：超出的条目滚动显示（一级列表必须带滚动上限） */
const VIEWPORT = 6;
/** 页脚固定三行（§3.8）：本页说明 / 选中项上下文 / 键位 */
const FOOTER_ROWS = 3;
const CHROME_ROWS = 7;
export const PANEL_ROWS = CHROME_ROWS + VIEWPORT + FOOTER_ROWS;
/** 详情页内容块行数：8 维 + 分隔 + 目标方法 */
const DETAIL_VIEWPORT = DIMS.length + 1;

export class PolicyPanelComponent implements Component {
	private data: PolicyPanelData;
	private onDone: (action: PolicyAction) => void;
	private tab: PolicyTab = 'table';
	private browseEffectiveMethods = false;
	private selectedByTab: Record<PolicyTab, number> = { table: 0, methods: 0, settings: 0 };
	/** 二级页栈：非空时渲染栈顶页，Esc 逐级返回（§3.7） */
	private stack: RowDetailEntry[] = [];

	private dim!: (s: string) => string;
	private bold!: (s: string) => string;
	private cyan!: (s: string) => string;
	private green!: (s: string) => string;
	private yellow!: (s: string) => string;
	private gray!: (s: string) => string;

	private cachedWidth?: number;
	private cachedHeight?: number;
	private cachedLines?: string[];

	constructor(
		data: PolicyPanelData,
		onDone: (action: PolicyAction) => void,
		theme: Theme,
		initial?: PolicyPanelView,
		private readonly terminalHeight: () => number = () => 24,
	) {
		this.data = data;
		this.onDone = onDone;
		Object.assign(this, makeThemeColors(theme));
		if (initial) {
			this.tab = initial.tab;
			this.browseEffectiveMethods = initial.browseEffectiveMethods === true;
			this.selectedByTab = { ...this.selectedByTab, ...initial.selected };
			this.stack = [...(initial.stack ?? [])];
			if (initial.focusMethodId) {
				const index = this.data.methods.findIndex((m) => m.id === initial.focusMethodId);
				if (index >= 0) this.selectedByTab.methods = index;
			}
		}
		this.clampSelection();
	}

	/** 当前视图状态——调用方在面板关闭后读它，下次构造时原样传回 */
	getView(): PolicyPanelView {
		return {
			tab: this.tab,
			selected: { ...this.selectedByTab },
			stack: [...this.stack],
			...(this.browseEffectiveMethods ? { browseEffectiveMethods: true } : {}),
		};
	}

	/** 面板是否停在二级页（调用方据此判断 Esc 的语义） */
	inDetail(): boolean {
		return this.stack.length > 0;
	}

	private get selected(): number {
		return this.selectedByTab[this.tab];
	}

	private set selected(v: number) {
		this.selectedByTab[this.tab] = v;
	}

	private get detail(): RowDetailEntry | undefined {
		return this.stack.at(-1);
	}

	clampSelection(): void {
		this.selected = this.clamp(this.selected, this.items());
		const d = this.detail;
		if (d) d.selected = this.clamp(d.selected, DIMS.length + 1);
	}

	private clamp(v: number, n: number): number {
		return n === 0 ? 0 : Math.min(Math.max(0, v), n - 1);
	}

	private items(): number {
		if (this.tab === 'table') {
			return this.data.rows.length + (this.data.promotionCount !== undefined ? 1 : 0);
		}
		if (this.tab === 'methods') return this.data.methods.length;
		return this.data.settings.length;
	}

	handleInput(input: string): void {
		// 二级页优先：Esc 在这里是"返回上一级"，不是关闭面板（§3.7 B）
		if (this.detail) {
			this.handleDetailInput(input);
			return;
		}
		if (this.isCloseKey(input)) {
			this.onDone({ type: 'close' });
			return;
		}
		if (matchesKey(input, Key.left) || matchesKey(input, 'shift+tab')) {
			this.switchTab(-1);
			return;
		}
		if (matchesKey(input, Key.right) || matchesKey(input, Key.tab)) {
			this.switchTab(1);
			return;
		}
		if (matchesKey(input, Key.up)) {
			this.move(-1);
			return;
		}
		if (matchesKey(input, Key.down)) {
			this.move(1);
			return;
		}
		if (this.handlePageShortcut(input)) return;
		// 键位语义（§3.6）：Enter 只负责「进入/编辑」，改变状态一律走 Space
		if (input === ' ') {
			this.handleStateToggle();
			return;
		}
		if (matchesKey(input, Key.enter) || matchesKey(input, Key.return)) {
			this.handleEnter();
		}
	}

	/** 一级页的单键动作（表格调序/增删、方法库增删/互跳、全局历史） */
	private handlePageShortcut(input: string): boolean {
		if (input === 'l') {
			this.onDone({ type: 'history' });
			return true;
		}
		if (this.tab === 'table') {
			if (input === 'a') {
				this.onDone({ type: 'add-row' });
				return true;
			}
			if (this.selected >= this.data.rows.length) {
				if (this.data.promotionCount !== undefined && input === 'p') {
					this.onDone({ type: 'open-promotion' });
					return true;
				}
				return false;
			}
			if (input === 'J' || input === 'K') {
				const delta: -1 | 1 = input === 'K' ? -1 : 1;
				this.onDone({ type: 'reorder-row', index: this.selected, delta });
				return true;
			}
			if (input === 'd') {
				this.onDone({ type: 'delete-row', index: this.selected });
				return true;
			}
			if (input === 'm') {
				const row = this.data.rows[this.selected];
				if (row) this.onDone({ type: 'jump-to-method', methodId: row.use });
				return true;
			}
			return false;
		}
		if (this.tab === 'methods') {
			const m = this.data.methods[this.selected];
			// `a` = 新增方案（ADR-0134 修订 ADR-0112 D4 的 `a`）。旧「用此方法建规则」入口已撤销：
			// 建规则统一走规则页，避免在方法库写出引用了未启用方法的规则。
			if (!this.data.methodsReadOnly && (input === 'n' || input === 'a')) {
				this.onDone({ type: 'create-method' });
				return true;
			}
			if (input === 'c') {
				if (m?.deleteScope)
					this.onDone({
						type: 'show-delete-command',
						command: deleteMethodCommand(m.deleteScope, m.id),
					});
				return true;
			}
			if (input === 'u') {
				if (m) this.onDone({ type: 'jump-to-method', methodId: m.id });
				return true;
			}
			if (input === 't') {
				if (m && !this.data.methodsReadOnly)
					this.onDone({ type: 'adapter-template', methodId: m.id });
				return true;
			}
		}
		return false;
	}

	/** Space：切换当前条目的状态（候选人选开关 / 自动压缩开关），不进入下一级 */
	private handleStateToggle(): void {
		if (this.tab === 'methods') {
			const m = this.data.methods[this.selected];
			if (m && !this.data.methodsReadOnly)
				this.onDone({ type: 'toggle-candidate', methodId: m.id });
			return;
		}
		if (this.tab === 'settings') {
			const row = this.data.settings[this.selected];
			if (row?.key === 'enabled') this.onDone({ type: 'toggle-enabled' });
			if (row?.key === 'advisor') this.onDone({ type: 'advisor', toggle: true });
		}
	}

	/** Enter：进入下一级 / 打开编辑器 / 打开二级页，不改变任何状态 */
	private handleEnter(): void {
		if (this.tab === 'table') {
			if (this.data.promotionCount !== undefined && this.selected >= this.data.rows.length) {
				this.onDone({ type: 'open-promotion' });
				return;
			}
			const row = this.data.rows[this.selected];
			if (!row) return;
			// 失效引用先修（ADR-0112 D5）：把"看到问题"和"能处理"放在同一个键上
			// 修复策略由后续对话框三选决定（这里不预判策略）
			if (row.missing) this.onDone({ type: 'repair-row', index: row.index });
			else this.stack.push({ kind: 'row-detail', index: row.index, selected: 0 });
			this.invalidate();
			return;
		}
		if (this.tab === 'methods') {
			const m = this.data.methods[this.selected];
			if (m && !this.data.methodsReadOnly)
				this.onDone({ type: 'edit-method', methodId: m.id });
			return;
		}
		const row = this.data.settings[this.selected];
		if (!row) return;
		if (row.key === 'migration') this.onDone({ type: 'migrate-model-groups' });
		else if (row.key === 'advisor-help') this.onDone({ type: 'advisor-help' });
		else if (row.key === 'advisor') this.onDone({ type: 'advisor' });
		else if (row.key === 'layer') this.onDone({ type: 'switch-layer' });
		else if (row.key === 'fallback') this.onDone({ type: 'set-fallback' });
		else if (row.key === 'interval')
			this.onDone({ type: 'set-gate', key: 'minMessagesSinceCompact' });
		else if (row.key === 'cooldown') this.onDone({ type: 'set-gate', key: 'cooldownMs' });
		else if (row.key === 'ineffective')
			this.onDone({ type: 'set-gate', key: 'maxConsecutiveIneffective' });
	}

	/** 二级页（条件行详情）的键位：↑/↓ 选维度，Enter 改，Del 清空，Esc 返回 */
	private handleDetailInput(input: string): void {
		const d = this.detail;
		if (!d) return;
		if (matchesKey(input, Key.escape) || matchesKey(input, Key.ctrl('c')) || input === 'q') {
			this.stack.pop();
			this.invalidate();
			return;
		}
		const rows = DIMS.length + 1; // 8 维 + 目标方法
		if (matchesKey(input, Key.up)) {
			d.selected = (d.selected - 1 + rows) % rows;
			this.invalidate();
			return;
		}
		if (matchesKey(input, Key.down)) {
			d.selected = (d.selected + 1) % rows;
			this.invalidate();
			return;
		}
		if (matchesKey(input, Key.delete) || matchesKey(input, Key.backspace)) {
			const dim = DIMS[d.selected]?.dim;
			if (dim) this.onDone({ type: 'clear-condition', index: d.index, dim });
			return;
		}
		if (matchesKey(input, Key.enter) || matchesKey(input, Key.return)) {
			if (d.selected >= DIMS.length) this.onDone({ type: 'edit-target', index: d.index });
			else {
				const dim = DIMS[d.selected]?.dim;
				if (dim) this.onDone({ type: 'edit-condition', index: d.index, dim });
			}
		}
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	render(width: number): string[] {
		const height = this.terminalHeight();
		if (this.cachedWidth === width && this.cachedHeight === height && this.cachedLines)
			return this.cachedLines;
		const budget = Math.max(4, height - 6);
		const lines =
			budget < PANEL_ROWS
				? this.renderCompact(width, budget)
				: this.detail
					? this.renderDetail(width)
					: this.renderList(width);
		this.cachedWidth = width;
		this.cachedHeight = height;
		this.cachedLines = lines;
		return lines;
	}

	private renderCompact(width: number, budget: number): string[] {
		const line = this.row(width);
		const rows = Math.min(6, budget);
		const frame = (body: string[], footer: string) => [
			...body,
			...Array.from({ length: rows - 2 - body.length }, () => line('')),
			line(footer),
			bottomBorder(width),
		];
		const details = this.detail;
		if (details) {
			const full = this.renderDetail(width);
			return frame([full[0], full[3 + details.selected]], this.dim(' Esc 返回 · Enter 修改'));
		}
		const method = this.tab === 'methods' ? this.data.methods[this.selected] : undefined;
		const context =
			this.tab === 'methods'
				? this.methodRowHint(method)
				: this.tab === 'table'
					? this.selectedRowHint()
					: this.settingsRowHint(this.data.settings[this.selected]);
		const lines = [
			topBorder('── custom-compaction ', width),
			...(rows >= 5
				? [
						line(
							this.bold(
								` ${this.tabs().find((tab) => tab.tab === this.tab)?.label ?? ''} · ${this.selected + 1}/${Math.max(1, this.items())}`,
							),
						),
					]
				: []),
			line(
				method?.deleteScope && rows < 6
					? this.cyan(this.deleteTargetHint(method))
					: ` > ${context}`,
			),
		];
		if (rows >= 6)
			lines.push(
				line(
					method?.deleteScope
						? this.cyan(this.deleteTargetHint(method))
						: this.dim(' ↑/↓ 选择 · ←/→ 切页 · Enter 详情'),
				),
			);
		return frame(
			lines,
			(method?.deleteScope
				? this.cyan(' Enter 详情 · c 查看命令 ·')
				: this.data.methodsReadOnly && method
					? this.dim(' 生效层只读 · u 引用 ·')
					: '') + this.dim(' Esc 返回'),
		);
	}

	private row(width: number) {
		const inner = Math.max(20, width - 2);
		return (content: string) =>
			' ' +
			truncateToWidth(content, inner - 1) +
			' '.repeat(Math.max(0, inner - 1 - visibleWidth(content)));
	}

	private tabs(): typeof TABS {
		// 模型组模式下规则表由首页承接（ADR-0134 D1）：tab 条与键位必须用同一份列表，
		// 否则会渲染出一个永远到不了的入口。
		return this.data.grouped ? TABS.filter((t) => t.tab !== 'table') : TABS;
	}

	private switchTab(delta: 1 | -1): void {
		// 同一面板两套 Tab 语义会让「从设置切回方法库」误触退出。默认视图即首页。
		const tabs = this.tabs();
		const i = tabs.findIndex((t) => t.tab === this.tab);
		const next = tabs[(i + delta + tabs.length) % tabs.length];
		if (!next) return;
		this.tab = next.tab;
		// 每个 tab 各记各的选中位置：切回来时用户不该重新找一遍
		this.selected = this.clamp(this.selected, this.items());
		this.invalidate();
	}

	private move(delta: 1 | -1): void {
		const n = this.items();
		if (n === 0) return;
		this.selected = (this.selected + delta + n) % n;
		this.invalidate();
	}

	/** 一级页渲染：顶边框 / 预览 / tab 行 / 内容块 / 页脚三行 / 底边框 */
	private renderList(width: number): string[] {
		const row = this.row(width);
		const lines: string[] = [];
		lines.push(truncateToWidth(topBorder('── custom-compaction ', width), width));
		lines.push(row(this.gray('预览  ') + this.data.preview));
		lines.push(truncateToWidth('─'.repeat(width), width));
		const tabs = this.tabs()
			.map((t) => (t.tab === this.tab ? this.bold(`[${t.label}]`) : this.dim(` ${t.label} `)))
			.join('  ');
		lines.push(row(tabs));
		lines.push(truncateToWidth('─'.repeat(width), width));

		const content: string[] = [];
		if (this.tab === 'table') this.renderTableBody(content, row);
		else if (this.tab === 'methods') this.renderMethodsBody(content, row);
		else this.renderSettingsBody(content, row);

		// 铁律①：内容块恒定 VIEWPORT 行，不足补空行、超出丢弃尾部
		for (let i = content.length; i < VIEWPORT; i++) content.push(row(''));
		lines.push(...content.slice(0, VIEWPORT));

		lines.push(truncateToWidth('─'.repeat(width), width));
		for (const line of this.footers()) lines.push(row(line));
		lines.push(truncateToWidth(bottomBorder(width), width));
		return lines;
	}

	private renderTableBody(content: string[], row: (s: string) => string): void {
		const hasPromotion = this.data.promotionCount !== undefined;
		if (this.data.rows.length === 0) content.push(row(this.dim('   (无条件行)')));
		const cap = Math.max(1, VIEWPORT - (hasPromotion ? 2 : 1));
		const selectedRow =
			this.selected < this.data.rows.length ? this.selected : this.data.rows.length - 1;
		const start = Math.max(
			0,
			Math.min(selectedRow - Math.floor(cap / 2), Math.max(0, this.data.rows.length - cap)),
		);
		for (const r of this.data.rows.slice(start, start + cap)) {
			const mark = r.index === this.selected ? '>' : ' ';
			const label = `${mark} ${r.index + 1}  ${r.text}`;
			const flags = [r.masked ? '被遮蔽' : '', r.missing ? '方法库未启用' : '']
				.filter(Boolean)
				.join(' · ');
			const shown = flags ? `${label}  [${flags}]` : label;
			const text = flags
				? this.yellow(shown)
				: r.index === this.selected
					? this.cyan(label)
					: label;
			content.push(row(text));
		}
		content.push(
			row(
				this.dim(
					this.data.fallback === 'wait'
						? '  没命中任何行时：不压缩（等更合适的时机）'
						: `  没命中任何行时：用 ${this.data.fallback}`,
				),
			),
		);
		if (hasPromotion) {
			const selected = this.selected === this.data.rows.length;
			const label = `${selected ? '>' : ' '} 规则反馈与提升 · 待看 ${this.data.promotionCount} 条`;
			content.push(row(selected ? this.cyan(this.bold(label)) : label));
		}
	}

	private renderMethodsBody(content: string[], row: (s: string) => string): void {
		for (const m of this.viewport(this.data.methods)) {
			const idx = this.data.methods.indexOf(m);
			const mark = idx === this.selected ? '>' : ' ';
			const cand = m.candidate ? this.green('[x]') : this.dim('[ ]');
			const category =
				m.kind === 'external'
					? '外部压缩方法'
					: m.kind === 'passthrough'
						? '内置保底'
						: '快速摘要';
			const label = `${mark} ${cand} ${category} · ${m.label} │ ${m.executor} │ ${m.promptPreview ?? (m.unavailable ? '执行体不可用' : '由适配器管理')}`;
			content.push(row(idx === this.selected ? this.cyan(label) : label));
		}
		const picks = this.data.methods.filter((m) => m.candidate).length;
		const sel = this.data.methods[this.selected];
		// 引用数是「方法库 ↔ 规则页」的互链证据：删掉它，用户就看不出这方法到底在用没有。
		const refs =
			sel?.usedBy === undefined
				? ''
				: sel.usedBy > 0
					? ` · 用于 ${sel.usedBy} 条规则`
					: ' · 未被规则使用';
		const summary = sel
			? ` ${sel.label}${refs}${sel.unavailable ? '（未检测到执行体）' : ''}${sel.desc ? `：${sel.desc}` : ''}`
			: ` 候选: ${picks}/${this.data.methods.length} 个方法`;
		content.push(row(this.dim(summary)));
	}

	private renderSettingsBody(content: string[], row: (s: string) => string): void {
		for (const s of this.viewport(this.data.settings)) {
			const idx = this.data.settings.indexOf(s);
			const mark = idx === this.selected ? '>' : ' ';
			if (s.key === 'advisor-help') continue;
			const help = s.key === 'advisor';
			const helpFocused = help && this.data.settings[this.selected]?.key === 'advisor-help';
			const label = `${mark} ${s.label}: ${s.value}${help ? `   ${helpFocused ? '>' : ''}[作用说明]` : ''}`;
			content.push(row(idx === this.selected ? this.cyan(label) : label));
		}
		if (!this.data.advisorSummary.startsWith('关闭')) {
			content.push(row(this.dim(`  判定模型: ${this.data.advisorSummary}`)));
		}
	}

	/** Esc / Ctrl+C / q 关闭；裸 Esc 开头（含被合并投递的 "\x1b/"）也算，CSI/SS3 不算 */
	private isCloseKey(input: string): boolean {
		const bareEscape =
			input.startsWith('\x1b') && !input.startsWith('\x1b[') && !input.startsWith('\x1bO');
		return (
			matchesKey(input, Key.escape) ||
			matchesKey(input, Key.ctrl('c')) ||
			bareEscape ||
			input === 'q'
		);
	}

	/**
	 * 自解释页脚（§3.8）：每页固定三行——本页说明 / 选中项上下文 / 键位。
	 * 条目行内**不写操作提示**（ADR-0112 D9），提示只在第三行出现一次。
	 */
	private footers(): string[] {
		if (this.tab === 'table') {
			return [
				this.dim(
					' 说明  从上往下判断，命中第一条就按它的方式压；右边的方法定义在「方法库」(←/→)',
				),
				this.dim(` 选中  ${this.selectedRowHint()}`),
				this.dim(
					' Enter 行详情   m 跳到该方法   a 新增   J/K 调序   d 删除   l 历史   ←/→ q',
				),
			];
		}
		if (this.tab === 'methods') {
			const m = this.data.methods[this.selected];
			const picks = this.data.methods.filter((x) => x.candidate).length;
			return [
				this.dim(
					` 说明  这里定义"用什么压"（[x] 才可用，当前 ${picks}/${this.data.methods.length}）；「决策表」(←) 决定何时压`,
				),
				m?.deleteScope
					? this.cyan(this.deleteTargetHint(m))
					: this.dim(` 选中  ${this.methodRowHint(m)}`),
				this.data.methodsReadOnly
					? this.dim(' 生效层只读 · u 引用 · Esc 返回')
					: m?.deleteScope
						? this.cyan(' Enter 详情 · c 查看命令') +
							this.dim('   Esc 返回   Space 候选   a 新增   u 引用   t 模板')
						: this.dim(
								' Enter 详情   a 新增方案   Space 候选   u 引用   t 模板 · Esc 返回',
							),
			];
		}
		const row = this.data.settings[this.selected];
		return [
			this.dim(
				' 说明  这些是"什么时候压/压不动怎么办"；项目级覆盖用户级，保存后提示落盘路径',
			),
			this.dim(` 选中  ${this.settingsRowHint(row)}`),
			this.dim(' Enter 编辑/进入   Space 开关   ↑/↓ 选择   ←/→ 切 tab   l 历史   q 关闭'),
		];
	}

	/** 决策表选中行的上下文：命中条件、目标方法，以及"失效/遮蔽"要不要处理 */
	private selectedRowHint(): string {
		if (this.data.promotionCount !== undefined && this.selected >= this.data.rows.length) {
			return `规则反馈与提升 · 待看 ${this.data.promotionCount} 条 → Enter 打开（p）`;
		}
		const r = this.data.rows[this.selected];
		if (!r) return '当前没有条件行 → a 新增一行（否则永远不会自动压缩）';
		if (r.missing) return `第 ${r.index + 1} 行：引用的方法不在候选集 → Enter 处理这个问题`;
		if (r.masked) return `第 ${r.index + 1} 行：被上面更宽的条件遮蔽，永远轮不到`;
		return `第 ${r.index + 1} 行：${r.text}`;
	}

	/** 方法库选中行：先说"是什么"，external 时给 adapter 出口（ADR-0112 D8 两态） */
	private deleteTargetHint(method: PolicyMethodView): string {
		const scope = method.deleteScope === 'project' ? '项目级' : '用户级';
		return ` 命令 · ${scope} · ${method.id} · ${method.usedBy ?? 0} 条引用`;
	}

	private methodRowHint(m?: PolicyMethodView): string {
		if (!m) return '（无方法）→ n 新建一个';
		const parts = [m.label];
		if (m.usedBy !== undefined && m.usedBy === 0) parts.push('未被规则使用');
		if (m.unavailable) parts.push('未检测到执行体');
		if (m.kind === 'external') {
			const skill = this.data.adapterSkill;
			parts.push(
				skill?.available
					? 'Enter 看/写 adapter（技能已装）'
					: `Enter 生成 adapter 模板（未检测到 ${skill?.name ?? 'compaction-adapter'} 技能）`,
			);
		}
		return parts.join(' · ');
	}

	/** 设置页选中行：能做什么（只读行直说"只能看"） */
	private settingsRowHint(row?: { key: string; label: string; value: string }): string {
		if (!row) return '（无设置项）';
		if (row.key === 'enabled') return `${row.label}: ${row.value}（开关）`;
		if (row.key === 'advisor') return `${row.label}: ${row.value}（进二级页，含一次真实冲烟）`;
		if (row.key === 'layer') return `${row.label}: ${row.value}（切换后编辑写回该层）`;
		if (row.key === 'trigger') return `${row.label}: ${row.value}（说明性字段，不可编辑）`;
		return `${row.label}: ${row.value}`;
	}

	/** 二级页：条件行详情（8 维 + 目标方法），行内只有"名字 + 当前值" */
	private renderDetail(width: number): string[] {
		const row = this.row(width);
		const d = this.detail!;
		const r = this.data.rows.find((x) => x.index === d.index);
		const lines: string[] = [];
		lines.push(
			truncateToWidth(
				topBorder(`── custom-compaction · 第 ${d.index + 1} 行 `, width),
				width,
			),
		);
		lines.push(row(this.gray(' 这一行的条件（留空 = 该维度不参与判断）')));
		lines.push(truncateToWidth('─'.repeat(width), width));

		const content: string[] = [];
		for (const { dim, label } of DIMS) {
			const sel = content.length === d.selected;
			const value = formatDim(dim, r?.when?.[dim]);
			const text = `${sel ? '>' : ' '} ${label} ${value}`;
			content.push(row(sel ? this.cyan(text) : text));
		}
		// 选中判据用"索引"而不是 content.length：中间若插入分隔行会整体错位一格（实测 bug）
		const selMethod = d.selected === DIMS.length;
		const methodLabelText = r?.methodLabel ?? r?.use ?? '—';
		const methodText = `${selMethod ? '>' : ' '} 目标方法 → ${methodLabelText}`;
		content.push(row(selMethod ? this.cyan(methodText) : methodText));

		for (let i = content.length; i < DETAIL_VIEWPORT; i++) content.push(row(''));
		lines.push(...content.slice(0, DETAIL_VIEWPORT));

		lines.push(truncateToWidth('─'.repeat(width), width));
		lines.push(row(this.dim(' 说明  8 个条件同时满足才命中这一行；改成空值即"不限"该维度')));
		lines.push(row(this.dim(' Enter 修改   Del 清空   ↑/↓ 选择   Esc 返回决策表   q 关闭')));
		lines.push(truncateToWidth(bottomBorder(width), width));
		return lines;
	}

	/** 滚动视口：给末尾汇总行留 1 行，避免"兜底/候选统计"被列表挤掉 */
	private viewport<T>(items: T[]): T[] {
		const cap = Math.max(1, VIEWPORT - 1);
		if (items.length <= cap) return items;
		const half = Math.floor(cap / 2);
		const start = Math.min(Math.max(0, this.selected - half), items.length - cap);
		return items.slice(start, start + cap);
	}
}

/** 维度值的展示形式（面板里不出现裸 JSON） */
export function formatDim(dim: ConditionDim, value: unknown): string {
	if (value === undefined || value === null || value === '') return '—';
	if (dim === 'minPercent' || dim === 'maxPercent') return `${value}%`;
	if (dim === 'minTokens' || dim === 'maxTokens') return String(value);
	if (dim === 'remainingBelow') return String(value);
	if (dim === 'eventAccelerated')
		return value === true ? '仅加速' : value === false ? '非加速' : '—';
	return String(value);
}
