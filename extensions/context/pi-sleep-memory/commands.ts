import type { HelpCommand } from '@zenone/pi-tui-helpers';

export const sleepCommands: readonly HelpCommand[] = [
	{ usage: '/sleep', description: '打开夜间记忆整理概览' },
	{ usage: '/sleep status', description: '查看运行与调度状态' },
	{ usage: '/sleep doctor', description: '查看体检发现（只读）' },
	{ usage: '/sleep review', description: '打开候选记忆列表' },
	{ usage: '/sleep memories', description: '打开正式记忆列表' },
	{ usage: '/sleep settings', description: '打开设置面板' },
	{ usage: '/sleep schedule', description: '查看夜间调度只读摘要与 /schedule 入口' },
	{ usage: '/sleep run', description: '预览并确认手动整理' },
	{ usage: '/sleep help', description: '显示命令用法' },
];
