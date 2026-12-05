/**
 * `/loop` 的命令声明表 —— 面板内帮助（`?`）与文本帮助的唯一来源（ADR-0139 D6）。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const loopCommands: readonly HelpCommand[] = [
	{ usage: '/loop', description: '打开预设选择面板（测试 / 自检 / 自定义跳出条件）' },
	{ usage: '/loop tests', description: '每轮跑测试，直到通过' },
	{ usage: '/loop self', description: '每轮自检，直到没有待修项' },
	{ usage: '/loop custom <条件>', description: '按自定义跳出条件循环' },
];

export function renderLoopHelpText(): string {
	return renderHelpText(
		'/loop（后续循环）',
		loopCommands,
		'面板：`↑↓` 选择  `Enter 确认`  `Esc` 取消。',
	);
}
