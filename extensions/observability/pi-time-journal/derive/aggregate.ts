/**
 * 第一层派生（票 01）：raw 记录 → 每个 cwd 的 活跃 / 人 / Agent 分钟。
 *
 * **口径只有一份**：直接复用 `derive/minutes.ts`（导出侧使用的同一套
 * `classifyMinute` + `applyIdleSuspect`）。面板与 CSV 因此不会各算一套。
 */

import { DEFAULT_CONFIG, type TimeJournalConfig } from '../config/defaults.ts';
import type { RawRecord } from '../collect/types.ts';
import { classifyByCwd } from './minutes.ts';

export interface CwdMinutes {
	cwd: string;
	activeMinutes: number;
	humanMinutes: number;
	agentMinutes: number;
}

export function aggregateMinutes(
	records: readonly RawRecord[],
	config: TimeJournalConfig = DEFAULT_CONFIG,
): CwdMinutes[] {
	const out: CwdMinutes[] = [];
	// 口径来自 `derive/minutes.ts`（与导出的 active/human/agent 同一实现）
	for (const [cwd, cells] of classifyByCwd(records, config)) {
		if (cells.size === 0) continue; // 只有 output 等非在场信号 → 不算这个 cwd
		let active = 0;
		let human = 0;
		let agent = 0;
		for (const cell of cells.values()) {
			if (cell.active) active++;
			if (cell.human) human++;
			if (cell.agent) agent++;
		}
		out.push({ cwd, activeMinutes: active, humanMinutes: human, agentMinutes: agent });
	}
	out.sort((x, y) => y.activeMinutes - x.activeMinutes || x.cwd.localeCompare(y.cwd));
	return out;
}

export function totalsOf(rows: readonly CwdMinutes[]): {
	activeMinutes: number;
	humanMinutes: number;
	agentMinutes: number;
} {
	// 逐 cwd 相加会重复计算并行段，但这里是"各目录账目之和"，与单目录内部并集口径一致。
	let active = 0;
	let human = 0;
	let agent = 0;
	for (const r of rows) {
		active += r.activeMinutes;
		human += r.humanMinutes;
		agent += r.agentMinutes;
	}
	return { activeMinutes: active, humanMinutes: human, agentMinutes: agent };
}
