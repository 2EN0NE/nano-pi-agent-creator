/**
 * 插件版本台账门禁的自测（`npm run lint:changelog`）
 *
 * 为什么测：台账门禁如果「永远绿灯」就只是装饰——对四类违规各构造一个最小仓根，
 * 断言退出码 1 且点名到单元：
 *   ① 缺 CHANGELOG.md
 *   ② 最上面的版本节 ≠ package.json 的 version
 *   ③ 版本节未按从新到旧排列 / 重复
 *   ④ 版本节空着（没有 `- ` 条目）或标题格式不对
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const GATE = join(REPO_ROOT, 'scripts', 'check-plugin-changelog.mjs');

interface UnitSpec {
	version: string;
	changelog?: string;
}

function makeRepo(units: Record<string, UnitSpec>): string {
	const root = mkdtempSync(join(tmpdir(), 'plugin-changelog-'));
	for (const [id, spec] of Object.entries(units)) {
		const dir = join(root, 'extensions', 'cat', id);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, 'package.json'),
			JSON.stringify({
				name: `@zenone/pi-${id}`,
				version: spec.version,
				pi: { extensions: ['./index.ts'] },
			}),
		);
		writeFileSync(join(dir, 'index.ts'), 'export default 1;\n');
		if (spec.changelog !== undefined) writeFileSync(join(dir, 'CHANGELOG.md'), spec.changelog);
	}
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

const changelog = (...sections: string[]) => `# Changelog\n\n${sections.join('\n\n')}\n`;
const section = (version: string, date = '2026-12-19', body = '- 条目') =>
	`## ${version} (${date})\n\n${body}`;

describe('lint:changelog 门禁', () => {
	it('合规单元通过', () => {
		const root = makeRepo({
			demo: {
				version: '0.2.0',
				changelog: changelog(section('0.2.0'), section('0.1.0')),
			},
		});
		const { code, out } = run(root);
		expect(out).toContain('版本台账一致');
		expect(code).toBe(0);
	});

	it('缺 CHANGELOG.md → 报缺失', () => {
		const root = makeRepo({ demo: { version: '0.1.0' } });
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/\[demo\].*CHANGELOG\.md 缺失/);
	});

	it('最上面的版本节与 package.json 不一致 → 报错', () => {
		const root = makeRepo({
			demo: { version: '0.2.0', changelog: changelog(section('0.1.0')) },
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/不一致/);
	});

	it('版本节未从新到旧排列 → 报错', () => {
		const root = makeRepo({
			demo: {
				version: '0.2.0',
				changelog: changelog(section('0.2.0'), section('0.1.0'), section('0.1.5')),
			},
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/未按从新到旧排列/);
	});

	it('版本节重复 → 报错', () => {
		const root = makeRepo({
			demo: { version: '0.1.0', changelog: changelog(section('0.1.0'), section('0.1.0')) },
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/版本节重复/);
	});

	it('版本节空着（无 `- ` 条目）→ 报错', () => {
		const root = makeRepo({
			demo: { version: '0.1.0', changelog: changelog('## 0.1.0 (2026-12-19)') },
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/版本节空着/);
	});

	it('标题格式不对 → 报错', () => {
		const root = makeRepo({
			demo: { version: '0.1.0', changelog: changelog('## v0.1.0\n\n- 条目') },
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/不是 `## <x\.y\.z> \(<YYYY-MM-DD>\)`/);
	});

	it('日期格式对但日历上不存在（2026-02-31）→ 报错', () => {
		const root = makeRepo({
			demo: { version: '0.1.0', changelog: changelog(section('0.1.0', '2026-02-31')) },
		});
		const { code, out } = run(root);
		expect(code).toBe(1);
		expect(out).toMatch(/日期非法/);
	});
});
