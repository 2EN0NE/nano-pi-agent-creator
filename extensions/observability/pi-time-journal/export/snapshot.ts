/**
 * 全量快照（ADR-0113 D9）：窗口 × 视图 × 合法 metric，与当前 UI 状态无关。
 *
 * 纯函数：同样输入（records + config + scannedAt）→ 逐字节相同的快照。
 * 导出函数**不接受**"当前视图/窗口"参数——一次导出就是全部维度。
 */

import path from 'node:path';
import { MINUTE_MS, localDayKey, localDayStart, shiftDayStart } from '../collect/clock.ts';
import type { RawRecord } from '../collect/types.ts';
import { DEFAULT_CONFIG, type TimeJournalConfig } from '../config/defaults.ts';
import { buildTimelines, sumCounts, type ProjectTimeline } from '../derive/episodes.ts';
import {
	applyIdleSuspect,
	classifyMinute,
	hasHumanSignal,
	MODES,
	type Mode,
} from '../derive/mode.ts';
import { buildSignalIndex, type MinuteSignal } from '../derive/signals.ts';
import type { GroupOptions } from '../derive/project.ts';

export const WINDOWS = [7, 30, 90] as const;

export type BreakdownView =
	| 'project'
	| 'label'
	| 'worktree'
	| 'mode'
	| 'tool'
	| 'skill'
	| 'model'
	| 'dow'
	| 'tod'
	| 'episode';

export const BREAKDOWN_VIEWS: readonly BreakdownView[] = [
	'project',
	'label',
	'worktree',
	'mode',
	'tool',
	'skill',
	'model',
	'dow',
	'tod',
	'episode',
];

export const METRICS_FOR_VIEW: Record<BreakdownView, readonly string[]> = {
	project: [
		'active_minutes',
		'human_minutes',
		'agent_minutes',
		'episodes',
		'agent_runs',
		'agent_turns',
	],
	label: ['episodes', 'active_minutes'],
	worktree: [
		'active_minutes',
		'human_minutes',
		'agent_minutes',
		'episodes',
		'agent_runs',
		'agent_turns',
	],
	mode: ['active_minutes'],
	tool: ['calls', 'tool_minutes', 'errors'],
	skill: ['calls'],
	model: ['gen_minutes', 'turns', 'tokens', 'cost'],
	dow: ['active_minutes', 'human_minutes', 'agent_minutes'],
	tod: ['active_minutes', 'human_minutes', 'agent_minutes'],
	episode: ['start_ms', 'end_ms', 'human_ms', 'agent_ms'],
};

export interface DailyRow {
	window: number;
	date: string;
	active_minutes: number;
	human_minutes: number;
	agent_minutes: number;
	idle_suspect_minutes: number;
	episodes: number;
	human_episodes: number;
	agent_runs: number;
	agent_turns: number;
	projects: number;
	noise_minutes: number;
	ungrouped_minutes: number;
}

export interface BreakdownRow {
	window: number;
	view: BreakdownView;
	key: string;
	metric: string;
	/** 计数/分钟为整数；`cost` 为 USD 且固定 6 位小数（唯一允许小数的 metric）。 */
	value: number;
}

export interface Snapshot {
	daily: DailyRow[];
	breakdown: BreakdownRow[];
	/** 会话标题的危险起始字符被规范化过的次数（M3：入快照前规范化，保证 CSV/HTML 逐值相等）。 */
	labelNormalized: { applied: boolean; count: number };
	/** episode key 里的 `#` 是否被替换成 `_`（true 时该 key 不可按 `#` 反解）。 */
	episodeKeyEscaped: boolean;
}

export interface SnapshotOptions {
	records: readonly RawRecord[];
	group: GroupOptions;
	config?: TimeJournalConfig;
	/** 展示用 home（导出把 home 前缀换成 `~`，避免泄漏用户名）。 */
	home: string;
	/** 窗口锚定时刻（不是导出时刻）。 */
	scannedAt: number;
	windows?: readonly number[];
}

