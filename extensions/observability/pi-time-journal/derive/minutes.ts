/**
 * 分钟级分类的**单一实现**（面板与导出口径必须一致）。
 *
 * 规则就是 `classifyMinute` 五行 + `applyIdleSuspect` 的区间修正：
 * `active` = 有任一在前信号（含**只有焦点**且持续 ≥ 阈值的 idle-suspect 段）；
 * `human` 排除 idle-suspect（"我在打命令"）；`agent` 只看 agent 信号。
 *
 * 面板过去只读按键/工具，导出还会算焦点区间 —— 同一段"只看不敲"的时间在两边对不上。
 * 现在两边都走这里，一致性由类型与测试保证。
 */

import { MINUTE_MS } from '../collect/clock.ts';
import type { RawRecord } from '../collect/types.ts';
import type { TimeJournalConfig } from '../config/defaults.ts';
import { applyIdleSuspect, classifyMinute, hasHumanSignal, type Mode } from './mode.ts';
import { buildSignalIndex } from './signals.ts';

export interface MinuteCell {
	active: boolean;
	human: boolean;
	agent: boolean;
}

/** cwd → (分钟起点 → 该分钟的分类结果)。 */
export type MinuteModes = Map<string, Map<number, MinuteCell>>;

export function classifyByCwd(
	records: readonly RawRecord[],
	config: TimeJournalConfig,
): MinuteModes {
	const out: MinuteModes = new Map();
	for (const [cwd, byMinute] of buildSignalIndex(records)) {
		const modes = new Map<number, Mode | null>();
		for (const [minute, sig] of byMinute) modes.set(minute, classifyMinute(sig));
		applyIdleSuspect(byMinute, modes, config.idleSuspectMinutes, MINUTE_MS);
		const cells = new Map<number, MinuteCell>();
		for (const [minute, mode] of modes) {
			if (mode === null) continue;
			const sig = byMinute.get(minute);
			if (!sig) continue;
			cells.set(minute, {
				active: true,
				human: mode !== 'idle-suspect' && hasHumanSignal(sig),
				agent: sig.agent,
			});
		}
		out.set(cwd, cells);
	}
	return out;
}
