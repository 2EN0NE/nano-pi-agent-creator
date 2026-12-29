/**
 * `@zenone/pi-edit` × 沙箱受控写入口（ADR-0163 D13）
 *
 * 覆盖：
 *   - 桥存在且可用时，writeText / deleteFile 走桥（不直接碰 fs）
 *   - 桥缺席时回退自己的实现，写入真实落盘（无感降级）
 *   - 桥存在但 unavailable 时同样回退（沙箱禁用）
 *   - 读路径不受桥影响（读走应用层守卫，不走 worker）
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRealWorkspace } from '../../../extensions/accuracy/edit/shared/workspace.js';
import {
	createSandboxWriteBridge,
	type WriteBridgeState,
} from '../../../extensions/security/sandbox/tools/files.js';

const BRIDGE_KEY = '__sandboxWrite';

afterEach(() => {
	delete (globalThis as Record<string, unknown>)[BRIDGE_KEY];
	vi.restoreAllMocks();
});

function installBridge(available: boolean) {
	const writeFile = vi.fn(async () => {});
	const deleteFile = vi.fn(async () => {});
	(globalThis as Record<string, unknown>)[BRIDGE_KEY] = {
		available: () => available,
		writeFile,
		deleteFile,
	};
	return { writeFile, deleteFile };
}

describe('pi-edit 落盘走受控写入口', () => {
	it('桥可用时 writeText 交给沙箱，不落盘', async () => {
		const bridge = installBridge(true);
		const workspace = createRealWorkspace();
		await workspace.writeText('/tmp/should-not-be-written.txt', 'x');
		expect(bridge.writeFile).toHaveBeenCalledWith('/tmp/should-not-be-written.txt', 'x');
	});

	it('桥可用时 deleteFile 交给沙箱', async () => {
		const bridge = installBridge(true);
		const workspace = createRealWorkspace();
		await workspace.deleteFile('/tmp/whatever.txt');
		expect(bridge.deleteFile).toHaveBeenCalledWith('/tmp/whatever.txt');
	});

	it('桥缺席时回退自己的实现（真实落盘）', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'edit-bridge-'));
		const file = join(dir, 'a.txt');
		writeFileSync(file, 'old', 'utf8');
		try {
			const workspace = createRealWorkspace();
			await workspace.writeText(file, 'new');
			expect(readFileSync(file, 'utf8')).toBe('new');
			await workspace.deleteFile(file);
			expect(() => readFileSync(file, 'utf8')).toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('桥存在但不可用（沙箱禁用）时同样回退', async () => {
		const bridge = installBridge(false);
		const dir = mkdtempSync(join(tmpdir(), 'edit-bridge-off-'));
		const file = join(dir, 'b.txt');
		try {
			const workspace = createRealWorkspace();
			await workspace.writeText(file, 'wrote');
			expect(readFileSync(file, 'utf8')).toBe('wrote');
			expect(bridge.writeFile).not.toHaveBeenCalled();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('读路径不受桥影响', async () => {
		const bridge = installBridge(true);
		const dir = mkdtempSync(join(tmpdir(), 'edit-bridge-read-'));
		const file = join(dir, 'c.txt');
		writeFileSync(file, 'content', 'utf8');
		try {
			const workspace = createRealWorkspace();
			expect(await workspace.readText(file)).toBe('content');
			expect(bridge.writeFile).not.toHaveBeenCalled();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('桥的状态语义（ADR-0163 D5 fail-closed）', () => {
	function install(bridge: WriteBridgeState) {
		(globalThis as Record<string, unknown>)[BRIDGE_KEY] = createSandboxWriteBridge(
			() => bridge,
		);
	}

	it('blocked（后端失败）也必须接管：available 为真，写被拒且不落盘', async () => {
		install({ state: 'blocked', reason: '沙箱拒绝执行：初始化失败' });
		const dir = mkdtempSync(join(tmpdir(), 'edit-bridge-blocked-'));
		const file = join(dir, 'd.txt');
		try {
			await expect(createRealWorkspace().writeText(file, 'x')).rejects.toThrow(
				'沙箱拒绝执行',
			);
			expect(() => readFileSync(file, 'utf8')).toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('off（禁用 / 平台不支持）不接管：回退自己的实现', async () => {
		install({ state: 'off' });
		const dir = mkdtempSync(join(tmpdir(), 'edit-bridge-off2-'));
		const file = join(dir, 'e.txt');
		try {
			await createRealWorkspace().writeText(file, 'ok');
			expect(readFileSync(file, 'utf8')).toBe('ok');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
