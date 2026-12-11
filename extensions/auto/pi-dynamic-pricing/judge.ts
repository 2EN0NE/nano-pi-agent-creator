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
				const base = { matched: true as const, ruleId: rule.id, kind: rule.kind, local };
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
					local: localStamp(stamp, DEFAULT_TIME_ZONE),
				};
			}
		}
	}

	return { matched: false };
}
