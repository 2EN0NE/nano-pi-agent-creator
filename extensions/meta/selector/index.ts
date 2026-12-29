/**
 * @zenone/pi-selector — 共享选择器
 *
 * 为 Pi 扩展提供统一的选择对话框，支持：
 * - 键盘导航（↑↓）、确认（Enter）、取消（Esc）
 * - Tab 补充信息：选中选项后按 Tab，在底部一行输入额外信息给大模型
 *
 * ── 使用示例 ──
 *
 *   import { showSelect, showConfirm } from "@zenone/pi-selector";
 *
 *   // 基本选择（单选）
 *   const result = await showSelect(ctx, "选择颜色", [
 *     { value: "r", label: "红色", description: "热情、活力" },
 *     { value: "g", label: "绿色", description: "自然、平静" },
 *   ]);
 *   // result = { value: "r", label: "红色" } 或 null（Esc）
 *
 *   // 带 Tab 补充信息
 *   const result = await showSelect(ctx, "选择颜色", [
 *     { value: "r", label: "红色" },
 *     { value: "g", label: "绿色" },
 *   ]);
 *   // 选中「红色」→ 按 Tab → 底部出现一行输入框
 *   // 输入"特别强调热情感" → Enter
 *   // result = { value: "r", label: "红色", supplement: "特别强调热情感" }
 *
 *   // 允许自定义输入（allowOther）
 *   const result = await showSelect(ctx, "选择颜色", [
 *     { value: "r", label: "红色" },
 *   ], { allowOther: true });
 *   // 列表中多一行「✎ 输入补充信息...」，选中后进入补充输入
 *
 *   // 确认对话框
 *   const ok = await showConfirm(ctx, "确认删除?", "此操作不可撤销");
 *   // ok = true / false
 *
 * ── 交互方式 ──
 *
 *   选择模式（默认）：
 *     ↑↓ 导航     Enter 确认    Tab 补充输入  Esc 取消
 *
 *   补充模式（按 Tab 后）：
 *     Enter 确认提交    Esc 取消返回选择    Backspace 退格
 *     直接键入文字输入
 */

import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
	Key,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from '@earendil-works/pi-tui';
import { topBorder } from '@zenone/pi-tui-helpers';
import { initNoAgent, isEnabled, logSkipNoDefault, logSkipWithDefault } from './no-agent.js';
import { createLogger } from '@zenone/pi-logger';

// Agent 免确认模式（ADR-0161）公共接口，供其它扩展从 @zenone/pi-selector 直接使用。
// 只导出消费方用得上的判据（ADR-0161 D7：控制权在 pi 侧，本包不开、不关、也不向外报许可证）；
// 收口内部的交接物（`noteSkip`）与常量表（`FUNNEL_KINDS` / `FUNNEL_RESULT`）不经包入口暴露。
export {
	initNoAgent,
	isAttended,
	isEnabled,
	logSkipNoDefault,
	logSkipWithDefault,
	noAgentStatus,
	noteEscape,
	resume,
	suspend,
	NO_AGENT_FLAG,
	NO_AGENT_STATUS_KEY,
	NO_AGENT_ACTIONS,
	statusDetailLines,
	statusHeadline,
} from './no-agent.js';
export type { NoAgentConfirmApi, NoAgentMode, NoAgentStatus } from './no-agent.js';
// UI 收口（ADR-0161 D3）：测试与其它诊断方需要判断某对象是否已被收口
export { installUiFunnel, isFunnelInstalled, uninstallUiFunnel } from './ui-funnel.js';
export type { FunnelDeps, FunnelKind } from './ui-funnel.js';

const log = createLogger('selector');

type NoAgentSkip<T> =
	| { skip: false }
	| { skip: true; action: 'cancel' }
	| { skip: true; action: 'default'; value: T };

/**
 * 免确认模式下「这次要不要跳过对话框、跳过时用什么答案」。
 *
 * 跳过逻辑只实现这一处（ADR-0161 D4）：未生效不跳过；生效且声明了默认值 → 用默认值；
 * 生效但未声明 → 按取消（fail-closed）。**不得按 kind 猜默认值**。
 */
function decideNoAgent<T>(kind: string, title: string, declared: T | undefined): NoAgentSkip<T> {
	if (!isEnabled()) return { skip: false };
	if (declared === undefined) {
		logSkipNoDefault(kind, title);
		return { skip: true, action: 'cancel' };
	}
	logSkipWithDefault(kind, title, declared);
	return { skip: true, action: 'default', value: declared };
}

// ============================================================
// 类型定义
// ============================================================

export interface SelectOption<T = string> {
	value: T;
	label: string;
	description?: string;
}

