/**
 * `/ci-watch` 的公开命令声明表 —— 面板内帮助（`?`）与文本帮助的唯一来源（ADR-0139 D6）。
 * 只列真正的命令；面板键位不伪装成命令。该插件没有「重跑」能力，帮助里也不要暗示。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const ciWatchCommands: readonly HelpCommand[] = [
	{ usage: '/ci-watch', description: '打开 CI 监控面板（选择 PR / 分支 / 设置）' },
	{ usage: '/ci-watch <PR编号|分支名>', description: '直接开始监控指定 PR 或分支' },
];

export function renderCiWatchHelpText(): string {
	return renderHelpText(
		'/ci-watch（CI 监控）',
		ciWatchCommands,
		'面板内：`↑↓` 导航  `Enter 选择`  `Ctrl+Shift+O` 展开/折叠轮询配置  `Esc` 关闭',
	);
}
