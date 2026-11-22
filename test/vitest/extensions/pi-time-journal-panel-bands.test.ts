/**
 * 面板档位（票 16 / ADR-0122 `D5`/`D7`）。
 *
 * 判据：日历档的片首对齐到周一起 / 月初起、`anchor` 是范围的**最后一天**（`loadDayView`
 * 从它往前展开 `days` 天）、`←→` 按档单位步进、一次按键的读盘范围不超过一个片。
 */

import { describe, it, expect } from 'vitest';
import { localDayKey } from '../../../extensions/observability/pi-time-journal/collect/clock.js';
import {
	bandLabelOf,
	rangeDayKeys,
	resolveRange,
} from '../../../extensions/observability/pi-time-journal/index.js';

function local(y: number, mo: number, d: number, h = 15): number {
	return new Date(y, mo - 1, d, h, 0, 0).getTime();
}

/** `resolveRange` 的结果 → 实际会被读到的首末两日（与 `loadDayView` 同一展开器）。 */
function covered(r: { days: number; anchor: number }): { first: string; last: string } {
	const keys = rangeDayKeys(r.anchor, r.days);
	return { first: keys[keys.length - 1], last: keys[0] };
}

const wednesday = local(2026, 11, 18);

describe('面板档位解析（票 16）', () => {
	it('普通滚动档：按天数切，锚点随 offset 平移', () => {
		const r = resolveRange(wednesday, { align: 'day', days: 30, offsetDays: -1 });
		expect(r.days).toBe(30);
		// 滚动档的锚点是窗口**最新**一天；历史由 dayKeys 往前推
		expect(localDayKey(r.anchor)).toBe('2026-11-17');
	});

	it('周档：片首是本周一、今天是最后一天（不会读到周一之前）', () => {
		const r = resolveRange(wednesday, { align: 'week', days: 7, offsetDays: 0 });
		expect(localDayKey(r.anchor)).toBe('2026-11-18');
		expect(r.days).toBe(3);
		expect(covered(r)).toEqual({ first: '2026-11-16', last: '2026-11-18' });
	});

	it('周档：上一周取整段 7 天（← 步进 = 7 天）', () => {
		const r = resolveRange(wednesday, { align: 'week', days: 7, offsetDays: -1 });
		expect(localDayKey(r.anchor)).toBe('2026-11-15');
		expect(r.days).toBe(7);
		expect(covered(r)).toEqual({ first: '2026-11-09', last: '2026-11-15' });
	});

	it('月档：片首是月初、今天是最后一天', () => {
		const r = resolveRange(wednesday, { align: 'month', days: 30, offsetDays: 0 });
		expect(localDayKey(r.anchor)).toBe('2026-11-18');
		expect(r.days).toBe(18);
		expect(covered(r)).toEqual({ first: '2026-11-01', last: '2026-11-18' });
	});

	it('月档：上个月取整段 31 天，且读盘不超过一个片', () => {
		const r = resolveRange(wednesday, { align: 'month', days: 30, offsetDays: -1 });
		expect(localDayKey(r.anchor)).toBe('2026-10-31');
		expect(r.days).toBe(31);
		expect(r.days).toBeLessThanOrEqual(31);
		expect(covered(r)).toEqual({ first: '2026-10-01', last: '2026-10-31' });
	});

	it('跨夏令时的月份仍按日历天数算（不因 ±86400000 丢一天）', () => {
		// 2026-03 在多数北美时区含春季切换日（23 小时）
		const r = resolveRange(local(2026, 4, 10), { align: 'month', days: 30, offsetDays: -1 });
		expect(localDayKey(r.anchor)).toBe('2026-03-31');
		expect(r.days).toBe(31);
		expect(covered(r)).toEqual({ first: '2026-03-01', last: '2026-03-31' });
	});
});

describe('面板与导出同口径（票 16 / ADR-0122 D8）', () => {
	it('单日面板口径的分钟数与导出的 daily 行一致', async () => {
		const { aggregateMinutes, totalsOf } =
			await import('../../../extensions/observability/pi-time-journal/derive/aggregate.js');
		const { buildSnapshot, sortSnapshot } =
			await import('../../../extensions/observability/pi-time-journal/export/snapshot.js');
		const { DEFAULT_CONFIG } =
			await import('../../../extensions/observability/pi-time-journal/config/defaults.js');
		const { createRepoRootResolver } =
			await import('../../../extensions/observability/pi-time-journal/derive/project.js');

		const MINUTE = 60_000;
		const dayStart = new Date(2026, 10, 17, 0, 0, 0).getTime();
		const records = [
			{
				t: 'b' as const,
				m: dayStart + 9 * 60 * MINUTE,
				cwd: '/repo/a',
				w: 'w',
				keys: 5,
				scroll: 0,
				output: 0,
			},
			{
				t: 'b' as const,
				m: dayStart + 9 * 60 * MINUTE + MINUTE,
				cwd: '/repo/a',
				w: 'w',
				keys: 2,
				scroll: 0,
				output: 0,
			},
			{
				t: 'tool' as const,
				ts: dayStart + 10 * 60 * MINUTE,
				name: 'bash',
				ms: 5 * MINUTE,
				err: false,
				cwd: '/repo/a',
			},
		];
		const group = {
			noisePatterns: ['/tmp/'],
			repoRootOf: createRepoRootResolver((c: string) =>
				c.startsWith('/repo') ? '/repo' : null,
			),
		};

		const panelTotals = totalsOf(aggregateMinutes(records, DEFAULT_CONFIG));
		const snap = sortSnapshot(
			buildSnapshot({
				records,
				group,
				config: DEFAULT_CONFIG,
				home: '/Users/me',
				scannedAt: new Date(2026, 10, 17, 23, 0, 0).getTime(),
				windows: [{ id: '1', aligns: 'rolling', days: 1, label: '今天' }],
			}),
		);
		expect(snap.daily).toHaveLength(1);
		expect(panelTotals.activeMinutes).toBe(snap.daily[0].active_minutes);
		expect(panelTotals.humanMinutes).toBe(snap.daily[0].human_minutes);
		expect(panelTotals.agentMinutes).toBe(snap.daily[0].agent_minutes);
	});
});

describe('档位文案（票 16 / ADR-0122 D7）', () => {
	it('日档不给文案（标题已带日期）', () => {
		expect(bandLabelOf('day', 0)).toBeUndefined();
		expect(bandLabelOf('day', -3)).toBeUndefined();
	});

	it('日历档当期 / 往前 / 往后都有正确文案', () => {
		expect(bandLabelOf('week', 0)).toBe('本周');
		expect(bandLabelOf('week', -2)).toBe('2 周前');
		expect(bandLabelOf('month', 0)).toBe('本月');
		expect(bandLabelOf('month', -3)).toBe('3 月前');
		// `→` 也能步进：往后走不能拼成 `-1 周前`
		expect(bandLabelOf('week', 1)).toBe('1 周后');
		expect(bandLabelOf('month', 2)).toBe('2 月后');
	});
});
