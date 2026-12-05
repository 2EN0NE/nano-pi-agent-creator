/**
 * `/resource-tree` 的公开命令声明表 —— 面板内帮助（`?`）与文本帮助的唯一来源
 * （ADR-0139 D6：帮助从同源声明列出全部公开命令、参数、用法及说明）。
 *
 * 只列真正的命令；面板里的 `Space` / `Esc` 是纯 TUI 操作，不伪装成命令，
 * 它们出现在面板 footer 与见下说明里。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const resourceTreeCommands: readonly HelpCommand[] = [
	{
		usage: '/resource-tree',
		description: '打开面板：常驻/折叠开关与可见资源概览（只读；改配置用 /config 或 /preset）',
	},
];

export function renderResourceTreeHelpText(): string {
	return renderHelpText(
		'/resource-tree（资源树）',
		resourceTreeCommands,
		'面板内：`↑↓` 选择  `Space` 切换  `Esc` 关闭',
	);
}
