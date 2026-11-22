/**
 * 介入段（episode）与项目时间线（ADR-0113 D3）。
 *
 * 步骤：raw → 分钟信号 → 分类到项目 → 逐分钟形式判定 → 按 human gap 合并成段。
 * 片段精度为分钟（与分钟桶同粒度），所以 `endMs` 是"最后一个活跃分钟的下一分钟起点"。
 *
 * 三个计数互不冒充：
 *   - humanEpisodes = humanMs > 0 的段数（"我介入了几次"）
 *   - agentRuns    = Agent 分钟按 60s gap 连通后的段数（"它自主推进了几波"）
 *   - agentTurns   = journal 原生 turn 记录数（"跑了多少轮"）
 */

import { MINUTE_MS } from '../collect/clock.ts';
import type { RawRecord } from '../collect/types.ts';
import type { TimeJournalConfig } from '../config/defaults.ts';
import { classifyCwd, type GroupOptions, type ProjectKind } from './project.ts';
import { applyIdleSuspect, classifyMinute, hasHumanSignal, MODES, type Mode } from './mode.ts';
import { buildSignalIndex, mergeSignals, type MinuteSignal } from './signals.ts';

export type Precision = 'live' | 'backfill' | 'mixed';

export interface Episode {
	startMs: number;
	endMs: number;
	humanMs: number;
	agentMs: number;
	idleSuspectMs: number;
	mode: Mode;
	breakdown: Record<Mode, number>;
	/** 数据来源精度（采集期有按键/焦点，回填只有 prompt/工具/生成）。 */
	precision: Precision;
	/** 会话标题（若有），来自 journal `session_info`。 */
	label?: string;
}

export interface ProjectCounts {
	activeMinutes: number;
	humanMinutes: number;
	agentMinutes: number;
	idleSuspectMinutes: number;
	humanEpisodes: number;
	agentRuns: number;
	agentTurns: number;
}

export interface ProjectTimeline {
	key: string;
	kind: ProjectKind;
	label: string;
	episodes: Episode[];
	counts: ProjectCounts;
	/** 每个 Agent 自主段的首分钟（按起点归片用，见 ADR-0123 `D2`）。 */
	agentRunStarts: number[];
	/** 该项目下出现过的 cwd（二级 worktree）。 */
	cwds: string[];
}

export interface TimelineOptions {
	group: GroupOptions;
	config: Pick<TimeJournalConfig, 'gaps' | 'idleSuspectMinutes'>;
}

function emptyBreakdown(): Record<Mode, number> {
	const out = {} as Record<Mode, number>;
	for (const m of MODES) out[m] = 0;
	return out;
}

/**
 * Agent 分钟按 gap 连通成「自主段」，返回每段的**首分钟**。
 *
 * 返回起点而不是计数：按片统计时必须按段的起点归属（ADR-0123 `D2`），
 * 只给计数就没法跨片分摊，也没法保证「一段只算一次」。
 */
export function agentRunStarts(minutes: readonly number[], gapMs: number): number[] {
	if (minutes.length === 0) return [];
	const starts = [minutes[0]];
	for (let i = 1; i < minutes.length; i++) {
		if (minutes[i] - minutes[i - 1] > gapMs) starts.push(minutes[i]);
	}
	return starts;
}

interface LabelPoint {
	ts: number;
	name: string;
}

/**
 * 取时间上最近的一条会话标题。
 *
 * 不能只取"段结束之前"的：journal 的 `session_info` 往往在会话结束/改名时才写，
 * 于是标题常落在介入段之后（实测 e2e：段 09:00-09:05，标题 09:06）。
 * 也不能无限远：超过 12 小时的不认（避免把昨天的标题挂到今天）。
 */
function pickLabel(labels: readonly LabelPoint[], endMs: number): string | undefined {
	const WINDOW = 12 * 60 * 60 * 1000;
	let best: LabelPoint | undefined;
	let bestDist = Number.POSITIVE_INFINITY;
	for (const l of labels) {
		const dist = Math.abs(l.ts - endMs);
		if (dist > WINDOW) continue;
		if (dist < bestDist || (dist === bestDist && best && l.ts < best.ts)) {
			best = l;
			bestDist = dist;
		}
	}
	return best?.name;
}

function buildEpisodes(
	signals: Map<number, MinuteSignal>,
	modes: Map<number, Mode | null>,
	humanGapMs: number,
	labels: readonly LabelPoint[] = [],
): Episode[] {
	const active = [...modes.entries()]
		.filter(([, m]) => m !== null)
		.map(([minute]) => minute)
		.sort((a, b) => a - b);
	if (active.length === 0) return [];

	const episodes: Episode[] = [];
	let start = active[0];
	let prev = active[0];
	const flush = (endMinute: number): void => {
		const breakdown = emptyBreakdown();
		let humanMs = 0;
		let agentMs = 0;
		let idleSuspectMs = 0;
		let liveMinutes = 0;
		let backfillMinutes = 0;
		for (let m = start; m <= endMinute; m += MINUTE_MS) {
			const mode = modes.get(m) ?? null;
			const sig = signals.get(m);
			if (!sig) continue;
			if (mode) breakdown[mode] += MINUTE_MS;
			if (sig.agent) agentMs += MINUTE_MS;
			if (mode === 'idle-suspect') idleSuspectMs += MINUTE_MS;
			else if (hasHumanSignal(sig)) humanMs += MINUTE_MS;
			if (sig.live) liveMinutes++;
			if (sig.backfill) backfillMinutes++;
		}
		const precision: Precision =
			liveMinutes > 0 && backfillMinutes > 0
				? 'mixed'
				: backfillMinutes > 0
					? 'backfill'
					: 'live';
		let mode: Mode = MODES[0];
		for (const m of MODES) if (breakdown[m] > breakdown[mode]) mode = m;
		episodes.push({
			startMs: start,
			endMs: endMinute + MINUTE_MS,
			humanMs,
			agentMs,
			idleSuspectMs,
			mode,
			breakdown,
			precision,
			label: pickLabel(labels, endMinute + MINUTE_MS),
		});
	};

	for (const minute of active.slice(1)) {
		if (minute - prev > humanGapMs) {
			flush(prev);
			start = minute;
		}
		prev = minute;
	}
	flush(prev);
	return episodes;
}

