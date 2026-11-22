/**
 * 日历档的周期片边界与「按段起点归片」的计数（ADR-0122 `D3`/`D5`，ADR-0123 `D1`/`D2`）。
 *
 * 三个纯函数族，面板与导出共用（ADR-0122 `D8`）：
 *   - `periodSlices`：把「ISO 周 / 自然月」的片算出来（唯一对齐实现，片数由 horizon 自然导出）；
 *   - `horizonStartMs`：导出/回填的 horizon 首日（8 个自然月，锚到月首）；
 *   - `attributeCounts`：把窗口级派生出的段/自主段按**起点**落到片里（不可加指标的唯一实现）。
 *
 * 术语：「片 / 周期片」是周期容器，「桶」只指分钟桶（`GLOSSARY.md`）；`run-meta.periods[]` 用片键。
 */

import { MINUTE_MS, localDayStart, shiftDayStart } from '../collect/clock.ts';
import type { ProjectTimeline } from '../derive/episodes.ts';

export type SliceUnit = 'week' | 'month';

export interface PeriodSlice {
	/** 片键：`2026-W47`（ISO 周，用 ISO 年）或 `2026-11`（自然月）。 */
	id: string;
	startMs: number;
	endMs: number;
	/** 该片是否已经走完（当前周/月为 false，见 ADR-0122 `D4`）。 */
	complete: boolean;
}

/** 导出与回填共用的 horizon 自然月数（ADR-0122 `D5`/`D6`）。 */
export const HORIZON_MONTHS = 8;

/** 本地时间所在 ISO 周的周一零点。 */
export function isoWeekStart(ts: number): number {
	const d = new Date(localDayStart(ts));
	// getDay(): 周日=0；ISO 周以周一为首日 → Mon=0 … Sun=6
	const offset = (d.getDay() + 6) % 7;
	d.setDate(d.getDate() - offset);
	return d.getTime();
}

/**
 * ISO 周编号。**年份取该周周四所在的公历年**——`2027-01-01` 属于 `2026-W53`，
 * 用「日期的年份 + 周号」会算出不存在的周（ADR-0122 背景第 6 条）。
 */
export function isoWeekKey(ts: number): string {
	const monday = new Date(isoWeekStart(ts));
	const thursday = new Date(monday.getTime());
	thursday.setDate(monday.getDate() + 3);
	const isoYear = thursday.getFullYear();
	const firstMonday = new Date(isoWeekStart(new Date(isoYear, 0, 4).getTime()));
	const msPerWeek = 7 * 24 * 60 * MINUTE_MS;
	// 两个周一都对齐到本地零点，夏令时那一周只有 167 小时 → 用 round 吸收
	const week = Math.round((monday.getTime() - firstMonday.getTime()) / msPerWeek) + 1;
	return `${isoYear}-W${String(week).padStart(2, '0')}`;
}

/** 自然月的月首零点。 */
export function monthStart(ts: number): number {
	const d = new Date(localDayStart(ts));
	d.setDate(1);
	return d.getTime();
}

/**
 * 读盘 / 回填的 horizon 首日：`horizonStartMs` 往前补到那一周的周一。
 *
 * 周片的片首可早于月首（最多 6 天）。只读到月首会让**首片缺几天却仍标 `complete`**
 * （ADR-0122 `D5`：首片起点必须被完整覆盖），所以跨度统一从这里取。
 */
export function coverageStartMs(scannedAt: number): number {
	return isoWeekStart(horizonStartMs(scannedAt));
}

/**
 * 两个本地日零点之间的天数（`a <= b`；`daysBetween(x, x) === 0`）。
 *
 * 日历推进（不是 `±86400000`）：夏令时那天只有 23 小时，固定毫秒数会少算一天。
 */
export function daysBetween(aMs: number, bMs: number): number {
	let days = 0;
	let cur = aMs;
	while (cur < bMs) {
		cur = shiftDayStart(cur, 1);
		days++;
	}
	return days;
}

