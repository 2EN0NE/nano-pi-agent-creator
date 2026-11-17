/**
 * 配置锚点门禁（`scripts/check-config-compliance.ts --anchor`）的行为测试
 *
 * 为什么要测：规则 3 只对 `REPO_SCOPED_CONFIG_CONSUMERS` 白名单里的文件生效。
 * 白名单漏登 = 该扩展**完全不受保护**（退回 `ctx.cwd` 也不会告警，而症状是「静默不生效」）。
 * 这里钉住三件事：① 白名单路径的锚定写法能过；② 同一文件的 `ctx.cwd` 写法会红；
 * ③ 不在白名单的文件同样写法**不会**红 —— 说明「加进白名单」这一步本身就是保护。
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SCRIPT = join(REPO_ROOT, 'scripts', 'check-config-compliance.ts');
const TSX = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

/** 白名单里的真实路径（scripts/check-config-compliance.ts 的 REPO_SCOPED_CONFIG_CONSUMERS） */
const CONSUMER = join('extensions', 'context', 'custom-compaction', 'policy.ts');

function run(cwd: string, args: string[] = ['--anchor', '--error']): { code: number; out: string } {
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

/** 临时仓库：在指定相对路径写一个「消费 pi-config 的扩展文件」。 */
function makeFixture(relPath: string, source: string): string {
	const dir = mkdtempSync(join(tmpdir(), 'config-anchor-'));
	const file = join(dir, relPath);
	mkdirSync(join(file, '..'), { recursive: true });
	writeFileSync(file, source);
	return dir;
}

const HEAD = [
	"import { resolveConfigPaths } from '@zenone/pi-config';",
	'',
	'export function policyPaths(ctx: { cwd: string }) {',
].join('\n');

describe('repo-scoped-config-not-anchored', () => {
	it('锚仓库根（调用点可见 cwd: 实参）→ 通过', () => {
		const dir = makeFixture(
			CONSUMER,
			[
				HEAD,
				'\tconst anchor = ctx.cwd ?? repoRoot() ?? process.cwd();',
				"\treturn resolveConfigPaths('custom-compaction', { cwd: anchor });",
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code } = run(dir);
			expect(code).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('白名单文件用 ctx.cwd 锚会话目录 → 阻塞', () => {
		const dir = makeFixture(
			CONSUMER,
			[
				HEAD,
				'\treturn resolveConfigPaths(',
				"\t\t'custom-compaction',",
				'\t\t{ cwd: ctx.cwd },',
				'\t);',
				'}',
				'',
			].join('\n'),
		);
		try {
			const { code, out } = run(dir);
			expect(code).toBe(1);
			expect(out).toContain('[repo-scoped-config-not-anchored]');
			expect(out).toContain('policy.ts:4');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('未登记白名单的同形文件不参与检查（说明白名单登记才是保护）', () => {
		const dir = makeFixture(
			join('extensions', 'context', 'other-plugin', 'policy.ts'),
			[HEAD, "\treturn resolveConfigPaths('other', { cwd: ctx.cwd });", '}', ''].join('\n'),
		);
		try {
			const { code } = run(dir);
			expect(code).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
