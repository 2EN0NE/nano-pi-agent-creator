/**
 * 静态 HTML 报告：单文件、零外部请求、零 JS、不引第三方包。
 *
 * 形态决策见 ADR-0104：借鉴 pi 自己的会话导出（`dist/core/export-html/`）的**结构**
 * ——一份 HTML 把 CSS 内联、一次写盘；但**不引用它的 vendor 库**（那是私有 dist 路径，
 * 随 pi 升版会断），也不做成 JS 应用。留档物的寿命比代码长：少一层运行时，少一层会腐烂的东西。
 *
 * 「可机检」不是事后附加的：表格带 `data-window` / `data-view` / `data-key` / `data-metric`
 * 属性，所以 e2e 能直接拿 HTML 里某一格的数值和 CSV 对应行对账，而不必去解析屏幕文本。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXPORT_METRICS, EXPORT_VIEW_ORDER } from './snapshot.ts';
import type { BreakdownView } from '../index.ts';
import type { ExportMetric, ExportSnapshot } from './snapshot.ts';
import type { RunMeta } from './meta.ts';
import { formatCsvNumber } from './csv.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

/** 读同目录的样式表（私有运行时资源，随扩展目录分发；缺失即报错，不静默出裸页面）。 */
export function loadReportStyles(): string {
	return readFileSync(join(HERE, 'template.css'), 'utf8');
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/**
 * 每日热度档位（0 = 无会话）。
 *
 * 用离散档位而不是内联渐变色：档位是类名，CSS 里定义——避免把颜色字面量写进 `.ts`
 * 被 TUI 门禁误判，也让报告的主题（深/浅）只改一个文件。
 */
function heatLevel(value: number, max: number): number {
	if (value <= 0 || max <= 0) return 0;
	return Math.min(5, Math.max(1, Math.ceil((value / max) * 5)));
}

function metaBar(meta: RunMeta): string {
	const windows = meta.windows
		.map((w) => escapeHtml(`${w.days}d (${w.from} → ${w.to})`))
		.join('<br>');
	return `<header class="meta">
  <h1>Session analytics snapshot</h1>
  <dl>
    <dt>window anchored at</dt><dd>${escapeHtml(meta.scannedAt)}</dd>
    <dt>exported at</dt><dd>${escapeHtml(meta.exportedAt)}</dd>
    <dt>windows</dt><dd>${windows}</dd>
    <dt>source</dt><dd>${escapeHtml(meta.source.sessionsRoot)}</dd>
    <dt>sessions scanned / parsed</dt><dd>${meta.source.filesScanned} / ${meta.source.sessionsParsed}</dd>
    <dt>pi version</dt><dd>${escapeHtml(meta.piVersion)}</dd>
    <dt>plugin version</dt><dd>${escapeHtml(`${meta.plugin.name} ${meta.plugin.version}`)}</dd>
    <dt>snapshot fingerprint</dt><dd>${escapeHtml(meta.fingerprint)}</dd>
  </dl>
</header>`;
}

function dailyTable(rows: ExportSnapshot['daily']): string {
	const body = rows
		.map(
			(r) => `<tr data-key="${escapeHtml(r.date)}"><th scope="row">${escapeHtml(r.date)}</th>
      <td data-metric="sessions">${r.sessions}</td>
      <td data-metric="messages">${r.messages}</td>
      <td data-metric="tokens">${r.tokens}</td>
      <td data-metric="cost">${formatCsvNumber('cost', r.cost)}</td>
      <td data-metric="calls">${r.toolCalls}</td>
      <td data-metric="skill-calls">${r.skillCalls}</td></tr>`,
		)
		.join('\n');
	return `<details><summary>daily rows (${rows.length})</summary>
<table data-table="daily">
  <thead><tr><th>date</th><th>sessions</th><th>messages</th><th>tokens</th><th>cost</th><th>tool calls</th><th>skill calls</th></tr></thead>
  <tbody>
${body}
  </tbody>
</table></details>`;
}

function viewTable(days: number, view: BreakdownView, rows: ExportSnapshot['breakdown']): string {
	const metrics = EXPORT_METRICS[view];
	const [primary] = metrics;
	// 能力视图带版本维度（ADR-0165 D6）：静态展开全部版本行；其他视图版本列恒为空串
	const hasVersion = view === 'tool' || view === 'skill';

	// 行的键序由快照给定（主 metric 降序、同 key 按版本名），这里只做去重保序，不重排
	const keys: string[] = [];
	for (const row of rows) {
		if (row.metric === primary && !keys.includes(row.key)) keys.push(row.key);
	}

	const byKeyVersion = new Map<string, Map<string, Map<ExportMetric, number>>>();
	for (const row of rows) {
		const versionKey = hasVersion ? row.version : '';
		const byVersion = byKeyVersion.get(row.key) ?? new Map<string, Map<ExportMetric, number>>();
		const bucket = byVersion.get(versionKey) ?? new Map<ExportMetric, number>();
		bucket.set(row.metric, row.value);
		byVersion.set(versionKey, bucket);
		byKeyVersion.set(row.key, byVersion);
	}

	const cellsFor = (bucket: Map<ExportMetric, number> | undefined): string =>
		metrics
			.map((m) => `<td data-metric="${m}">${formatCsvNumber(m, bucket?.get(m) ?? 0)}</td>`)
			.join('');

	const head = metrics.map((m) => `<th>${m}</th>`).join('');
	const bodyLines: string[] = [];
	for (const key of keys) {
		const byVersion = byKeyVersion.get(key);
		if (!hasVersion) {
			bodyLines.push(
				`<tr data-key="${escapeHtml(key)}"><th scope="row">${escapeHtml(key)}</th>${cellsFor(byVersion?.get(''))}</tr>`,
			);
			continue;
		}
		// 静态展开：父行合计 + 每个版本桶一行（TUI 用空格折叠，这里一次性全部展开）
		const versions = [...(byVersion?.keys() ?? [])].sort((a, b) =>
			a < b ? -1 : a > b ? 1 : 0,
		);
		const totals = new Map<ExportMetric, number>();
		for (const bucket of byVersion?.values() ?? []) {
			for (const [m, v] of bucket) totals.set(m, (totals.get(m) ?? 0) + v);
		}
		bodyLines.push(
			`<tr data-key="${escapeHtml(key)}"><th scope="row">${escapeHtml(key)}</th>${cellsFor(totals)}</tr>`,
		);
		for (const version of versions) {
			bodyLines.push(
				`<tr data-key="${escapeHtml(key)}" data-version="${escapeHtml(version)}"><th scope="row">@${escapeHtml(version)}</th>${cellsFor(byVersion?.get(version))}</tr>`,
			);
		}
	}
	const body = bodyLines.join('\n');

	return `<table data-window="${days}" data-view="${escapeHtml(view)}">
  <thead><tr><th>${escapeHtml(view)}</th>${head}</tr></thead>
  <tbody>
${body}
  </tbody>
</table>`;
}

function windowSection(days: number, meta: RunMeta, snapshot: ExportSnapshot): string {
	const win = meta.windows.find((w) => w.days === days);
	const daily = snapshot.daily.filter((r) => r.window === days);
	const max = Math.max(0, ...daily.map((r) => r.sessions));
	const heat = daily
		.map(
			(r) =>
				`<span class="lv${heatLevel(r.sessions, max)}" title="${escapeHtml(r.date)}: ${r.sessions} sessions"></span>`,
		)
		.join('');

	const views = EXPORT_VIEW_ORDER.map((view) => {
		const rows = snapshot.breakdown.filter((r) => r.window === days && r.view === view);
		return `<h3>${escapeHtml(view)}</h3>\n${viewTable(days, view, rows)}`;
	}).join('\n');

	return `<section class="window" data-window="${days}">
  <h2>${days} days — ${escapeHtml(win ? `${win.from} → ${win.to}` : '')}</h2>
  <div class="heat">${heat}</div>
  <p class="legend">one cell per day · brightness = sessions (0 = none)</p>
  ${dailyTable(daily)}
${views}
</section>`;
}

/**
 * 渲染报告。纯函数：同一快照 + 同一元数据 + 同一样式 → 同一字符串。
 */
export function renderHtmlReport(snapshot: ExportSnapshot, meta: RunMeta, styles: string): string {
	const windows = meta.windows.map((w) => w.days);
	const sections = windows.map((days) => windowSection(days, meta, snapshot)).join('\n');

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>session-analytics · ${escapeHtml(meta.exportedAt)}</title>
<style>
${styles}
</style>
</head>
<body>
${metaBar(meta)}
<main>
${sections}
</main>
<footer>session-analytics snapshot · ${escapeHtml(meta.exportedAt)} · fingerprint ${escapeHtml(meta.fingerprint)}</footer>
</body>
</html>
`;
}
