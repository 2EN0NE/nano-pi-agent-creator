/**
 * 导出四件套（票 06）
 *
 * 覆盖：127 行每日序列与跨窗口同值、全部视图、episode key 可逆、CSV 纯数据与可复现、
 * 标签规范化的 CSV/HTML 逐值相等、指纹出处、零脚本零外链、落盘与保留。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
	localDayKey,
	localDayStart,
	minuteStart,
	shiftDayStart,
} from '../../../extensions/observability/pi-time-journal/collect/clock.js';
import type { RawRecord } from '../../../extensions/observability/pi-time-journal/collect/types.js';
import { DEFAULT_CONFIG } from '../../../extensions/observability/pi-time-journal/config/defaults.js';
import { createRepoRootResolver } from '../../../extensions/observability/pi-time-journal/derive/project.js';
import {
	buildSnapshot,
	sortSnapshot,
	WINDOWS,
} from '../../../extensions/observability/pi-time-journal/export/snapshot.js';
import {
	dailyToCsv,
	breakdownToCsv,
	snapshotToCsv,
	csvField,
} from '../../../extensions/observability/pi-time-journal/export/csv.js';
import {
	buildRunMeta,
	fingerprintSnapshot,
} from '../../../extensions/observability/pi-time-journal/export/meta.js';
import { renderHtmlReport } from '../../../extensions/observability/pi-time-journal/export/html.js';
import {
	pruneExports,
	exportDirName,
	writeExportSnapshot,
} from '../../../extensions/observability/pi-time-journal/export/write.js';
import { runExport } from '../../../extensions/observability/pi-time-journal/export/runner.js';

const HOME = '/Users/me';
const group = {
	noisePatterns: ['/tmp/'],
	repoRootOf: createRepoRootResolver((cwd) => (cwd.startsWith('/repo') ? '/repo' : null)),
};
const scannedAt = new Date(2026, 10, 15, 18, 0, 0).getTime();
/** 只回填过 30 天时的累计覆盖首日（锚点前 29 天 → 覆盖 30 天）。 */
const coverageFrom30 = shiftDayStart(localDayStart(scannedAt), -29);

function fixture(): RawRecord[] {
	const out: RawRecord[] = [];
	const days = [0, 1, 3, 9, 40];
	days.forEach((back, i) => {
		const dayStart = localDayStart(scannedAt) - back * 86_400_000;
		const t0 = minuteStart(dayStart + 10 * 3_600_000);
		const cwd = i % 2 === 0 ? '/repo/wt/a' : '/repo/wt/b';
		out.push({ t: 'b', m: t0, cwd, w: 'w', keys: 12, scroll: 0, output: 0 });
		out.push({ t: 'tool', ts: t0 + 60_000, name: 'bash', ms: 120_000, err: i === 1, cwd });
		out.push({
			t: 'gen',
			ts: t0 + 180_000,
			ms: 30_000,
			model: 'p/m',
			stop: 'stop',
			cwd,
			tokens: 100,
			cost: 0.0123456,
		});
		out.push({ t: 'turn', ts: t0 + 200_000, idx: 0, cwd });
		out.push({ t: 'skill', ts: t0 + 210_000, name: 'e2e-test', cwd });
		out.push({ t: 'label', ts: t0 + 220_000, sid: 's', name: `会话 ${i}`, cwd });
	});
	// 噪声与未归组
	out.push({
		t: 'tool',
		ts: minuteStart(scannedAt) - 30 * 60_000,
		name: 'ls',
		ms: 1000,
		err: false,
		cwd: '/tmp/junk',
	});
	out.push({
		t: 'tool',
		ts: minuteStart(scannedAt) - 20 * 60_000,
		name: 'ls',
		ms: 1000,
		err: false,
		cwd: '/nowhere',
	});
	return out;
}

function snapshotFixture() {
	return sortSnapshot(
		buildSnapshot({ records: fixture(), group, config: DEFAULT_CONFIG, home: HOME, scannedAt }),
	);
}

