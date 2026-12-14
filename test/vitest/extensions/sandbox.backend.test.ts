/**
 * sandbox — 后端词表与「进程型交接不做」的契约（ADR-0163 D1/D13 更正）
 *
 * `toRuntimePlatform` 是 Node 的 `darwin|linux|win32` 到 runtime 自己的
 * `macos|linux|windows` 的**唯一**映射点：直接透传会让 `isSupportedPlatform` 恒为 false，
 * 表现为「macOS 上没有可用后端」。
 *
 * 另：`@anthropic-ai/sandbox-runtime` 0.0.26 表达不了「网络不按域名收窄」（schema 要求
 * `network.allowedDomains` 必填、空数组即全禁，通配 `*` 被 `domainPatternSchema` 拒绝），
 * 所以进程型交接（org 成员 pi）不包沙箱——这里用 runtime 自己的 schema 把这条前提钉住：
 * 一旦上游允许 `*`（或允许省略 network），这条用例会红，届时才该重新评估交接。
 */
import { SandboxRuntimeConfigSchema } from '@anthropic-ai/sandbox-runtime';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const { backendName, toRuntimePlatform } =
	await import('../../../extensions/security/sandbox/backend/runtime.js');

describe('后端词表', () => {
	it('Node 平台名映射到 runtime 词表（darwin→macos / win32→windows）', () => {
		expect(toRuntimePlatform('darwin')).toBe('macos');
		expect(toRuntimePlatform('linux')).toBe('linux');
		expect(toRuntimePlatform('win32')).toBe('windows');
		expect(toRuntimePlatform('freebsd')).toBe('unknown');
	});

	it('后端名来自平台而不是配置值', () => {
		expect(backendName('darwin')).toBe('macos-seatbelt');
		expect(backendName('linux')).toBe('linux-bubblewrap');
		expect(backendName('win32')).toBe('none');
	});
});

describe('「网络不按域名收窄」在本后端不可表达（进程型交接因此不做）', () => {
	const filesystem = { denyRead: [], allowWrite: ['/tmp/x'], denyWrite: [] };

	it('通配 `*` 不是合法域名形态：下发它只会被拒绝', () => {
		const result = SandboxRuntimeConfigSchema.safeParse({
			network: { allowedDomains: ['*'], deniedDomains: [] },
			filesystem,
		});
		expect(result.success).toBe(false);
	});

	it('network 字段必填、空数组即全禁：没有「放行一切域名」的表达', () => {
		expect(SandboxRuntimeConfigSchema.safeParse({ filesystem }).success).toBe(false);
		const empty = SandboxRuntimeConfigSchema.safeParse({
			network: { allowedDomains: [], deniedDomains: [] },
			filesystem,
		});
		expect(empty.success).toBe(true);
		if (empty.success) expect(empty.data.network.allowedDomains).toEqual([]);
	});
});
