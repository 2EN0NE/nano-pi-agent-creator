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

/**
 * 面板「有底框无顶框」（ADR-0084 顶边框嵌名 / ADR-0145 D3）。
 *
 * 为什么要测：`pi-tui-helpers/select-panel.ts` 在「统一页脚」重构里把 `TitleBar` 一并删了，
 * 底框留着、顶框消失 —— 7 个插件的 29 处 `selectPanel` 面板一起少了上横线，
 * 而当时的门禁（颜色/emoji/宽度/方角）全都不看「上下是否对称」，静默了两周。
 * 这里钉住三件事：真缺口被抓、正确写法放行、**文档注释里写着 `── 标题 ──` 不算证据**
 * （那条注释真实存在于 select-panel.ts，是这条规则一开始被自己的文档骗过去的原因）。
 */
describe('panel-missing-top-border', () => {
	it('只有 DynamicBorder 底框、没有 TitleBar 顶框 → 抓', () => {
		const dir = makeFixture(
			[
				"import { DynamicBorder } from '@earendil-works/pi-coding-agent';",
				'export function panel(container: any, theme: any) {',
				"\tcontainer.addChild(new DynamicBorder((s: string) => theme.fg('accent', s)));",
				'\treturn container;',
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(1);
			expect(out).toContain('[panel-missing-top-border]');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('注释里写 `── 标题 ──` 不算有顶框（反例来自 select-panel.ts 的真实注释）', () => {
		const dir = makeFixture(
			[
				'/** 顶边框 `── title ──` 嵌名（旧写法）。 */',
				"import { DynamicBorder } from '@earendil-works/pi-coding-agent';",
				'export function panel(container: any) {',
				'\tcontainer.addChild(new DynamicBorder((s: string) => s));',
				'\treturn container;',
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(1);
			expect(out).toContain('[panel-missing-top-border]');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('TitleBar / topBorder / 内联 `── 标题 ` 三种顶框写法都放行', () => {
		const variants = [
			"\tcontainer.addChild(new TitleBar('review · 结束审查', (s: string) => s));",
			"\tcontainer.addChild({ render: () => [topBorder('── review ', 80)], invalidate() {} });",
			"\tconst inner = '── review · 结束审查 ';",
		];
		for (const variant of variants) {
			const dir = makeFixture(
				[
					"import { DynamicBorder } from '@earendil-works/pi-coding-agent';",
					'export function panel(container: any) {',
					variant,
					'\tcontainer.addChild(new DynamicBorder((s: string) => s));',
					'\treturn container;',
					'}',
					'',
				].join('\n'),
			);
			try {
				const { code, out } = run(dir);
				expect(out).toContain('未发现违规');
				expect(code).toBe(0);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});
});

/**
 * `stripComments` 必须引号感知（审查发现 P2）。
 *
 * 早先的实现用两条正则剥注释：字符串里的 `/<star>` 会被当成块注释起点，再一路吃到后面
 * 第一个 `<star>/` —— 中间的真实代码（可能正是 `new TitleBar(...)`）整段消失，于是
 * `lint:tui --error` 对合法文件误报 `panel-missing-top-border`（阻塞项）。
 * 字符串里的 `//` 同理会截掉该行剩余内容。
 */
describe('panel-missing-top-border（注释剥离的引号感知）', () => {
	it('字符串里的 /* 不吞掉后面的真实顶框', () => {
		const dir = makeFixture(
			[
				"import { DynamicBorder } from '@earendil-works/pi-coding-agent';",
				"const glob = 'src/**/*.ts';",
				'export function panel(container: any, title: string) {',
				'\tcontainer.addChild(new TitleBar(title, (s: string) => s));',
				'\t/** 真正的块注释 */',
				'\tcontainer.addChild(new DynamicBorder((s: string) => s));',
				'\treturn container;',
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(out).toContain('未发现违规');
			expect(code).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('字符串里的 // 不截断该行剩余内容', () => {
		const dir = makeFixture(
			[
				"import { DynamicBorder } from '@earendil-works/pi-coding-agent';",
				"const share = '//server/share';",
				'export function panel(container: any, title: string) {',
				'\tcontainer.addChild(new TitleBar(title, (s: string) => s));',
				'\tcontainer.addChild(new DynamicBorder((s: string) => s));',
				'\treturn container;',
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(out).toContain('未发现违规');
			expect(code).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('只 import DynamicBorder、没有实例化：不算「有底框」，不要求顶框', () => {
		const dir = makeFixture(
			[
				"import { DynamicBorder } from '@earendil-works/pi-coding-agent';",
				'export function help(theme: any) {',
				"\treturn theme.fg('dim', 'plain text');",
				'\tvoid DynamicBorder;',
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(out).toContain('未发现违规');
			expect(code).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
