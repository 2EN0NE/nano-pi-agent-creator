/**
 * files 插件的公开命令声明表 —— 面板内帮助的唯一来源（ADR-0139 D6）。
 * 只列真正的命令；面板键位不伪装成命令。
 */
import type { HelpCommand } from '@zenone/pi-tui-helpers';

export const filesCommands: readonly HelpCommand[] = [
	{ usage: '/files', description: '打开文件选择器（多选后交给模型处理）' },
	{
		usage: '/diff',
		description: '打开文件选择器：选中 tracked 文件后直接看 diff（不接受路径参数）',
	},
	{
		usage: '/changes [cls]',
		description: '列出本会话记录到的文件变更；`cls` 清空记录',
	},
];
