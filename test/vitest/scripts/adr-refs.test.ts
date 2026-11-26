/**
 * ADR 门禁（`scripts/check-adr-refs.ts`）的行为测试
 *
 * 为什么要测：这个脚本是「按 ADR 引用核对」唯一的机械判据。它一旦静默失去检测力
 * （正则写错、跳过目录过宽、骨架规则永远不触发），门禁会变假绿——2026-11-12 的一次人工
 * 复核就因为缺锚点误判了 `ADR-0097 D10`，属于同类失效。
 *
 * 覆盖：① 现仓无阻塞违规（回归保护）；② 索引层四类违规在临时 fixture 上都被抓到；
 * ③ 骨架规则（`adr-skeleton`）默认 WARN、`--strict` 才阻塞、白名单与章节判据真能红；
 * ④ 墓碑规则（`adr-number-retired`）能抓到编号空洞与「已删除编号被回收」；
 * ⑤ 规则 10（`adr-revision-note-missing`，ERROR 级）：声明了修订对方、对方头部没指回注记时真会红，
 * 补上注记就消失（2026-11-25 ADR-0131 漏给 ADR-0044 / ADR-0070 留注记就是这么出的 P0）。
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

/** 骨架半合规：有状态行 + 背景 + 决策，缺「考虑过的选项」「后果」→ 只应产生 WARN */
const PARTIAL = (n: number, slug: string): string =>
	[
		`# ${ref(n)}: ${slug}`,
		'',
		'- 状态：accepted',
		'',
		'## 背景',
		'',
		'现状。',
		'',
		'## 决策',
		'',
		'### D1 契约',
		'',
		'做 A。',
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
		// docs/ 下的相对链接（规则 5）
		writeFileSync(join(dir, 'docs', 'notes.md'), '[x](adr/0404-nope.md)\n');

		const { code, out } = run(dir);
		expect(code).toBe(1);
		expect(out).toMatch(/\[adr-h1\] \d+ 处/);
		expect(out).toMatch(/\[adr-number-dup\] \d+ 处/);
		expect(out).toMatch(/\[adr-ref-dangling\] \d+ 处/);
		expect(out).toMatch(/\[adr-ref-unanchored\] \d+ 处/);
		expect(out).toMatch(/\[adr-link-broken\] \d+ 处/);
	});

	it('规则 5 覆盖仓库根文档：AGENTS.md 里的死链会被抓到', () => {
		const { dir, adr } = makeFixture();
		writeFileSync(join(adr, adrFile(1, 'ok')), COMPLIANT(1, '合规样本'));
		// 文本编号合法、链接文件名指向不存在的文件（ADR 重编号的典型漏改）
		const missing = adrFile(9, 'missing');
		writeFileSync(
			join(dir, 'AGENTS.md'),
			`# AGENTS\n\n> 见 [${ref(1)}](docs/adr/${missing})\n`,
		);

		const { code, out } = run(dir);
		expect(code).toBe(1);
		expect(out).toMatch(/adr-link-broken/);
		expect(out).toContain(missing);
	});

	it('规则 5 不把代码块/行内代码里的示例链接当死链', () => {
		const { dir, adr } = makeFixture();
		writeFileSync(join(adr, adrFile(1, 'ok')), COMPLIANT(1, '合规样本'));
		const missing = adrFile(9, 'missing');
		writeFileSync(
			join(dir, 'AGENTS.md'),
			[
				'# AGENTS',
				'',
				`模板占位符：\`[示例](${missing})\` 只改一处会留坏链。`,
				'',
				'```md',
				`[示例](docs/adr/${missing})`,
				'```',
				'',
			].join('\n'),
		);

		const { code, out } = run(dir);
		expect(code).toBe(0);
		expect(out).not.toMatch(/\[adr-link-broken\] \d+ 处/);
	});

	it('骨架三级：缺「考虑过的选项」只 WARN（不阻塞），缺状态行/决策章节是 ERROR', () => {
		const { dir, adr } = makeFixture();
		writeFileSync(join(adr, adrFile(1, 'ok')), COMPLIANT(1, '合规样本'));
		writeFileSync(join(adr, adrFile(2, 'partial')), PARTIAL(2, '缺选项与后果'));
		writeFileSync(join(adr, adrFile(3, 'legacy')), `# ${ref(3)}: 旧式写法\n\n散文。\n`);

		// 半合规（有状态行与决策章节，缺叙事章节）：只 WARN，不阻塞
		const lax = run(dir, ['--error', '--files', adrFile(2, 'partial')]);
		expect(lax.code).toBe(0);
		expect(lax.out).toMatch(/\[adr-skeleton\] \d+ 处/);
		expect(lax.out).toContain('缺章节：考虑过的选项、后果');

		// 旧式散文（缺状态行 + 缺决策章节）：ERROR，即使不带 --strict 也阻塞
		const bad = run(dir, ['--error', '--files', adrFile(3, 'legacy')]);
		expect(bad.code).toBe(1);
		expect(bad.out).toContain('缺状态行');
		expect(bad.out).toContain('决策');

		const ok = run(dir, ['--error', '--files', adrFile(1, 'ok')]);
		expect(ok.code).toBe(0);
		expect(ok.out).toContain('骨架全部通过');
	});

	it('规则 10：声明修订却没在对方头部留注记 → ERROR（不必等 --strict）；补上注记即消失', () => {
		const { dir, adr } = makeFixture();
		const withMeta = (n: number, slug: string, extra: string): string =>
			COMPLIANT(n, slug).replace('- 日期：2026-11-12', `- 日期：2026-11-12\n${extra}`);
		writeFileSync(
			join(adr, adrFile(102, 'declares')),
			withMeta(102, '声明修订', `- 关系：修订 ${ref(103)} D1（落点改变）`),
		);
		writeFileSync(join(adr, adrFile(103, 'target')), COMPLIANT(103, '被修订对象'));

		// 只在声明一侧留痕：这是 ERROR 级，`lint:adr` 就阻塞（存量 5 处已于 2026-11-25 回填）
		const missing = run(dir, ['--error']);
		expect(missing.code).toBe(1);
		expect(missing.out).toMatch(/\[adr-revision-note-missing\] \d+ 处/);
		expect(missing.out).toContain('部分被修订');

		// 给对方头部补一行指回来的注记 → 清零
		writeFileSync(
			join(adr, adrFile(103, 'target')),
			withMeta(
				103,
				'被修订对象',
				`- ⚠️ **部分被修订**（2026-11-25，${ref(102)}）：D1 的落点改变。`,
			),
		);
		const fixed = run(dir, ['--error']);
		expect(fixed.out).not.toMatch(/\[adr-revision-note-missing\] \d+ 处/);
	});

	it('规则 10：「待同步 / 须同步」也算修订类动词（落地时才改对方清单的情形）', () => {
		const { dir, adr } = makeFixture();
		writeFileSync(
			join(adr, adrFile(102, 'pending')),
			COMPLIANT(102, '声明待同步').replace(
				'- 日期：2026-11-12',
				`- 日期：2026-11-12\n- 关系：实施 D1 时须同步 ${ref(103)} 的参与方清单`,
			),
		);
		writeFileSync(join(adr, adrFile(103, 'target')), COMPLIANT(103, '参与方清单'));
		const { code, out } = run(dir, ['--error']);
		expect(code).toBe(1);
		expect(out).toMatch(/\[adr-revision-note-missing\] \d+ 处/);
	});

	it('骨架：章节只有标题没有内容是 ERROR（防空壳）', () => {
		const { dir, adr } = makeFixture();
		const hollow = COMPLIANT(4, 'hollow').replace(
			'- 选项 A（采纳）：可以。\n- 选项 B：被否决——不行。',
			'',
		);
		writeFileSync(join(adr, adrFile(4, 'hollow')), hollow);
		const { code, out } = run(dir, ['--error', '--files', adrFile(4, 'hollow')]);
		expect(code).toBe(1);
		expect(out).toContain('只有标题没有内容');
	});

	it('骨架：「不适用」必须给理由；给了理由才算满足该章节', () => {
		const { dir, adr } = makeFixture();
		const withOptions = (body: string): string =>
			COMPLIANT(5, 'na').replace('- 选项 A（采纳）：可以。\n- 选项 B：被否决——不行。', body);
		const check = (body: string) => {
			writeFileSync(join(adr, adrFile(5, 'na')), withOptions(body));
			return run(dir, ['--error', '--files', adrFile(5, 'na')]);
		};
		const ok = check('- 不适用：记录型 ADR，当时不存在被否决的替代方案。');
		expect(ok.code).toBe(0);
		const bad = check('- 不适用：');
		expect(bad.code).toBe(1);
		expect(bad.out).toContain('需要给出理由');
	});

	it('骨架：历史章节别名只报 INFO，绝不改退出码', () => {
		const { dir, adr } = makeFixture();
		writeFileSync(
			join(adr, adrFile(6, 'alias')),
			COMPLIANT(6, 'alias').replace('## 决策', '## 决定'),
		);
		const { code, out } = run(dir, ['--strict', '--files', adrFile(6, 'alias')]);
		expect(code).toBe(0);
		expect(out).toMatch(/\[adr-skeleton·INFO\] \d+ 处/);
		expect(out).toContain('决定');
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

	it('骨架作用域：编号门槛（非 git 目录也检查 ≥0102，存量 0101 不查）', () => {
		// CI 的 actions/checkout 默认 fetch-depth:1，没有 origin/main —— 若作用域靠 git diff
		// 判定，骨架检查会静默变成 0 份（假绿）。本用例在非 git 目录里跑，正是在钉死这点。
		const { dir, adr } = makeFixture();
		writeFileSync(join(adr, adrFile(101, 'old')), `# ${ref(101)}: 存量旧式写法\n\n散文。\n`);
		writeFileSync(join(adr, adrFile(102, 'new')), PARTIAL(102, '新写但缺章节'));
		const { code, out } = run(dir);
		expect(out).toContain('骨架检查 1 份');
		expect(out).toContain(adrFile(102, 'new'));
		expect(out).not.toContain(adrFile(101, 'old'));
		expect(code).toBe(0);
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

	it('关系字段禁被动：`关系` 里的「被 ADR-XXXX」要红，另起一行的 `- 被补充：` 才通过', () => {
		const { dir, adr } = makeFixture();
		// 先建被引用的 0002：否则会因断引用（adr-ref-dangling）而红，测试就失去区分力
		writeFileSync(join(adr, adrFile(2, 'other')), COMPLIANT(2, '另一份'));
		const withRelation = (extra: string): string =>
			COMPLIANT(1, 'rel').replace('- 日期：2026-11-12', `- 日期：2026-11-12\n${extra}`);

		writeFileSync(
			join(adr, adrFile(1, 'rel')),
			withRelation(`- 关系：延伸 ${ref(2)}；被 ${ref(2)} 互补（混写的经典形态）`),
		);
		const bad = run(dir, ['--error', '--files', adrFile(1, 'rel')]);
		expect(bad.code).toBe(1);
		expect(bad.out).toMatch(/\[adr-relation-passive\] \d+ 处/);
		expect(bad.out).not.toMatch(/\[adr-ref-dangling\] \d+ 处/);

		// 被动关系另起一行 → 通过（沿用 ADR-0043 的「部分被修订」先例）
		writeFileSync(
			join(adr, adrFile(1, 'rel')),
			withRelation(`- 关系：延伸 ${ref(2)}\n- 被补充：${ref(2)}（互补）`),
		);
		expect(run(dir, ['--error', '--files', adrFile(1, 'rel')]).code).toBe(0);
	});

	it('修订记录不得是空壳：只有标题 + 导引句要红，有真实条目才通过', () => {
		const { dir, adr } = makeFixture();
		// 编号 ≥ 0102 才进骨架作用域（骨架规则按编号门槛收窄，见 ADR-0102 D3）
		writeFileSync(
			join(adr, adrFile(103, 'hollow-rev')),
			`${COMPLIANT(103, '空壳修订记录')}\n## 修订记录\n\n只追加，不改写已有条目：\n`,
		);
		const bad = run(dir, ['--error', '--files', adrFile(103, 'hollow-rev')]);
		expect(bad.code).toBe(1);
		expect(bad.out).toContain('只有标题与引导句');

		writeFileSync(
			join(adr, adrFile(103, 'hollow-rev')),
			`${COMPLIANT(103, '空壳修订记录')}\n## 修订记录\n\n只追加，不改写已有条目：\n\n- 2026-11-21 部分修订（D1）：补了一条。\n`,
		);
		expect(run(dir, ['--error', '--files', adrFile(103, 'hollow-rev')]).code).toBe(0);
	});

	it('术语锚点：非定义 ADR 用 GLOSSARY 术语必须同段指明定义处', () => {
		const { dir, adr } = makeFixture();
		// 0125 是「危险标签」的定义方，0126 引用它（编号必须连续，否则撞 adr-number-retired）
		writeFileSync(join(adr, adrFile(125, 'def')), COMPLIANT(125, '定义处'));
		const user = (tail: string): string =>
			COMPLIANT(126, '使用方').replace('现状。', `现状：判定用「危险标签」。${tail}`);
		const check = (tail: string) => {
			writeFileSync(join(adr, adrFile(126, 'user')), user(tail));
			return run(dir, ['--error', '--files', adrFile(126, 'user')]);
		};

		const bad = check('');
		expect(bad.code).toBe(1);
		expect(bad.out).toMatch(/\[adr-glossary-term-anchor\] \d+ 处/);

		expect(check(`（定义见 ${ref(125)} D1）`).code).toBe(0);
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
