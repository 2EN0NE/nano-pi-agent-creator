/**
 * SPEC 门禁（`scripts/check-specs.ts`）的行为测试
 *
 * 为什么测：`lint:specs` 会挂在 pre-push 与 CI `config-compliance` 上阻塞他人 push，
 * 而「结构违规」只有在真能退非 0 时才算门禁——恒绿的断言等于没有门禁。
 * 这里钉住四类：缺归口、状态词非法、implemented 却留着差距、引用了不存在的 SPEC。
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TSX = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const LINT = join(REPO_ROOT, 'scripts', 'check-specs.ts');
/** 拼接编号：避免源码里出现字面编号被全仓引用门禁判成 dangling（夹具编号并不存在）。 */
const adrTag = (num: string): string => 'ADR-' + num;
/** SPEC 同理：门禁扫 `test/`，注释/夹具里写死一个不存在的编号会被判成 dangling。 */
const specTag = (num: string): string => ['SPEC', num.padStart(4, '0')].join('-');

function makeRoot(): string {
	const root = mkdtempSync(join(tmpdir(), 'specs-'));
	mkdirSync(join(root, 'docs/specs'), { recursive: true });
	// 归口校验需要 ADR 真实存在：`governed-by` 指不到 ADR 就是悬空引用，
	// 夹具必须复刻「docs/adr 与 docs/specs 同时存在」这个仓库事实。
	mkdirSync(join(root, 'docs/adr'), { recursive: true });
	writeFileSync(
		join(root, 'docs/adr', '0001-anchor.md'),
		`# ${adrTag('0001')}: 夹具 ADR\n\n- 状态：accepted\n- 日期：2026-11-20\n`,
		'utf8',
	);
	return root;
}

function spec(overrides: Partial<Record<string, string>> = {}): string {
	const status = overrides.status ?? 'active';
	const governed = overrides.governed ?? `governed-by: ${adrTag('0001')} D1`;
	const gap = overrides.gap ?? '| C1 | 差距 | — |';
	return [
		`# ${specTag('1')}: 甲规格`,
		'',
		`- 状态：${status}`,
		'- 日期：2026-11-20',
		`- ${governed}`,
		'- 作用域：docs/',
		'',
		'## 目标状态',
		'',
		'某件事成立。',
		'',
		'## 约束与验收',
		'',
		'| ID | 约束 | 验收方式 |',
		'| --- | --- | --- |',
		'| C1 | 必须为真 | `wc -l < AGENTS.md` |',
		'',
		'## 未达成项',
		'',
		gap,
		'',
		'## 非目标',
		'',
		'不做别的。',
	].join('\n');
}

function run(root: string, ...args: string[]): { code: number; out: string } {
	try {
		const out = execFileSync(TSX, [LINT, ...args], {
			cwd: root,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		return { code: 0, out };
	} catch (err) {
		const e = err as { status?: number; stdout?: string; stderr?: string };
		return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
	}
}

function write(root: string, content: string, name = '0001-alpha.md'): void {
	writeFileSync(join(root, 'docs/specs', name), content, 'utf8');
}

describe('check-specs', () => {
	it('合规 SPEC 退 0', () => {
		const root = makeRoot();
		write(root, spec());
		const res = run(root, '--error');
		expect(res.code).toBe(0);
	});

	it('缺 governed-by / no-adr → 退 1', () => {
		const root = makeRoot();
		write(root, spec({ governed: 'note: 无归口' }));
		const res = run(root, '--error');
		expect(res.code).toBe(1);
		expect(res.out).toContain('spec-governed-by');
	});

	it('`no-adr:` 理由为空 → 退 1', () => {
		const root = makeRoot();
		write(root, spec({ governed: 'no-adr: ' }));
		const res = run(root, '--error');
		expect(res.code).toBe(1);
		expect(res.out).toContain('spec-governed-by');
	});

	it('状态词不在白名单 → 退 1', () => {
		const root = makeRoot();
		write(root, spec({ status: '进行中' }));
		const res = run(root, '--error');
		expect(res.code).toBe(1);
		expect(res.out).toContain('spec-status');
	});

	it('implemented 但「未达成项」非空 → 退 1', () => {
		const root = makeRoot();
		write(root, spec({ status: 'implemented' }));
		const res = run(root, '--error');
		expect(res.code).toBe(1);
		expect(res.out).toContain('spec-implemented-gap');
	});

	it('缺章节 → 退 1', () => {
		const root = makeRoot();
		write(root, spec().replace('## 非目标', '## 别的节'));
		const res = run(root, '--error');
		expect(res.code).toBe(1);
		expect(res.out).toContain('spec-sections');
	});

	it('引用不存在的 SPEC → 退 1', () => {
		const root = makeRoot();
		write(root, spec());
		writeFileSync(join(root, 'README.md'), `见 ${specTag('99')} 的说法。\n`, 'utf8');
		const res = run(root, '--error');
		expect(res.code).toBe(1);
		expect(res.out).toContain('spec-ref-dangling');
	});

	it('引用扫描覆盖 extensions/ skills/ test/ scripts/（不只 docs/）', () => {
		const root = makeRoot();
		write(root, spec());
		// 2026-11 实测的盲区：只扫 docs/ + 根文档时，这些目录里的死引用一律静默通过。
		for (const [dir, file] of [
			['extensions/foo', 'README.md'],
			['skills/bar', 'SKILL.md'],
			['test/vitest', 'x.test.ts'],
			['scripts', 'x.ts'],
		] as const) {
			mkdirSync(join(root, dir), { recursive: true });
			writeFileSync(join(root, dir, file), `见 ${specTag('99')}。\n`, 'utf8');
		}
		const res = run(root, '--error');
		expect(res.code).toBe(1);
		expect(res.out.match(/spec-ref-dangling/g)?.length ?? 0).toBe(4);
	});

	it('TEMPLATE.md 不参与检查', () => {
		const root = makeRoot();
		write(root, spec());
		writeFileSync(
			join(root, 'docs/specs/TEMPLATE.md'),
			'# 模板\n\n随便写，没有章节。\n',
			'utf8',
		);
		const res = run(root, '--error');
		expect(res.code).toBe(0);
	});

	it('状态词判据与 ADR 门禁共用（尾随说明放行，词本身必须完整）', () => {
		const root = makeRoot();
		const status = (value: string): number => {
			write(root, spec({ status: value }));
			return run(root, '--error').code;
		};
		// 括注 / 破折号说明 / `；` 补充：ADR 习惯的写法，两个门禁必须同样接受
		expect(status('active（2026-11-20 待推进）')).toBe(0);
		expect(status('implemented — 2026-11-20 收口')).toBe(0);
		expect(status('active（2026-11-20）；D3 待落地')).toBe(0);
		// 词本身被污染 → 拒
		expect(status('activeX')).toBe(1);
		expect(status('已实现')).toBe(1);
	});

	it('告警模式下 ERROR 不阻塞（exit 0）', () => {
		const root = makeRoot();
		write(root, spec({ governed: 'note: 无归口' }));
		expect(run(root).code).toBe(0);
	});

	it('验收表出现宿主机绝对路径只 WARN，--strict 才阻塞', () => {
		const root = makeRoot();
		write(root, spec().replace('`wc -l < AGENTS.md`', '/Users/someone/check.sh'));
		expect(run(root, '--error').code).toBe(0);
		const strict = run(root, '--error', '--strict');
		expect(strict.code).toBe(1);
		expect(strict.out).toContain('spec-acceptance-hostpath');
	});
});
