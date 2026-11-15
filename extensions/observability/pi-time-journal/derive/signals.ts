/**
 * 把 raw 记录展开成「每个 cwd × 每分钟」的信号格。
 *
 * 这是派生层的第一步：只做展开与合并，**不判定形式**（判定在 mode.ts）。
 * 人与 Agent 是两套并列标记，绝不互相折算（ADR-0113 D3）。
 */

import { MINUTE_MS, minuteStart } from '../collect/clock.ts';
import type { RawRecord } from '../collect/types.ts';

export interface MinuteSignal {
	/** 按键次数（`driving` 的唯一判据）。 */
	keys: number;
	/** 人类主动提交输入（`interactive`/`rpc`；`extension` 注入不算人在场）。 */
	humanAct: boolean;
	/** 滚动（人在翻看）。 */
	scroll: boolean;
	/** 阻塞确认窗内。 */
	approval: boolean;
	/** 焦点落在本 pane（herdr；票 04 起有数据）。 */
	focus: boolean;
	/** Agent 活跃（工具耗时 ∪ 生成跨度）。 */
	agent: boolean;
	/** 该分钟是否含采集期（live）信号。 */
	live: boolean;
	/** 该分钟是否只由 journal 回填（backfill）产生。 */
	backfill: boolean;
}

export type SignalIndex = Map<string, Map<number, MinuteSignal>>;

const EMPTY: MinuteSignal = {
	keys: 0,
	humanAct: false,
	scroll: false,
	approval: false,
	focus: false,
	agent: false,
	live: false,
	backfill: false,
};

const MAX_SPAN_MS = 24 * 60 * MINUTE_MS;

export function emptySignal(): MinuteSignal {
	return { ...EMPTY };
}

function cell(index: SignalIndex, cwd: string, minute: number, backfill = false): MinuteSignal {
	let byMinute = index.get(cwd);
	if (!byMinute) {
		byMinute = new Map<number, MinuteSignal>();
		index.set(cwd, byMinute);
	}
	let sig = byMinute.get(minute);
	if (!sig) {
		sig = emptySignal();
		byMinute.set(minute, sig);
	}
	if (backfill) sig.backfill = true;
	else sig.live = true;
	return sig;
}

function markSpan(
	index: SignalIndex,
	cwd: string,
	startMs: number,
	endMs: number,
	set: (s: MinuteSignal) => void,
	backfill = false,
): void {
	const from = minuteStart(startMs);
	const to = minuteStart(Math.max(startMs, Math.min(endMs, startMs + MAX_SPAN_MS)));
	for (let m = from; m <= to; m += MINUTE_MS) set(cell(index, cwd, m, backfill));
}

/** 展开 raw 记录。时间精度为分钟（与分钟桶同粒度）。 */
export function buildSignalIndex(records: readonly RawRecord[]): SignalIndex {
	const index: SignalIndex = new Map();
	const openApprovals = new Map<string, number>();
	const openFocus = new Map<string, { ts: number; cwd: string }>();

	for (const r of records) {
		const isBackfill = r.origin === 'backfill';
		if (r.t === 'label') continue; // 标签不进信号格（只在段上挂可读名）
		switch (r.t) {
			case 'b': {
				const sig = cell(index, r.cwd, r.m, isBackfill);
				sig.keys += r.keys;
				if (r.scroll > 0) sig.scroll = true;
				break;
			}
			case 'prompt': {
				if (r.src === 'extension') break; // 插件注入不是人在场
				const sig = cell(index, r.cwd, minuteStart(r.ts), isBackfill);
				sig.humanAct = true;
				break;
			}
			case 'appr': {
				if (r.ph === 'start') openApprovals.set(r.cwd, r.ts);
				else {
					const start = openApprovals.get(r.cwd);
					openApprovals.delete(r.cwd);
					markSpan(
						index,
						r.cwd,
						start ?? r.ts - MINUTE_MS,
						r.ts,
						(s) => {
							s.approval = true;
						},
						isBackfill,
					);
				}
				break;
			}
			case 'tool':
			case 'gen': {
				markSpan(
					index,
					r.cwd,
					r.ts,
					r.ts + r.ms,
					(s) => {
						s.agent = true;
					},
					isBackfill,
				);
				break;
			}
			case 'focus': {
				if (r.on) openFocus.set(r.pane, { ts: r.ts, cwd: r.cwd });
				else {
					const open = openFocus.get(r.pane);
					openFocus.delete(r.pane);
					markSpan(
						index,
						open?.cwd ?? r.cwd,
						open?.ts ?? r.ts - MINUTE_MS,
						r.ts,
						(s) => {
							s.focus = true;
						},
						isBackfill,
					);
				}
				break;
			}
			case 'turn':
			case 'agent_status':
				break;
		}
	}

	// 未闭合的确认窗/焦点：按一分钟计（崩溃或中止时不留下无限长的窗口）
	for (const [cwd, ts] of openApprovals) cell(index, cwd, minuteStart(ts)).approval = true;
	for (const [, open] of openFocus) cell(index, open.cwd, minuteStart(open.ts)).focus = true;

	return index;
}

/** 把多个 cwd 的信号合并成一份（用于"项目"级：worktree 合并）。 */
export function mergeSignals(
	sources: readonly Map<number, MinuteSignal>[],
): Map<number, MinuteSignal> {
	const out = new Map<number, MinuteSignal>();
	for (const src of sources) {
		for (const [minute, sig] of src) {
			const acc = out.get(minute);
			if (!acc) {
				out.set(minute, { ...sig });
				continue;
			}
			acc.keys += sig.keys;
			acc.humanAct ||= sig.humanAct;
			acc.scroll ||= sig.scroll;
			acc.approval ||= sig.approval;
			acc.focus ||= sig.focus;
			acc.agent ||= sig.agent;
			acc.live ||= sig.live;
			acc.backfill ||= sig.backfill;
		}
	}
	return out;
}
