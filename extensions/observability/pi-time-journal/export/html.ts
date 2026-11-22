/**
 * 静态报告（单文件、零 JS、无外部请求、离线双击可读）。
 *
 * 顶部必须自述出处（导出时间 / 锚定时刻 / 窗口 / 数据源 / 计数 / 版本 / 指纹 / gaps / 噪声比），
 * 不允许要求读者去翻旁边的 JSON。颜色只来自 `template.css`。
 */

import {
	BREAKDOWN_VIEWS,
	METRICS_FOR_VIEW,
	windowLabel,
	windowRank,
	type BreakdownRow,
	type DailyRow,
	type Snapshot,
} from './snapshot.ts';

export interface HtmlOptions {
	snapshot: Snapshot;
	styles: string;
	meta: Record<string, unknown>;
	/** 标题后缀（如 `~` 化的数据源路径）。 */
	title?: string;
}

function esc(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

function fmt(metric: string, value: number): string {
	return metric === 'cost' ? value.toFixed(6) : String(Math.round(value));
}

function heatLevel(value: number, max: number): number {
	if (value <= 0 || max <= 0) return 0;
	const ratio = value / max;
	if (ratio <= 0.25) return 1;
	if (ratio <= 0.5) return 2;
	if (ratio <= 0.75) return 3;
	if (ratio < 1) return 4;
	return 5;
}

function heatStrip(rows: readonly DailyRow[], window: number | string): string {
	const days = rows.filter((r) => r.window === window);
	const max = days.reduce((m, r) => Math.max(m, r.active_minutes), 0);
	const cells = days
		.map((r) => {
			const lv = heatLevel(r.active_minutes, max);
			const cls = lv > 0 ? ` class="lv${lv}"` : '';
			return `<span${cls} title="${esc(r.date)} · ${r.active_minutes} 分钟 · ${r.human_minutes} 我 / ${r.agent_minutes} 它"></span>`;
		})
		.join('');
	return `<div class="heat" data-window="${window}">${cells}</div>
<div class="legend">每格一天（左旧右新）；深浅按活跃分钟分 5 档；悬停看当日数值。</div>`;
}

function dailyTable(rows: readonly DailyRow[], window: number | string): string {
	const days = rows.filter((r) => r.window === window).slice(-14);
	const head = [
		'date',
		'active_minutes',
		'human_minutes',
		'agent_minutes',
		'idle_suspect_minutes',
		'human_episodes',
		'agent_runs',
		'agent_turns',
		'projects',
	]
		.map((m) => `<th class="num">${m}</th>`)
		.join('');
	const body = days
		.map(
			(r) =>
				`<tr data-window="${r.window}" data-date="${esc(r.date)}"><td>${esc(r.date)}</td>` +
				[
					r.active_minutes,
					r.human_minutes,
					r.agent_minutes,
					r.idle_suspect_minutes,
					r.human_episodes,
					r.agent_runs,
					r.agent_turns,
					r.projects,
				]
					.map((v) => `<td class="num">${v}</td>`)
					.join('') +
				'</tr>',
		)
		.join('');
	return `<h3>最近 14 天</h3><table><thead><tr><th>date</th>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function viewTable(
	rows: readonly BreakdownRow[],
	window: number | string,
	view: string,
	partial: ReadonlySet<string> = new Set(),
): string {
	const filtered = rows.filter((r) => r.window === window && r.view === view);
	if (filtered.length === 0) return '';
	const metrics = METRICS_FOR_VIEW[view as keyof typeof METRICS_FOR_VIEW] ?? [];
	const byKey = new Map<string, Map<string, number>>();
	for (const r of filtered) {
		const cell = byKey.get(r.key) ?? new Map<string, number>();
		cell.set(r.metric, r.value);
		byKey.set(r.key, cell);
	}
	const head = metrics.map((m) => `<th class="num">${esc(m)}</th>`).join('');
	const body = [...byKey.entries()]
		.map(([key, cell]) => {
			const tds = metrics
				.map((m) => {
					const v = cell.get(m);
					const text = v === undefined ? '' : fmt(m, v);
					return `<td class="num" data-metric="${esc(m)}">${text}</td>`;
				})
				.join('');
			// 不完整周期必须**可见**（ADR-0122 D4）：静默出残缺片等于造假的拐点
			const mark =
				view === 'period' && partial.has(key)
					? ' <span class="legend">截至目前</span>'
					: '';
			return `<tr data-window="${window}" data-view="${esc(view)}" data-key="${esc(key)}"><td><code>${esc(key)}</code>${mark}</td>${tds}</tr>`;
		})
		.join('');
	return `<h3>${esc(view)}</h3><table><thead><tr><th>key</th>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function metaBlock(meta: Record<string, unknown>): string {
	const entries: Array<[string, string]> = [];
	const push = (k: string, v: unknown): void => {
		if (v === undefined || v === null) return;
		entries.push([k, typeof v === 'string' ? v : JSON.stringify(v)]);
	};
	push('导出时间 (exportedAt)', meta.exportedAt);
	push('锚定时刻 (scannedAt)', meta.scannedAt);
	push('窗口', meta.windows);
	push('数据源', meta.source);
	push('插件', meta.plugin);
	push('pi 版本', meta.piVersion);
	push('指纹 (fingerprint)', meta.fingerprint);
	push('gaps', meta.gaps);
	push('噪声占比', meta.noiseRatio);
	push('未归组占比', meta.ungroupedRatio);
	push('标题规范化', meta.labelNormalized);
	// 覆盖缺口必须显式可见（ADR-0122 `D6`）：静默空片会被读成「那几个月没干活」
	const shortfall = Number(
		(meta.source as { coverageShortfallDays?: number } | undefined)?.coverageShortfallDays ?? 0,
	);
	if (shortfall > 0) push('历史覆盖缺口 (coverageShortfallDays)', `${shortfall} 天`);
	return `<div class="meta">${entries
		.map(([k, v]) => `<div><b>${esc(k)}</b> ${esc(v)}</div>`)
		.join('')}</div>`;
}

export function renderHtmlReport(opts: HtmlOptions): string {
	const { snapshot, meta } = opts;
	const fingerprint = String(meta.fingerprint ?? '');
	// `run-meta.periods[]` 是完整的唯一来源（CSV 不加列）：这里只做呈现
	const partial = new Set(
		((meta.periods as { id: string; complete: boolean }[] | undefined) ?? [])
			.filter((s) => !s.complete)
			.map((s) => s.id),
	);
	// 窗口集合必须从 daily ∪ breakdown 取：日历档不进 daily.csv，只从 daily 取会让
	// `view=period` 在报告里整段消失（ADR-0122 D2）。
	const windows = [
		...new Set([
			...snapshot.daily.map((r) => r.window),
			...snapshot.breakdown.map((r) => r.window),
		]),
	].sort((a, b) => windowRank(a) - windowRank(b));

	const sections = windows
		.map((w) => {
			const tables = BREAKDOWN_VIEWS.map((v) =>
				viewTable(snapshot.breakdown, w, v, partial),
			).join('');
			const hasDaily = snapshot.daily.some((r) => r.window === w);
			return `<section data-window="${w}">
<h2>${esc(windowLabel(w))}</h2>
${hasDaily ? heatStrip(snapshot.daily, w) : ''}
${hasDaily ? dailyTable(snapshot.daily, w) : ''}
${tables}
</section>`;
		})
		.join('\n');

	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>pi-time-journal${opts.title ? ` · ${esc(opts.title)}` : ''}</title>
<style>${opts.styles}</style>
</head>
<body>
<h1>pi-time-journal${opts.title ? ` · ${esc(opts.title)}` : ''}</h1>
<p class="legend">人（我）与 Agent（它）是两套并列口径，不相加；「形式」见每张表的 mode 视图。</p>
${metaBlock(meta)}
${sections}
<footer>fingerprint <code>${esc(fingerprint)}</code> · 本文件零脚本、无外部请求，可离线双击打开。</footer>
</body>
</html>
`;
}
