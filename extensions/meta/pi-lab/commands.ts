/**
 * `/lab` 的命令声明表 —— 面板内帮助（`?`）与文本帮助同源（ADR-0139 D6）。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const labCommands: readonly HelpCommand[] = [
	{ usage: '/lab', description: '打开实验面板：分桶 / 汇总两页、实验臂与贝叶斯读数' },
];

export function renderLabHelpText(): string {
	return renderHelpText(
		'/lab（实验面板）',
		labCommands,
		[
			'一级：`Tab` 切分桶/汇总  `↑↓` 导航  `Enter 进入实验`  `Esc` 关闭',
			'二级：`Tab` 切统计/设置/重置  `←→` 切指标  `Esc` 返回一级',
		].join('\n'),
	);
}