const DOW_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function tilde(p: string, home: string): string {
	if (!home) return p;
	if (p === home) return '~';
	if (p.startsWith(`${home}${path.sep}`)) return `~${p.slice(home.length)}`;
	return p;
}

function dowOf(ts: number): string {
	const d = new Date(ts);
	const mondayIndex = (d.getDay() + 6) % 7;
	return DOW_NAMES[mondayIndex];
}

export function todOf(ts: number): string {
	const h = new Date(ts).getHours();
	if (h < 6) return 'after-midnight';
	if (h < 12) return 'morning';
	if (h < 18) return 'afternoon';
	if (h < 22) return 'evening';
	return 'night';
}

function emptyMinutes(): { active: number; human: number; agent: number } {
	return { active: 0, human: 0, agent: 0 };
}

function addMinutes(
	target: { active: number; human: number; agent: number },
	delta: { active: number; human: number; agent: number },
): void {
	target.active += delta.active;
	target.human += delta.human;
	target.agent += delta.agent;
}

/** 按 cwd 各自的分钟口径（worktree 视图用；不做归并）。 */
function perCwdTimelines(
	records: readonly RawRecord[],
	config: TimeJournalConfig,
): ProjectTimeline[] {
	return buildTimelines(records, {
		group: { noisePatterns: [], repoRootOf: (cwd) => cwd },
		config,
	});
}

/** dow / tod 桶：从分钟信号直接分桶（时间轴上的"精力分布"）。 */
function bucketByTime(
	records: readonly RawRecord[],
	config: TimeJournalConfig,
): {
	dow: Map<string, { active: number; human: number; agent: number }>;
	tod: Map<string, { active: number; human: number; agent: number }>;
} {
	const dow = new Map<string, { active: number; human: number; agent: number }>();
	const tod = new Map<string, { active: number; human: number; agent: number }>();
	const index = buildSignalIndex(records);

	for (const byMinute of index.values()) {
		const modes = new Map<number, Mode | null>();
		for (const [minute, sig] of byMinute) modes.set(minute, classifyMinute(sig));
		applyIdleSuspect(byMinute, modes, config.idleSuspectMinutes, MINUTE_MS);
		for (const [minute, mode] of modes) {
			if (mode === null) continue;
			const sig = byMinute.get(minute) as MinuteSignal;
			const delta = {
				active: 1,
				human: mode !== 'idle-suspect' && hasHumanSignal(sig) ? 1 : 0,
				agent: sig.agent ? 1 : 0,
			};
			for (const [map, key] of [
				[dow, dowOf(minute)],
				[tod, todOf(minute)],
			] as const) {
				const cell = map.get(key) ?? emptyMinutes();
				addMinutes(cell, delta);
				map.set(key, cell);
			}
		}
	}
	return { dow, tod };
}

/**
 * 公式注入防护（M3）：去掉会话标题开头的 `= + - @ TAB CR`。
 *
 * 在**进入快照之前**规范化，CSV 与 HTML 拿到同一个值，于是
 * 「同一份快照在 CSV/HTML 里逐值相等」不被破坏；不在序列化层中和。
 */
export function normalizeLabel(label: string): { value: string; normalized: boolean } {
	const cleaned = label.replace(/^[=+\-@\t\r]+/, '');
	return { value: cleaned, normalized: cleaned !== label };
}

