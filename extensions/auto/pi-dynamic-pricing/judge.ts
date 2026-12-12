/**
 * 判定：给定时刻与已编译规则表，得出「该按几个折扣计价」（ADR-0150 D4/D6/D7）。
 *
 * 纯函数：不读进程 `TZ`、不碰文件、不取 `Date.now()`（时刻由调用方传入）。
 * 顺序即优先级 —— 内置在前、自定义在后，第一条命中即为结论，不叠加。
 */

import { DEFAULT_TIME_ZONE, type CompiledRule } from './rules.js';

export type Verdict =
	| { matched: false }
	| {
			matched: true;
			ruleId: string;
			kind: CompiledRule['kind'];
			factor: number;
			/** 判定依据：peak-window / outside-window / holiday / weekend / weekday-not-listed / in-range / always */
			reason: string;
			/** 规则时区下的本地时刻，供日志与面板核对 */
			local: string;
			/** 本条规则判定的时区（跨时段摘要要拿同一个时区去算起止两端） */
			zone: string;
	  };

const WEEKDAY_INDEX: Record<string, number> = {
	Mon: 1,
	Tue: 2,
	Wed: 3,
	Thu: 4,
	Fri: 5,
	Sat: 6,
	Sun: 7,
};

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
	const cached = formatters.get(timeZone);
	if (cached) return cached;
	const fmt = new Intl.DateTimeFormat('en-US', {
		timeZone,
		hourCycle: 'h23',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		weekday: 'short',
	});
	formatters.set(timeZone, fmt);
	return fmt;
}

export interface ZoneStamp {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	/** 1=周一 … 7=周日 */
	weekday: number;
	/** YYYY-MM-DD */
	dateKey: string;
}

