/**
 * package-manager 的 `@zenone/*` 链接类型（ADR-0151 D4）
 *
 * Windows 上 `symlinkSync(..., 'dir')` 建的是真符号链接，需要 Developer Mode /
 * SeCreateSymbolicLinkPrivilege，否则 EPERM——而 sync 每次都会修链接漂移，等于
 * Windows 用户完全跑不通 sync。判据因此是**下发给 fs 的第三个参数**：
 *   - win32 → `'junction'`（目录联接，无需特权，目标必须是绝对路径）
 *   - 其余平台 → `'dir'` + 相对目标（保持原有行为，仓库可整体搬移）
 *
 * `vi.spyOn(fs, 'symlinkSync')` 对 node:fs 的 ESM 命名空间不可用（Node 拒绝重定义），
 * 故用 vi.mock 包装同一次真实调用，既能断言参数又不改变落盘行为。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';

vi.mock('node:fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs')>();
	return { ...actual, symlinkSync: vi.fn(actual.symlinkSync) };
});

import { PackageManager } from '../../../scripts/lib/package-manager.js';

const mockSymlinkSync = vi.mocked(symlinkSync);
const REAL_PLATFORM = process.platform;

let tmpDir: string;
let targetDir: string;
let pkgDir: string;

beforeEach(() => {
	vi.clearAllMocks();
	tmpDir = mkdtempSync(join(tmpdir(), `pkg-junction-${randomBytes(4).toString('hex')}-`));
	targetDir = join(tmpDir, '.pi');
	pkgDir = join(targetDir, 'extensions', 'pi-journal');
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(
		join(pkgDir, 'package.json'),
		`${JSON.stringify({ name: '@zenone/pi-journal', version: '1.0.0' })}\n`,
		'utf8',
	);
});

afterEach(() => {
	Object.defineProperty(process, 'platform', { value: REAL_PLATFORM, configurable: true });
	rmSync(tmpDir, { recursive: true, force: true });
});

function setPlatform(platform: NodeJS.Platform): void {
	Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

function reconcile(): void {
	new PackageManager({
		targetDir,
		projectRoot: tmpDir,
		dryRun: false,
	}).reconcileLocalPackageLinks(new Map([['@zenone/pi-journal', './extensions/pi-journal']]));
}

const linkPath = (): string => join(targetDir, 'node_modules', '@zenone', 'pi-journal');

describe('@zenone 链接类型按平台选择（ADR-0151 D4）', () => {
	it('win32 → junction + 绝对目标', () => {
		setPlatform('win32');
		reconcile();
		expect(mockSymlinkSync).toHaveBeenCalledWith(pkgDir, linkPath(), 'junction');
	});

	it('darwin → dir + 相对目标（保持原行为）', () => {
		setPlatform('darwin');
		reconcile();
		const [target, path, type] = mockSymlinkSync.mock.calls.at(-1) ?? [];
		expect(type).toBe('dir');
		expect(target).toBe('../../extensions/pi-journal');
		expect(path).toBe(linkPath());
	});

	it('linux → dir + 相对目标（保持原行为）', () => {
		setPlatform('linux');
		reconcile();
		expect(mockSymlinkSync.mock.calls.at(-1)?.[2]).toBe('dir');
	});

	it('链接真的建立且解析到源目录（mock 不改变落盘行为）', () => {
		reconcile();
		expect(lstatSync(linkPath()).isSymbolicLink()).toBe(true);
		expect(existsSync(linkPath())).toBe(true);
		expect(realpathSync(linkPath())).toBe(realpathSync(pkgDir));
	});
});