export interface SelectResult<T = string> {
	value: T;
	label: string;
	supplement?: string;
}

export interface SelectOptions<T = string> {
	/** 是否允许用户输入补充信息（默认 false） */
	allowOther?: boolean;
	/** 补充信息的占位符文本 */
	otherPlaceholder?: string;
	/** 额外详细信息（在标题和选项之间显示），支持多行文本 */
	detail?: string;
	/** 视觉模式: default=普通, warning=告警, danger=危险 */
	mode?: 'default' | 'warning' | 'danger';
	/** 外部取消信号：abort 时关闭对话框（等效于 Esc，返回 null） */
	signal?: AbortSignal;
	/**
	 * 免确认模式生效时采用的答案（ADR-0161 D4）。
	 *
	 * 声明 = 允许「无人应答时自动放行」；不声明 = fail-closed（按取消处理）。
	 * 值必须是 options 里真实存在的 `value`，否则按取消处理。
	 * **新增一处声明等于扩大免确认范围**：必须同时写理由并过 `lint:dialog`。
	 */
	noAgentDefault?: T;
}

// ============================================================
// 选择器状态
// ============================================================

interface SelectorState {
	selectedIndex: number;
	inputMode: boolean;
	inputText: string;
	/** true 时所有内容自动换行而非截断 */
	wrapMode: boolean;
}

// ============================================================
// showSelect — 选择器对话框
// ============================================================

/**
 * 显示一个可导航的选择器。支持 Tab 打开补充输入框。
 */
