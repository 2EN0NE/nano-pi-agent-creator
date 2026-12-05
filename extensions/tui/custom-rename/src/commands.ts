import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';
import { openRenameSettings } from './ui.js';

/**
 * 注册 /auto-rename 命令：打开 TUI 配置面板（开关 + 选择模型等全部在面板内完成）。
 *
 * 不再提供 on/off/status 子命令——开关与模型配置统一由 TUI 面板承接
 * （见 src/ui.ts 的 RenameSettingsPanel）。
 */
export function registerAutoRenameCommand(pi: ExtensionAPI): void {
	pi.registerCommand('auto-rename', {
		description: '自动重命名设置（TUI 面板：开关 / 模型 / 标题长度 / thinking）',
		handler: async (_args: string, ctx) => {
			// 非交互终端没有面板：把与面板 `?` 同源的文本帮助发给用户（ADR-0139 D6）
			if (!ctx.hasUI) {
				ctx.ui?.notify?.(renderAutoRenameHelpText(), 'info');
				return;
			}
			openRenameSettings(ctx);
		},
	});
}

// ── 面板内帮助（ADR-0139 D6）──────────────────────────────────
// `/auto-rename` 的公开命令声明表：面板 `?` 与非交互文本帮助的唯一来源。
export const autoRenameCommands: readonly HelpCommand[] = [
	{
		usage: '/auto-rename',
		description: '打开设置面板：开关 / 重命名模型 / 标题长度 / Thinking 级别',
	},
];

export function renderAutoRenameHelpText(): string {
	return renderHelpText(
		'/auto-rename（自动重命名）',
		autoRenameCommands,
		'面板内：`↑↓` 选择  `回车/空格` 修改  `Esc` 退出',
	);
}