export function zoneStamp(ms: number, timeZone: string): ZoneStamp {
	const parts: Record<string, string> = {};
	for (const { type, value } of formatterFor(timeZone).formatToParts(new Date(ms))) {
		parts[type] = value;
	}
	const month = Number(parts.month);
	const day = Number(parts.day);
	return {
		year: Number(parts.year),
		month,
		day,
		hour: Number(parts.hour),
		minute: Number(parts.minute),
		weekday: WEEKDAY_INDEX[parts.weekday] ?? 0,
		dateKey: `${parts.year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
	};
}

export function localStamp(stamp: ZoneStamp, timeZone: string): string {
	const weekday =
		Object.keys(WEEKDAY_INDEX).find((k) => WEEKDAY_INDEX[k] === stamp.weekday) ?? '?';
	return `${stamp.dateKey} ${String(stamp.hour).padStart(2, '0')}:${String(stamp.minute).padStart(2, '0')} ${weekday} (${timeZone})`;
}

export interface JudgeSubject {
	model: string;
	provider?: string;
}

function isHoliday(rule: CompiledRule, stamp: ZoneStamp): boolean {
	if (rule.holidayDates.includes(stamp.dateKey)) return true;
	return rule.holidayDays.some((d) => d.month === stamp.month && d.day === stamp.day);
}

export function judge(
	nowMs: number,
	subject: JudgeSubject,
	rules: readonly CompiledRule[],
): Verdict {
	for (const rule of rules) {
		if (!rule.model.test(subject.model)) continue;
		if (rule.provider && !rule.provider.test(subject.provider ?? '')) continue;

		switch (rule.kind) {
			case 'time-window': {
				const stamp = zoneStamp(nowMs, rule.timeZone);
				const local = localStamp(stamp, rule.timeZone);
				const base = {
					matched: true as const,
					ruleId: rule.id,
					kind: rule.kind,
					zone: rule.timeZone,
					local,
				};
				if (isHoliday(rule, stamp))
					return { ...base, factor: rule.factor, reason: 'holiday' };
				if (!rule.weekdays.includes(stamp.weekday)) {
					return { ...base, factor: rule.factor, reason: 'weekday-not-listed' };
				}
				const minutes = stamp.hour * 60 + stamp.minute;
				const inWindow = rule.windows.some(([from, to]) => minutes >= from && minutes < to);
				if (inWindow) return { ...base, factor: 1, reason: 'peak-window' };
				return { ...base, factor: rule.factor, reason: 'outside-window' };
			}
			case 'date-range': {
				const stamp = zoneStamp(nowMs, rule.timeZone);
				const local = localStamp(stamp, rule.timeZone);
				// 编译期已把 from/to 归一化成 `YYYY-MM-DD HH:mm`，这里同口径比字符串
				const at = `${stamp.dateKey} ${String(stamp.hour).padStart(2, '0')}:${String(stamp.minute).padStart(2, '0')}`;
				if (rule.from && rule.to && at >= rule.from && at <= rule.to) {
					return {
						matched: true,
						ruleId: rule.id,
						kind: rule.kind,
						factor: rule.factor,
						reason: 'in-range',
						zone: rule.timeZone,
						local,
					};
				}
				// 区间外不表态，让给下一条规则
				continue;
			}
			case 'always': {
				const stamp = zoneStamp(nowMs, DEFAULT_TIME_ZONE);
				return {
					matched: true,
					ruleId: rule.id,
					kind: rule.kind,
					factor: rule.factor,
					reason: 'always',
					zone: DEFAULT_TIME_ZONE,
					local: localStamp(stamp, DEFAULT_TIME_ZONE),
				};
			}
		}
	}

	return { matched: false };
}

/** 生效折扣系数：未命中就是原价（ADR-0150 D13 把「未命中」当 `factor = 1` 比较两端） */
export function effectiveFactor(verdict: Verdict): number {
	return verdict.matched ? verdict.factor : 1;
}

export interface CrossWindow {
	startFactor: number;
	endFactor: number;
	/** 状态行与面板共用的一句话摘要：`11:58 ×1 → 12:30 ×0.5`（跨日时带日期） */
	summary: string;
}

function clockOf(stamp: ZoneStamp): string {
	return `${String(stamp.hour).padStart(2, '0')}:${String(stamp.minute).padStart(2, '0')}`;
}

/** 摘要用的时区：取两端里第一个命中规则的时区（都未命中才回落到默认时区） */
function firstMatchedZone(verdicts: readonly Verdict[]): string {
	for (const verdict of verdicts) if (verdict.matched) return verdict.zone;
	return DEFAULT_TIME_ZONE;
}

/**
 * 跨时段判定（ADR-0150 D13）：同一规则表、同一主体，在请求**开始**与**结束**两端各判一次，
 * 两端生效 `factor` 不同才算跨时段 —— 计价按开始时刻归属（D7），这是唯一会被"边界"影响的场景。
 *
 * `durationMs` 缺失/非正（legacy、deferred 取回的消息）时返回 `null`：**无法判定就不判定**，
 * 不得按 0 处理（那会把一条真跨时段的请求报成没跨）。
 */
export function crossWindow(
	startMs: number,
	durationMs: number | undefined,
	subject: JudgeSubject,
	rules: readonly CompiledRule[],
): CrossWindow | null {
	if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return null;
	const endMs = startMs + durationMs;
	const start = judge(startMs, subject, rules);
	const end = judge(endMs, subject, rules);
	const startFactor = effectiveFactor(start);
	const endFactor = effectiveFactor(end);
	if (startFactor === endFactor) return null;

	// 摘要两端的时刻必须与判定同口径：起点未命中时取终点规则的时区，两端都没命中才用默认时区
	const zone = firstMatchedZone([start, end]);
	const startStamp = zoneStamp(startMs, zone);
	const endStamp = zoneStamp(endMs, zone);
	const endClock =
		startStamp.dateKey === endStamp.dateKey
			? clockOf(endStamp)
			: `${endStamp.dateKey} ${clockOf(endStamp)}`;
	return {
		startFactor,
		endFactor,
		summary: `${clockOf(startStamp)} ×${startFactor} → ${endClock} ×${endFactor}`,
	};
}
