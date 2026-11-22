/**
 * ADR 索引生成器（`scripts/gen-adr-index.mjs`）的行为测试
 *
 * 为什么测：`--check` 已接入 `npm run lint:adr`（pre-push 与 CI `config-compliance` 阻塞），
 * 解析/渲染任何偏差都会拦住所有人的 push；而「漂移检测」本身如果恒真（永远绿），
 * 等于没有门禁。这里钉住三件事：
 *   ① 一致时退 0，改标题/新增 ADR 未重跑时退 1 且打出 `adr-index-drift`（ADR-0117 D2/D4）；
 *   ② 状态列必须收敛——单个超长状态行不能把整表撑到不可 grep（ADR-0117 D3）；
 *   ③ 三列都转义 `|`，否则状态行里一个管道符会静默产出多列行。
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const GEN = join(REPO_ROOT, 'scripts', 'gen-adr-index.mjs');
/** 拼接编号标签：避免源码里出现字面编号被全仓引用门禁判成 dangling（夹具编号并不存在）。 */
const tag = (num: string): string => 'ADR-' + num;

function makeRoot(): string {
	const root = mkdtempSync(join(tmpdir(), 'adr-index-'));
	mkdirSync(join(root, 'docs/adr'), { recursive: true });
	return root;
}

function writeAdr(
	root: string,
	num: string,
	slug: string,
	title: string,
	status: string | null,
	date: string | null = '2026-11-20',
): string {
	const file = join(root, 'docs/adr', `${num}-${slug}.md`);
	const head = [
		`# ADR-${num}: ${title}`,
		'',
		...(status === null ? [] : [`- 状态：${status}`]),
		...(date === null ? [] : [`- 日期：${date}`]),
		'',
		'## 背景',
		'',
		'x',
		'',
	].join('\n');
	writeFileSync(file, head, 'utf8');
	return file;
}

function run(root: string, ...args: string[]): { code: number; out: string } {
	try {
		const out = execFileSync(process.execPath, [GEN, '--root', root, ...args], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		return { code: 0, out };
	} catch (err) {
		const e = err as { status?: number; stdout?: string; stderr?: string };
		return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
	}
}

describe('gen-adr-index', () => {
	it('生成后用 --check 退 0', () => {
		const root = makeRoot();
		writeAdr(root, '0001', 'alpha', '甲：第一件事', 'accepted');
		writeAdr(root, '0002', 'beta', '乙：第二件事', `superseded by ${tag('0001')}`);

		expect(run(root).code).toBe(0);
		const check = run(root, '--check');
		expect(check.code).toBe(0);

		const index = readFileSync(join(root, 'docs/adr/INDEX.md'), 'utf8');
		expect(index).toContain(tag('0001'));
		expect(index).toContain('甲：第一件事');
	});

	it('改标题未重跑 → 退 1 并打出 adr-index-drift', () => {
		const root = makeRoot();
		const file = writeAdr(root, '0001', 'alpha', '甲：第一件事', 'accepted');
		expect(run(root).code).toBe(0);

		// 就地改标题（模拟「改了 ADR 但忘了重跑生成器」）
		writeFileSync(
			file,
			readFileSync(file, 'utf8').replace('甲：第一件事', '甲：改了标题'),
			'utf8',
		);

		const check = run(root, '--check');
		expect(check.code).toBe(1);
		expect(check.out).toContain('adr-index-drift');
	});

	it('新增 ADR 未重跑 → 退 1', () => {
		const root = makeRoot();
		writeAdr(root, '0001', 'alpha', '甲', 'accepted');
		expect(run(root).code).toBe(0);

		writeAdr(root, '0002', 'beta', '乙', 'accepted');
		expect(run(root, '--check').code).toBe(1);
	});

	it('状态列收敛：超长状态行不撑宽整表', () => {
		const root = makeRoot();
		const longStatus = `${'很长的状态说明'.repeat(60)}结束`;
		writeAdr(root, '0001', 'alpha', '甲', longStatus);
		writeAdr(root, '0002', 'beta', '乙', 'accepted');
		expect(run(root).code).toBe(0);

		const lines = readFileSync(join(root, 'docs/adr/INDEX.md'), 'utf8').split('\n');
		const widest = Math.max(...lines.map((l) => l.length));
		// 状态 token 封顶 48 字 + 三列与 padding：留足余量，但远小于原始的 ~2500 字
		expect(widest).toBeLessThan(400);
		expect(lines.some((l) => l.includes('…'))).toBe(true);
	});

	it('状态含管道符不会把一行拆成多列', () => {
		const root = makeRoot();
		writeAdr(root, '0001', 'alpha', '甲', 'accepted | 附加说明');
		expect(run(root).code).toBe(0);

		const row = readFileSync(join(root, 'docs/adr/INDEX.md'), 'utf8')
			.split('\n')
			.find((l) => l.startsWith(`| ${tag('0001')}`));
		expect(row).toBeTruthy();
		// 未转义的 `|` 会让单元格数量翻倍：断言恰好 5 个分隔符（4 列）
		const unescaped = (row ?? '').replace(/\\\|/g, '').split('|').length - 1;
		expect(unescaped).toBe(5);
	});

	it('状态列剥掉 Markdown 强调符（否则 grep 状态会漏）', () => {
		const root = makeRoot();
		// 存量实测有 25 份写成 `- 状态：**accepted**（…）`，原样落表会让 `grep '| accepted '` 漏掉
		writeAdr(root, '0001', 'alpha', '甲', '**accepted**（2026-11-13 收敛）');
		expect(run(root).code).toBe(0);

		const row = readFileSync(join(root, 'docs/adr/INDEX.md'), 'utf8')
			.split('\n')
			.find((l) => l.startsWith(`| ${tag('0001')}`));
		expect(row).toContain('| accepted ');
		expect(row).not.toContain('**');
	});

	it('存量债注记用实测最大编号，不写死阈值', () => {
		const root = makeRoot();
		writeAdr(root, '0093', 'alpha', '甲', 'accepted', null); // 缺日期
		writeAdr(root, '0097', 'beta', '乙', null, '2026-11-20'); // 缺状态
		expect(run(root).code).toBe(0);

		const text = readFileSync(join(root, 'docs/adr/INDEX.md'), 'utf8');
		expect(text).toContain('1 份未标注状态（最大编号 0097）');
		expect(text).toContain('1 份未标注日期（最大编号 0093）');
	});
});
