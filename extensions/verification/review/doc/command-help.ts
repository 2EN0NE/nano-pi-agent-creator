/**
 * `/review doc`、`/review-end` 的命令声明表 —— 面板内帮助（`?`）与文本帮助同源（ADR-0139 D6）。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const docReviewCommands: readonly HelpCommand[] = [
	{ usage: '/review doc', description: '分块评审长文稿（类型 → 目标 → 计划 → 执行）' },
	{ usage: '/review-end', description: '结束文稿评审并回收评审上下文' },
];

export function renderDocReviewHelpText(): string {
	return renderHelpText(
		'review doc（长文稿分块评审）',
		docReviewCommands,
		'选择器：`↑↓` 移动  `Enter 确认`  `Esc` 返回上一步；分块设置里 `Enter 编辑` 数值项。',
	);
}
