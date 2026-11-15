/**
 * 形式判定表（ADR-0113 D3，逐条顺序敏感：first match wins）。
 *
 * | 序 | 条件 | mode |
 * | 1 | keys>0 或 人类主动提交 | driving |
 * | 2 | agent 活跃 且 有 scroll/approval/focus | supervising |
 * | 3 | agent 活跃 且 人零信号 | autonomous |
 * | 4 | agent 不活跃 且 scroll | reviewing |
 * | 5 | 区间层：连续只有 focus ≥ 阈值 | idle-suspect |
 * | — | 其余 | 不计入 |
 *
 * 第 1 行的语义是「我在主动操作」而不是「我在推它做」——打字但 agent 空闲时
 * 既不是 reviewing 也不是 autonomous，不给它 driving 就会被静默丢弃（SPEC 第 11 节）。
 */

import type { MinuteSignal } from './signals.ts';

export type Mode = 'driving' | 'supervising' | 'autonomous' | 'reviewing' | 'idle-suspect';

export const MODES: readonly Mode[] = [
	'driving',
	'supervising',
	'autonomous',
	'reviewing',
	'idle-suspect',
];

/** 单宽字符编码（TUI 禁双宽 emoji；见 ADR-0084）。 */
export const MODE_GLYPHS: Record<Mode, string> = {
	driving: '#',
	supervising: '=',
	autonomous: ':',
	reviewing: '.',
	'idle-suspect': '~',
};

export const MODE_LABELS: Record<Mode, string> = {
	driving: '我在操作',
	supervising: '我在盯',
	autonomous: '它自己跑',
	reviewing: '我在读',
	'idle-suspect': '存疑',
};

/** 第 1–4 行：单分钟判定；返回 null = 该分钟不计入任何形式。 */
export function classifyMinute(sig: MinuteSignal): Mode | null {
	if (sig.keys > 0 || sig.humanAct) return 'driving';
	if (sig.agent) return sig.scroll || sig.approval || sig.focus ? 'supervising' : 'autonomous';
	if (sig.scroll) return 'reviewing';
	// 只有确认窗、Agent 已不活跃：窗口还开着说明人在等我（崩溃/中止留下未闭合窗口的兜底）。
	// ADR-0113 D3 的表格把"确认窗"列在 supervising 行（与 agent 活跃并列）——这一行是它的补集。
	if (sig.approval) return 'driving';
	return null;
}

/** 第 5 行的候选：只有焦点、没有任何其他信号的分钟。 */
export function isFocusOnly(sig: MinuteSignal): boolean {
	return (
		sig.focus && sig.keys === 0 && !sig.humanAct && !sig.scroll && !sig.approval && !sig.agent
	);
}

/** 是否构成"人在场"（用于 humanMs；idle-suspect 分钟会被排除在调用方）。 */
export function hasHumanSignal(sig: MinuteSignal): boolean {
	return sig.keys > 0 || sig.humanAct || sig.scroll || sig.approval || sig.focus;
}

/**
 * 第 5 行：把连续 "只有焦点" 的运行段（长度 ≥ 阈值）整段标成 `idle-suspect`。
 * 逐分钟判不出来——它是**区间层**属性（SPEC 第 11 节）。
 */
export function applyIdleSuspect(
	signals: Map<number, MinuteSignal>,
	modes: Map<number, Mode | null>,
	thresholdMinutes: number,
	minuteMs = 60_000,
): void {
	const candidates: number[] = [];
	for (const [minute, sig] of signals) {
		if (isFocusOnly(sig) && (modes.get(minute) ?? null) === null) candidates.push(minute);
	}
	candidates.sort((a, b) => a - b);
	let runStart: number | null = null;
	let prev: number | null = null;
	const flush = (endMinute: number | null): void => {
		if (runStart === null || endMinute === null) return;
		const count = Math.round((endMinute - runStart) / minuteMs) + 1;
		if (count < Math.max(1, thresholdMinutes)) return;
		for (let m = runStart; m <= endMinute; m += minuteMs) modes.set(m, 'idle-suspect');
	};
	for (const minute of candidates) {
		if (prev === null || minute - prev !== minuteMs) {
			flush(prev);
			runStart = minute;
		}
		prev = minute;
	}
	flush(prev);
}
