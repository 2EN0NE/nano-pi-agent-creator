/**
 * `/cloud-sessions` 的公开命令声明表 —— 面板内帮助（`?`）与文本帮助的唯一来源（ADR-0139 D6）。
 * 只列真正的命令；面板键位不伪装成命令。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const cloudSessionsCommands: readonly HelpCommand[] = [
	{
		usage: '/cloud-sessions',
		description: '打开云会话面板：同步、配置后端、查看状态与编辑设置',
	},
];

export function renderCloudSessionsHelpText(): string {
	return renderHelpText(
		'/cloud-sessions（云会话同步）',
		cloudSessionsCommands,
		'配置页：`↑↓` 导航  `Enter 开关/编辑`  `Ctrl+Shift+O` 展开详情  `Esc` 关闭',
	);
}
