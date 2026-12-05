/**
 * `/smart-context` 的公开命令声明表 —— 面板内帮助（`?`）与 `/smart-context help` 文本的
 * 唯一来源（ADR-0139 D6）。只列真正的命令；面板键位不伪装成命令。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const smartContextCommands: readonly HelpCommand[] = [
	{ usage: '/smart-context', description: '打开装配面板（非交互终端打印状态）' },
	{ usage: '/smart-context status', description: '一行状态：装配 / 预热 / 压缩 / pin' },
	{ usage: '/smart-context pin <packId>', description: '钉住某个模型指导包（如 model/claude）' },
	{ usage: '/smart-context auto', description: '解除 pin，回到自动判定' },
	{ usage: '/smart-context on', description: '启用装配' },
	{ usage: '/smart-context off', description: '停用装配' },
	{ usage: '/smart-context compression on|off', description: '开关消息与工具结果压缩' },
	{ usage: '/smart-context help', description: '显示本帮助' },
];

export function renderSmartContextHelpText(): string {
	return renderHelpText(
		'/smart-context（模型指导装配）',
		smartContextCommands,
		'面板内：`↑↓` 移动  `Enter` 进入  `Space` 开关  `p` 钉住/解除  `o` 包文件  `r` 重新判定  `Esc` 返回',
	);
}
