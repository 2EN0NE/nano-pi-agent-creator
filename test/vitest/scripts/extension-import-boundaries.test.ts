/**
 * 扩展 import 边界门禁（ADR-0074）
 *
 * 规则：扩展不得引用自身目录之外的仓库路径。跨扩展共享一律走本地包
 * （`@zenone/pi-*`），因为安装树把 `extensions/<cat>/<name>/` 摊平成
 * `agent/extensions/<name>/`：任何 `../../<仓库内路径>` 的相对 import 在安装树里
 * 都会变成 `Cannot find module`（历史上 `src/tui/helpers.js` 就靠「源树与安装树
 * 深度恰好相等」这个巧合才成立，离线安装一次就全崩）。
 *
 * 本测试存在的理由：docs/offline-deployment.md 第 15 条 / ADR-0074 D1 是硬规则，但
 * `check-tui-compliance.ts` 只查 emoji/颜色/宽度，不查 import 路径——没有它，
 * 下一次「顺手从别的扩展借个 helper」不会有任何门禁挡住。
 *
 * 判定（类型无关，纯路径）：
 *   - 目录型扩展（`extensions/<cat>/<name>/*`）→ 相对 import 必须落在 `<name>/` 内
 *   - 单文件型扩展（`extensions/<cat>/<file>.ts`）→ 必须落在 `<cat>/` 内
 *     （单文件在安装树里是同层兄弟，`./sibling` 深度不变，因此允许）
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const EXT_ROOT = join(REPO_ROOT, 'extensions');

const SOURCE_EXT = /\.(?:ts|tsx|js|mjs|cjs)$/;
/**
 * `from '…'`（含 `export … from`）/ 裸 `import '…'`（纯副作用）/ `import('…')` /
 * `require('…')` 里的相对说明符。裸 import 与 `from` 同等越界，漏了它就是一条
 * 谁都能绕过去的空门（见本文件下方的提取用例）。
 */
const RELATIVE_SPEC_RE = /(?:from\s+|import\s+|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]*)['"]/g;

/** 剥掉块注释与整行行注释：注释里写的示例路径不是真实引用，不该让门禁误报 */
function stripComments(text: string): string {
	return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/** 提取源码里的相对说明符（已去注释） */
function relativeSpecifiers(text: string): string[] {
	return [...stripComments(text).matchAll(RELATIVE_SPEC_RE)].map((m) => m[1]);
}

function collectSources(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === 'node_modules' || entry.name === 'dist') continue;
			collectSources(p, out);
			continue;
		}
		if (SOURCE_EXT.test(entry.name)) out.push(p);
	}
	return out;
}

/** 该文件所属扩展的边界目录：目录型 → `<cat>/<name>`；单文件型 → `<cat>` */
function extensionBoundary(file: string): string {
	const rel = relative(EXT_ROOT, file).split(sep);
	const catDir = join(EXT_ROOT, rel[0]);
	if (rel.length >= 3 && statSync(join(catDir, rel[1])).isDirectory()) {
		return join(catDir, rel[1]);
	}
	return catDir;
}

function escapes(boundary: string, target: string): boolean {
	const rel = relative(boundary, target);
	return rel === '..' || rel.startsWith(`..${sep}`);
}

describe('相对 import 提取', () => {
	it('覆盖 from / export-from / 裸 import / 动态 import / require', () => {
		// 已知限制：纯正则扫描（非 AST），字符串字面量里的 `from './x'` 也会被当成引用。
		// 实际源码里几乎没有这种写法；宁可偶尔误报，也不要为"聪明"的解析引入漏报。
		const text = [
			"import { a } from './a.js';",
			"export * from '../b.js';",
			"import './side-effect.js';",
			"const c = await import('./c.js');",
			"const d = require('./d.js');",
		].join('\n');
		expect(relativeSpecifiers(text)).toEqual([
			'./a.js',
			'../b.js',
			'./side-effect.js',
			'./c.js',
			'./d.js',
		]);
	});

	it('注释里写的示例路径不算引用', () => {
		const text = [
			"// import { x } from '../../src/tui/helpers.js';",
			"/** 旧写法：from '../../old/x.js' */",
			"import { y } from '../real.js';",
		].join('\n');
		expect(relativeSpecifiers(text)).toEqual(['../real.js']);
	});
});

describe('扩展 import 边界（ADR-0074 D1）', () => {
	it('extensions/ 下不存在越出自身目录的相对 import', () => {
		const violations: string[] = [];
		// 逐字节上游快照（extensions/auto/pi-model-router/upstream/**）不参与本仓的共享边界：
		// 它是自包含仓库，自带跨层测试夹具（如 mutation-workflow.test.mjs 按需 import 上层源文件）。
		// 判据只约束我们自己的代码，见 ADR-0170 D1/D3。
		const VENDORED = join(EXT_ROOT, 'auto', 'pi-model-router', 'upstream') + sep;
		for (const file of collectSources(EXT_ROOT)) {
			if (file.startsWith(VENDORED)) continue;
			const boundary = extensionBoundary(file);
			for (const spec of relativeSpecifiers(readFileSync(file, 'utf8'))) {
				const target = resolve(dirname(file), spec);
				if (escapes(boundary, target)) {
					violations.push(
						`${relative(REPO_ROOT, file)} → '${spec}'（越出 ${relative(REPO_ROOT, boundary)}/）`,
					);
				}
			}
		}
		expect(violations, '跨扩展共享请改用 @zenone/* 本地包').toEqual([]);
	});
});
