/**
 * 配置面板的顶框与 footer —— 抽成纯函数以便 headless 断言（ADR-0139 D2/D6）。
 * 标题用插件英文名，动作标记用 accent + 显式文字。
 * 主题窄化与顶框都复用 `@zenone/pi-tui-helpers`（`PanelTheme` / `topBorder`），
 * 不要在本插件再声明一份——`topBorder` 已经带 visibleWidth 计算、超宽截断与下界保护。
 */
import { topBorder, type PanelTheme } from '@zenone/pi-tui-helpers';

/** `── cloud-sessions · 配置 ─────…`（纯横线顶框） */
export function configHeader(width: number, theme: PanelTheme): string {
	return theme.fg('accent', topBorder('── cloud-sessions · 配置 ', width));
}

/** footer：命令等价动作优先，其后才是导航键 */
export function configFooter(theme: PanelTheme): string {
	return (
		'  ' +
		theme.fg('accent', 'Enter 开关/编辑') +
		theme.fg('dim', ' · ↑↓ 导航 · Ctrl+Shift+O 详情 · Esc 关闭')
	);
}
