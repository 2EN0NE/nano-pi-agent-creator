import { triggers } from './schedule.mjs';

/**
 * 周期原语（ADR-0187 D3）：所有时间计算按本机时区解释，持久化一律 UTC ISO。
 * 覆盖 window（时间窗口）与 calendar（每日/每周固定点）两类执行规则。
 */

function pad(n) {
	return String(n).padStart(2, '0');
}

function clockMinutes(clock) {
	const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(clock ?? '').trim());
	if (!match) return null;
	return Number(match[1]) * 60 + Number(match[2]);
}

export function localDay(date) {
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 执行规则的中文可读描述（面板与消费方共用的纯函数）。 */
export function describeTriggerSpec(spec) {
	if (!spec) return '未定义规则';
	if (spec.kind === 'window') {
		const interval = spec.intervalMinutes ?? 60;
		return `每日 ${spec.start}–${spec.end}（每 ${interval} 分）`;
	}
	if (spec.kind === 'calendar') {
		const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
		const wd =
			spec.weekday === undefined ? '每日' : `每周${weekdays[spec.weekday] ?? spec.weekday}`;
		return `${wd} ${pad(spec.hour)}:${pad(spec.minute)}`;
	}
	return String(spec.kind ?? '未知规则');
}

/** 比较两份触发规格是否一致（用于检测执行规则与系统调度是否同步）。 */
export function specEquals(a, b) {
	if (!a || !b || a.kind !== b.kind) return false;
	if (a.kind === 'window') {
		return (
			a.start === b.start &&
			a.end === b.end &&
			(a.intervalMinutes ?? 60) === (b.intervalMinutes ?? 60)
		);
	}
	return (
		Number(a.hour) === Number(b.hour) &&
		Number(a.minute) === Number(b.minute) &&
		(a.weekday ?? null) === (b.weekday ?? null)
	);
}

function atMinutes(base, minutes, dayOffset = 0) {
	return new Date(
		base.getFullYear(),
		base.getMonth(),
		base.getDate() + dayOffset,
		Math.floor(minutes / 60),
		minutes % 60,
		0,
		0,
	);
}

/**
 * window 规格的窗口边界：在窗口内返回当前窗口 [start, end]，
 * 不在窗口内返回即将到来的窗口 [start, end]（跨午夜窗口已归一）。
 */
export function windowBounds(spec, now = new Date()) {
	if (!spec || spec.kind !== 'window') return null;
	const start = clockMinutes(spec.start);
	const end = clockMinutes(spec.end);
	if (start === null || end === null || start === end) return null;
	const nowMs = now.getTime();
	const cur = now.getHours() * 60 + now.getMinutes();
	if (start < end) {
		const startToday = atMinutes(now, start);
		const endToday = atMinutes(now, end);
		if (nowMs >= startToday.getTime() && nowMs < endToday.getTime())
			return { inWindow: true, start: startToday, end: endToday };
		if (nowMs < startToday.getTime())
			return { inWindow: false, start: startToday, end: endToday };
		return { inWindow: false, start: atMinutes(now, start, 1), end: atMinutes(now, end, 1) };
	}
	// 跨午夜：start > end（如 23:30–01:00）
	if (cur >= start) {
		const s = atMinutes(now, start);
		return { inWindow: true, start: s, end: atMinutes(now, end, 1) };
	}
	if (cur < end) {
		const e = atMinutes(now, end);
		return { inWindow: true, start: atMinutes(now, start, -1), end: e };
	}
	const s = atMinutes(now, start);
	return { inWindow: false, start: s, end: atMinutes(now, end, 1) };
}

/** 当前是否处于规则的有效触发窗口内（window 看窗口区间；calendar 看是否命中触发分钟）。 */
export function isInWindow(spec, now = new Date()) {
	if (spec?.kind === 'window') return windowBounds(spec, now)?.inWindow ?? false;
	const list = triggers(spec);
	if (!list.length) return false;
	return list.some(
		(t) =>
			t.hour === now.getHours() &&
			t.minute === now.getMinutes() &&
			(t.weekday === undefined || t.weekday === now.getDay()),
	);
}

/** 窗口键：标识当前窗口实例（跨午夜窗口锚定到起始日），用于同窗口去重。 */
export function windowKeyFor(spec, now = new Date()) {
	if (spec?.kind !== 'window') {
		const t = triggers(spec)[0];
		return t ? `${localDay(now)}:${pad(t.hour)}:${pad(t.minute)}` : '';
	}
	const bounds = windowBounds(spec, now);
	const anchor = bounds && bounds.inWindow ? bounds.start : now;
	return `${localDay(anchor)}:${spec.start}-${spec.end}`;
}

/** 下一次预计触发时刻（本机时区），无有效触发点时返回 null。 */
export function nextTriggerDate(spec, now = new Date()) {
	const list = triggers(spec);
	if (!list.length) return null;
	const nowMs = now.getTime();
	for (let dayOffset = 0; dayOffset <= 8; dayOffset += 1) {
		let best = null;
		for (const t of list) {
			const d = new Date(
				now.getFullYear(),
				now.getMonth(),
				now.getDate() + dayOffset,
				t.hour,
				t.minute,
				0,
				0,
			);
			if (t.weekday !== undefined && d.getDay() !== t.weekday) continue;
			const ms = d.getTime();
			if (ms < nowMs) continue;
			if (!best || ms < best.getTime()) best = d;
		}
		if (best) return best;
	}
	return null;
}

/**
 * 「只跳过下一次」的精确截止时刻（UTC ISO）：
 * - window：正在窗口内 → 本窗口结束；否则 → 即将到来的整个窗口结束；
 * - calendar：跳过即将到来的那一次触发槽位（截止到该槽位结束 +1 分钟）。
 */
export function computeSkipUntil(spec, now = new Date()) {
	if (spec?.kind === 'window') {
		const bounds = windowBounds(spec, now);
		return bounds ? bounds.end.toISOString() : null;
	}
	const next = nextTriggerDate(spec, now);
	if (!next) return null;
	return new Date(next.getTime() + 60_000).toISOString();
}
