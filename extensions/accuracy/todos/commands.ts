/**
 * `/todos` 的公开命令声明表 —— 面板内帮助（`?`）的唯一来源
 * （ADR-0139 D6）。只列真正的命令；面板键位不伪装成命令。
 */
import type { HelpCommand } from '@zenone/pi-tui-helpers';

export const todosCommands: readonly HelpCommand[] = [
	{
		usage: '/todos [关键词]',
		description: '打开待办面板（带初始搜索词）；非交互终端打印清单',
	},
];
