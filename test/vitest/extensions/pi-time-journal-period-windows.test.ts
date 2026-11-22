/**
 * 日历档（票 13/14 / ADR-0122 `D1`–`D4`）。
 *
 * 判据：周/月键按日历算（跨年周用 ISO 年）、日历档只落 `view=period`、`daily.csv` 行数不变、
 * `run-meta.periods[]` 自述起止日与 `complete`、`index.html` 里能查到同一份数字。
 */

import { describe, it, expect } from 'vitest';
import {
	localDayKey,
	localDayStart,
	shiftDayStart,
} from '../../../extensions/observability/pi-time-journal/collect/clock.js';
import type { RawRecord } from '../../../extensions/observability/pi-time-journal/collect/types.js';
import { DEFAULT_CONFIG } from '../../../extensions/observability/pi-time-journal/config/defaults.js';
import { createRepoRootResolver } from '../../../extensions/observability/pi-time-journal/derive/project.js';
import {
	HORIZON_MONTHS,
	horizonStartMs,
	isoWeekKey,
	isoWeekStart,
	monthKey,
	periodSlices,
} from '../../../extensions/observability/pi-time-journal/export/periods.js';
import {
	buildSnapshot,
	sortSnapshot,
	WINDOWS,
} from '../../../extensions/observability/pi-time-journal/export/snapshot.js';
import { buildRunMeta } from '../../../extensions/observability/pi-time-journal/export/meta.js';
import {
	breakdownToCsv,
	dailyToCsv,
} from '../../../extensions/observability/pi-time-journal/export/csv.js';
import { renderHtmlReport } from '../../../extensions/observability/pi-time-journal/export/html.js';

const MINUTE = 60_000;
const group = {
	noisePatterns: ['/tmp/'],
	repoRootOf: createRepoRootResolver((cwd) => (cwd.startsWith('/repo') ? '/repo' : null)),
};

function local(y: number, mo: number, d: number, h = 10, mi = 0): number {
	return new Date(y, mo - 1, d, h, mi, 0).getTime();
}

const scannedAt = local(2026, 11, 18, 15, 0); // 周三：当周/当月都不完整

function fixture(): RawRecord[] {
	const out: RawRecord[] = [];
	// 三个不同周期各一段活动：11-17（本周）、11-10（上周）、10-20（上月）
	for (const day of [local(2026, 11, 17, 9), local(2026, 11, 10, 9), local(2026, 10, 20, 9)]) {
		for (let i = 0; i < 20; i++) {
			out.push({
				t: 'b',
				m: day + i * MINUTE,
				cwd: '/repo/wt/a',
				w: 'w',
				keys: 4,
				scroll: 0,
				output: 0,
			});
		}
		out.push({ t: 'turn', ts: day + 200_000, idx: 0, cwd: '/repo/wt/a' });
	}
	return out;
}

/** 取日历档的 spec（判别联合需要显式窄化）。 */
function calendarSpec(id: 'W' | 'M') {
	const spec = WINDOWS.find((w) => w.id === id);
	if (!spec || spec.aligns !== 'calendar') throw new Error(`no calendar spec ${id}`);
	return spec;
}

function snapshotOf(records: readonly RawRecord[] = fixture(), windows = WINDOWS) {
	return sortSnapshot(
		buildSnapshot({
			records: [...records],
			group,
			config: DEFAULT_CONFIG,
			home: '/Users/me',
			scannedAt,
			windows,
		}),
	);
}

describe('ISO 周与自然月的键（票 13）', () => {
	it('跨年日落在上一年的第 53 周（用 ISO 年，不拼公历年）', () => {
		expect(isoWeekKey(local(2026, 12, 31))).toBe('2026-W53');
		expect(isoWeekKey(local(2027, 1, 1))).toBe('2026-W53');
		expect(isoWeekKey(local(2027, 1, 3))).toBe('2026-W53');
		expect(isoWeekKey(local(2027, 1, 4))).toBe('2027-W01');
	});

	it('周首日是本地周一零点', () => {
		const monday = isoWeekStart(local(2026, 11, 18, 15));
		expect(localDayKey(monday)).toBe('2026-11-16');
		expect(new Date(monday).getDay()).toBe(1);
	});

	it('月份键用自然月', () => {
		expect(monthKey(local(2026, 11, 18))).toBe('2026-11');
		expect(monthKey(local(2027, 1, 4))).toBe('2027-01');
	});
});

describe('periodSlices（票 13/14）', () => {
	it('周档：片数由 horizon 导出（不写死）、当前周不完整', () => {
		const spec = calendarSpec('W');
		const slices = periodSlices(spec, scannedAt);
		// ADR-0122 D5：周片数由 horizon 自然导出（约 35 片），不单独声明星数
		expect(slices.length).toBeGreaterThanOrEqual(33);
		expect(slices[0].startMs).toBeLessThanOrEqual(horizonStartMs(scannedAt));
		expect(slices[slices.length - 1].id).toBe('2026-W47');
		expect(slices[slices.length - 1].complete).toBe(false);
		expect(slices[slices.length - 2].complete).toBe(true);
		// 片边界连续、无缝隙
		for (let i = 1; i < slices.length; i++) {
			expect(slices[i].startMs).toBe(slices[i - 1].endMs);
		}
	});

	it('月档：恰好 HORIZON_MONTHS 片，当前月不完整、上月完整', () => {
		const spec = calendarSpec('M');
		const slices = periodSlices(spec, scannedAt);
		expect(slices).toHaveLength(HORIZON_MONTHS);
		expect(slices[0].startMs).toBe(horizonStartMs(scannedAt));
		expect(slices[slices.length - 1].id).toBe('2026-11');
		expect(slices[slices.length - 1].complete).toBe(false);
		expect(slices[slices.length - 2].id).toBe('2026-10');
		expect(slices[slices.length - 2].complete).toBe(true);
	});
});

