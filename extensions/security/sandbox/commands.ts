/**
 * `/sandbox` 的公开命令声明表 —— 面板内 `?` 与 `/sandbox ?` 的**唯一来源**（ADR-0139 D6）。
 *
 * 只列真正的命令；面板里的键位（`↑↓` / `Esc`）不伪装成命令，写在 footer 与帮助尾行里。
 * 命令面收敛为**子命令**（对齐 `/org`）：开关、放行、帮助都是 `/sandbox` 的参数，
 * 不再各占一个顶层命令。
 */
import { renderHelpText, type HelpCommand } from '@zenone/pi-tui-helpers';

export const sandboxCommands: readonly HelpCommand[] = [
	{
		usage: '/sandbox',
		description: '状态面板：是否启用、本会话拦截次数、生效策略与每条规则的来源',
	},
	{ usage: '/sandbox on', description: '本次会话启用（只影响之后启动的操作）' },
	{ usage: '/sandbox off', description: '本次会话禁用（已在跑的命令不受影响）' },
	{
		usage: '/sandbox allow <domain|write|read> <值>',
		description: '三选一放行：会话 / 用户授权（绑定当前目录 → grants.json）/ 拒绝',
	},
	{ usage: '/sandbox ?', description: '打印本帮助（与面板内 `?` 同源）' },
];

export function renderSandboxHelpText(): string {
	return renderHelpText(
		'sandbox（沙箱）',
		sandboxCommands,
		'面板：`↑↓` 滚动  `?` 帮助  `Esc` 关闭；状态栏 `|沙箱:<后端> 拦:N` 的 N 是本会话拦截次数',
	);
}
