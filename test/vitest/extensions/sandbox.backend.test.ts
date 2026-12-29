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
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SandboxRuntimeConfigSchema } from '@anthropic-ai/sandbox-runtime';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const { backendName, probeBackend, resolveRipgrepCommand, toRuntimePlatform } =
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

describe('ripgrep 路径解析（pi 内置 bin/rg 兜底）', () => {
	it('PATH 无 rg 时回退到 <home>/.pi/agent/bin/rg', () => {
		const fakeHome = mkdtempSync(join(tmpdir(), 'sandbox-rg-home-'));
		try {
			const binDir = join(fakeHome, '.pi', 'agent', 'bin');
			mkdirSync(binDir, { recursive: true });
			const rgBin = join(binDir, 'rg');
			writeFileSync(rgBin, '#!/bin/sh\nexit 0\n', 'utf8');
			chmodSync(rgBin, 0o755);

			const found = resolveRipgrepCommand({ PATH: '/nonexistent' }, fakeHome);
			expect(found).toBe(rgBin);
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	it('尊重 PI_CODING_AGENT_DIR 覆盖的 bin/rg', () => {
		const customAgent = mkdtempSync(join(tmpdir(), 'sandbox-rg-agent-'));
		try {
			const binDir = join(customAgent, 'bin');
			mkdirSync(binDir, { recursive: true });
			const rgBin = join(binDir, 'rg');
			writeFileSync(rgBin, '#!/bin/sh\nexit 0\n', 'utf8');
			chmodSync(rgBin, 0o755);

			const found = resolveRipgrepCommand(
				{ PATH: '/nonexistent', PI_CODING_AGENT_DIR: customAgent },
				'/nonexistent-home',
			);
			expect(found).toBe(rgBin);
		} finally {
			rmSync(customAgent, { recursive: true, force: true });
		}
	});

	it('极简 PATH 仅含 rg 目录（不含 /usr/bin/which）也能直接命中 PATH 上的 rg', () => {
		const binDir = mkdtempSync(join(tmpdir(), 'sandbox-rg-path-'));
		try {
			const rgBin = join(binDir, 'rg');
			writeFileSync(rgBin, '#!/bin/sh\nexit 0\n', 'utf8');
			chmodSync(rgBin, 0o755);

			const found = resolveRipgrepCommand({ PATH: binDir }, '/nonexistent-home');
			expect(found).toBe(rgBin);
		} finally {
			rmSync(binDir, { recursive: true, force: true });
		}
	});

	it('忽略同名的可执行目录（不把目录误判为 rg 可执行文件）', () => {
		const binDir = mkdtempSync(join(tmpdir(), 'sandbox-rg-dir-'));
		try {
			mkdirSync(join(binDir, 'rg'), { recursive: true });
			expect(resolveRipgrepCommand({ PATH: binDir }, '/nonexistent-home')).toBeUndefined();
		} finally {
			rmSync(binDir, { recursive: true, force: true });
		}
	});

	it('probeBackend 传入非当前平台时不误报本机依赖结果', () => {
		const foreign = process.platform === 'darwin' ? 'linux' : 'darwin';
		const status = probeBackend(foreign);
		expect(status.supported).toBe(true);
		expect(status.dependenciesOk).toBe(false);
		expect(status.ripgrepPath).toBeUndefined();
	});

	it('PATH 与 agent bin 都没有可执行 rg 时返回 undefined', () => {
		const emptyHome = mkdtempSync(join(tmpdir(), 'sandbox-rg-empty-'));
		try {
			expect(resolveRipgrepCommand({ PATH: '/nonexistent' }, emptyHome)).toBeUndefined();
		} finally {
			rmSync(emptyHome, { recursive: true, force: true });
		}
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
