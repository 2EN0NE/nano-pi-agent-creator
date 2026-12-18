/**
 * `/sandbox` 的多级面板（ADR-0084 纯横线范式 + ADR-0091 两级分层）。
 *
 * 一级 = 分类 tab（`←`/`→` 或 `Tab` 切换）：状态 / 网络 / 文件 / 来源 / 帮助
 * 二级 = 该分类的条目列表（`↑`/`↓` 移动，`Enter` 展开详情，master-detail）
 *
 * 编辑（网络/文件这类黑白名单）：
 *   - `a` 往当前分组**追加**一条（弹输入 → 写配置文件 → 重新解析并重装内核）
 *   - `d` 删除选中条目（**只删配置文件里的条目**；内置的凭据 deny / 缓存白名单 / 硬 deny 只读）
 *
 * 写操作全部交给 `actions`（由 index.ts 注入），面板自己不知道文件格式；
 * 非 TUI 会话（rpc/headless）退回纯文本（ADR-0068 D8：`ctx.mode === 'tui'` 才开 custom）。
 */
import { Key, matchesKey, truncateToWidth } from '@earendil-works/pi-tui';
import type { ExtensionUIContext, Theme } from '@earendil-works/pi-coding-agent';
import { isAttended } from '@zenone/pi-selector';
import { bottomBorder, topBorder } from '@zenone/pi-tui-helpers';

import {
	EDITABLE_KEY_LABEL,
	SANDBOX_TABS,
	addKeyFor,
	buildTabRows,
	type EditableKey,
	type SandboxRow,
	type SandboxRowEdit,
	type SandboxTabId,
	type SandboxViewModel,
} from './view-model.js';

/** 一次编辑的结果：新模型 + 给用户的回执（面板 footer 上显示）。 */
export interface SandboxMutationResult {
	model: SandboxViewModel;
	notice?: string;
}

export interface SandboxPanelActions {
	/** `a`：往该键追加一条（null = 用户取消 / 无人值守 / 失败）。 */
	add: (key: EditableKey) => Promise<SandboxMutationResult | null>;
	/** `d`：删掉这条配置条目（null = 不可删 / 取消 / 失败）。 */
	remove: (edit: SandboxRowEdit) => Promise<SandboxMutationResult | null>;
	/** 状态页第一行 `Space`：开 / 关（本次会话）。 */
	toggle?: () => Promise<SandboxMutationResult | null>;
}

export interface SandboxPanelOptions {
	model: SandboxViewModel;
	/** 正文可见行上限（含展开的详情行），默认 14，保持高度稳定。 */
	maxRows?: number;
	/** 打开时定位到某个分类（`?` 直接进帮助）。 */
	initialTab?: SandboxTabId;
	/** 不给就不显示编辑键（只读用法，如测试或未来的只读入口）。 */
	actions?: SandboxPanelActions;
}

const KEY_HINT = '↑↓ 移动  Tab/Shift+Tab 分类  Enter 展开  Space 切换  ? 帮助  Esc 关闭';
const KEY_HINT_EDIT =
	'↑↓ 移动  Tab/Shift+Tab 分类  a 追加  d 删除  Enter 详情  Space 切换  ? 帮助  Esc 关闭';

/**
 * 多级面板。
 *
 * 总行数**恒定** = 顶框 + tab 行 + 分隔线 + maxRows + 分隔线 + 提示行 + 底框，
 * 切分类/展开详情/编辑都不会改变高度（避免视觉抖动）。
 */
export class SandboxPanel {
	private model: SandboxViewModel;
	private readonly maxRows: number;
	private readonly actions?: SandboxPanelActions;
	private tab: SandboxTabId;
	private cursor = 0;
	private offset = 0;
	private expanded = new Set<number>();
	private notice?: string;
	private busy = false;
	private cachedWidth = -1;
	private cachedLines: string[] = [];
	private onClose: () => void;

	constructor(
		options: SandboxPanelOptions,
		private readonly theme: Pick<Theme, 'fg' | 'bold'>,
		onClose: () => void,
	) {
		this.model = options.model;
		this.maxRows = options.maxRows ?? 14;
		this.tab = options.initialTab ?? 'status';
		this.actions = options.actions;
		this.onClose = onClose;
	}

	invalidate(): void {
		this.cachedWidth = -1;
		this.cachedLines = [];
	}

	/** 外部拿到新模型时刷新（编辑后、或上层轮询）。 */
	setModel(model: SandboxViewModel): void {
		this.model = model;
		this.clampCursor();
		this.ensureCursorVisible();
		this.invalidate();
	}

	get rows(): SandboxRow[] {
		return buildTabRows(this.model, this.tab);
	}

	private clampCursor(): void {
		const max = Math.max(0, this.rows.length - 1);
		if (this.cursor > max) this.cursor = max;
	}

