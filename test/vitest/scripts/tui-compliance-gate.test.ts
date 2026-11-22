/**
 * TUI 合规门禁（`scripts/check-tui-compliance.ts`）的按键规则行为测试
 *
 * 为什么要测：`hardcoded-key-literal` 是「按键必须走 matchesKey」唯一的机械判据。
 * 它曾经只匹配形参名叫 `data` 的写法 —— `input === '\x1b'` 这类完全绕过检查，
 * 门禁却仍打印「通过」（假绿）。这里用临时夹具钉住覆盖面：变量名不限 `data`，
 * 同一行有 matchesKey 兜底时放行。
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SCRIPT = join(REPO_ROOT, 'scripts', 'check-tui-compliance.ts');
const TSX = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

function run(cwd: string, args: string[] = ['--error']): { code: number; out: string } {
	try {
		const out = execFileSync(TSX, [SCRIPT, ...args], {
			cwd,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		return { code: 0, out };
	} catch (err) {
		const e = err as { status?: number; stdout?: string; stderr?: string };
		return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
	}
}

/** 临时仓库：只有 extensions/<name>.ts，内容由调用方决定（门禁按 cwd 扫 extensions/）。 */
function makeFixture(source: string): string {
	const dir = mkdtempSync(join(tmpdir(), 'tui-compliance-'));
	const ext = join(dir, 'extensions');
	mkdirSync(ext, { recursive: true });
	mkdirSync(join(dir, 'test', 'e2e', 'extensions'), { recursive: true });
	writeFileSync(join(ext, 'fixture.ts'), source);
	return dir;
}

describe('hardcoded-key-literal', () => {
	it('形参名不限于 data：input === 原始字节同样被抓', () => {
		const dir = makeFixture(
			[
				'export function handleInput(input: string) {',
				"\tif (input === '\\x1b') return 'escape';",
				'\treturn null;',
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(1);
			expect(out).toContain('[hardcoded-key-literal]');
			expect(out).toContain('extensions/fixture.ts:2');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('data === 原始字节仍被抓（回归保护）', () => {
		const dir = makeFixture(
			[
				'export function handleInput(data: string) {',
				"\tif (data === '\\r') return;",
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(1);
			expect(out).toContain('extensions/fixture.ts:2');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('同一行有 matchesKey 兜底时放行；普通可打印字符比较不算违规', () => {
		const dir = makeFixture(
			[
				'export function handleInput(input: string) {',
				"\tif (matchesKey(input, Key.escape) || input === '\\x1b') return 'escape';",
				"\tif (input === 'q') return 'quit';",
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(0);
			expect(out).toContain('未发现违规');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/**
 * pi-tui 1.6.0 起 `render()` 返回 `readonly string[]`，且 `Container` 在内容未变时返回**同一数组实例**。
 * 就地改写返回值会污染缓存：下一次「无变化」时拿回的是被改过的旧行。
 * 这条门禁只抓「链式直接改返回值」——展开进自己的数组、`.map()`、`[...x]` 都必须放行。
 */
describe('render-mutation', () => {
	it('链式 push 改写 render() 返回值被抓', () => {
		const dir = makeFixture(
			[
				'export function renderLines(child: any, width: number) {',
				"\treturn child.render(width).push('extra');",
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(1);
			expect(out).toContain('[render-mutation]');
			expect(out).toContain('extensions/fixture.ts:2');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('下标赋值 / 排序同样被抓', () => {
		const dir = makeFixture(
			[
				'export function f(a: any, w: number) {',
				"\ta.render(w)[0] = 'patched';",
				'\ta.render(w).reverse();',
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(1);
			expect(out).toContain('extensions/fixture.ts:2');
			expect(out).toContain('extensions/fixture.ts:3');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('拷贝后再改 / 展开进自己的数组不算违规（不误报）', () => {
		const dir = makeFixture(
			[
				'export function f(child: any, w: number) {',
				'\tconst copy = [...child.render(w)];',
				"\tcopy.push('extra');",
				'\tconst lines: string[] = [];',
				'\tlines.push(...child.render(w));',
				'\tconst mapped = child.render(w).map((l: string) => l);',
				'\treturn { copy, lines, mapped };',
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(0);
			expect(out).toContain('未发现违规');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/**
 * 4b 形态：`const lines = child.render(w)` 之后再 `lines.push(…)`。
 * 这是最自然的写法，只抓链式等于把门禁的承诺做窄（评审发现项 P2）。
 */
describe('render-mutation（先赋值再改）', () => {
	it('先赋值给变量再 push 被抓', () => {
		const dir = makeFixture(
			[
				'export function renderLines(child: any, width: number) {',
				'\tconst lines = child.render(width);',
				"\tlines.push('extra');",
				'\tlines[0] = "patched";',
				'\treturn lines;',
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(1);
			expect(out).toContain('[render-mutation]');
			expect(out).toContain('extensions/fixture.ts:3');
			expect(out).toContain('extensions/fixture.ts:4');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('同一函数名被非 render 赋值后使用时放行（就近判据，不按名字一刀切）', () => {
		const dir = makeFixture(
			[
				'export function a(child: any, w: number) {',
				'\tconst lines = child.render(w);',
				'\treturn lines;',
				'}',
				'export function b() {',
				'\tconst lines: string[] = [];',
				"\tlines.push('local');",
				'\treturn lines;',
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(0);
			expect(out).toContain('未发现违规');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('先拷贝 / 先 map 再改不算违规', () => {
		const dir = makeFixture(
			[
				'export function f(child: any, w: number) {',
				'\tconst copy = [...child.render(w)];',
				"\tcopy.push('extra');",
				'\tconst mapped = child.render(w).map((l: string) => l);',
				"\tmapped.push('extra');",
				'\treturn { copy, mapped };',
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(0);
			expect(out).toContain('未发现违规');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/**
 * 4b 的作用域边界（评审发现项 P2）：判据是「自身/祖先作用域里最近一次赋值」，
 * 不是「整文件同名变量」。门禁是 pre-push/CI 阻塞项，跨函数误报等于挡下合法写法。
 */
describe('render-mutation（作用域边界）', () => {
	it('另一函数里的 render 赋值不影响本函数的同名形参', () => {
		const dir = makeFixture(
			[
				'export function build(child: any, width: number) {',
				'\tconst lines = child.render(width);',
				'\treturn lines;',
				'}',
				'export function appendBanner(lines: string[]) {',
				"\tlines.push('--- banner ---');",
				'\treturn lines;',
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(0);
			expect(out).toContain('未发现违规');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('同一函数内的嵌套块仍然命中（作用域链向上查找）', () => {
		const dir = makeFixture(
			[
				'export function f(container: any, width: number, flag: boolean) {',
				'\tconst lines = container.render(width);',
				'\tif (flag) {',
				"\t\tlines.push('');",
				'\t}',
				'\treturn lines;',
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(1);
			expect(out).toContain('extensions/fixture.ts:4');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
