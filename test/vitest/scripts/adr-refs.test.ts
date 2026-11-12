/**
 * ADR 门禁（`scripts/check-adr-refs.ts`）的行为测试
 *
 * 为什么要测：这个脚本是「按 ADR 引用核对」唯一的机械判据。它一旦静默失去检测力
 * （正则写错、跳过目录过宽、骨架规则永远不触发），门禁会变假绿——2026-11-12 的一次人工
 * 复核就因为缺锚点误判了 `ADR-0097 D10`，属于同类失效。
 *
 * 覆盖：① 现仓无阻塞违规（回归保护）；② 索引层四类违规在临时 fixture 上都被抓到；
 * ③ 骨架规则（`adr-skeleton`）默认 WARN、`--strict` 才阻塞、白名单与章节判据真能红；
 * ④ 墓碑规则（`adr-number-retired`）能抓到编号空洞与「已删除编号被回收」。
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SCRIPT = join(REPO_ROOT, 'scripts', 'check-adr-refs.ts');
const TSX = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

// 夹具里刻意写「坏引用」，所以不能出现字面量（否则门禁会扫到本文件自己）。
const ref = (n: number): string => `${'ADR'}-${String(n).padStart(4, '0')}`;
const adrFile = (n: number, slug: string): string => `${String(n).padStart(4, '0')}-${slug}.md`;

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

/** 建一个只有 docs/adr 的临时仓库目录（非 git 仓库 → 骨架默认作用域为空）。
 *  墓碑清单默认建（只有表头、无登记行）——缺文件本身就是 error 层违规，见专门用例。 */
function makeFixture(): { dir: string; adr: string } {
	const dir = mkdtempSync(join(tmpdir(), 'adr-refs-'));
	const adr = join(dir, 'docs', 'adr');
	mkdirSync(adr, { recursive: true });
	writeRetired(adr, []);
	return { dir, adr };
}

/** 写墓碑清单：表头 + 若干登记行（`rmSync` 掉它可模拟「文件被误删」）。 */
function writeRetired(adr: string, rows: string[]): void {
	const table = ['| 编号 | 状态 | 说明 |', '| --- | --- | --- |', ...rows].join('\n');
	writeFileSync(join(adr, 'RETIRED.md'), `# Adr 墓碑清单\n\n${table}\n`);
}

const COMPLIANT = (n: number, slug: string): string =>
	[
		`# ${ref(n)}: ${slug}`,
		'',
		'- 状态：accepted',
		'- 日期：2026-11-12',
		'',
		'## 背景',
		'',
		'现状。',
		'',
		'## 考虑过的选项',
		'',
		'- 选项 A（采纳）：可以。',
		'- 选项 B：被否决——不行。',
		'',
		'## 决策',
		'',
		'### D1 契约',
		'',
		'做 A。',
		'',
		'## 后果',
		'',
		'- 验证方式：`npm run lint:adr`。',
		'',
	].join('\n');