	/**
	 * 选中行在 `displayRows`（含展开的详情行）里的下标。
	 *
	 * `cursor` 是**行**下标、`offset` 是**扁平行**下标，两者不是一个坐标系：展开任意一条详情行
	 * 都会把它下方的行整体后移。直接拿 `cursor` 与 `offset` 比会把底部选中行挤出可见窗口。
	 */
	private flatIndexOf(rowIndex: number): number {
		const rows = this.rows;
		let flat = 0;
		for (let index = 0; index < rowIndex; index += 1) {
			const row = rows[index];
			if (!row) break;
			flat += 1 + (row.detail && this.expanded.has(index) ? 1 : 0);
		}
		return flat;
	}

	/** 把选中行（及其展开的详情行）拉回可见窗口。 */
	private ensureCursorVisible(): void {
		const rows = this.rows;
		const anchor = this.flatIndexOf(this.cursor);
		const detailLine = rows[this.cursor]?.detail && this.expanded.has(this.cursor) ? 1 : 0;
		if (anchor < this.offset) this.offset = anchor;
		else if (anchor + detailLine >= this.offset + this.maxRows)
			this.offset = anchor + detailLine - this.maxRows + 1;
		this.offset = Math.max(0, this.offset);
	}

	private currentRow(): SandboxRow | undefined {
		return this.rows[this.cursor];
	}

	/** 渲染用的扁平行：列表行 + 已展开的详情行。 */
	private get displayRows(): { text: string; detail: boolean; index: number }[] {
		const out: { text: string; detail: boolean; index: number }[] = [];
		this.rows.forEach((row, index) => {
			const selected = index === this.cursor;
			const open = this.expanded.has(index);
			// 四字符前缀统一宽度：` > ` / `   ` + `+`/`-` 可展开标记（ASCII，不引入双宽图标）
			const marker = row.detail ? (open ? '-' : '+') : ' ';
			out.push({
				text: ` ${selected ? '>' : ' '} ${marker} ${row.label}`,
				detail: false,
				index,
			});
			if (row.detail && open) {
				out.push({ text: `     · ${row.detail}`, detail: true, index });
			}
		});
		return out;
	}

	handleInput(data: string): void {
		if (this.busy) return;
		if (matchesKey(data, 'escape') || data === 'q') {
			this.onClose();
			return;
		}
		if (data === '?') {
			this.tab = 'help';
			this.cursor = 0;
			this.offset = 0;
			this.expanded.clear();
			this.notice = undefined;
			this.invalidate();
			return;
		}
		const isShiftTab = matchesKey(data, 'shift+tab');
		if (
			matchesKey(data, 'left') ||
			matchesKey(data, 'right') ||
			matchesKey(data, 'tab') ||
			isShiftTab
		) {
			const dir = matchesKey(data, 'left') || isShiftTab ? -1 : 1;
			const at = SANDBOX_TABS.findIndex((entry) => entry.id === this.tab);
			const next = (at + dir + SANDBOX_TABS.length) % SANDBOX_TABS.length;
			this.tab = SANDBOX_TABS[next].id;
			this.cursor = 0;
			this.offset = 0;
			this.expanded.clear();
			this.notice = undefined;
			this.invalidate();
			return;
		}
		if (data === 'a' && this.actions) {
			void this.runAdd();
			return;
		}
		if (data === 'd' && this.actions) {
			void this.runRemove();
			return;
		}
		if (matchesKey(data, Key.space) && this.currentRow()?.action === 'toggle') {
			void this.runToggle();
			return;
		}

		this.notice = undefined;
		const rows = this.rows;
		if (matchesKey(data, 'up')) this.cursor = Math.max(0, this.cursor - 1);
		else if (matchesKey(data, 'down')) this.cursor = Math.min(rows.length - 1, this.cursor + 1);
		else if (matchesKey(data, 'pageUp')) this.cursor = Math.max(0, this.cursor - 10);
		else if (matchesKey(data, 'pageDown'))
			this.cursor = Math.min(rows.length - 1, this.cursor + 10);
		else if (matchesKey(data, 'enter')) {
			const row = rows[this.cursor];
			if (this.expanded.has(this.cursor)) this.expanded.delete(this.cursor);
			else if (row?.detail) this.expanded.add(this.cursor);
			// 展开/收起会让扁平行下标整体移动，选中行必须重新拉回窗口（含刚展开的那行详情）。
			this.ensureCursorVisible();
			this.invalidate();
			return;
		} else return;

		// 选中项必须保持在可见窗口内（按扁平行下标判，不按行下标）
		this.ensureCursorVisible();
		this.invalidate();
	}

	private async runToggle(): Promise<void> {
		if (!this.actions?.toggle) {
			this.notice = '当前没有可用的开关（只读模式）';
			this.invalidate();
			return;
		}
		await this.runAction(() => this.actions!.toggle!(), '已切换（本次会话）');
	}

