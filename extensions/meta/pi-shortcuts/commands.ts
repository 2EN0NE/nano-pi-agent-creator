/**
 * `/shortcuts` 的公开命令声明表 —— 面板内帮助（`?`）与文本帮助的唯一来源
 * （ADR-0139 D6）。只列真正的命令；面板键位不伪装成命令。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const shortcutsCommands: readonly HelpCommand[] = [
	{
		usage: '/shortcuts',
		description: '编辑扩展快捷键：改前缀键与各插件子键（Tab 切标签，Enter 编辑）',
	},
];

export function renderShortcutsHelpText(): string {
	return renderHelpText(
		'/shortcuts（扩展快捷键）',
		shortcutsCommands,
		'面板内：`Tab` 切标签  `↑↓` 导航  `Enter` 编辑  `l` 切作用域  `Esc` 退出',
	);
}
