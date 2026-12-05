/**
 * `/answer` 的命令声明表 —— 面板内帮助（`?`）与文本帮助同源（ADR-0139 D6）。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const answerCommands: readonly HelpCommand[] = [
	{ usage: '/answer', description: '从最后一条助手消息提取问题，逐项作答' },
];

export function renderAnswerHelpText(): string {
	return renderHelpText(
		'/answer（逐项作答）',
		answerCommands,
		'面板：`Enter` 下一个  `Shift+Tab` 上一个  `Shift+Enter` 换行  `Esc` 取消；最后一步 `Enter` 提交全部答案。',
	);
}