export function monthKey(ts: number): string {
	const d = new Date(monthStart(ts));
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/** `ts` 所在片的片首（ISO 周取周一、自然月取月首）。 */
export function sliceStartOf(unit: SliceUnit, ts: number): number {
	return unit === 'week' ? isoWeekStart(ts) : monthStart(ts);
}

/**
 * 把片首平移 `n` 个片（可为负）。面板 `←→` 步进与片序列共用这一处——
 * 不允许第二套「±7 天 / ±1 月」的推进实现（ADR-0122 `D8`）。
 */
export function shiftSliceStart(unit: SliceUnit, startMs: number, n: number): number {
	const d = new Date(startMs);
	if (unit === 'week') d.setDate(d.getDate() + 7 * n);
	else d.setMonth(d.getMonth() + n);
	return d.getTime();
}

/**
 * horizon 首日：锚定日所在自然月往前 `HORIZON_MONTHS - 1` 个月的月首。
 *
 * 导出读盘范围与历史回填范围都由它推出（ADR-0122 `D5`/`D6`：同源，不各写一份跨度）。
 */
export function horizonStartMs(scannedAt: number): number {
	return shiftSliceStart('month', monthStart(scannedAt), -(HORIZON_MONTHS - 1));
}

/**
 * 日历档的片序列：从锚点所在片一路往前到**覆盖 horizon 首日**为止（含跨过它的那一片），
 * 按时间升序返回。
 *
 * 片数不写死（ADR-0122 `D5`：`W` 的片数由 horizon 自然导出）；因此 `W` 的首片一定落在
 * horizon 首日或更早，`M` 恰好 `HORIZON_MONTHS` 片。
 */
export function periodSlices(spec: { unit: SliceUnit }, scannedAt: number): PeriodSlice[] {
	const unit = spec.unit;
	const horizon = horizonStartMs(scannedAt);
	const starts: number[] = [];
	let cur = sliceStartOf(unit, scannedAt);
	while (cur > horizon) {
		starts.push(cur);
		cur = shiftSliceStart(unit, cur, -1);
	}
	starts.push(cur);
	starts.sort((x, y) => x - y);
	return starts.map((startMs) => {
		const endMs = shiftSliceStart(unit, startMs, 1);
		return {
			id: unit === 'week' ? isoWeekKey(startMs) : monthKey(startMs),
			startMs,
			endMs,
			complete: endMs <= scannedAt,
		};
	});
}

/**
 * 不可加指标：按**段起点**把段 / 自主段落进片（ADR-0123 `D2`）。
 *
 * `bounds` 是片边界（`bounds[i]` 为第 i 片起点，`bounds[n]` 为最后一片终点）。
 * 分钟类指标不在这里——它们按分钟切分，跨片的段两片都计入。
 */
export function attributeCounts(
	timelines: readonly ProjectTimeline[],
	bounds: readonly number[],
): { episodes: number[]; humanEpisodes: number[]; agentRuns: number[] } {
	const n = Math.max(0, bounds.length - 1);
	const sliceOf = (ts: number): number => {
		for (let i = 0; i < n; i++) if (ts >= bounds[i] && ts < bounds[i + 1]) return i;
		return -1;
	};
	const episodes = new Array<number>(n).fill(0);
	const humanEpisodes = new Array<number>(n).fill(0);
	const agentRuns = new Array<number>(n).fill(0);
	for (const t of timelines) {
		for (const ep of t.episodes) {
			const i = sliceOf(ep.startMs);
			if (i < 0) continue;
			episodes[i]++;
			if (ep.humanMs > 0) humanEpisodes[i]++;
		}
		for (const start of t.agentRunStarts) {
			const i = sliceOf(start);
			if (i >= 0) agentRuns[i]++;
		}
	}
	return { episodes, humanEpisodes, agentRuns };
}

/** 天边界（daily 用同一套归片语义）。 */
export function dayBounds(fromMs: number, days: number): number[] {
	const bounds: number[] = [];
	for (let i = 0; i <= days; i++) bounds.push(shiftDayStart(fromMs, i));
	return bounds;
}