describe('snapshot', () => {
	const snap = snapshotFixture();

	it('daily 恒 7+30+90=127 行，日期升序，跨窗口同值', () => {
		expect(snap.daily).toHaveLength(127);
		for (const w of [7, 30, 90]) {
			const rows = snap.daily.filter((r) => r.window === w);
			expect(rows).toHaveLength(w);
		}
		const byDate = new Map<string, number[]>();
		for (const r of snap.daily) {
			const list = byDate.get(r.date) ?? [];
			list.push(r.active_minutes);
			byDate.set(r.date, list);
		}
		for (const [, values] of byDate) {
			expect(new Set(values).size).toBe(1);
		}
	});

	it('覆盖全部视图，project key `~` 化，含噪声/未归组桶', () => {
		const views = new Set(snap.breakdown.map((r) => r.view));
		for (const v of [
			'project',
			'worktree',
			'mode',
			'tool',
			'skill',
			'model',
			'dow',
			'tod',
			'episode',
			'label',
		]) {
			expect(views.has(v as never)).toBe(true);
		}
		const projects = new Set(
			snap.breakdown.filter((r) => r.view === 'project').map((r) => r.key),
		);
		expect(projects.has('/repo')).toBe(true); // 不在 home 下 → 保持绝对路径
		expect(projects.has('__noise__')).toBe(true);
		expect(projects.has('__ungrouped__')).toBe(true);
	});

	it('home 下的项目路径被 `~` 化（分享 HTML 不泄漏用户名）', () => {
		const homeSnap = sortSnapshot(
			buildSnapshot({
				records: [
					{
						t: 'tool',
						ts: minuteStart(scannedAt),
						name: 'bash',
						ms: 60_000,
						err: false,
						cwd: '/Users/me/proj/a',
					},
				],
				group: {
					noisePatterns: [],
					repoRootOf: createRepoRootResolver(() => '/Users/me/proj'),
				},
				config: DEFAULT_CONFIG,
				home: HOME,
				scannedAt,
			}),
		);
		const keys = homeSnap.breakdown.filter((r) => r.view === 'project').map((r) => r.key);
		expect(keys).toContain('~/proj');
		expect(keys.some((k) => k.startsWith('/Users/me'))).toBe(false);
	});

	it('episode key 可逆：4 段、日期合法、同日 seq 递增', () => {
		const rows = snap.breakdown.filter((r) => r.view === 'episode' && r.metric === 'start_ms');
		expect(rows.length).toBeGreaterThan(0);
		const seqs = new Map<string, number[]>();
		for (const r of rows) {
			const parts = r.key.split('#');
			expect(parts).toHaveLength(4);
			expect(parts[0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
			expect(Number(parts[1])).toBeGreaterThanOrEqual(0);
			const list = seqs.get(`${r.window}:${parts[0]}`) ?? [];
			list.push(Number(parts[1]));
			seqs.set(`${r.window}:${parts[0]}`, list);
		}
		for (const [, list] of seqs) {
			expect([...list].sort((a, b) => a - b)).toEqual([...Array(list.length).keys()]);
		}
	});

	it('cost 为 6 位小数，其余为整数', () => {
		for (const row of snap.breakdown) {
			if (row.metric === 'cost') {
				expect(Number(row.value.toFixed(6))).toBe(row.value);
			} else {
				expect(Number.isInteger(row.value)).toBe(true);
			}
		}
	});
});

describe('csv', () => {
	it('表头与数值格式固定；同一快照两次导出逐字节相同', () => {
		const a = snapshotToCsv(snapshotFixture());
		const b = snapshotToCsv(snapshotFixture());
		expect(a.daily).toBe(b.daily);
		expect(a.breakdown).toBe(b.breakdown);
		expect(a.daily.split('\n')[0]).toBe(
			'window,date,active_minutes,human_minutes,agent_minutes,idle_suspect_minutes,episodes,human_episodes,agent_runs,agent_turns,projects,noise_minutes,ungrouped_minutes',
		);
		expect(a.breakdown.split('\n')[0]).toBe('window,view,key,metric,value');
		expect(a.daily.trim().split('\n')).toHaveLength(128);
	});

	it('cost 固定 6 位小数；RFC4180 引号转义', () => {
		const csv = breakdownToCsv([
			{ window: 7, view: 'model', key: 'p/m', metric: 'cost', value: 0.5 },
			{ window: 7, view: 'label', key: 'a,"b"', metric: 'episodes', value: 2 },
		]);
		expect(csv).toContain('7,model,p/m,cost,0.500000');
		expect(csv).toContain('"a,""b"""');
		expect(csvField('plain')).toBe('plain');
	});

	it('daily 序列只含整数', () => {
		const csv = dailyToCsv(snapshotFixture().daily);
		for (const line of csv.trim().split('\n').slice(1)) {
			const cells = line.split(',');
			expect(cells[1]).toMatch(/^\d{4}-\d{2}-\d{2}$/); // date 列是日期，不是数字
			for (const cell of cells.slice(2)) expect(cell).toMatch(/^-?\d+$/);
		}
	});
});

describe('meta 与 html', () => {
	const snap = snapshotFixture();
	const meta = buildRunMeta({
		snapshot: snap,
		scannedAt,
		exportedAt: scannedAt + 5 * 60_000,
		plugin: { name: 'pi-time-journal', version: '0.1.0' },
		piVersion: '1.5.2',
		source: {
			sessionsRoot: '/s',
			filesScanned: 3,
			sessionsParsed: 3,
			rawFiles: 2,
			rawRecords: 40,
		},
		windows: WINDOWS,
		coverage: { horizonDays: 248, coverageFromMs: coverageFrom30 },
		gaps: DEFAULT_CONFIG.gaps,
		scope: { kind: 'global', root: '/data' },
		labelNormalized: snap.labelNormalized,
		skillDetection: 'marker-only',
		episodeKeyEscaped: snap.episodeKeyEscaped,
	});

	it('scannedAt 与 exportedAt 分离；指纹 = sha256(snapshot)', () => {
		expect(meta.scannedAt).not.toBe(meta.exportedAt);
		const expected = createHash('sha256').update(JSON.stringify(snap)).digest('hex');
		expect(meta.fingerprint).toBe(expected);
		expect(fingerprintSnapshot(snap)).toBe(expected);
	});

	it('html 自述带指纹、零脚本、无外部请求', () => {
		const html = renderHtmlReport({ snapshot: snap, styles: 'body{color:#000}', meta });
		expect(html).toContain(String(meta.fingerprint));
		expect(html).not.toContain('<script');
		expect(html).not.toMatch(/https?:\/\//);
		expect(html).toContain('data-window="7"');
		expect(html).toContain('data-view="project"');
	});

	it('CSV 与 HTML 逐值相等（含 cost 与已规范化的标签）', () => {
		const withLabel = sortSnapshot(
			buildSnapshot({
				records: [
					{
						t: 'tool',
						ts: minuteStart(scannedAt),
						name: 'bash',
						ms: 60_000,
						err: false,
						cwd: '/repo/a',
					},
					{
						t: 'label',
						ts: minuteStart(scannedAt) + 1000,
						sid: 's',
						name: '=SUM(A1)',
						cwd: '/repo/a',
					},
				],
				group,
				config: DEFAULT_CONFIG,
				home: HOME,
				scannedAt,
			}),
		);
		const csv = snapshotToCsv(withLabel).breakdown;
		const html = renderHtmlReport({ snapshot: withLabel, styles: '', meta });

		// cost 按模型在**窗口内**累加：fixture 7 天窗口含 3 条 → 3 × 0.0123456 = 0.037037
		const costCsv = snapshotToCsv(snap).breakdown;
		const costHtml = renderHtmlReport({ snapshot: snap, styles: '', meta });
		expect(costCsv.split('\n').some((l) => l.endsWith(',cost,0.037037'))).toBe(true);
		expect(costHtml).toContain('0.037037');

		// 标签以 `=` 开头 → 入快照前被规范化，CSV 与 HTML 拿到同一个值
		const labelLine = csv.split('\n').find((l) => l.includes(',label,'));
		expect(labelLine).toBeTruthy();
		expect(labelLine).toContain('SUM(A1)');
		expect(labelLine).not.toContain('=SUM');
		expect(html).toContain('SUM(A1)');
		expect(html).not.toContain('=SUM(A1)');
		expect(withLabel.labelNormalized).toEqual({ applied: true, count: 1 });
	});

	it('标签含 $& 等替换模式时不破坏 HTML 行（key 单元格不经过替换串重组）', () => {
		for (const name of ['a$&b', 'x$`y', "c$'d", 'e$1f']) {
			const snapWith = sortSnapshot(
				buildSnapshot({
					records: [
						// 有按键分钟才会形成 episode；label 挂在 episode 上才进 label 视图
						{
							t: 'b',
							m: minuteStart(scannedAt),
							cwd: '/repo/a',
							w: 'w',
							keys: 3,
							scroll: 0,
							output: 0,
						},
						{
							t: 'label',
							ts: minuteStart(scannedAt) + 1000,
							sid: 's',
							name,
							cwd: '/repo/a',
						},
					],
					group,
					config: DEFAULT_CONFIG,
					home: HOME,
					scannedAt,
				}),
			);
			const html = renderHtmlReport({ snapshot: snapWith, styles: '', meta });
			// 每个 label 行的 key 单元格只能有一个 <code>…</code>：出现嵌套说明替换串被当成模式解析了
			const rows = html.match(/<tr [^>]*data-view="label"[^>]*>.*?<\/tr>/g) ?? [];
			expect(rows.length).toBeGreaterThan(0);
			for (const row of rows) {
				expect((row.match(/<code>/g) ?? []).length).toBe(1);
				expect((row.match(/<\/code>/g) ?? []).length).toBe(1);
			}
		}
	});

	it('run-meta.source 自述覆盖缺口，HTML 只在有缺口时显示', () => {
		const gapMeta = buildRunMeta({
			snapshot: snap,
			scannedAt,
			exportedAt: scannedAt + 5 * 60_000,
			plugin: { name: 'pi-time-journal', version: '0.1.0' },
			source: {
				sessionsRoot: '/s',
				filesScanned: 3,
				sessionsParsed: 3,
				rawFiles: 2,
				rawRecords: 40,
			},
			windows: WINDOWS,
			// 只回填 30 天而上限 248 天 → 缺口 218 天（ADR-0122 D6 的可复现失败信号）
			coverage: { horizonDays: 248, coverageFromMs: coverageFrom30 },
			gaps: DEFAULT_CONFIG.gaps,
			scope: { kind: 'global', root: '/data' },
			labelNormalized: snap.labelNormalized,
			skillDetection: 'marker-only',
			episodeKeyEscaped: snap.episodeKeyEscaped,
		});
		const source = gapMeta.source as {
			coverageFrom: string | null;
			coverageDays: number;
			coverageShortfallDays: number;
		};
		expect(source.coverageDays).toBe(30);
		expect(source.coverageShortfallDays).toBe(218);
		expect(source.coverageFrom).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect(renderHtmlReport({ snapshot: snap, styles: '', meta: gapMeta })).toContain(
			'历史覆盖缺口',
		);

		// 覆盖满 horizon → 缺口 0，报告里不出现该行（不制造假警报）
		const fullMeta = buildRunMeta({
			snapshot: snap,
			scannedAt,
			exportedAt: scannedAt + 5 * 60_000,
			plugin: { name: 'pi-time-journal', version: '0.1.0' },
			source: {
				sessionsRoot: '/s',
				filesScanned: 3,
				sessionsParsed: 3,
				rawFiles: 2,
				rawRecords: 40,
			},
			windows: WINDOWS,
			coverage: {
				horizonDays: 248,
				coverageFromMs: shiftDayStart(localDayStart(scannedAt), -247),
			},
			gaps: DEFAULT_CONFIG.gaps,
			scope: { kind: 'global', root: '/data' },
			labelNormalized: snap.labelNormalized,
			skillDetection: 'marker-only',
			episodeKeyEscaped: snap.episodeKeyEscaped,
		});
		expect((fullMeta.source as { coverageShortfallDays: number }).coverageShortfallDays).toBe(
			0,
		);
		expect(renderHtmlReport({ snapshot: snap, styles: '', meta: fullMeta })).not.toContain(
			'历史覆盖缺口',
		);
	});

	it('回填停在昨天时缺口要跟着走一天，不能把今天算进已覆盖', () => {
		// 会话跨日常开：回填不再重跑，累计覆盖首日停在「昨天 − 29 天」
		const stale = buildRunMeta({
			snapshot: snap,
			scannedAt,
			exportedAt: scannedAt + 5 * 60_000,
			plugin: { name: 'pi-time-journal', version: '0.1.0' },
			source: {
				sessionsRoot: '/s',
				filesScanned: 3,
				sessionsParsed: 3,
				rawFiles: 2,
				rawRecords: 40,
			},
			windows: WINDOWS,
			coverage: {
				horizonDays: 248,
				coverageFromMs: shiftDayStart(localDayStart(scannedAt), -30),
			},
			gaps: DEFAULT_CONFIG.gaps,
			scope: { kind: 'global', root: '/data' },
			labelNormalized: snap.labelNormalized,
			skillDetection: 'marker-only',
			episodeKeyEscaped: snap.episodeKeyEscaped,
		});
		const source = stale.source as {
			coverageFrom: string | null;
			coverageDays: number;
			coverageShortfallDays: number;
		};
		// 覆盖首日 = 锚点前 30 天 → 31 天，缺口 248 − 31 = 217（旧算法会报 218 并把今天算成已覆盖）
		expect(source.coverageFrom).toBe(localDayKey(shiftDayStart(localDayStart(scannedAt), -30)));
		expect(source.coverageDays).toBe(31);
		expect(source.coverageShortfallDays).toBe(217);
	});

	it('从未回填过 → coverageFrom 为 null，缺口 = 整个 horizon', () => {
		const meta = buildRunMeta({
			snapshot: snap,
			scannedAt,
			exportedAt: scannedAt + 5 * 60_000,
			plugin: { name: 'pi-time-journal', version: '0.1.0' },
			source: {
				sessionsRoot: '/s',
				filesScanned: 3,
				sessionsParsed: 0,
				rawFiles: 2,
				rawRecords: 40,
			},
			windows: WINDOWS,
			coverage: { horizonDays: 248, coverageFromMs: null },
			gaps: DEFAULT_CONFIG.gaps,
			scope: { kind: 'global', root: '/data' },
			labelNormalized: snap.labelNormalized,
			skillDetection: 'marker-only',
			episodeKeyEscaped: snap.episodeKeyEscaped,
		});
		const source = meta.source as {
			coverageFrom: string | null;
			coverageDays: number;
			coverageShortfallDays: number;
		};
		expect(source.coverageFrom).toBeNull();
		expect(source.coverageDays).toBe(0);
		expect(source.coverageShortfallDays).toBe(248);
	});
});

describe('write 与保留', () => {
	let root: string;
	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'pitj-exp-'));
	});
	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('目录名是 UTC 秒级时间戳；四件套原子写入；只裁剪符合命名的目录', async () => {
		const at = Date.UTC(2026, 10, 15, 5, 14, 15);
		expect(exportDirName(at)).toBe('2026-11-15T05-14-15Z');

		const dir = await writeExportSnapshot(
			root,
			[
				{ name: 'daily.csv', content: 'a\n' },
				{ name: 'breakdown.csv', content: 'b\n' },
				{ name: 'run-meta.json', content: '{}\n' },
				{ name: 'index.html', content: '<html></html>' },
			],
			{ at },
		);
		expect(fs.readdirSync(dir).sort()).toEqual([
			'breakdown.csv',
			'daily.csv',
			'index.html',
			'run-meta.json',
		]);

		fs.mkdirSync(path.join(root, 'not-an-export'));
		for (let i = 0; i < 5; i++) {
			fs.mkdirSync(path.join(root, `2026-11-1${i}T00-00-00Z`));
		}
		const removed = await pruneExports(root, 3);
		expect(removed.length).toBeGreaterThan(0);
		expect(fs.existsSync(path.join(root, 'not-an-export'))).toBe(true);
	});

	it('prune 只识别命名目录；目录不存在时安全返回', async () => {
		expect(await pruneExports(path.join(root, 'missing'), 20)).toEqual([]);
	});
});

