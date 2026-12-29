import type { HelpCommand } from '@zenone/pi-tui-helpers';

export const scheduleCommands: readonly HelpCommand[] = [
	{
		usage: '/schedule',
		description: '打开定时任务总控面板（总闸、三态开关、执行规则、运行记录与私有凭证）',
	},
	{
		usage: '/schedule audit [目录]',
		description: '只读巡检指定目录（默认当前工作目录）是否存在未接入总控的自定义定时任务',
		draft: '/schedule audit ',
	},
];
