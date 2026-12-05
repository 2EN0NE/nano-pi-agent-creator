/**
 * `/wrangle` 的公开命令声明表 —— 面板内帮助（`?`）与文本帮助的唯一来源
 * （ADR-0139 D6）。只列真正的命令；面板键位不伪装成命令。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const wrangleCommands: readonly HelpCommand[] = [
	{
		usage: '/wrangle',
		description: '打开小组件管理面板：显示/隐藏各插件的 widget 与底部状态栏',
	},
];

export function renderWrangleHelpText(): string {
	return renderHelpText(
		'/wrangle（小组件管理）',
		wrangleCommands,
		'面板内：`↑↓` 选择  `Space` 显示/隐藏  `/` 过滤  `Esc` 关闭',
	);
}
