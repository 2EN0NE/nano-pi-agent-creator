/**
 * files 插件 — 平台 opener 三分支（ADR-0151 D5）
 *
 * 覆盖此前完全没被执行的 win32 分支，以及「explorer 成功也返回 1，故 win32 不以
 * 退出码判失败」这条显式豁免：
 *   - openPath：darwin `open` / win32 `rundll32 url.dll,FileProtocolHandler` / 其余 `xdg-open`
 *   - revealPath：darwin `open [-R]` / win32 `explorer /select,<path>` / 其余 `xdg-open`
 *   - revealPath 的退出码语义：win32 非 0 只 log.warn（explorer 成功也返回 1），其余平台非 0 报错
 *
 * 判据是**实际下发的命令与参数**（pi.exec 被 mock），不是「有没有抛异常」。
 * 平台用 defineProperty 桩掉 process.platform（它是 configurable 的值属性），
 * 因此三种平台都能在 macOS/Linux 上跑，不需要 Windows 机器。
 *
 * win32 的 reveal 走 `spawnSync(..., { windowsVerbatimArguments: true })` 而非 pi.exec：
 * pi.exec 不暴露该选项，Node 会给含空格参数整体加引号并把内部引号转义成 `\"`，
 * `/select,"<path>"` 就到不了 shell32（ADR-0151 D5）。该选项的真实效果只能在 Windows 上
 * 观测，用例钉住的是「verbatim 选项确实被下发」这一层。
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';

vi.mock('node:child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:child_process')>();
	return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import type { FileEntry } from '../../../extensions/tui/files/types.js';
import { openPath, revealPath } from '../../../extensions/tui/files/actions.js';

const REAL_PLATFORM = process.platform;
const mockSpawnSync = vi.mocked(spawnSync);

function setPlatform(platform: NodeJS.Platform): void {
	Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

let tmpDir: string;
let filePath: string;
let dirPath: string;

beforeEach(() => {
	vi.clearAllMocks();
	// 默认成功：win32 分支会真的拉起 explorer，测试里绝不允许。
	mockSpawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '', pid: 1, output: [] } as any);
	tmpDir = mkdtempSync(join(tmpdir(), 'files-opener-'));
	filePath = join(tmpDir, 'note.md');
	dirPath = join(tmpDir, 'sub');
	writeFileSync(filePath, '# hi\n', 'utf8');
	mkdirSync(dirPath);
});

afterEach(() => {
	Object.defineProperty(process, 'platform', { value: REAL_PLATFORM, configurable: true });
	rmSync(tmpDir, { recursive: true, force: true });
});

function entry(path: string, isDirectory = false): FileEntry {
	return {
		canonicalPath: path,
		resolvedPath: path,
		displayPath: path,
		exists: true,
		isDirectory,
		gitRoot: undefined,
		inRepo: false,
		isTracked: false,
		isReferenced: false,
		hasSessionChange: false,
		lastTimestamp: 0,
	};
}

function makeCtx() {
	const notify = vi.fn();
	return { ctx: { ui: { notify } } as any, notify };
}

/** pi.exec 的替身：返回配置的退出码，并记录命令与参数。 */
function makePi(result: { code: number; stderr?: string } = { code: 0 }) {
	const exec = vi.fn(async () => ({
		code: result.code,
		stdout: '',
		stderr: result.stderr ?? '',
	}));
	return { pi: { exec } as any, exec };
}

describe('openPath 平台三分支（ADR-0151 D5）', () => {
	it('darwin → open <path>', async () => {
		setPlatform('darwin');
		const { pi, exec } = makePi();
		await openPath(pi, makeCtx().ctx, entry(filePath));
		expect(exec).toHaveBeenCalledWith('open', [filePath]);
	});

	it('win32 → rundll32 url.dll,FileProtocolHandler <path>（不经过 shell）', async () => {
		setPlatform('win32');
		const { pi, exec } = makePi();
		await openPath(pi, makeCtx().ctx, entry(filePath));
		expect(exec).toHaveBeenCalledWith('rundll32', ['url.dll,FileProtocolHandler', filePath]);
	});

	it('其余平台（linux）→ xdg-open <path>', async () => {
		setPlatform('linux');
		const { pi, exec } = makePi();
		await openPath(pi, makeCtx().ctx, entry(filePath));
		expect(exec).toHaveBeenCalledWith('xdg-open', [filePath]);
	});

	it('文件不存在时不调用 opener，直接报错', async () => {
		setPlatform('linux');
		const { pi, exec } = makePi();
		const { ctx, notify } = makeCtx();
		await openPath(pi, ctx, entry(join(tmpDir, 'ghost.md')));
		expect(exec).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining('文件不存在'), 'error');
	});

	it('退出码非 0 → 用 stderr 报错（三分支一致：openPath 无退出码豁免）', async () => {
		for (const platform of ['darwin', 'win32', 'linux'] as NodeJS.Platform[]) {
			setPlatform(platform);
			const { pi } = makePi({ code: 1, stderr: 'boom' });
			const { ctx, notify } = makeCtx();
			await openPath(pi, ctx, entry(filePath));
			expect(notify).toHaveBeenCalledWith('boom', 'error');
		}
	});
});

