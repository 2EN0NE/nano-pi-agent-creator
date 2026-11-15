/** 面板与摘要共用的格式化（纯函数，单测直接覆盖）。 */

export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return '0m';
	const totalMinutes = Math.round(ms / 60_000);
	if (totalMinutes < 1) return '<1m';
	const h = Math.floor(totalMinutes / 60);
	const m = totalMinutes % 60;
	if (h === 0) return `${m}m`;
	if (m === 0) return `${h}h`;
	return `${h}h${String(m).padStart(2, '0')}m`;
}

export function formatMinutes(minutes: number): string {
	return formatDuration(minutes * 60_000);
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

/** `2026-11-15 六`。 */
export function formatDayLabel(dayKey: string): string {
	const [y, m, d] = dayKey.split('-').map((v) => Number.parseInt(v, 10));
	if (!y || !m || !d) return dayKey;
	const date = new Date(y, m - 1, d);
	return `${dayKey} ${WEEKDAYS[date.getDay()]}`;
}

/** 把 home 前缀换成 `~`（导出与面板都以此规避用户名外泄，ADR-0113 D9）。 */
export function tildePath(p: string, home: string): string {
	if (!home) return p;
	if (p === home) return '~';
	if (p.startsWith(`${home}/`)) return `~${p.slice(home.length)}`;
	return p;
}

/** 本地 `HH:MM`（时间线用）。 */
export function formatClock(ts: number): string {
	const d = new Date(ts);
	return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** `09:12-09:41`。 */
export function formatRange(startMs: number, endMs: number): string {
	return `${formatClock(startMs)}-${formatClock(endMs)}`;
}