describe('runExport', () => {
	let root: string;
	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'pitj-run-'));
	});
	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('落到注入的 exportsRoot，四件套齐全，meta 带 scope 与指纹', async () => {
		const result = await runExport({
			records: fixture(),
			group,
			config: DEFAULT_CONFIG,
			home: HOME,
			scannedAt,
			exportedAt: scannedAt + 1000,
			plugin: { name: 'pi-time-journal', version: '0.1.0' },
			source: {
				sessionsRoot: '/s',
				filesScanned: 1,
				sessionsParsed: 1,
				rawFiles: 1,
				rawRecords: 30,
			},
			coverage: { horizonDays: 248, coverageFromMs: coverageFrom30 },
			scope: { kind: 'global', root },
			exportsRoot: root,
		});

		expect(fs.existsSync(result.dir)).toBe(true);
		expect(result.files.sort()).toEqual([
			'breakdown.csv',
			'daily.csv',
			'index.html',
			'run-meta.json',
		]);
		const meta = JSON.parse(fs.readFileSync(path.join(result.dir, 'run-meta.json'), 'utf8'));
		expect(meta.scope).toEqual({ kind: 'global', root });
		expect(meta.fingerprint).toBe(result.fingerprint);
		expect(fs.readFileSync(path.join(result.dir, 'index.html'), 'utf8')).toContain(
			result.fingerprint,
		);
		expect(result.bytes).toBeGreaterThan(0);
	});
});

