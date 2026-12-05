/**
 * `/rate-limit` 的公开命令声明表 —— 面板内帮助（`?`）的唯一来源
 * （ADR-0139 D6）。只列真正的命令；面板键位不伪装成命令。
 */
import type { HelpCommand } from '@zenone/pi-tui-helpers';

export const rateLimitCommands: readonly HelpCommand[] = [
	{
		usage: '/rate-limit',
		description: '打开限流配置面板（阈值 / 估算分母 / 自适应算法 / 模型配置）',
	},
	{
		usage: '/rate-limit-retry <entryId>',
		description: '连续 429 后从指定 entry 分叉会话重试',
	},
];