export async function showSelect<T = string>(
	ctx: ExtensionContext,
	title: string,
	options: SelectOption<T>[],
	opts?: SelectOptions<T>,
): Promise<SelectResult<T> | null> {
	if (!ctx.hasUI) return null;
	if (options.length === 0) return null;

	// 免确认模式生效 → 不弹框（ADR-0161 D4）
	const skip = decideNoAgent('showSelect', title, opts?.noAgentDefault);
	if (skip.skip) {
		if (skip.action === 'cancel') return null;
		const hit = options.find((o) => o.value === skip.value);
		if (!hit) {
			log.warn('noAgentDefault 不在选项内，按取消处理：title=%s', title);
			return null;
		}
		return { value: hit.value, label: hit.label };
	}

	const allowOther = opts?.allowOther ?? false;

	// ── 通知 pi-tmux-status：对话框打开 ──
	const dialogCb = (globalThis as any).__piOnDialogChange;
	if (dialogCb) dialogCb(true);

	return ctx.ui.custom<SelectResult<T> | null>(
		(tui, theme, _kb, done) => {
			// ---- 状态 ----
			let state: SelectorState = {
				selectedIndex: 0,
				inputMode: false,
				inputText: '',
				wrapMode: false,
			};

			// ---- 结算守卫 + 外部取消（signal）→ 关闭对话框 ----
			let settled = false;
			const finish = (result: SelectResult<T> | null) => {
				if (settled) return;
				settled = true;
				done(result);
			};
			const onAbort = () => finish(null);
			if (opts?.signal) {
				if (opts.signal.aborted) {
					onAbort();
				} else {
					opts.signal.addEventListener('abort', onAbort, { once: true });
				}
			}

			// ---- 设置 dialog 状态 ----
			_isSelecting = true;
			(globalThis as any).__piTmuxDialogState = { isSelecting: true };

			// ============================================================
			// 渲染函数 — 选项和补充输入框始终在同一界面
			// ============================================================
			function render(width: number): string[] {
				const lines: string[] = [];
				// 始终截断（用于分隔线等结构元素）
				const add = (s: string) => lines.push(truncateToWidth(s, width));
				// 根据 wrapMode 自动换行或截断；contIndent 指定续行缩进前缀（纯文本，无 ANSI）
				const addContent = (s: string, contIndent?: string) => {
					if (state.wrapMode) {
						const indentWidth = contIndent ? visibleWidth(contIndent) : 0;
						const available =
							indentWidth > 0 ? Math.max(10, width - indentWidth) : width;
						const wrapped = wrapTextWithAnsi(s, available);
						if (wrapped.length > 1 && contIndent) {
							lines.push(truncateToWidth(wrapped[0], width));
							for (let i = 1; i < wrapped.length; i++) {
								lines.push(truncateToWidth(contIndent + wrapped[i], width));
							}
						} else {
							for (const w of wrapped) lines.push(truncateToWidth(w, width));
						}
					} else {
						lines.push(truncateToWidth(s, width));
					}
				};

				// ---- 根据 mode 选择颜色 ----
				const borderColor =
					opts?.mode === 'danger'
						? 'error'
						: opts?.mode === 'warning'
							? 'warning'
							: 'accent';
				const selectColor = borderColor;

				// ---- 顶边框（标题嵌入，ADR-0084）----
				add(theme.fg(borderColor, topBorder(`── ${title} `, width)));
				add('');

				// ---- 详细信息（detail）----
				if (opts?.detail) {
					const detailLines = opts.detail.split('\n');
					const maxCollapsed = 6;
					const isLong = detailLines.length > maxCollapsed;
					const showLines =
						state.wrapMode || !isLong
							? detailLines
							: detailLines.slice(0, maxCollapsed);

					// 缩进显示
					const detailIndent = ' │ ';
					for (const dl of showLines) {
						addContent(theme.fg('muted', `${detailIndent}${dl}`), detailIndent);
					}
					if (isLong && !state.wrapMode) {
						add(
							theme.fg(
								'dim',
								`  ... (Ctrl+Shift+O 换行显示, 共 ${detailLines.length} 行)`,
							),
						);
					}
					add('');
				}

				// ---- 选项列表 ----
				for (let i = 0; i < options.length; i++) {
					const opt = options[i];
					const isSelected = i === state.selectedIndex;
					const prefix = isSelected ? theme.fg(selectColor, ' › ') : '   ';
					const color = isSelected ? selectColor : 'text';
					addContent(prefix + theme.fg(color, opt.label), '   ');
					if (opt.description) {
						addContent(`     ${theme.fg('muted', opt.description)}`, '     ');
					}
				}

				// ---- allowOther 选项 ----
				if (allowOther) {
					const isOther = state.selectedIndex === options.length;
					const prefix = isOther ? theme.fg(selectColor, ' › ') : '   ';
					const color = isOther ? selectColor : 'muted';
					add(prefix + theme.fg(color, '[输入] 自定义输入...'));
				}

				// ---- 底部：补充输入框 或 导航提示 ----
				add(''); // 空行分隔

				if (state.inputMode) {
					// === 补充输入模式：一行输入框 ===
					const placeholder = opts?.otherPlaceholder ?? ' 输入额外信息给大模型...';
					const isEmpty = !state.inputText;
					const cursor = isEmpty ? '' : ' '; // 光标位置后跟空格
					const inputLine =
						theme.fg('dim', ' ┊ ') +
						(isEmpty
							? theme.fg('dim', placeholder)
							: theme.fg('text', state.inputText + cursor));
					add(inputLine);
					add('');
					add(footer('Enter 确认', ['Esc 取消补充']));
				} else {
					// === 选择模式：底部快捷键提示（浅色） ===
					const wrapKey = state.wrapMode
						? 'Ctrl+Shift+O 退出换行'
						: 'Ctrl+Shift+O 换行展开';
					add(footer('Enter 确认', ['↑↓ 选择', wrapKey, 'Tab 补充', 'Esc 取消']));
				}

				// ---- 底部分隔线 ----
				add(theme.fg(borderColor, '─'.repeat(width)));

				return lines;
			}

			// 页脚：主动作 accent + 其余 dim，用 ` · ` 分隔（ADR-0139 D2 / ADR-0145 D2）
			const footer = (primary: string, rest: string[]): string =>
				theme.fg('accent', ` ${primary}`) +
				(rest.length > 0 ? theme.fg('dim', `  ·  ${rest.join('  ·  ')}`) : '');

			// ============================================================
			// 输入处理
			// ============================================================
			function handleInput(data: string): void {
				const totalItems = allowOther ? options.length + 1 : options.length;

				if (state.inputMode) {
					// ---- 补充输入模式 ----
					if (matchesKey(data, Key.enter)) {
						// 提交当前选择的选项 + 补充信息
						const selIdx =
							state.selectedIndex < options.length ? state.selectedIndex : -1;
						if (selIdx >= 0) {
							const opt = options[selIdx];
							finish({
								value: opt.value,
								label: opt.label,
								supplement: state.inputText.trim() || undefined,
							});
						} else {
							finish({
								value: state.inputText.trim() || ('(user wrote)' as any),
								label: state.inputText.trim() || '(user wrote)',
								supplement: state.inputText.trim() || undefined,
							});
						}
					} else if (matchesKey(data, Key.escape)) {
						// 取消补充，回到选择模式
						state = { ...state, inputMode: false, inputText: '' };
						tui.requestRender();
					} else if (matchesKey(data, Key.backspace)) {
						state = { ...state, inputText: state.inputText.slice(0, -1) };
						tui.requestRender();
					} else if (data.length === 1 && data.charCodeAt(0) >= 32) {
						state = { ...state, inputText: state.inputText + data };
						tui.requestRender();
					}
					return;
				}

				// ---- 选择模式 ----

				// Tab → 进入补充输入模式
				if (matchesKey(data, Key.tab)) {
					state = { ...state, inputMode: true, inputText: '' };
					tui.requestRender();
					return;
				}

				// 导航
				if (matchesKey(data, Key.up)) {
					state = {
						...state,
						selectedIndex: Math.max(0, state.selectedIndex - 1),
					};
					tui.requestRender();
					return;
				}

				if (matchesKey(data, Key.down)) {
					state = {
						...state,
						selectedIndex: Math.min(totalItems - 1, state.selectedIndex + 1),
					};
					tui.requestRender();
					return;
				}

				// Ctrl+Shift+O 切换换行模式：开启后所有内容自动换行替代截断
				if (matchesKey(data, Key.ctrlShift('o'))) {
					state = { ...state, wrapMode: !state.wrapMode };
					tui.requestRender();
					return;
				}

				// Enter → 确认选择
				if (matchesKey(data, Key.enter)) {
					const selIdx = state.selectedIndex;
					if (selIdx < options.length) {
						const opt = options[selIdx];
						finish({ value: opt.value, label: opt.label });
					} else if (allowOther) {
						// "自定义输入" 选项：进入补充输入模式
						state = { ...state, inputMode: true, inputText: '' };
						tui.requestRender();
					}
					return;
				}

				// Esc → 取消
				if (matchesKey(data, Key.escape)) {
					finish(null);
				}
			}

			// ============================================================
			// 返回组件
			// ============================================================
			return {
				render,
				invalidate() {
					/* no cache */
				},
				handleInput,
				dispose() {
					if (opts?.signal) opts.signal.removeEventListener('abort', onAbort);
					_isSelecting = false;
					(globalThis as any).__piTmuxDialogState = { isSelecting: false };
					// 通知 pi-tmux-status：对话框关闭
					const cb = (globalThis as any).__piOnDialogChange;
					if (cb) cb(false);
				},
			};
		},
		{ overlay: true },
	);
}

