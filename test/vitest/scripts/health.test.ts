/**
 * 维护健康度（`scripts/health.mjs`）的行为测试
 *
 * 为什么测：`--prune` 会 `rmSync` 目录，选错就是删掉不属于它的东西；而「健康度」如果
 * 在自身依赖失败时报 OK，就是本工具要消灭的那种静默降级。这里钉住两件事：
 *   ① `--prune` 只认时间戳目录：`.active-runs` / `.repro` / `.gitkeep` / `UAT-*.md`
 *      一律不删（2026-11-20 实测踩过：按「是目录就删」会把 `.active-runs` 当最旧快照）；
 *   ② git 不可用 / AGENTS.md 缺失时给 UNKN，而不是假装健康。
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const HEALTH = join(REPO_ROOT, 'scripts', 'health.mjs');
const KEEP = 50;

function makeRoot(dirCount: number): string {
	const root = mkdtempSync(join(tmpdir(), 'health-'));
	const results = join(root, 'test/results');
	mkdirSync(results, { recursive: true });
	// 时间戳目录：2026-01-01 起依次 +1 天，名字升序即时间升序
	for (let i = 0; i < dirCount; i += 1) {
		const day = String((i % 28) + 1).padStart(2, '0');
		const month = String(Math.floor(i / 28) + 1).padStart(2, '0');
		mkdirSync(join(results, `2026-${month}-${day}T00-00-00`), { recursive: true });
	}
	// 非快照条目：绝不能被当快照删掉
	mkdirSync(join(results, '.active-runs'), { recursive: true });
	mkdirSync(join(results, '.repro'), { recursive: true });
	writeFileSync(join(results, '.gitkeep'), '', 'utf8');
	writeFileSync(join(results, 'UAT-org-on-duty-self.md'), 'x', 'utf8');
	return root;
}

function run(root: string, ...args: string[]): { code: number; out: string } {
	try {
		const out = execFileSync(process.execPath, [HEALTH, '--root', root, ...args], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		return { code: 0, out };
	} catch (err) {
		const e = err as { status?: number; stdout?: string; stderr?: string };
		return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
	}
}

function snapshotDirs(root: string): string[] {
	return readdirSync(join(root, 'test/results')).filter((n) =>
		/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}$/.test(n),
	);
}

describe('health.mjs --prune', () => {
	it('只保留最近 50 份时间戳目录，保留最旧的 5 份之外的才删', () => {
		const root = makeRoot(KEEP + 5);
		expect(snapshotDirs(root)).toHaveLength(KEEP + 5);

		const before = snapshotDirs(root).sort();
		const res = run(root, '--prune');
		expect(res.code).toBe(0);
		expect(res.out).toContain('删除 5 份');

		const after = snapshotDirs(root).sort();
		expect(after).toHaveLength(KEEP);
		// 删的是最旧 5 份，保留的是最新 50 份
		expect(after).toEqual(before.slice(5));
	});

	it('非快照条目（.active-runs / .repro / .gitkeep / UAT-*.md）永不被删', () => {
		const root = makeRoot(KEEP + 10);
		const res = run(root, '--prune');
		expect(res.code).toBe(0);

		const results = join(root, 'test/results');
		for (const name of ['.active-runs', '.repro', '.gitkeep', 'UAT-org-on-duty-self.md']) {
			expect(existsSync(join(results, name)), `${name} 不应被删`).toBe(true);
		}
	});

	it('--dry-run 只报不删', () => {
		const root = makeRoot(KEEP + 3);
		const before = snapshotDirs(root).sort();

		const res = run(root, '--prune', '--dry-run');
		expect(res.code).toBe(0);
		expect(res.out).toContain('将删除 3 份');
		expect(snapshotDirs(root).sort()).toEqual(before);
	});

	it('少于保留量时不删任何目录', () => {
		const root = makeRoot(3);
		const res = run(root, '--prune');
		expect(res.code).toBe(0);
		expect(res.out).toContain('删除 0 份');
		expect(snapshotDirs(root)).toHaveLength(3);
	});
});

/** 写一份快照 summary.json：stamp 形如 2026-01-01T00-00-00（与 run-e2e.sh 的目录名一致）。 */
function writeSummary(root: string, stamp: string, body: Record<string, unknown>): void {
	const dir = join(root, 'test/results', stamp);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'summary.json'), JSON.stringify(body), 'utf8');
}

const modulesOf = (n: number): { name: string }[] =>
	Array.from({ length: n }, (_, i) => ({ name: `extensions/m${i}` }));

function metricItem(root: string, id: string): { status: string; detail: string } {
	const res = run(root, '--json');
	expect(res.code).toBe(0);
	const items = JSON.parse(res.out) as { id: string; status: string; detail: string }[];
	const hit = items.find((i) => i.id === id);
	expect(hit, `缺少指标 ${id}`).toBeTruthy();
	return hit as { status: string; detail: string };
}

describe('health.mjs 指标', () => {
	it('git 不可用与 AGENTS.md 缺失时报 UNKN，而不是 OK', () => {
		const root = makeRoot(1); // 临时目录不是 git 仓库，也没有 AGENTS.md
		const res = run(root, '--json');
		expect(res.code).toBe(0);

		const items = JSON.parse(res.out) as { id: string; status: string }[];
		const byId = new Map(items.map((i) => [i.id, i.status]));
		expect(byId.get('changelog-lag')).toBe('UNKN');
		expect(byId.get('agents-budget')).toBe('UNKN');
		expect(byId.get('commit-granularity')).toBe('UNKN');
	});

	it('没有全量快照时报 UNKN，而不是拿非全量快照凑数', () => {
		// makeRoot 只造时间戳目录，没有 summary.json ——「没记录」不等于「健康」。
		const root = makeRoot(2);
		expect(metricItem(root, 'full-e2e-stall').status).toBe('UNKN');
	});

	it('全量判据：target=all 且非分片；分片快照不算全量', () => {
		const root = makeRoot(0);
		// 旧格式（无 shard 字段）的全量：模块数 ≥ 下限
		writeSummary(root, '2026-01-01T00-00-00', { target: 'all', modules: modulesOf(66) });
		// 分片运行也写 target=all：必须靠 shard 字段排除，否则 nightly 的 8 片会被当成 8 次全量
		writeSummary(root, '2026-02-01T00-00-00', {
			target: 'all',
			shard: '0/8',
			modules: modulesOf(66),
		});
		// 单模块运行
		writeSummary(root, '2026-03-01T00-00-00', { target: 'preset', modules: modulesOf(1) });

		expect(metricItem(root, 'full-e2e-stall').detail).toContain('2026-01-01T00-00-00');
	});

	it('有 shard 字段且为空串 = 全量（新格式）', () => {
		const root = makeRoot(0);
		writeSummary(root, '2026-01-01T00-00-00', {
			target: 'all',
			shard: '0/8',
			modules: modulesOf(66),
		});
		writeSummary(root, '2026-02-01T00-00-00', {
			target: 'all',
			shard: '',
			modules: modulesOf(3), // 新格式下模块数不再是判据
		});

		expect(metricItem(root, 'full-e2e-stall').detail).toContain('2026-02-01T00-00-00');
	});

	it('退出码恒为 0（观测工具不阻塞）', () => {
		const root = makeRoot(1);
		expect(run(root).code).toBe(0);
		expect(run(root, '--json').code).toBe(0);
	});
});
