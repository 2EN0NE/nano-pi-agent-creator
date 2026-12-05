/**
 * `/log` 的公开命令声明表 —— 面板内帮助（`?`）与 `/log help` 文本的唯一来源
 * （ADR-0139 D6）。只列真正的命令；面板键位不伪装成命令。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const logCommands: readonly HelpCommand[] = [
	{ usage: '/log level', description: '交互式修改日志级别（可保存到项目/全局配置）' },
	{ usage: '/log config', description: '查看当前配置' },
	{ usage: '/log config reload', description: '重新加载配置文件' },
	{
		usage: '/log config level <name> [level]',
		description: '查看或设置某个日志器的级别（不传 level 只读）',
	},
	{ usage: '/log tail [n]', description: '显示最近 n 条日志（默认 20）' },
	{ usage: '/log path', description: '显示当前日志文件路径' },
	{
		usage: '/log set-output <file|console|both>',
		description: '切换输出目标',
	},
];

export function renderLogHelpText(): string {
	return renderHelpText(
		'/log（pi-logger）',
		logCommands,
		'面板内：`↑↓` 选择  `Enter` 选定  `Esc` 取消',
	);
}