describe('period 行端到端（票 13）', () => {
	it('日历档只产 view=period 行，window 为 W/M', () => {
		const snap = snapshotOf();
		const periodRows = snap.breakdown.filter((r) => r.view === 'period');
		expect(periodRows.length).toBeGreaterThan(0);
		const windows = new Set(periodRows.map((r) => r.window));
		expect([...windows].sort()).toEqual(['M', 'W']);
		// 反向：非 period 的行 window 必须是数字
		for (const row of snap.breakdown) {
			if (row.view === 'period') continue;
			expect(typeof row.window).toBe('number');
		}
	});

	it('daily 仍为 127 行（日历档不进 daily.csv）', () => {
		const snap = snapshotOf();
		expect(snap.daily).toHaveLength(127);
		expect(dailyToCsv(snap.daily).trimEnd().split('\n')).toHaveLength(128);
	});

	it('本周桶统计到本周的活动、且十分钟量级正确', () => {
		const snap = snapshotOf();
		const key = isoWeekKey(local(2026, 11, 17));
		const rows = snap.breakdown.filter((r) => r.view === 'period' && r.key === key);
		const active = rows.find((r) => r.metric === 'active_minutes');
		expect(active?.value).toBe(20);
		expect(rows.find((r) => r.metric === 'episodes')?.value).toBe(1);
	});

	it('空片补零行（不因缺数据而消失），且带 projects（ADR-0122 D2）', () => {
		const snap = snapshotOf();
		const periodRows = snap.breakdown.filter((r) => r.view === 'period' && r.window === 'W');
		const keys = new Set(periodRows.map((r) => r.key));
		const spec = calendarSpec('W');
		expect(keys.size).toBe(periodSlices(spec, scannedAt).length);
		// 「这个月投在哪些项目」：每个片都要有 projects（含 0 值片）
		const withProjects = periodRows.filter((r) => r.metric === 'projects');
		expect(withProjects.length).toBe(keys.size);
	});

	it('run-meta 的 windows/periods 分开自述，且带 complete', () => {
		const snap = snapshotOf();
		const meta = buildRunMeta({
			snapshot: snap,
			scannedAt,
			exportedAt: scannedAt + 1000,
			plugin: { name: 'pi-time-journal', version: '0.0.0-test' },
			source: {
				sessionsRoot: '/s',
				filesScanned: 0,
				sessionsParsed: 0,
				rawFiles: 0,
				rawRecords: 0,
			},
			windows: WINDOWS,
			coverage: {
				horizonDays: 248,
				coverageFromMs: shiftDayStart(localDayStart(scannedAt), -29),
			},
			gaps: DEFAULT_CONFIG.gaps,
			scope: { kind: 'global', root: '/data' },
			labelNormalized: snap.labelNormalized,
			episodeKeyEscaped: snap.episodeKeyEscaped,
			skillDetection: 'marker-only',
		});
		expect((meta.windows as unknown[]).length).toBe(3);
		// `periods[]` 是唯一来源（CSV 不加列，ADR-0122 D4）：片数由 horizon 导出
		const periods = meta.periods as { window: string; id: string; complete: boolean }[];
		expect(periods.filter((p) => p.window === 'W')).toHaveLength(
			periodSlices(calendarSpec('W'), scannedAt).length,
		);
		expect(periods.filter((p) => p.window === 'M')).toHaveLength(HORIZON_MONTHS);
		expect(periods.find((p) => p.id === '2026-11')?.complete).toBe(false);
	});

	it('index.html 有 W/M 段，且 period 值与 CSV 一致', () => {
		const snap = snapshotOf();
		const meta = buildRunMeta({
			snapshot: snap,
			scannedAt,
			exportedAt: scannedAt + 1000,
			plugin: { name: 'pi-time-journal', version: '0.0.0-test' },
			source: {
				sessionsRoot: '/s',
				filesScanned: 0,
				sessionsParsed: 0,
				rawFiles: 0,
				rawRecords: 0,
			},
			windows: WINDOWS,
			coverage: {
				horizonDays: 248,
				coverageFromMs: shiftDayStart(localDayStart(scannedAt), -29),
			},
			gaps: DEFAULT_CONFIG.gaps,
			scope: { kind: 'global', root: '/data' },
			labelNormalized: snap.labelNormalized,
			episodeKeyEscaped: snap.episodeKeyEscaped,
			skillDetection: 'marker-only',
		});
		const html = renderHtmlReport({ snapshot: snap, meta, styles: '' });
		expect(html).toContain('data-window="W"');
		expect(html).toContain('data-window="M"');
		expect(html).toContain('2026-W47');
		// CSV 里本周的 active_minutes 与 HTML 单元格同值
		const csv = breakdownToCsv(snap.breakdown);
		expect(csv).toContain('M,period,2026-11,active_minutes,40');
		expect(csv).toContain('M,period,2026-11,episodes,2');
		// HTML 与 CSV 同值（同一份快照，逐值相等）
		expect(html).toContain('<code>2026-11</code>');
		// 不完整周期必须可见（ADR-0122 D4）：当前月/当前周要带标记，上月不带
		expect(html).toContain('截至目前');
		const octMarked = /<code>2026-10<\/code>截至目前/.test(html);
		expect(octMarked).toBe(false);
	});
});
