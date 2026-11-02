/**
 * e2e 沙箱的 `@zenone/*` 链接清单对账（ADR-0074 / AGENTS 第 20 条）
 *
 * 背景：e2e 沙箱建在仓库内，Node 解析裸模块会逐级上溯 → 沙箱漏配的链接会被
 * `$REPO_ROOT/node_modules` 悄悄兜住，测试照样绿。2026-11 审计实测：通用
 * `run_pi_and_check` 漏 `pi-state`、lab 沙箱漏 `pi-selector`/`pi-state`、另有 5 个
 * 模块 smoke 各自手写清单缺 1~3 个包 —— 全部不可见。
 *
 * 现在清单只有一份（`test/e2e/helpers/zenone-links.sh`），本测试守住三条不变量：
 *   ① 清单 ↔ 根 package.json 的 `@zenone/*` file: 依赖一一对应（新增包忘登记会红）
 *   ② `extensions/` 里 import 到的每个 `@zenone/<pkg>` 都在清单里（用了新包不链接会红）
 *   ③ e2e 脚本里不再手写 `ln -s … @zenone/…`（防止清单漂移回潮）
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const HELPER = join(REPO_ROOT, 'test/e2e/helpers/zenone-links.sh');
const EXT_ROOT = join(REPO_ROOT, 'extensions');
const E2E_ROOT = join(REPO_ROOT, 'test/e2e');

/** `{ dir, pkg }[]`：目录名:包名（selector 目录导出 @zenone/pi-selector） */
function declaredLinks(): { dir: string; pkg: string }[] {
	const text = readFileSync(HELPER, 'utf8');
	const block = text.match(/ZENONE_LOCAL_PACKAGES=\(([\s\S]*?)\n\)/);
	if (!block) throw new Error('zenone-links.sh 里找不到 ZENONE_LOCAL_PACKAGES=() 数组');
	return [...block[1].matchAll(/"([^":]+):([^"]+)"/g)].map((m) => ({ dir: m[1], pkg: m[2] }));
}

/** 根 package.json 里声明的 `@zenone/*` 本地包 → { pkg, dir } */
function declaredDeps(): { dir: string; pkg: string }[] {
	const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
	};
	const all = { ...pkg.dependencies, ...pkg.devDependencies };
	const out: { dir: string; pkg: string }[] = [];
	for (const [name, spec] of Object.entries(all)) {
		if (!name.startsWith('@zenone/')) continue;
		const m = /^file:extensions\/meta\/([^/]+)$/.exec(spec);
		if (!m) throw new Error(`${name} 的依赖声明不是 file:extensions/meta/<dir>：${spec}`);
		out.push({ dir: m[1], pkg: name.replace('@zenone/', '') });
	}
	return out.sort((a, b) => a.pkg.localeCompare(b.pkg));
}

function collectFiles(dir: string, ext: RegExp, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === 'node_modules' || entry.name === 'dist') continue;
			collectFiles(p, ext, out);
			continue;
		}
		if (ext.test(entry.name)) out.push(p);
	}
	return out;
}

const ZENONE_IMPORT_RE =
	/(?:from\s+|import\s+|import\s*\(\s*|require\s*\(\s*)['"]@zenone\/([a-z0-9][a-z0-9._-]*)/g;

describe('e2e 沙箱 @zenone 链接清单', () => {
	const links = declaredLinks();

	it('清单与根 package.json 的 @zenone 依赖一一对应', () => {
		expect([...links].sort((a, b) => a.pkg.localeCompare(b.pkg))).toEqual(declaredDeps());
	});

	it('清单里每个包都真实存在且包名一致', () => {
		for (const { dir, pkg } of links) {
			const pkgJson = join(EXT_ROOT, 'meta', dir, 'package.json');
			expect(statSync(pkgJson).isFile(), `${pkgJson} 不存在`).toBe(true);
			const name = (JSON.parse(readFileSync(pkgJson, 'utf8')) as { name?: string }).name;
			expect(name, `${dir}/package.json 的 name 与清单不符`).toBe(`@zenone/${pkg}`);
		}
	});

	it('extensions/ 里 import 的 @zenone 包都在清单里（否则沙箱会向上借仓库根）', () => {
		const known = new Set(links.map((l) => l.pkg));
		const unknown: string[] = [];
		for (const file of collectFiles(EXT_ROOT, /\.(?:ts|tsx|js|mjs|cjs)$/)) {
			const text = readFileSync(file, 'utf8')
				.replace(/\/\*[\s\S]*?\*\//g, '')
				.replace(/^\s*\/\/.*$/gm, '');
			for (const m of text.matchAll(ZENONE_IMPORT_RE)) {
				if (!known.has(m[1]))
					unknown.push(`${file.replace(REPO_ROOT, '')} → @zenone/${m[1]}`);
			}
		}
		expect(
			unknown,
			'新增本地包时先在 zenone-links.sh 登记，再在根 package.json 加 file: 依赖',
		).toEqual([]);
	});

	it('e2e 脚本不再手写 @zenone 链接（一律走 zenone_link_packages）', () => {
		const offenders: string[] = [];
		for (const file of collectFiles(E2E_ROOT, /\.sh$/)) {
			if (file === HELPER) continue;
			const lines = readFileSync(file, 'utf8').split('\n');
			lines.forEach((line, i) => {
				const code = line.trim();
				if (code.startsWith('#')) return;
				if (/ln\s+-s/.test(code) && code.includes('@zenone/')) {
					offenders.push(`${file.replace(REPO_ROOT, '')}:${i + 1}`);
				}
			});
		}
		expect(
			offenders,
			'请改用 test/e2e/helpers/zenone-links.sh 的 zenone_link_packages()',
		).toEqual([]);
	});
});