// ============================================================
// 状态管理（模块级别，供其他扩展通过 import 访问）
// ============================================================
let _isSelecting = false;

/**
 * 当前是否有选择对话框正在显示。
 *
 * 以 `globalThis.__piTmuxDialogState` 为唯一真相（ADR-0137 D13 可副本化）：副本化后
 * 多个插件各带一份 selector 副本，模块级 `_isSelecting` 会各说各话，导致"同时开两个选择器"。
 * 模块变量只在本副本未见过 globalThis 时兜底。
 */
export function isSelecting(): boolean {
	const shared = (globalThis as { __piTmuxDialogState?: { isSelecting?: boolean } })
		.__piTmuxDialogState;
	if (typeof shared?.isSelecting === 'boolean') return shared.isSelecting;
	return _isSelecting;
}

// ============================================================
// showConfirm — 确认对话框
// ============================================================

/**
 * 显示一个简单的确认对话框（是/否），可配合 Tab 补充理由。
 * @param _message 作为 detail 显示在选项上方。
 * @param mode 视觉模式（默认 default）
 * @param opts.signal 外部取消信号：abort 时关闭对话框并返回 false
 */
export async function showConfirm(
	ctx: ExtensionContext,
	title: string,
	message: string,
	mode?: 'default' | 'warning' | 'danger',
	opts?: { signal?: AbortSignal; noAgentDefault?: boolean },
): Promise<boolean> {
	if (!ctx.hasUI) return false;

	// 免确认模式生效 → 不弹框（ADR-0161 D4）
	const skip = decideNoAgent('showConfirm', title, opts?.noAgentDefault);
	if (skip.skip) return skip.action === 'default' ? skip.value : false;
	const result = await showSelect(
		ctx,
		title,
		[
			{ value: false, label: '否' },
			{ value: true, label: '是' },
		],
		{ detail: message, mode, signal: opts?.signal },
	);

	return result?.value === true;
}

/**
 * 显示危险操作确认对话框（红色危险模式）。
 * 语义等同于 showConfirm，但边框渲染为红色 error 色。
 */
export async function showConfirmDestructive(
	ctx: ExtensionContext,
	title: string,
	message: string,
	opts?: { signal?: AbortSignal; noAgentDefault?: boolean },
): Promise<boolean> {
	return showConfirm(ctx, title, message, 'danger', opts);
}

// ============================================================
// Pi 扩展入口 — 仅用于注册
// ============================================================
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
	// 本扩展作为 Pi 的自动发现入口：功能通过 @zenone/pi-selector 的 import 提供，
	// 同时承载免确认模式的 flag 注册、状态机与 UI 收口（ADR-0161，唯一注册者）。
	initNoAgent(pi);
}
