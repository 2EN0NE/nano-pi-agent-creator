/**
 * CSV 序列化（纯函数）。
 *
 * 约定（`extensions/observability/AGENTS.md` + ADR-0113 D9/D10）：
 *   - 纯数据：无注释行、无千分位、无货币符号、无百分号
 *   - `cost` 固定 6 位小数；其余为整数
 *   - 含分隔符/引号/换行的字段按 RFC4180 引用
 */

import { csvField, formatCsvNumber } from '@zenone/pi-analytics-export';
import type { BreakdownRow, DailyRow, Snapshot } from './snapshot.ts';
import { BREAKDOWN_VIEWS, METRICS_FOR_VIEW } from './snapshot.ts';

export const DAILY_HEADER = [
	'window',
	'date',
	'active_minutes',
	'human_minutes',
	'agent_minutes',
	'idle_suspect_minutes',
	'episodes',
	'human_episodes',
	'agent_runs',
	'agent_turns',
	'projects',
	'noise_minutes',
	'ungrouped_minutes',
] as const;

export const BREAKDOWN_HEADER = ['window', 'view', 'key', 'metric', 'value'] as const;

export { csvField };

function formatValue(metric: string, value: number): string {
	return formatCsvNumber(metric, value);
}

export function dailyToCsv(rows: readonly DailyRow[]): string {
	const lines = [DAILY_HEADER.join(',')];
	for (const r of rows) {
		lines.push(
			[
				r.window,
				r.date,
				r.active_minutes,
				r.human_minutes,
				r.agent_minutes,
				r.idle_suspect_minutes,
				r.episodes,
				r.human_episodes,
				r.agent_runs,
				r.agent_turns,
				r.projects,
				r.noise_minutes,
				r.ungrouped_minutes,
			].join(','),
		);
	}
	return `${lines.join('\n')}\n`;
}

export function breakdownToCsv(rows: readonly BreakdownRow[]): string {
	const lines = [BREAKDOWN_HEADER.join(',')];
	for (const r of rows) {
		lines.push(
			[
				r.window,
				csvField(r.view),
				csvField(r.key),
				csvField(r.metric),
				formatValue(r.metric, r.value),
			].join(','),
		);
	}
	return `${lines.join('\n')}\n`;
}

export function snapshotToCsv(snapshot: Snapshot): { daily: string; breakdown: string } {
	return {
		daily: dailyToCsv(snapshot.daily),
		breakdown: breakdownToCsv(snapshot.breakdown),
	};
}

/** 每个视图导出了哪些 metric（写进 run-meta 的 `metricTaxonomy`）。 */
export function metricTaxonomy(): Record<string, readonly string[]> {
	const out: Record<string, readonly string[]> = {};
	for (const view of BREAKDOWN_VIEWS) out[view] = METRICS_FOR_VIEW[view];
	return out;
}
