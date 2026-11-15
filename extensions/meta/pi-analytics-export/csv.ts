/**
 * CSV 序列化（共享）：纯数据、无格式糖。
 *
 * 约束：单行表头、无注释行、无千分位/货币符号/百分号、`cost` 固定 6 位小数、其余整数、
 * 含分隔符/引号/换行的字段按 RFC4180 引用、行尾 `\n`。
 */

/** RFC4180：含 `,` `"` `\n` `\r` 的字段必须引用，内部 `"` 双写。 */
export function csvField(value: string): string {
	if (!/["\n\r,]/.test(value)) return value;
	return `"${value.replace(/"/g, '""')}"`;
}

/** 数值序列化：`cost` 保留 6 位小数（避免浮点尾巴），其余一律整数。 */
export function formatCsvNumber(metric: string, value: number): string {
	if (metric === 'cost') return value.toFixed(6);
	return String(Math.round(value));
}

/** 组装一行：所有字段先转字符串再按需引用。 */
export function csvLine(cells: readonly (string | number)[]): string {
	return cells.map((c) => (typeof c === 'number' ? String(c) : csvField(c))).join(',');
}