/** `#` 是 episode key 的分隔符，必须替换；替换发生则要在 run-meta 里标记（否则 key 不可逆）。 */
function escapeKeyPart(s: string, escaped: { hit: boolean }): string {
	if (!s.includes('#')) return s;
	escaped.hit = true;
	return s.replace(/#/g, '_');
}

interface WindowContext {
	window: number;
	records: readonly RawRecord[];
	/** 带时间戳的扁平记录（桶用 `m`，其余用 `ts`）。 */
	timed: ReadonlyArray<{ r: RawRecord; ts: number }>;
	fromMs: number;
	opts: Required<Pick<SnapshotOptions, 'home' | 'scannedAt'>> & {
		config: TimeJournalConfig;
		group: GroupOptions;
	};
}

function pushRow(
	rows: BreakdownRow[],
	window: number,
	view: BreakdownView,
	key: string,
	metric: string,
	value: number,
): void {
	if (!Number.isFinite(value)) return;
	// `cost` 是唯一允许小数的 metric（USD，固定 6 位小数）；其余一律整数
	const normalized = metric === 'cost' ? Number(value.toFixed(6)) : Math.round(value);
	rows.push({ window, view, key, metric, value: normalized });
}

/** 每日序列：一天一行，窗口只切起点（同一日期在 7/30/90 下数值相同）。 */
function buildDailyRows(ctx: WindowContext): DailyRow[] {
	const rows: DailyRow[] = [];
	for (let day = 0; day < ctx.window; day++) {
		const dayStart = shiftDayStart(ctx.fromMs, day);
		const dayEnd = shiftDayStart(ctx.fromMs, day + 1);
		const dayRecords = ctx.timed
			.filter((x) => x.ts >= dayStart && x.ts < dayEnd)
			.map((x) => x.r);
		const timelines = buildTimelines(dayRecords, {
			group: ctx.opts.group,
			config: ctx.opts.config,
		});
		const counts = sumCounts(timelines);
		let noise = 0;
		let ungrouped = 0;
		for (const t of timelines) {
			if (t.kind === 'noise') noise += t.counts.activeMinutes;
			if (t.kind === 'ungrouped') ungrouped += t.counts.activeMinutes;
		}
		rows.push({
			window: ctx.window,
			date: localDayKey(dayStart),
			active_minutes: counts.activeMinutes,
			human_minutes: counts.humanMinutes,
			agent_minutes: counts.agentMinutes,
			idle_suspect_minutes: counts.idleSuspectMinutes,
			episodes: timelines.reduce((s, t) => s + t.episodes.length, 0),
			human_episodes: counts.humanEpisodes,
			agent_runs: counts.agentRuns,
			agent_turns: counts.agentTurns,
			projects: timelines.filter((t) => t.kind === 'named' && t.counts.activeMinutes > 0)
				.length,
			noise_minutes: noise,
			ungrouped_minutes: ungrouped,
		});
	}
	return rows;
}

function buildProjectRows(
	ctx: WindowContext,
	timelines: readonly ProjectTimeline[],
	out: BreakdownRow[],
): void {
	for (const t of timelines) {
		if (t.counts.activeMinutes === 0) continue;
		const key = t.kind === 'named' ? tilde(t.label, ctx.opts.home) : t.key;
		pushRow(out, ctx.window, 'project', key, 'active_minutes', t.counts.activeMinutes);
		pushRow(out, ctx.window, 'project', key, 'human_minutes', t.counts.humanMinutes);
		pushRow(out, ctx.window, 'project', key, 'agent_minutes', t.counts.agentMinutes);
		pushRow(out, ctx.window, 'project', key, 'episodes', t.episodes.length);
		pushRow(out, ctx.window, 'project', key, 'agent_runs', t.counts.agentRuns);
		pushRow(out, ctx.window, 'project', key, 'agent_turns', t.counts.agentTurns);
	}
}

function buildWorktreeRows(ctx: WindowContext, out: BreakdownRow[]): void {
	for (const t of perCwdTimelines(ctx.records, ctx.opts.config)) {
		if (t.counts.activeMinutes === 0) continue;
		const key = tilde(t.key, ctx.opts.home);
		pushRow(out, ctx.window, 'worktree', key, 'active_minutes', t.counts.activeMinutes);
		pushRow(out, ctx.window, 'worktree', key, 'human_minutes', t.counts.humanMinutes);
		pushRow(out, ctx.window, 'worktree', key, 'agent_minutes', t.counts.agentMinutes);
		pushRow(out, ctx.window, 'worktree', key, 'episodes', t.episodes.length);
		pushRow(out, ctx.window, 'worktree', key, 'agent_runs', t.counts.agentRuns);
		pushRow(out, ctx.window, 'worktree', key, 'agent_turns', t.counts.agentTurns);
	}
}

function buildModeRows(
	ctx: WindowContext,
	timelines: readonly ProjectTimeline[],
	out: BreakdownRow[],
): void {
	const minutes = new Map<Mode, number>();
	for (const t of timelines) {
		for (const ep of t.episodes) {
			for (const m of MODES) {
				minutes.set(m, (minutes.get(m) ?? 0) + ep.breakdown[m] / MINUTE_MS);
			}
		}
	}
	for (const m of MODES) {
		const v = minutes.get(m) ?? 0;
		if (v > 0) pushRow(out, ctx.window, 'mode', m, 'active_minutes', v);
	}
}

function buildCapabilityRows(ctx: WindowContext, out: BreakdownRow[]): void {
	const tools = new Map<string, { calls: number; ms: number; errors: number }>();
	const skills = new Map<string, number>();
	const models = new Map<string, { gens: number; ms: number; tokens: number; cost: number }>();
	for (const r of ctx.records) {
		if (r.t === 'tool') {
			const cell = tools.get(r.name) ?? { calls: 0, ms: 0, errors: 0 };
			cell.calls++;
			cell.ms += r.ms;
			if (r.err) cell.errors++;
			tools.set(r.name, cell);
		} else if (r.t === 'skill') {
			skills.set(r.name, (skills.get(r.name) ?? 0) + 1);
		} else if (r.t === 'gen') {
			const cell = models.get(r.model) ?? { gens: 0, ms: 0, tokens: 0, cost: 0 };
			cell.gens++;
			cell.ms += r.ms;
			cell.tokens += r.tokens ?? 0;
			cell.cost += r.cost ?? 0;
			models.set(r.model, cell);
		}
	}
	for (const [name, cell] of tools) {
		pushRow(out, ctx.window, 'tool', name, 'calls', cell.calls);
		pushRow(out, ctx.window, 'tool', name, 'tool_minutes', cell.ms / MINUTE_MS);
		pushRow(out, ctx.window, 'tool', name, 'errors', cell.errors);
	}
	for (const [name, calls] of skills) pushRow(out, ctx.window, 'skill', name, 'calls', calls);
	for (const [name, cell] of models) {
		pushRow(out, ctx.window, 'model', name, 'gen_minutes', cell.ms / MINUTE_MS);
		pushRow(out, ctx.window, 'model', name, 'turns', cell.gens);
		pushRow(out, ctx.window, 'model', name, 'tokens', cell.tokens);
		pushRow(out, ctx.window, 'model', name, 'cost', cell.cost);
	}
}

/** 固定维度：桶是**封闭集**，0 值也要出现（否则消费方分不清"0 分钟"和"桶不存在"）。 */
const DOW_BUCKETS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const TOD_BUCKETS = ['after-midnight', 'morning', 'afternoon', 'evening', 'night'] as const;

function buildTimeOfDayRows(ctx: WindowContext, out: BreakdownRow[]): void {
	const { dow, tod } = bucketByTime(ctx.records, ctx.opts.config);
	for (const key of DOW_BUCKETS) {
		const v = dow.get(key) ?? emptyMinutes();
		pushRow(out, ctx.window, 'dow', key, 'active_minutes', v.active);
		pushRow(out, ctx.window, 'dow', key, 'human_minutes', v.human);
		pushRow(out, ctx.window, 'dow', key, 'agent_minutes', v.agent);
	}
	for (const key of TOD_BUCKETS) {
		const v = tod.get(key) ?? emptyMinutes();
		pushRow(out, ctx.window, 'tod', key, 'active_minutes', v.active);
		pushRow(out, ctx.window, 'tod', key, 'human_minutes', v.human);
		pushRow(out, ctx.window, 'tod', key, 'agent_minutes', v.agent);
	}
}

/** 会话标题视图：CSV 与 HTML 都带标题（L3 决定），值已规范化。 */
function buildLabelRows(
	ctx: WindowContext,
	timelines: readonly ProjectTimeline[],
	out: BreakdownRow[],
	normalized: Set<string>,
): void {
	const acc = new Map<string, { episodes: number; minutes: number }>();
	for (const t of timelines) {
		for (const ep of t.episodes) {
			if (!ep.label) continue;
			const { value, normalized: wasNormalized } = normalizeLabel(ep.label);
			if (!value) continue;
			if (wasNormalized) normalized.add(value);
			const cell = acc.get(value) ?? { episodes: 0, minutes: 0 };
			cell.episodes++;
			cell.minutes += Object.values(ep.breakdown).reduce((a, b) => a + b, 0) / MINUTE_MS;
			acc.set(value, cell);
		}
	}
	for (const [label, cell] of acc) {
		pushRow(out, ctx.window, 'label', label, 'episodes', cell.episodes);
		pushRow(out, ctx.window, 'label', label, 'active_minutes', cell.minutes);
	}
}

/** episode 明细：靠 key 编码（`<date>#<seq>#<project>#<mode>`），不新增第五个文件。 */
function buildEpisodeRows(
	ctx: WindowContext,
	timelines: readonly ProjectTimeline[],
	out: BreakdownRow[],
	escaped: { hit: boolean },
): void {
	const episodes = timelines
		.flatMap((t) => t.episodes.map((ep) => ({ t, ep })))
		.sort((a, b) => a.ep.startMs - b.ep.startMs || a.t.key.localeCompare(b.t.key));
	const seqByDay = new Map<string, number>();
	for (const { t, ep } of episodes) {
		const date = localDayKey(ep.startMs);
		const seq = seqByDay.get(date) ?? 0;
		seqByDay.set(date, seq + 1);
		const project =
			t.kind === 'named'
				? escapeKeyPart(tilde(t.label, ctx.opts.home), escaped)
				: escapeKeyPart(t.key, escaped);
		const key = `${date}#${seq}#${project}#${ep.mode}`;
		pushRow(out, ctx.window, 'episode', key, 'start_ms', ep.startMs);
		pushRow(out, ctx.window, 'episode', key, 'end_ms', ep.endMs);
		pushRow(out, ctx.window, 'episode', key, 'human_ms', ep.humanMs);
		pushRow(out, ctx.window, 'episode', key, 'agent_ms', ep.agentMs);
	}
}

function buildBreakdownRows(
	ctx: WindowContext,
	normalized: Set<string>,
	escaped: { hit: boolean },
): BreakdownRow[] {
	const out: BreakdownRow[] = [];
	const timelines = buildTimelines(ctx.records, {
		group: ctx.opts.group,
		config: ctx.opts.config,
	});
	buildProjectRows(ctx, timelines, out);
	buildWorktreeRows(ctx, out);
	buildModeRows(ctx, timelines, out);
	buildCapabilityRows(ctx, out);
	buildTimeOfDayRows(ctx, out);
	buildLabelRows(ctx, timelines, out, normalized);
	buildEpisodeRows(ctx, timelines, out, escaped);
	return out;
}

export function buildSnapshot(opts: SnapshotOptions): Snapshot {
	const config = opts.config ?? DEFAULT_CONFIG;
	const windows = opts.windows ?? WINDOWS;
	const anchorDayStart = localDayStart(opts.scannedAt);
	const daily: DailyRow[] = [];
	const breakdown: BreakdownRow[] = [];
	// 去重：同一条标题在 7/30/90 三个窗口各出现一次，计数应指"被规范化的标题数"
	const normalized = new Set<string>();
	// episode key 用 `#` 分段；项目名里含 `#` 时会被替换成 `_`，必须留痕（否则 key 不可逆）
	const escaped = { hit: false };

	const timed = opts.records.map((r) => ({ r, ts: r.t === 'b' ? r.m : r.ts }));

	for (const window of windows) {
		const fromMs = shiftDayStart(anchorDayStart, -(window - 1));
		const toMs = shiftDayStart(anchorDayStart, 1);
		const records = timed.filter((x) => x.ts >= fromMs && x.ts < toMs).map((x) => x.r);
		const ctx: WindowContext = {
			window,
			records,
			timed,
			fromMs,
			opts: { home: opts.home, scannedAt: opts.scannedAt, config, group: opts.group },
		};
		daily.push(...buildDailyRows(ctx));
		breakdown.push(...buildBreakdownRows(ctx, normalized, escaped));
	}

	return {
		daily,
		breakdown,
		labelNormalized: { applied: normalized.size > 0, count: normalized.size },
		episodeKeyEscaped: escaped.hit,
	};
}

/** 排序规则：窗口升序 → 视图声明序 → 主 metric 降序 → key 字典序（保证逐字节可复现）。 */
const PRIMARY_METRIC: Record<BreakdownView, string> = {
	project: 'active_minutes',
	label: 'episodes',
	worktree: 'active_minutes',
	mode: 'active_minutes',
	tool: 'calls',
	skill: 'calls',
	model: 'gen_minutes',
	dow: 'active_minutes',
	tod: 'active_minutes',
	episode: 'start_ms',
};

function sortDailyRows(rows: readonly DailyRow[]): DailyRow[] {
	return [...rows].sort((a, b) => a.window - b.window || a.date.localeCompare(b.date));
}

/** 把一个 (window, view) 分组排成：key 按主 metric 降序 → metric 按视图声明序。 */
function orderGroup(view: BreakdownView, rows: readonly BreakdownRow[]): BreakdownRow[] {
	const byKey = new Map<string, BreakdownRow[]>();
	for (const row of rows) {
		const list = byKey.get(row.key) ?? [];
		list.push(row);
		byKey.set(row.key, list);
	}
	const primary = PRIMARY_METRIC[view];
	const metricOrder = new Map((METRICS_FOR_VIEW[view] ?? []).map((m, i) => [m, i]));
	const keys = [...byKey.keys()].sort((a, b) => {
		const pa = byKey.get(a)?.find((r) => r.metric === primary)?.value ?? 0;
		const pb = byKey.get(b)?.find((r) => r.metric === primary)?.value ?? 0;
		return pb - pa || a.localeCompare(b);
	});
	return keys.flatMap((key) =>
		[...(byKey.get(key) ?? [])].sort(
			(x, y) => (metricOrder.get(x.metric) ?? 99) - (metricOrder.get(y.metric) ?? 99),
		),
	);
}

function sortBreakdownRows(rows: readonly BreakdownRow[]): BreakdownRow[] {
	const viewOrder = new Map(BREAKDOWN_VIEWS.map((v, i) => [v, i]));
	const windows = [...new Set(rows.map((r) => r.window))].sort((a, b) => a - b);
	const views = [...new Set(rows.map((r) => r.view))].sort(
		(a, b) => (viewOrder.get(a) ?? 99) - (viewOrder.get(b) ?? 99),
	);
	const grouped = new Map<string, BreakdownRow[]>();
	for (const row of rows) {
		const k = `${row.window}\u0000${row.view}`;
		const list = grouped.get(k) ?? [];
		list.push(row);
		grouped.set(k, list);
	}
	const out: BreakdownRow[] = [];
	for (const w of windows) {
		for (const v of views) {
			const group = grouped.get(`${w}\u0000${v}`);
			if (group) out.push(...orderGroup(v, group));
		}
	}
	return out;
}

export function sortSnapshot(snapshot: Snapshot): Snapshot {
	return {
		daily: sortDailyRows(snapshot.daily),
		breakdown: sortBreakdownRows(snapshot.breakdown),
		labelNormalized: snapshot.labelNormalized,
		episodeKeyEscaped: snapshot.episodeKeyEscaped,
	};
}
