/**
 * 回归钉（票 11/15 的测试保护）。
 *
 * 票 11 的「行为零变化」当时靠一次探针证明（`tmp/tj-fingerprint.ts`），探针不进 CI。
 * 这里把它变成**留得住的钉子**：同 fixture 的指纹与两张 CSV 的 sha 一旦变化，
 * 就等于「有人改了序列化/排序/归片口径却没声明」——必须先想清楚再更新这里的基线。
 *
 * 基线是**票 12–14 落地之后**的值（含 `view=period` 与按段起点归片的口径）。
 */

import { describe, it, expect } from 'vitest';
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
import { snapshotToCsv } from '../../../extensions/observability/pi-time-journal/export/csv.js';
import { fingerprintSnapshot } from '../../../extensions/observability/pi-time-journal/export/meta.js';
import {
	HORIZON_MONTHS,
	horizonStartMs,
	periodSlices,
} from '../../../extensions/observability/pi-time-journal/export/periods.js';
import {
	exportHorizonDays,
	exportHorizonStartMs,
	planBackfill,
	rangeDayKeys,
} from '../../../extensions/observability/pi-time-journal/index.js';

const HOME = '/Users/me';
const group = {
	noisePatterns: ['/tmp/'],
	repoRootOf: createRepoRootResolver((cwd) => (cwd.startsWith('/repo') ? '/repo' : null)),
};
// 显式 UTC：本地时区构造会让指纹基线随机器时区漂（CI 是 UTC，本地是 UTC+8）
const scannedAt = new Date(Date.UTC(2026, 10, 15, 18, 0, 0)).getTime();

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

function snapshot() {
	return sortSnapshot(
		buildSnapshot({ records: fixture(), group, config: DEFAULT_CONFIG, home: HOME, scannedAt }),
	);
}

function sha(text: string): string {
	return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

describe('序列化回归钉（票 11 / 票 12–18 之后的口径）', () => {
	it('指纹与两张 CSV 的字节稳定', () => {
		const snap = snapshot();
		const csv = snapshotToCsv(snap);
		// ↓ 若这三个值变了：先确认是「有意的口径/格式变更」，再更新基线并在票里记一笔
		// （基线含 view=period 的 projects metric 与按 horizon 导出的周期片数）
		expect(fingerprintSnapshot(snap)).toBe(
			'a0fff03cfcb5dd966462b3fc3fe1b95d24b53cc9092f79a6b77d58facdd591d2',
		);
		expect(sha(csv.daily)).toBe('9598bd89822df5b0');
		expect(sha(csv.breakdown)).toBe('611e257bd92dd03e');
	});

	it('daily.csv 仍是 13 列、127 行（不因日历档扩张）', () => {
		const snap = snapshot();
		const lines = snapshotToCsv(snap).daily.trimEnd().split('\n');
		expect(lines).toHaveLength(128); // 表头 + 127
		expect(lines[0]).toBe(
			'window,date,active_minutes,human_minutes,agent_minutes,idle_suspect_minutes,' +
				'episodes,human_episodes,agent_runs,agent_turns,projects,noise_minutes,ungrouped_minutes',
		);
	});

	it('breakdown.csv 仍是 5 列（不把「是否完整」做成列）', () => {
		const snap = snapshot();
		const header = snapshotToCsv(snap).breakdown.split('\n')[0];
		expect(header).toBe('window,view,key,metric,value');
	});
});

describe('导出 horizon 由日历档推出（票 15 / ADR-0122 D5/D6）', () => {
	const anchor = new Date(2026, 10, 18, 15).getTime();

	it('导出读盘范围覆盖整个日历档 horizon（含首片补到的那一周），不是写死的 90', () => {
		const days = exportHorizonDays(anchor);
		// 日历档 horizon 首日 = 8 个自然月首日往前补到那一周的周一（否则首片缺几天）
		expect(localDayKey(horizonStartMs(anchor))).toBe('2026-04-01');
		expect(localDayKey(exportHorizonStartMs(anchor))).toBe('2026-03-30');
		expect(days).toBeGreaterThan(90);
		// 读盘日键自 horizon 首日起、到今天为止，一天不差
		const keys = rangeDayKeys(anchor, days);
		expect(keys).toHaveLength(days);
		expect(keys[0]).toBe('2026-11-18');
		expect(keys[days - 1]).toBe('2026-03-30');
	});

	it('周片由 horizon 自然导出（不写死片数），且首片被读盘范围完整覆盖', () => {
		const calendar = WINDOWS.filter((spec) => spec.aligns === 'calendar');
		expect(calendar.map((spec) => spec.id)).toEqual(['W', 'M']);
		const [w, m] = calendar;
		const weeks = periodSlices(w, anchor);
		// 片数由 horizon 导出（8 个月 ≈ 31–36 片，随「今天是几号」浮动）——不钉具体值
		expect(weeks.length).toBeGreaterThanOrEqual(30);
		// ADR-0122 D5：首片起点必须被覆盖，否则该片缺几天却仍标 complete=true
		expect(weeks[0].startMs).toBe(exportHorizonStartMs(anchor));
		expect(exportHorizonStartMs(anchor)).toBeLessThanOrEqual(horizonStartMs(anchor));
		expect(periodSlices(m, anchor)).toHaveLength(HORIZON_MONTHS);
	});
});

describe('回填计划：首次全量、之后按增量日（ADR-0122 D6）', () => {
	const now = new Date(2026, 10, 18, 15).getTime();
	const today = localDayStart(now);
	const horizon = exportHorizonStartMs(now);

	it('没有 checkpoint → 覆盖整个 horizon（一次性补历史）', () => {
		const plan = planBackfill(now, {});
		expect(plan.fromMs).toBe(horizon);
		expect(plan.days).toBe(exportHorizonDays(now));
		expect(plan.coverageFromMs).toBe(horizon);
	});

	it('昨天已回填过 → 只补今天一天（不再重扫整个 horizon）', () => {
		const plan = planBackfill(now, {
			lastBackfillDay: localDayKey(shiftDayStart(today, -1)),
			coverageFrom: localDayKey(horizon),
			days: exportHorizonDays(now),
		});
		expect(plan.fromMs).toBe(today);
		expect(plan.days).toBe(1);
		// 累计覆盖首日不因增量回填而后退
		expect(plan.coverageFromMs).toBe(horizon);
	});

	it('隔了 3 天才开 pi → 补这 3 天的缺口', () => {
		const plan = planBackfill(now, {
			lastBackfillDay: localDayKey(shiftDayStart(today, -3)),
			coverageFrom: localDayKey(horizon),
		});
		expect(plan.fromMs).toBe(shiftDayStart(today, -2));
		expect(plan.days).toBe(3);
	});

	it('旧 checkpoint（只有 days=30、没有覆盖首日）→ 退回全量补全', () => {
		const plan = planBackfill(now, {
			lastBackfillDay: localDayKey(shiftDayStart(today, -1)),
			days: 30,
		});
		expect(plan.fromMs).toBe(horizon);
		expect(plan.days).toBe(exportHorizonDays(now));
	});
});
