/**
 * 新建 ADR 脚手架（`scripts/new-adr.ts`）的行为测试
 *
 * 为什么测：生成器的价值是「产出的东西天生过门禁」。若它悄悄渲染出缺状态行/缺章节的文件，
 * 门禁会在作者第一次提交时才红——那正是生成器要消灭的来回。这里用**仓库真实模板**建夹具，
 * 顺带钉住「模板一改，生成物仍然合规」。
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TSX = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const NEW_ADR = join(REPO_ROOT, 'scripts', 'new-adr.ts');
const LINT = join(REPO_ROOT, 'scripts', 'check-adr-refs.ts');

function run(cwd: string, script: string, args: string[]): { code: number; out: string } {
	try {
		const out = execFileSync(TSX, [script, ...args], {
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

/** 夹具：真实 TEMPLATE.md + 一份存量 ADR（编号 0101 → 下一个号是 0102） */
function makeFixture(): string {
	const dir = mkdtempSync(join(tmpdir(), 'adr-new-'));
	const adr = join(dir, 'docs', 'adr');
	mkdirSync(adr, { recursive: true });
	writeFileSync(join(adr, 'TEMPLATE.md'), readFileSync(join(REPO_ROOT, 'docs/adr/TEMPLATE.md')));
	writeFileSync(
		join(adr, '0101-seed.md'),
		[
			'# ADR-0101: 存量样本',
			'',
			'- 状态：accepted',
			'',
			'## 决策',
			'',
			'### D1 契约',
			'',
			'正文。',
			'',
		].join('\n'),
	);
	// 墓碑清单必须存在（否则 adr-number-retired 报「缺少墓碑清单」）；表体留空时编号集合只需连续
	writeFileSync(
		join(adr, 'RETIRED.md'),
		['# ADR 墓碑清单', '', '| 编号 | 状态 | 说明 |', '| --- | --- | --- |', ''].join('\n'),
	);
	return dir;
}

describe('新建 ADR 脚手架', () => {
	it('取下一个编号、写 H1/状态/日期，并渲染出过门禁的骨架', () => {
		const dir = makeFixture();
		const created = run(dir, NEW_ADR, ['backup-policy', '备份与回滚策略']);
		expect(created.code).toBe(0);
		expect(created.out).toContain('0102-backup-policy.md');

		const text = readFileSync(join(dir, 'docs/adr/0102-backup-policy.md'), 'utf8');
		expect(text.startsWith('# ADR-0102: 备份与回滚策略\n')).toBe(true);
		expect(text).toContain('- 状态：proposed');
		expect(text).toMatch(/- 日期：\d{4}-\d{2}-\d{2}/);
		expect(text).toContain('## 考虑过的选项');
		// 模板里的取号占位与「可选：涉及路径」提示不应留在成品里
		expect(text).not.toContain('ADR-00XX');
		expect(text).not.toContain('YYYY-MM-DD');

		const lint = run(dir, LINT, ['--error', '--strict']);
		expect(lint.code).toBe(0);
		expect(lint.out).toContain('骨架全部通过');
	});

	it('再次运行编号递增；同名 slug 拒绝覆盖', () => {
		const dir = makeFixture();
		expect(run(dir, NEW_ADR, ['first']).code).toBe(0);
		expect(run(dir, NEW_ADR, ['second']).code).toBe(0);
		expect(readdirSync(join(dir, 'docs/adr')).sort()).toEqual(
			expect.arrayContaining(['0102-first.md', '0103-second.md']),
		);

		const again = run(dir, NEW_ADR, ['second']);
		expect(again.code).toBe(1);
		expect(again.out).toContain('已存在');
	});

	it('参数非法或缺模板时快速失败（不产出半成品）', () => {
		const dir = makeFixture();
		expect(run(dir, NEW_ADR, []).code).toBe(1);
		expect(run(dir, NEW_ADR, ['Bad Slug']).code).toBe(1);

		const bare = mkdtempSync(join(tmpdir(), 'adr-new-bare-'));
		mkdirSync(join(bare, 'docs', 'adr'), { recursive: true });
		const noTemplate = run(bare, NEW_ADR, ['x']);
		expect(noTemplate.code).toBe(1);
		expect(noTemplate.out).toContain('找不到模板');
	});
});