	private async runAdd(): Promise<void> {
		const key = addKeyFor(this.tab, this.currentRow());
		if (!key) {
			this.notice = '这一页没有可追加的名单（去「网络」或「文件」分类）';
			this.invalidate();
			return;
		}
		await this.runAction(() => this.actions!.add(key), `已追加到${EDITABLE_KEY_LABEL[key]}`);
	}

	private async runRemove(): Promise<void> {
		const row = this.currentRow();
		if (!row?.edit) {
			this.notice = '只有具体条目才能删除（先用 ↑↓ 选中一行带 + 或值的）';
			this.invalidate();
			return;
		}
		if (row.edit.locked) {
			this.notice = '内置规则不可删（凭据 deny / 缓存白名单 / 硬 deny 由 ADR 保证）';
			this.invalidate();
			return;
		}
		await this.runAction(
			() => this.actions!.remove(row.edit!),
			`已从 ${row.edit.file} 删除 ${row.edit.value}`,
		);
	}

	private async runAction(
		run: () => Promise<SandboxMutationResult | null>,
		successNotice: string,
	): Promise<void> {
		this.busy = true;
		try {
			const result = await run();
			if (!result) {
				this.notice = '已取消';
				return;
			}
			this.setModel(result.model);
			this.notice = result.notice ?? successNotice;
		} catch (error) {
			this.notice = `失败：${error instanceof Error ? error.message : String(error)}`;
		} finally {
			this.busy = false;
			this.invalidate();
		}
	}

	render(width: number): string[] {
		if (this.cachedWidth === width && this.cachedLines.length > 0) return this.cachedLines;

		const th = this.theme;
		const out: string[] = [];
		const push = (line: string) => out.push(truncateToWidth(line, width));

		push(th.fg('accent', topBorder('── sandbox ', width)));

		const tabParts = SANDBOX_TABS.map((entry) => {
			const label = `[${entry.label}]`;
			if (entry.id !== this.tab) return th.fg('dim', label);
			return th.fg('accent', th.bold(label));
		});
		push('  ' + tabParts.join('  '));
		push(th.fg('dim', '─'.repeat(width)));

		const flat = this.displayRows;
		const visible = flat.slice(this.offset, this.offset + this.maxRows);
		for (let i = 0; i < this.maxRows; i += 1) {
			const row = visible[i];
			if (!row) {
				push('');
				continue;
			}
			const text = truncateToWidth(row.text, Math.max(4, width - 2));
			push(row.detail ? th.fg('dim', ` ${text}`) : ` ${text}`.replace(/ +$/, ''));
		}

		push(th.fg('dim', '─'.repeat(width)));
		if (this.notice) {
			push('  ' + th.fg('accent', this.notice));
		} else {
			const hint = this.actions ? KEY_HINT_EDIT : KEY_HINT;
			push(
				'  ' +
					th.fg(
						'dim',
						`${hint}（${this.cursor + 1}/${flat.length || 1}${
							flat.length > this.maxRows ? '，可滚动' : ''
						}）`,
					),
			);
		}
		push(bottomBorder(width));

		this.cachedWidth = width;
		this.cachedLines = out;
		return out;
	}
}

/** 面板是否可开：非 TUI 会话（rpc/headless）只走文本回退。 */
export function canShowPanel(ctx: { mode?: string; hasUI?: boolean }): boolean {
	return ctx.mode === 'tui' && ctx.hasUI !== false;
}

export interface PanelHost {
	mode?: string;
	hasUI?: boolean;
	ui: ExtensionUIContext;
}

/** 打开面板；非 TUI 或免确认模式退回文本。返回是否用了面板（供测试断言）。 */
export async function showSandboxPanel(
	ctx: PanelHost,
	options: SandboxPanelOptions & { fallbackLines: readonly string[] },
): Promise<boolean> {
	// 免确认期（ADR-0161 D4/D5）没有应答者：状态面板不该抢焦点，直接给同源文本。
	if (!canShowPanel(ctx) || !isAttended({ hasUI: ctx.hasUI !== false })) {
		ctx.ui.notify(options.fallbackLines.join('\n'), 'info');
		return false;
	}
	await ctx.ui.custom<void>((_tui, theme, _kb, done) => {
		return new SandboxPanel(options, theme, () => done(undefined));
	});
	return true;
}

/** 供测试用：不经过 ctx 直接渲染一帧。 */
export function renderPanelLines(
	options: SandboxPanelOptions,
	width: number,
	theme?: Pick<Theme, 'fg' | 'bold'>,
): string[] {
	const plain = {
		fg: (_color: Parameters<Theme['fg']>[0], text: string) => text,
		bold: (text: string) => text,
	} as Pick<Theme, 'fg' | 'bold'>;
	const panel = new SandboxPanel(options, theme ?? plain, () => {});
	return panel.render(width);
}
