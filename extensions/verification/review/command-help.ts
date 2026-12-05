/**
 * `/review`、`/end-review` 的命令声明表 —— 面板内帮助（`?`）与文本帮助同源（ADR-0139 D6）。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const reviewCommands: readonly HelpCommand[] = [
	{ usage: '/review', description: '启动一次评审（方案 → 目标 → 执行）' },
	{ usage: '/end-review', description: '结束当前评审并回收评审上下文' },
];

export function renderReviewHelpText(): string {
	return renderHelpText(
		'review（代码评审）',
		reviewCommands,
		'选择器：`↑↓` 移动  `Enter 确认`  `Esc 返回`；分支/提交选择器可直接输入过滤。',
	);
}
