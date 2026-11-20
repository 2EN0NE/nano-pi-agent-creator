/**
 * package-manager.reconcileLocalPackageLinks — Vitest 单元测试
 *
 * 覆盖的缺陷：`_shouldSkipNpmInstall()` 只按 mtime 判断，导致「package.json 无变化、
 * 但 node_modules/@zenone 里的本地包链接已漂移」永远修不好（分支切换后源码目录改名
 * 或消失 → 死链残留 + 新包名链接缺失 → pi 启动报 Cannot find module）。
 *
 * 判据：链接的真实解析目标，而不是「文件存在」。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';

import { PackageManager } from '../../../scripts/lib/package-manager.js';

let tmpDir: string;
let targetDir: string;
let zenoneDir: string;

beforeEach(() => {
	tmpDir = join(tmpdir(), `pkg-links-test-${randomBytes(4).toString('hex')}`);
	targetDir = join(tmpDir, '.pi');
	zenoneDir = join(targetDir, 'node_modules', '@zenone');
	mkdirSync(zenoneDir, { recursive: true });
});

afterEach(() => {
	rmSync(tmpDir, { recursive: true, force: true });
});

/** 在 targetDir 下造一个本地包目录（相对路径依赖 ./extensions/<name>） */
function createLocalPkg(name: string): string {
	const dir = join(targetDir, 'extensions', name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, 'package.json'),
		JSON.stringify({ name: `@zenone/${name}`, version: '1.0.0' }) + '\n',
		'utf8',
	);
	return dir;
}

function pm(dryRun = false): PackageManager {
	return new PackageManager({ targetDir, projectRoot: tmpDir, dryRun });
}

function isLink(p: string): boolean {
	try {
		return lstatSync(p).isSymbolicLink();
	} catch {
		return false;
	}
}

describe('reconcileLocalPackageLinks', () => {
	it('删除指向已消失目标的死链', () => {
		symlinkSync('../../extensions/pi-ghost', join(zenoneDir, 'pi-ghost'), 'dir');
		expect(existsSync(join(zenoneDir, 'pi-ghost'))).toBe(false);

		const result = pm().reconcileLocalPackageLinks(new Map());

		expect(result.removedDead).toBe(1);
		expect(isLink(join(zenoneDir, 'pi-ghost'))).toBe(false);
	});

	it('缺失的链接被建立，且解析到声明的目标目录', () => {
		const pkgDir = createLocalPkg('pi-journal');

		const result = pm().reconcileLocalPackageLinks(
			new Map([['@zenone/pi-journal', './extensions/pi-journal']]),
		);

		expect(result.repaired).toBe(1);
		const linkPath = join(zenoneDir, 'pi-journal');
		expect(existsSync(linkPath)).toBe(true);
		expect(realpathSync(linkPath)).toBe(realpathSync(pkgDir));
	});

	it('指向错误目标的链接被改正（如改名后的旧指向）', () => {
		const pkgDir = createLocalPkg('pi-journal');
		// 模拟改名：链接还指着旧目录
		mkdirSync(join(targetDir, 'extensions', 'pi-eventlog'), { recursive: true });
		symlinkSync('../../extensions/pi-eventlog', join(zenoneDir, 'pi-journal'), 'dir');

		const result = pm().reconcileLocalPackageLinks(
			new Map([['@zenone/pi-journal', './extensions/pi-journal']]),
		);

		expect(result.repaired).toBe(1);
		expect(realpathSync(join(zenoneDir, 'pi-journal'))).toBe(realpathSync(pkgDir));
	});

	it('已正确的链接不动（幂等）', () => {
		createLocalPkg('pi-journal');
		const packages = new Map([['@zenone/pi-journal', './extensions/pi-journal']]);

		expect(pm().reconcileLocalPackageLinks(packages).repaired).toBe(1);
		const second = pm().reconcileLocalPackageLinks(packages);

		expect(second).toEqual({ removedDead: 0, repaired: 0, skippedNonLink: 0 });
	});

	it('目标目录不存在时不造悬空链接', () => {
		const result = pm().reconcileLocalPackageLinks(
			new Map([['@zenone/pi-journal', './extensions/pi-journal']]),
		);

		expect(result).toEqual({ removedDead: 0, repaired: 0, skippedNonLink: 0 });
		expect(isLink(join(zenoneDir, 'pi-journal'))).toBe(false);
	});

	it('同名实体目录不删除，计入 skippedNonLink（交给 npm install）', () => {
		createLocalPkg('pi-journal');
		const realDir = join(zenoneDir, 'pi-journal');
		mkdirSync(realDir, { recursive: true });
		writeFileSync(join(realDir, 'index.js'), '// registry install\n', 'utf8');

		const result = pm().reconcileLocalPackageLinks(
			new Map([['@zenone/pi-journal', './extensions/pi-journal']]),
		);

		expect(result.skippedNonLink).toBe(1);
		expect(result.repaired).toBe(0);
		expect(existsSync(join(realDir, 'index.js'))).toBe(true);
	});

	it('dry-run 只统计，不写盘', () => {
		createLocalPkg('pi-journal');
		symlinkSync('../../extensions/pi-ghost', join(zenoneDir, 'pi-ghost'), 'dir');

		const result = pm(true).reconcileLocalPackageLinks(
			new Map([['@zenone/pi-journal', './extensions/pi-journal']]),
		);

		expect(result.removedDead).toBe(1);
		expect(result.repaired).toBe(1);
		expect(isLink(join(zenoneDir, 'pi-ghost'))).toBe(true); // 未被删
		expect(isLink(join(zenoneDir, 'pi-journal'))).toBe(false); // 未被建
	});

	it('支持绝对路径声明（源码目录里未被同步的包）', () => {
		const srcPkg = join(tmpDir, 'src-extensions', 'pi-lab');
		mkdirSync(srcPkg, { recursive: true });
		writeFileSync(
			join(srcPkg, 'package.json'),
			JSON.stringify({ name: '@zenone/pi-lab' }) + '\n',
			'utf8',
		);

		const result = pm().reconcileLocalPackageLinks(new Map([['@zenone/pi-lab', srcPkg]]));

		expect(result.repaired).toBe(1);
		expect(realpathSync(join(zenoneDir, 'pi-lab'))).toBe(realpathSync(srcPkg));
	});
});
