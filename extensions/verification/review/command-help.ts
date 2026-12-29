/**
 * `/review`、`/review-end` 的命令声明表 —— 面板内帮助（`?`）与文本帮助同源（ADR-0139 D6）。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const reviewCommands: readonly HelpCommand[] = [
	{ usage: '/review', description: '启动一次评审（方案 → 目标 → 执行；第一屏含文稿评审）' },
	{
		usage: '/review doc',
		description: '直接进入文稿评审（技术文章 / 全文提炼，非 git 目录可用）',
	},
	{ usage: '/review resume', description: '恢复被打断的循环修复（继续当前轮或下一轮）' },
	{ usage: '/review-end', description: '结束当前评审并回收评审上下文（代码与文稿统一）' },
];

export function renderReviewHelpText(): string {
	return renderHelpText(
		'review（代码 / ADR / 测试 / 文稿评审）',
		reviewCommands,
		'选择器：`↑↓` 移动  `Enter 确认`  `Esc 返回`；分支/提交选择器可直接输入过滤。',
	);
}
