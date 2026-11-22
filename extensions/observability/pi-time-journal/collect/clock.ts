/** 单一时钟源与分钟键计算（ADR-0113 D1：统一 epoch ms）。 */

export const MINUTE_MS = 60_000;

/** 向下取整到分钟起点（epoch ms）。 */
export function minuteStart(ts: number): number {
	return Math.floor(ts / MINUTE_MS) * MINUTE_MS;
}

/** 本地日键 `YYYY-MM-DD`（导出按本地日切分，与 session-analytics 口径一致）。 */
export function localDayKey(ts: number): string {
	const d = new Date(ts);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}

/** `YYYY-MM-DD` → 当天本地零点（`localDayKey` 的逆，用于读回 checkpoint 里的日键）。 */
export function parseDayKey(dayKey: string): number {
	return localDayStart(new Date(`${dayKey}T00:00:00`).getTime());
}

/** 本地日零点（epoch ms）。 */
export function localDayStart(ts: number): number {
	const d = new Date(ts);
	d.setHours(0, 0, 0, 0);
	return d.getTime();
}

/**
 * 按**日历**推进 N 天（返回该日零点）。
 *
 * 必须用 `setDate`，不能用 `+ n * 86_400_000`：春季夏令时切换日是 23 小时，
 * 固定毫秒数会漂移到前一天同一时刻，90 天窗口会**丢掉一整天**（实测 TZ=America/New_York
 * 锚 2026-04-15 缺 2026-03-08）。导出按日切分，丢一天就是丢一天数据。
 */
export function shiftDayStart(baseMs: number, deltaDays: number): number {
	const d = new Date(baseMs);
	d.setHours(0, 0, 0, 0);
	d.setDate(d.getDate() + deltaDays);
	return d.getTime();
}

/** 从 `YYYY-MM-DD` 生成当天所有分钟起点，用于固定桶补齐。 */
export function minutesInDay(dayKey: string): number[] {
	const start = new Date(`${dayKey}T00:00:00`).getTime();
	const out: number[] = [];
	for (let i = 0; i < 1440; i++) out.push(start + i * MINUTE_MS);
	return out;
}
