/**
 * CSV 渲染：**纯数据**，不带任何格式糖。
 *
 * 约束（写进 observability/AGENTS.md）：
 * - 单行表头，无注释行（`#` 会破坏 `mlr` / `awk` / Excel 的直接消费）
 * - 无千分位、无货币符号、无百分号；成本固定 6 位小数，其余为整数
 * - 含分隔符 / 引号 / 换行的字段按 RFC4180 引用
 * - 行尾 `\n`，不留 `\r`
 */
import type { ExportMetric, ExportSnapshot } from './snapshot.ts';

export const DAILY_CSV_HEADER = 'window,date,sessions,messages,tokens,cost,tool_calls,skill_calls';
export const BREAKDOWN_CSV_HEADER = 'window,view,key,metric,value';

/** RFC4180：含 `,` `"` `\n` `\r` 的字段必须引用，内部 `"` 双写。 */
function csvEscape(value: string): string {
	if (!/["\n\r,]/.test(value)) return value;
	return `"${value.replace(/"/g, '""')}"`;
}

/** 数值序列化：成本保留 6 位小数（避免浮点尾巴），计数一律整数。 */
export function formatCsvNumber(metric: ExportMetric | 'count', value: number): string {
	if (metric === 'cost') return value.toFixed(6);
	return String(Math.round(value));
}

export function renderDailyCsv(snapshot: ExportSnapshot): string {
	const lines = [DAILY_CSV_HEADER];
	for (const row of snapshot.daily) {
		lines.push(
			[
				String(row.window),
				csvEscape(row.date),
				formatCsvNumber('count', row.sessions),
				formatCsvNumber('count', row.messages),
				formatCsvNumber('count', row.tokens),
				formatCsvNumber('cost', row.cost),
				formatCsvNumber('count', row.toolCalls),
				formatCsvNumber('count', row.skillCalls),
			].join(','),
		);
	}
	return lines.join('\n') + '\n';
}

export function renderBreakdownCsv(snapshot: ExportSnapshot): string {
	const lines = [BREAKDOWN_CSV_HEADER];
	for (const row of snapshot.breakdown) {
		lines.push(
			[
				String(row.window),
				row.view,
				csvEscape(row.key),
				row.metric,
				formatCsvNumber(row.metric, row.value),
			].join(','),
		);
	}
	return lines.join('\n') + '\n';
}
