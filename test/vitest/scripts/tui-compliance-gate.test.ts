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