export function buildTimelines(
	records: readonly RawRecord[],
	opts: TimelineOptions,
): ProjectTimeline[] {
	const signals = buildSignalIndex(records);
	const humanGapMs = opts.config.gaps.humanMinutes * MINUTE_MS;
	const idleThreshold = opts.config.idleSuspectMinutes;

	// cwd → 项目
	const projectOf = new Map<string, { key: string; kind: ProjectKind; label: string }>();
	const byProject = new Map<
		string,
		{ meta: { key: string; kind: ProjectKind; label: string }; cwds: string[] }
	>();
	for (const cwd of signals.keys()) {
		const meta = classifyCwd(cwd, opts.group);
		projectOf.set(cwd, meta);
		let entry = byProject.get(meta.key);
		if (!entry) {
			entry = { meta: { key: meta.key, kind: meta.kind, label: meta.label }, cwds: [] };
			byProject.set(meta.key, entry);
		}
		entry.cwds.push(cwd);
	}

	const turnsByProject = new Map<string, number>();
	const labelsByProject = new Map<string, LabelPoint[]>();
	for (const r of records) {
		if (r.t === 'turn') {
			const meta = projectOf.get(r.cwd) ?? classifyCwd(r.cwd, opts.group);
			turnsByProject.set(meta.key, (turnsByProject.get(meta.key) ?? 0) + 1);
			continue;
		}
		if (r.t === 'label') {
			const meta = projectOf.get(r.cwd) ?? classifyCwd(r.cwd, opts.group);
			const list = labelsByProject.get(meta.key) ?? [];
			list.push({ ts: r.ts, name: r.name });
			labelsByProject.set(meta.key, list);
		}
	}

	const out: ProjectTimeline[] = [];
	for (const [key, entry] of byProject) {
		const merged = mergeSignals(entry.cwds.map((cwd) => signals.get(cwd) ?? new Map()));
		const modes = new Map<number, Mode | null>();
		for (const [minute, sig] of merged) modes.set(minute, classifyMinute(sig));
		applyIdleSuspect(merged, modes, idleThreshold, MINUTE_MS);
		const episodes = buildEpisodes(merged, modes, humanGapMs, labelsByProject.get(key) ?? []);

		const agentMinutes = [...merged.entries()]
			.filter(([, sig]) => sig.agent)
			.map(([minute]) => minute)
			.sort((a, b) => a - b);

		const runStarts = agentRunStarts(agentMinutes, opts.config.gaps.agentSeconds * 1000);

		const counts: ProjectCounts = {
			activeMinutes: [...modes.values()].filter((m) => m !== null).length,
			humanMinutes: Math.round(episodes.reduce((s, e) => s + e.humanMs, 0) / MINUTE_MS),
			agentMinutes: Math.round(episodes.reduce((s, e) => s + e.agentMs, 0) / MINUTE_MS),
			idleSuspectMinutes: Math.round(
				episodes.reduce((s, e) => s + e.idleSuspectMs, 0) / MINUTE_MS,
			),
			humanEpisodes: episodes.filter((e) => e.humanMs > 0).length,
			agentRuns: runStarts.length,
			agentTurns: turnsByProject.get(key) ?? 0,
		};

		out.push({
			key,
			kind: entry.meta.kind,
			label: entry.meta.label,
			episodes,
			counts,
			agentRunStarts: runStarts,
			cwds: entry.cwds,
		});
	}

	out.sort(
		(a, b) =>
			(a.kind === 'named' ? 0 : 1) - (b.kind === 'named' ? 0 : 1) ||
			b.counts.activeMinutes - a.counts.activeMinutes ||
			a.key.localeCompare(b.key),
	);
	return out;
}

export function sumCounts(timelines: readonly ProjectTimeline[]): ProjectCounts {
	const total: ProjectCounts = {
		activeMinutes: 0,
		humanMinutes: 0,
		agentMinutes: 0,
		idleSuspectMinutes: 0,
		humanEpisodes: 0,
		agentRuns: 0,
		agentTurns: 0,
	};
	for (const t of timelines) {
		total.activeMinutes += t.counts.activeMinutes;
		total.humanMinutes += t.counts.humanMinutes;
		total.agentMinutes += t.counts.agentMinutes;
		total.idleSuspectMinutes += t.counts.idleSuspectMinutes;
		total.humanEpisodes += t.counts.humanEpisodes;
		total.agentRuns += t.counts.agentRuns;
		total.agentTurns += t.counts.agentTurns;
	}
	return total;
}
