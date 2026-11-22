/**
 * 复审修复的回归保护（P1/P2/P3 逐条对应）。
 *
 * 每块注释标出它挡的是哪个具体缺陷——这些都不是"顺手加的覆盖率"，
 * 而是曾经真的错过一次的地方（复现条件写在断言旁边）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
	localDayKey,
	localDayStart,
	minuteStart,
	shiftDayStart,
} from '../../../extensions/observability/pi-time-journal/collect/clock.js';
import type { RawRecord } from '../../../extensions/observability/pi-time-journal/collect/types.js';
import { RawWriter } from '../../../extensions/observability/pi-time-journal/collect/writer.js';
import { FlushQueue } from '../../../extensions/observability/pi-time-journal/collect/flush-queue.js';
import {
	runBackfill,
	parseSessionText,
} from '../../../extensions/observability/pi-time-journal/raw/backfill.js';
import { DEFAULT_CONFIG } from '../../../extensions/observability/pi-time-journal/config/defaults.js';
import {
	buildSnapshot,
	WINDOWS,
} from '../../../extensions/observability/pi-time-journal/export/snapshot.js';
import {
	aggregateMinutes,
	totalsOf,
} from '../../../extensions/observability/pi-time-journal/derive/aggregate.js';
import {
	buildTimelines,
	sumCounts,
} from '../../../extensions/observability/pi-time-journal/derive/episodes.js';
import type { GroupOptions } from '../../../extensions/observability/pi-time-journal/derive/project.js';

const REPO = path.resolve(__dirname, '../../..');
let root: string;
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'pitj-fix-'));
});
afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

const group: GroupOptions = { noisePatterns: DEFAULT_CONFIG.noisePatterns };

describe('日历推进（P2：DST 丢整天）', () => {
	it('春季夏令时切换日不丢：TZ=America/New_York 的 90 天窗口含 2026-03-08', () => {
		const script = `
			const m = await import(${JSON.stringify(
				path.join(REPO, 'extensions/observability/pi-time-journal/collect/clock.ts'),
			)});
			const base = new Date(2026, 3, 15).getTime();
			const keys = Array.from({ length: 90 }, (_, i) => m.localDayKey(m.shiftDayStart(base, -i)));
			process.stdout.write(JSON.stringify(keys));
		`;
		const out = execFileSync(process.execPath, ['--import', 'tsx', '-e', script], {
			env: { ...process.env, TZ: 'America/New_York' },
			cwd: REPO,
			encoding: 'utf8',
		});
		const keys = JSON.parse(out) as string[];
		expect(keys).toHaveLength(90);
		expect(new Set(keys).size).toBe(90);
		// 旧的 `- i * 86_400_000` 实现缺这一天（实测）
		expect(keys).toContain('2026-03-08');
	});

	it('shiftDayStart 按日历走，跨月/跨年正确', () => {
		const base = localDayStart(new Date(2026, 2, 1, 15, 30).getTime());
		expect(localDayKey(shiftDayStart(base, -1))).toBe('2026-02-28');
		expect(localDayKey(shiftDayStart(base, 1))).toBe('2026-03-02');
		expect(localDayKey(shiftDayStart(localDayStart(new Date(2026, 0, 1).getTime()), -1))).toBe(
			'2025-12-31',
		);
	});
});

describe('回填幂等（P1：重复回填让统计翻倍）', () => {
	function seedSession(day: string): string {
		const dir = path.join(root, 'sessions', 'p');
		fs.mkdirSync(dir, { recursive: true });
		const file = path.join(dir, `${day}T09-00-00-000Z_s1.jsonl`);
		const lines = [
			{ type: 'session', id: 's1', timestamp: `${day}T09:00:00.000Z`, cwd: '/tmp/proj' },
			{
				type: 'message',
				timestamp: `${day}T09:01:00.000Z`,
				message: { role: 'user', content: 'hello' },
			},
			{
				type: 'message',
				timestamp: `${day}T09:02:00.000Z`,
				message: {
					role: 'assistant',
					provider: 'p',
					model: 'm',
					timestamp: new Date(`${day}T09:02:00.000Z`).getTime(),
					durationMs: 90_000,
					stopReason: 'stop',
					usage: { totalTokens: 100, cost: { total: 0.5 } },
				},
			},
			{ type: 'turn_end', timestamp: `${day}T09:05:00.000Z` },
		];
		fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
		return dir;
	}

	it('同一批 journal 回填两次：分片逐字节相同、记录数不增长', async () => {
		const day = localDayKey(Date.now());
		const sessionsRoot = seedSession(day);
		const opts = { sessionsRoot, root, writer: 'backfill-test', days: 30 };

		const first = await runBackfill(opts);
		const shard = path.join(root, 'raw', `${day}.events-backfill-test.jsonl`);
		const bytes1 = fs.readFileSync(shard, 'utf8');

		const second = await runBackfill(opts);
		const bytes2 = fs.readFileSync(shard, 'utf8');

		expect(first.records).toBeGreaterThan(0);
		expect(second.records).toBe(first.records); // 不是 2×
		expect(bytes2).toBe(bytes1); // 逐字节幂等
	});

	it('RawWriter.replace 覆盖而不是追加', () => {
		const writer = new RawWriter({ root, writer: 'w' });
		const rec = (ts: number): RawRecord => ({ t: 'turn', ts, idx: 0, cwd: '/p' });
		writer.replace([rec(Date.now()), rec(Date.now())]);
		writer.replace([rec(Date.now())]);
		const file = writer.fileFor(Date.now());
		expect(fs.readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(1);
	});

	it('会话缺 cwd：整份跳过（不拿日期字符串冒充路径）', () => {
		const text = [
			JSON.stringify({ type: 'session', id: 's', timestamp: '2026-11-15T09:00:00.000Z' }),
			JSON.stringify({ type: 'turn_end', timestamp: '2026-11-15T09:05:00.000Z' }),
		].join('\n');
		expect(parseSessionText(text)).toBeNull();
	});
});

describe('落盘重试（P2：失败即丢数据）', () => {
	it('失败批次保留并重试，恢复后写全', () => {
		let fail = true;
		const seen: string[] = [];
		const queue = new FlushQueue({
			write: (records) => {
				if (fail) throw new Error('ENOSPC');
				seen.push(...records.map((r) => (r.t === 'turn' ? `turn:${r.idx}` : r.t)));
				return records.length;
			},
		});
		queue.push({ t: 'turn', ts: 1, idx: 1, cwd: '/p' });
		queue.flush();
		expect(queue.consecutiveFailures).toBe(1);
		expect(queue.buffered).toBe(1); // 没丢

		fail = false;
		queue.flush();
		expect(seen).toEqual(['turn:1']);
		expect(queue.buffered).toBe(0);
		expect(queue.consecutiveFailures).toBe(0);
	});

	it('连续 3 次失败后停采：不再缓冲、给出明确状态', () => {
		let gaveUp = 0;
		const queue = new FlushQueue({
			maxFailures: 3,
			write: () => {
				throw new Error('EACCES');
			},
			onGiveUp: () => gaveUp++,
		});
		queue.push({ t: 'turn', ts: 1, idx: 0, cwd: '/p' });
		queue.flush();
		queue.flush();
		queue.flush();
		expect(gaveUp).toBe(1);
		expect(queue.stopped).toBe(true);
		const buffered = queue.buffered;
		queue.push({ t: 'turn', ts: 2, idx: 1, cwd: '/p' });
		expect(queue.buffered).toBe(buffered); // 停采后不再增长
	});
});

describe('固定维度补零桶（P2）', () => {
	it('dow 恒 7 桶、tod 恒 5 桶，且 0 值也输出', () => {
		const ts = new Date(2026, 10, 13, 10, 0).getTime(); // 周五上午
		const records: RawRecord[] = [
			{ t: 'prompt', ts, src: 'interactive', len: 3, cwd: '/p' },
			{ t: 'turn', ts, idx: 0, cwd: '/p' },
		];
		const snap = buildSnapshot({
			records,
			scannedAt: ts,
			home: '/home/u',
			config: DEFAULT_CONFIG,
			group,
			windows: WINDOWS.filter((w) => w.id === '7'),
		});
		const dow = new Set(snap.breakdown.filter((r) => r.view === 'dow').map((r) => r.key));
		const tod = new Set(snap.breakdown.filter((r) => r.view === 'tod').map((r) => r.key));
		expect([...dow].sort()).toEqual(['Fri', 'Mon', 'Sat', 'Sun', 'Thu', 'Tue', 'Wed']);
		expect(tod.size).toBe(5);
		const zero = snap.breakdown.filter(
			(r) => r.view === 'dow' && r.key === 'Mon' && r.metric === 'active_minutes',
		);
		expect(zero).toHaveLength(1);
		expect(zero[0].value).toBe(0);
	});

	it('model 视图用 turns（与 tool 的 calls 区分），并记录 episodeKeyEscaped', () => {
		const ts = new Date(2026, 10, 13, 10, 0).getTime();
		const records: RawRecord[] = [
			{
				t: 'gen',
				ts,
				ms: 60_000,
				model: 'p/m',
				stop: 'stop',
				cwd: '/p#hash',
				tokens: 10,
				cost: 0.1,
			},
		];
		const snap = buildSnapshot({
			records,
			scannedAt: ts,
			home: '/home/u',
			config: DEFAULT_CONFIG,
			// 让 /p#hash 成为**命名项目**（否则落 __ungrouped__，key 里没有 `#`）
			group: { noisePatterns: DEFAULT_CONFIG.noisePatterns, repoRootOf: () => '/p#hash' },
			windows: WINDOWS.filter((w) => w.id === '7'),
		});
		const modelMetrics = snap.breakdown.filter((r) => r.view === 'model').map((r) => r.metric);
		expect(modelMetrics).toContain('turns');
		expect(modelMetrics).not.toContain('calls');
		expect(snap.episodeKeyEscaped).toBe(true);
	});
});

describe('活跃分钟单一口径（P3：面板 vs 导出）', () => {
	it('焦点段按区间规则计入 active，面板与导出逐值相等（≥ 阈值才算）', () => {
		const ts = new Date(2026, 10, 13, 10, 0).getTime();
		// focus 是边沿信号：一条 on + 一条 off 之间才是"只看不敲"的区间
		const focusRun = (minutes: number): RawRecord[] => [
			{ t: 'focus', ts: minuteStart(ts), pane: 'p1', on: true, cwd: '/p' },
			{
				t: 'focus',
				ts: minuteStart(ts) + (minutes - 1) * 60_000,
				pane: 'p1',
				on: false,
				cwd: '/p',
			},
		];

		// 短于阈值：两边都不算（逐分钟判不出来，是区间层属性）
		const short = aggregateMinutes(focusRun(2));
		expect(totalsOf(short).activeMinutes).toBe(0);
		expect(
			sumCounts(buildTimelines(focusRun(2), { group, config: DEFAULT_CONFIG })).activeMinutes,
		).toBe(0);

		// 达到阈值：两边都算，且人/Agent 仍为 0（"只看不敲"不是我在操作，也不是它在干活）
		const long = aggregateMinutes(focusRun(6));
		const longTotals = totalsOf(long);
		expect(longTotals.activeMinutes).toBe(6);
		expect(longTotals.humanMinutes).toBe(0);
		expect(longTotals.agentMinutes).toBe(0);
		const exportTotals = sumCounts(
			buildTimelines(focusRun(6), { group, config: DEFAULT_CONFIG }),
		);
		expect(exportTotals.activeMinutes).toBe(longTotals.activeMinutes);
	});
});

describe('配置与登记表三层（P1：ADR-0113 D5）', () => {
	it('仓库级覆盖用户级，且锚 repoRoot（不是会话 cwd）', async () => {
		const { loadConfig, repoConfigFile, saveUserConfig, userConfigFile } =
			await import('../../../extensions/observability/pi-time-journal/config/store.js');
		const home = path.join(root, 'home');
		const repoRoot = path.join(root, 'repo');
		fs.mkdirSync(home, { recursive: true });
		fs.mkdirSync(repoRoot, { recursive: true });

		saveUserConfig('pitj', { ...DEFAULT_CONFIG, noisePatterns: ['/user/**'] }, home);
		fs.mkdirSync(path.dirname(repoConfigFile('pitj', repoRoot)), { recursive: true });
		fs.writeFileSync(
			repoConfigFile('pitj', repoRoot),
			JSON.stringify({ noisePatterns: ['/repo/**'] }),
		);

		expect(userConfigFile('pitj', home)).toContain('home');
		// 仓库级优先级更高，且路径确实落在 repoRoot 下
		expect(repoConfigFile('pitj', repoRoot)).toContain(path.join('repo', '.pi'));
		expect(loadConfig('pitj', { homeDir: home, repoRoot }).noisePatterns).toEqual(['/repo/**']);
		// 不传 repoRoot → 只有用户层
		expect(loadConfig('pitj', { homeDir: home }).noisePatterns).toEqual(['/user/**']);
	});

	it('登记表用户级 ← 仓库级合并（同 path 以仓库级 label 为准），写入幂等', async () => {
		const { addRegistryEntry, loadRegistry, repoRegistryFile, saveRegistry } =
			await import('../../../extensions/observability/pi-time-journal/state/registry.js');
		const home = path.join(root, 'home2');
		const repoRoot = path.join(root, 'repo2');
		fs.mkdirSync(home, { recursive: true });
		fs.mkdirSync(repoRoot, { recursive: true });

		saveRegistry('pitj', { nonGit: [{ path: '/data/a', label: 'user-A' }] }, home);
		fs.mkdirSync(path.dirname(repoRegistryFile('pitj', repoRoot)), { recursive: true });
		fs.writeFileSync(
			repoRegistryFile('pitj', repoRoot),
			JSON.stringify({ nonGit: [{ path: '/data/a', label: 'repo-A' }, { path: '/data/b' }] }),
		);

		const merged = loadRegistry('pitj', { homeDir: home, repoRoot });
		const byPath = new Map(merged.nonGit.map((e) => [e.path, e.label]));
		expect(byPath.get('/data/a')).toBe('repo-A'); // 仓库级覆盖
		expect(byPath.get('/data/b')).toBe('/data/b'); // label 缺省用 path

		addRegistryEntry('pitj', { path: '/data/c', label: 'C' }, home);
		addRegistryEntry('pitj', { path: '/data/c', label: 'C2' }, home);
		const after = loadRegistry('pitj', { homeDir: home });
		expect(after.nonGit.filter((e) => e.path === '/data/c')).toHaveLength(1);
		expect(after.nonGit.find((e) => e.path === '/data/c')?.label).toBe('C2');
	});
});
