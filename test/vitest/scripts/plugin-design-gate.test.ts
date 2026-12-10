/**
 * 插件安装设计门禁的自测（SPEC-0002 C15）
 *
 * 为什么测：门禁本身如果「永远绿灯」，比没有门禁更糟——它会让人以为合规。
 * 这里对四类违规各构造一个最小仓根，断言**退出码 1 且点名到规则**：
 *   ① 相对路径逃出单元目录（跨扩展共享只能走包名）
 *   ② 引用了本仓不存在的 `@zenone/*`（幽灵依赖）
 *   ③ 会被拷进宿主 node_modules 的库没声明 `piCopySafe`（ADR-0137 D13）
 *   ④ manifest 缺 `pi.extensions`（纯库必须显式声明空数组）
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const GATE = join(REPO_ROOT, 'scripts', 'check-plugin-design.mjs');

interface UnitSpec {
	pkg: unknown;
	files?: Record<string, string>;
}

function makeRepo(categories: Record<string, Record<string, UnitSpec>>): string {
	const root = mkdtempSync(join(tmpdir(), 'plugin-gate-'));
	for (const [cat, units] of Object.entries(categories)) {
		for (const [id, spec] of Object.entries(units)) {
			const dir = join(root, 'extensions', cat, id);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, 'package.json'), JSON.stringify(spec.pkg));
			for (const [name, content] of Object.entries(spec.files ?? {})) {
				mkdirSync(join(dir, name, '..'), { recursive: true });
				writeFileSync(join(dir, name), content);
			}
		}
	}
	mkdirSync(join(root, 'skills'), { recursive: true });
	return root;
}

function run(root: string): { code: number; out: string } {
	try {
		const out = execFileSync('node', [GATE, '--root=' + root, '--error'], { encoding: 'utf8' });
		return { code: 0, out };
	} catch (error) {
		const e = error as { status?: number; stdout?: string; stderr?: string };
		return { code: e.status ?? -1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
	}
}

const okPkg = (extra: Record<string, unknown> = {}) => ({
	name: '@zenone/demo',
	version: '1.0.0',
	pi: { extensions: ['./index.ts'] },
	...extra,
});

describe('lint:plugin 门禁', () => {
	it('合规单元通过', () => {
		const root = makeRepo({
			cat: { demo: { pkg: okPkg(), files: { 'index.ts': 'export default 1;\n' } } },
		});
		const { code, out } = run(root);
		expect(out).toContain('无违规');
		expect(code).toBe(0);
	});

	it('相对路径逃出单元目录 → boundary-relative', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: okPkg(),
					files: {
						'index.ts': "import x from '../../other/index.ts';\nexport default x;\n",
					},
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/boundary-relative/);
		expect(out).toMatch(/demo/);
	});

	it('引用本仓不存在的包 → closure-unresolved', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: okPkg(),
					files: { 'index.ts': "import x from '@zenone/ghost';\nexport default x;\n" },
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/closure-unresolved/);
		expect(out).toMatch(/@zenone\/ghost/);
	});

	it('被拷贝的库未声明 piCopySafe → copy-unsafe', () => {
		const root = makeRepo({
			cat: {
				host: {
					pkg: okPkg(),
					files: {
						'index.ts': "import lib from '@zenone/liblayer';\nexport default lib;\n",
					},
				},
				liblayer: {
					pkg: { name: '@zenone/liblayer', version: '1.0.0', pi: { extensions: [] } },
					files: { 'api.ts': 'export default 1;\n' },
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/copy-unsafe/);
		expect(out).toMatch(/@zenone\/liblayer/);
	});

	it('manifest 缺 pi.extensions → manifest-pi', () => {
		const root = makeRepo({
			cat: {
				demo: {
					pkg: { name: '@zenone/demo', version: '1.0.0' },
					files: { 'index.ts': 'export default 1;\n' },
				},
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/manifest-pi/);
	});
});