describe('导出窗口覆盖（回归）', () => {
	it('30/90 天窗口包含历史分片里的数据，不只是今天', async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pitj-win-'));
		const rawDir = path.join(home, 'raw');
		fs.mkdirSync(rawDir, { recursive: true });
		const today = localDayKey(scannedAt);
		const old = localDayKey(localDayStart(scannedAt) - 10 * 86_400_000);
		fs.writeFileSync(
			path.join(rawDir, `${today}.events-pi-test.jsonl`),
			JSON.stringify({
				t: 'tool',
				ts: minuteStart(scannedAt),
				name: 'bash',
				ms: 1000,
				err: false,
				cwd: '/repo/a',
			}) + '\n',
		);
		fs.writeFileSync(
			path.join(rawDir, `${old}.events-pi-test.jsonl`),
			JSON.stringify({
				t: 'tool',
				ts: minuteStart(localDayStart(scannedAt) - 10 * 86_400_000),
				name: 'bash',
				ms: 1000,
				err: false,
				cwd: '/repo/a',
			}) + '\n',
		);

		const { readRaw } =
			await import('../../../extensions/observability/pi-time-journal/raw/read.js');
		const wide = readRaw(home);
		const snap = sortSnapshot(
			buildSnapshot({
				records: wide.records,
				group,
				config: DEFAULT_CONFIG,
				home: HOME,
				scannedAt,
			}),
		);
		const day7 = snap.daily
			.filter((r) => r.window === 7)
			.reduce((s, r) => s + r.active_minutes, 0);
		const day30 = snap.daily
			.filter((r) => r.window === 30)
			.reduce((s, r) => s + r.active_minutes, 0);
		expect(day7).toBe(1);
		expect(day30).toBe(2); // 10 天前那条必须出现在 30 天窗口里

		fs.rmSync(home, { recursive: true, force: true });
	});
});
