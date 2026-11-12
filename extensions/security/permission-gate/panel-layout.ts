/**
 * permission-gate — TUI 视口预算的唯一口径。
 *
 * `terminal.rows` 是**整屏**行数，而 `ctx.ui.custom` 非 overlay 路径把面板放进 editor dock
 * （`chat-viewport.js` 的 root VStack），面板实得 `rows − 4`：
 * transcript 保底 1 行 + footer 3 行（cwd / 模型·用量 / 状态栏）。
 *
 * 不减掉它，按整屏预算渲染时底部分隔线与快捷键提示会被布局**从底部**裁掉
 * （`docs/pi-ext-knowledge/fullrender-and-fullscreen.md` 铁律 1：总高 ≤ 视口）。
 * 两个口径（整屏 / 面板实得）混用是这类「提示行消失」故障的根因，故收在一处。
 */

/** 面板之外被 dock 占掉的行数（transcript 1 + footer 3） */
export const PANEL_DOCK_ROWS = 4;

/** 面板实得行数（终端整屏行数 → 面板可用行数） */
export function panelRows(terminalRows: number): number {
	return Math.max(0, terminalRows - PANEL_DOCK_ROWS);
}