describe('revealPath 平台三分支（ADR-0151 D5）', () => {
	it('darwin 文件 → open -R <path>', async () => {
		setPlatform('darwin');
		const { pi, exec } = makePi();
		await revealPath(pi, makeCtx().ctx, entry(filePath));
		expect(exec).toHaveBeenCalledWith('open', ['-R', filePath]);
	});

	it('darwin 目录 → open <path>', async () => {
		setPlatform('darwin');
		const { pi, exec } = makePi();
		await revealPath(pi, makeCtx().ctx, entry(dirPath, true));
		expect(exec).toHaveBeenCalledWith('open', [dirPath]);
	});

	it('win32 → explorer /select,"<path>" 且必须 verbatim 下发（否则 Node 会二次加引号）', async () => {
		setPlatform('win32');
		const { pi, exec } = makePi();
		await revealPath(pi, makeCtx().ctx, entry(filePath));
		expect(mockSpawnSync).toHaveBeenCalledWith('explorer', [`/select,"${filePath}"`], {
			windowsVerbatimArguments: true,
			// 同步 spawn 必须有上界：explorer 在不可达路径上可能长时间不返回，否则会冻结 TUI。
			timeout: 10_000,
		});
		expect(exec).not.toHaveBeenCalled();
	});

	it('其余平台（linux）文件 → xdg-open <父目录>', async () => {
		setPlatform('linux');
		const { pi, exec } = makePi();
		await revealPath(pi, makeCtx().ctx, entry(filePath));
		expect(exec).toHaveBeenCalledWith('xdg-open', [dirname(filePath)]);
	});

	it('其余平台（linux）目录 → xdg-open <自身>', async () => {
		setPlatform('linux');
		const { pi, exec } = makePi();
		await revealPath(pi, makeCtx().ctx, entry(dirPath, true));
		expect(exec).toHaveBeenCalledWith('xdg-open', [dirPath]);
	});

	it('win32 退出码 1（explorer 成功也返回 1）→ 不打扰用户', async () => {
		setPlatform('win32');
		mockSpawnSync.mockReturnValue({
			status: 1,
			stdout: '',
			stderr: '',
			pid: 1,
			output: [],
		} as any);
		const { pi } = makePi({ code: 1 });
		const { ctx, notify } = makeCtx();
		await revealPath(pi, ctx, entry(filePath));
		expect(notify).not.toHaveBeenCalled();
	});

	it('win32 超时被终止（spawnSync 同时回填 ETIMEDOUT）→ 只留痕、不打扰用户', async () => {
		setPlatform('win32');
		// 真实形状：超时被 kill 时 status=null、signal=SIGTERM，**且** error.code=ETIMEDOUT。
		// 少了 ETIMEDOUT 就跟「spawn 失败」长得一样，会让这条判据形同虚设。
		mockSpawnSync.mockReturnValue({
			status: null,
			signal: 'SIGTERM',
			error: Object.assign(new Error('spawnSync explorer ETIMEDOUT'), { code: 'ETIMEDOUT' }),
			stdout: '',
			stderr: '',
			pid: 1,
			output: [],
		} as any);
		const { ctx, notify } = makeCtx();
		await revealPath(makePi().pi, ctx, entry(filePath));
		expect(notify).not.toHaveBeenCalled();
	});

	it('win32 spawn 本身失败（如 explorer 缺失）→ 报错给用户', async () => {
		setPlatform('win32');
		mockSpawnSync.mockReturnValue({
			status: null,
			error: Object.assign(new Error('spawnSync explorer ENOENT'), { code: 'ENOENT' }),
		} as any);
		const { ctx, notify } = makeCtx();
		await revealPath(makePi().pi, ctx, entry(filePath));
		expect(notify).toHaveBeenCalledWith(expect.stringContaining('Failed to reveal'), 'error');
	});

	it('非 win32 退出码非 0 → 报错（豁免只针对 win32）', async () => {
		for (const platform of ['darwin', 'linux'] as NodeJS.Platform[]) {
			setPlatform(platform);
			const { pi } = makePi({ code: 1, stderr: 'nope' });
			const { ctx, notify } = makeCtx();
			await revealPath(pi, ctx, entry(filePath));
			expect(notify).toHaveBeenCalledWith('nope', 'error');
		}
		expect(mockSpawnSync).not.toHaveBeenCalled();
	});
});