describe('ADR 门禁', () => {
	it('现仓无阻塞违规（编号唯一 / H1 合规 / 引用可达 / 锚点可定位 / 链接可达 / 墓碑连续）', () => {
		const { code, out } = run(REPO_ROOT);
		expect(code).toBe(0);
		expect(out).toContain('无阻塞违规');
		// 用带方括号的分组标题断言（脚本「修复指引」也含裸规则名，只 contains 规则名会恒真）
		expect(out).not.toMatch(
			/\[adr-(h1|number-dup|ref-dangling|ref-unanchored|link-broken|number-retired)\] \d+ 处/,
		);
	});

	it('能抓到断引用、未锚定 D、H1 不合规、编号撞号', () => {
		const { dir, adr } = makeFixture();
		// 0001：H1 缺 "ADR-<编号>:" 前缀，且只有 D1 锚点
		writeFileSync(
			join(adr, adrFile(1, 'alpha')),
			'# Alpha 决策\n\n## 决策\n\n1. **D1 只有这一条**。\n',
		);
		// 0001 再加一份 → 撞号（H1 合法，只测撞号）
		writeFileSync(join(adr, adrFile(1, 'beta')), `# ${ref(1)}: Beta 决策\n`);
		writeFileSync(
			join(dir, 'AGENTS.md'),
			[`- 断引用：${ref(9999)}`, `- 未锚定：${ref(1)} D2`].join('\n'),
		);
		// 坏链接要放在 docs/ 下才进链接检查范围
		writeFileSync(join(dir, 'docs', 'notes.md'), '[x](adr/0404-nope.md)\n');

		const { code, out } = run(dir);
		expect(code).toBe(1);
		expect(out).toMatch(/\[adr-h1\] \d+ 处/);
		expect(out).toMatch(/\[adr-number-dup\] \d+ 处/);
		expect(out).toMatch(/\[adr-ref-dangling\] \d+ 处/);
		expect(out).toMatch(/\[adr-ref-unanchored\] \d+ 处/);
		expect(out).toMatch(/\[adr-link-broken\] \d+ 处/);
	});

	it('骨架：合规 ADR 不报；缺状态行/旧式结构默认 WARN 不阻塞，--strict 才阻塞', () => {
		const { dir, adr } = makeFixture();
		writeFileSync(join(adr, adrFile(1, 'ok')), COMPLIANT(1, '合规样本'));
		// 旧式散文结构：无状态行、无「决策」「后果」章节
		writeFileSync(
			join(adr, adrFile(2, 'legacy')),
			`# ${ref(2)}: 旧式写法\n\n## 问题\n\n散文。\n`,
		);

		const lax = run(dir, ['--error', '--files', adrFile(1, 'ok') + ',' + adrFile(2, 'legacy')]);
		expect(lax.code).toBe(0);
		expect(lax.out).toMatch(/\[adr-skeleton\] 1 处/);
		expect(lax.out).toContain(adrFile(2, 'legacy'));
		expect(lax.out).not.toContain(adrFile(1, 'ok'));

		const strict = run(dir, ['--strict', '--files', adrFile(2, 'legacy')]);
		expect(strict.code).toBe(1);
		expect(strict.out).toMatch(/\[adr-skeleton\] 1 处/);
		expect(strict.out).toContain('缺状态行');
		// --strict 下骨架已并入阻塞组，不能再单独打印一遍（同一批问题出现两次）
		expect((strict.out.match(/\[adr-skeleton\]/g) ?? []).length).toBe(1);
	});

	it('骨架：状态词白名单只认 5 值，旧词必须收敛', () => {
		const { dir, adr } = makeFixture();
		const withStatus = (value: string): string =>
			COMPLIANT(3, 'word').replace('- 状态：accepted', `- 状态：${value}`);

		const check = (value: string): string => {
			writeFileSync(join(adr, adrFile(3, 'word')), withStatus(value));
			return run(dir, ['--strict', '--files', adrFile(3, 'word')]).out;
		};

		expect(check('accepted（2026-11-12 grilling 收敛）')).not.toMatch(
			/\[adr-skeleton\] \d+ 处/,
		);
		expect(check('superseded by ADR-0003')).not.toMatch(/\[adr-skeleton\] \d+ 处/);
		expect(check('deprecated')).not.toMatch(/\[adr-skeleton\] \d+ 处/);
		expect(check('已接受')).toContain('不在白名单');
		expect(check('Accepted')).toContain('不在白名单');
		expect(check('acceptedfoo')).toContain('不在白名单');
	});

	it('骨架默认作用域：非 git 目录下不误报（作用域为空）', () => {
		const { dir, adr } = makeFixture();
		writeFileSync(join(adr, adrFile(2, 'legacy')), `# ${ref(2)}: 旧式写法\n\n散文。\n`);
		const { code, out } = run(dir);
		expect(code).toBe(0);
		expect(out).toContain('骨架检查 0 份');
	});

	it('墓碑：编号空洞报错，补登记后通过；已删除编号被文件占用也报错', () => {
		const { dir, adr } = makeFixture();
		writeFileSync(join(adr, adrFile(1, 'alpha')), COMPLIANT(1, 'alpha'));
		writeFileSync(join(adr, adrFile(3, 'gamma')), COMPLIANT(3, 'gamma'));

		// 0002 既无文件也无墓碑 → 空洞
		const gap = run(dir);
		expect(gap.code).toBe(1);
		expect(gap.out).toMatch(/\[adr-number-retired\] \d+ 处/);
		expect(gap.out).toContain('编号空洞：0002');

		// 登记墓碑后连续 → 通过
		writeRetired(adr, ['| 0002 | 已删除 | x |']);
		expect(run(dir).code).toBe(0);

		// 墓碑写「已删除」但 0002 又被文件占用 → 回收违规
		writeFileSync(join(adr, adrFile(2, 'recycled')), COMPLIANT(2, 'recycled'));
		const recycled = run(dir);
		expect(recycled.code).toBe(1);
		expect(recycled.out).toContain('编号不得回收');
	});
	it('缺 RETIRED.md 本身报错（不是静默通过），且不再宣称「墓碑连续」', () => {
		const { dir, adr } = makeFixture();
		writeFileSync(join(adr, adrFile(1, 'alpha')), COMPLIANT(1, 'alpha'));
		rmSync(join(adr, 'RETIRED.md'));

		const { code, out } = run(dir);
		expect(code).toBe(1);
		expect(out).toMatch(/\[adr-number-retired\] \d+ 处/);
		expect(out).toContain('缺少 docs/adr/RETIRED.md');
		expect(out).not.toContain('无阻塞违规');
	});

	it('`--files` 点名不存在的文件报错（拼错不能给假绿）', () => {
		const { dir, adr } = makeFixture();
		writeFileSync(join(adr, adrFile(1, 'alpha')), COMPLIANT(1, 'alpha'));

		const { code, out } = run(dir, ['--error', '--files', adrFile(9, 'typo')]);
		expect(code).toBe(1);
		expect(out).toMatch(/\[adr-files-missing\] \d+ 处/);
		expect(out).toContain('骨架检查 0 份'); // 现存文件集仍为空，但结论是红的
		expect(out).not.toContain('无阻塞违规');
	});

	it('扫 py / mjs / js：这些后缀里的 ADR 引用同样要可达', () => {
		const { dir, adr } = makeFixture();
		writeFileSync(join(adr, adrFile(1, 'alpha')), COMPLIANT(1, 'alpha'));
		writeFileSync(join(dir, 'docs', 'notes.py'), `# 见 ${ref(9999)}\n`);

		const { code, out } = run(dir);
		expect(code).toBe(1);
		expect(out).toMatch(/\[adr-ref-dangling\] \d+ 处/);
		expect(out).toContain('notes.py');
	});
});
