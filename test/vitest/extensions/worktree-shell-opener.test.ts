/**
 * pi-worktree — handleShell 的平台 opener 三分支（ADR-0151 D5）
 *
 * 此前 `/worktree shell` 在 Warp 里的「开新标签」把「非 macOS」当成 Linux，win32 上
 * 下发 `xdg-open`（不存在）→ 死功能且只弹一条成功提示。本用例钉住实际下发的命令：
 *   - tmux 优先：`tmux split-window -h -c <dir>`
 *   - Warp：darwin `open` / win32 `rundll32 url.dll,FileProtocolHandler` / 其余 `xdg-open`
 *   - 都不满足：按平台给 `Worktree path`（darwin）或 `cd "…"` 提示
 *
 * spawn 被 mock（只记录调用），平台用 defineProperty 桩 `process.platform`，
 * 因此三分支都能在 macOS/Linux 上跑。
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('node:child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:child_process')>();
	return { ...actual, spawn: vi.fn(() => ({ unref: () => {} })) };
});

import { spawn } from 'node:child_process';
import { handleShell } from '../../../extensions/meta/worktree/lib/handlers.js';

const mockSpawn = vi.mocked(spawn);
const REAL_PLATFORM = process.platform;

/** 与 handleShell 内部的平台分支一一对应（Warp 走 opener，其余走提示）。 */
const OPENER: Record<string, [string, string[]]> = {
	darwin: ['open', []],
	win32: ['rundll32', ['url.dll,FileProtocolHandler']],
	linux: ['xdg-open', []],
};

function setPlatform(platform: NodeJS.Platform): void {
	Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

let repoRoot: string;

beforeEach(() => {
	repoRoot = mkdtempSync(join(tmpdir(), 'worktree-shell-'));
	vi.clearAllMocks();
	delete process.env.TMUX;
	delete process.env.WARP_IS_LOCAL_SHELL_SESSION;
	delete process.env.TERM_PROGRAM;
});

afterEach(() => {
	Object.defineProperty(process, 'platform', { value: REAL_PLATFORM, configurable: true });
	delete process.env.TMUX;
	delete process.env.WARP_IS_LOCAL_SHELL_SESSION;
	delete process.env.TERM_PROGRAM;
	rmSync(repoRoot, { recursive: true, force: true });
});

function makeCtx() {
	const notify = vi.fn();
	return { ctx: { cwd: repoRoot, ui: { notify } } as any, notify };
}

describe('handleShell 平台 opener 三分支（ADR-0151 D5）', () => {
	it('tmux 内优先 split-window，不碰平台 opener', () => {
		process.env.TMUX = '/tmp/tmux-1000/default,123,0';
		setPlatform('win32');
		const { ctx } = makeCtx();
		handleShell(repoRoot, ctx, 'main');
		expect(mockSpawn).toHaveBeenCalledWith('tmux', ['split-window', '-h', '-c', repoRoot], {
			stdio: 'ignore',
		});
	});

	for (const platform of ['darwin', 'win32', 'linux'] as NodeJS.Platform[]) {
		it(`${platform} + Warp → ${OPENER[platform][0]} 打开 warp:// 新标签`, () => {
			process.env.TERM_PROGRAM = 'WarpTerminal';
			setPlatform(platform);
			const { ctx, notify } = makeCtx();
			handleShell(repoRoot, ctx, 'main');
			const url = `warp://action/new_tab?path=${encodeURIComponent(repoRoot)}`;
			expect(mockSpawn).toHaveBeenCalledWith(
				OPENER[platform][0],
				[...OPENER[platform][1], url],
				{ detached: true, stdio: 'ignore' },
			);
			expect(notify).toHaveBeenCalledWith(expect.stringContaining('Opened Warp tab'), 'info');
		});
	}

	it('非 tmux / 非 Warp 的 darwin → 提示 Worktree path', () => {
		setPlatform('darwin');
		const { ctx, notify } = makeCtx();
		handleShell(repoRoot, ctx, 'main');
		expect(mockSpawn).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining('Worktree path'), 'info');
	});

	for (const platform of ['linux', 'win32'] as NodeJS.Platform[]) {
		it(`非 tmux / 非 Warp 的 ${platform} → 提示 cd 命令`, () => {
			setPlatform(platform);
			const { ctx, notify } = makeCtx();
			handleShell(repoRoot, ctx, 'main');
			expect(mockSpawn).not.toHaveBeenCalled();
			expect(notify).toHaveBeenCalledWith(`cd "${repoRoot}"`, 'info');
		});
	}

	it('工作树目录不存在 → 报错且不下发任何命令', () => {
		setPlatform('win32');
		const { ctx, notify } = makeCtx();
		rmSync(repoRoot, { recursive: true, force: true });
		handleShell(repoRoot, ctx, 'main');
		expect(mockSpawn).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining('not found'), 'error');
	});
});
