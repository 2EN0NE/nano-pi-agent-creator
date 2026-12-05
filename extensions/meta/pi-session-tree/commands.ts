/**
 * 会话树插件的公开命令声明表 —— 面板内帮助（`?`）的唯一来源（ADR-0139 D6）。
 * 只列真正的命令；面板键位不伪装成命令。
 */
import type { HelpCommand } from '@zenone/pi-tui-helpers';

export const sessionTreeCommands: readonly HelpCommand[] = [
	{
		usage: '/custom-session-tree',
		description: '打开只读会话树检查器（结构 / 搜索 / 范围统计）',
	},
	{ usage: '/tree-stats', description: '打印会话树结构指标（非交互环境同样可用）' },
];
