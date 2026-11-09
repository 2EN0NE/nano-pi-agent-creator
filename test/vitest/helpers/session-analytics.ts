/**
 * session-analytics 测试共用的断言辅助。
 *
 * 跨 test 文件共享两类东西：① 从 tabs 行读出「当前选中了哪个范围/口径/视图」——
 * 光看 snapshot 不够，去 ANSI 会把选中态的粗体标记一起剥掉，视图没切也能「看起来一样」；
 * ② 从渲染结果里定位能力表的数据行与表尾（翻页/排序用例要按行读，不能靠全文 grep）。
 */
import { stripAnsi } from '../../../src/tui-testing/index.js';

/**
 * 取 tabs 行里的选中项。
 *
 * 选中态在源码里是 ``bold(`[${label}]`)``，即 `\e[1m[label]\e[0m`；不能直接正则匹配
 * 方括号项，因为 ANSI 序列自身也含 `[`（`\e[1m`）。
 */
export function selectedLabels(lines: string[]): string[] {
	const tabs = lines.find((l) => l.includes('7d') && l.includes('90d'));
	if (!tabs) return [];
	return [...tabs.matchAll(/\u001b\[1m\[([^\]]+)\]/g)].map((m) => m[1]!);
}

/**
 * 抽出能力表的数据行（按显示顺序）。
 *
 * `header` 是第一列表头（`tool` / `skill`）——表头行以它开头，跳过表头与分隔线后逐行读，
 * 止于表尾（`· sort:`）或空行。第一列之后是两空格分隔的其他列，故按 2+ 个空白切分。
 */
export function tableDataRows(lines: string[], header: string): string[] {
	const plain = lines.map(stripAnsi);
	const start = plain.findIndex((l) => l.startsWith(`${header} `));
	if (start < 0) return [];
	const rows: string[] = [];
	for (const l of plain.slice(start + 2)) {
		if (l.includes('· sort:') || !l.trim()) break;
		rows.push(l.split(/\s{2,}/)[0]!);
	}
	return rows;
}

/** 能力表的表尾行（窗口 / 排序口径 / 翻页提示）；不存在时返回 undefined。 */
export function tableFooter(lines: string[]): string | undefined {
	return lines.map(stripAnsi).find((l) => l.includes('· sort:'));
}
