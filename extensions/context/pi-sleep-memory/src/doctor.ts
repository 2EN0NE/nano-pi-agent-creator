import { join } from 'node:path';
import {
	CONSOLIDATION_WINDOW,
	DAY_MS,
	DOCTOR_CONTRADICTION_THRESHOLD,
	DOCTOR_DUPLICATE_THRESHOLD,
	KIND_STALE_WEEKS,
	KIND_UNUSED_WEEKS,
	NEVER_SERVED_DAYS,
	SERVED_IGNORED_MIN_SESSIONS,
	WEEK_MS,
} from './limits.ts';
import {
	isCandidateKept,
	listAllMemories,
	listCandidates,
	listMemories,
	listQuarantine,
	readCapture,
	summarizeServed,
} from './store.ts';
import { setSimilarity, tokens } from './text.ts';
import { resolveProjectAnchor } from './project.ts';
import type { CaptureRecord, Candidate, FormalMemory, MemoryKind } from './types.ts';

export type FindingKind =
	| 'duplicate'
	| 'contradiction'
	| 'dangling-supersede'
	| 'window-overflow'
	| 'stale-candidate-unrediscovered'
	| 'never-served-candidate'
	| 'served-ignored'
	| 'quarantine';

export interface Finding {
	kind: FindingKind;
	/** 紧急度分数：可恶化的问题（积压、被服务无回应）为 2，其余信息性发现为 0 或 1（ADR-0185 D8）。 */
	severity: number;
	detail: string;
	ids: string[];
	/** 可直接执行的处置命令（如 `supersede old new`）。 */
	command?: string;
	memoryKind?: MemoryKind;
	thresholdWeeks?: number;
}

export interface DoctorReport {
	at: string;
	findings: Finding[];
	/** 按 kind 的发现计数，供概览与状态展示。 */
	counts: Partial<Record<FindingKind, number>>;
	/** 全部发现的紧急度总分（间隔豁免判据）。 */
	urgency: number;
}

const CORRECTION_MARKERS =
	/不再|改为|改成|取消|取代|替代|换成|纠正|更正|作废|no longer|instead of|replaced by|not anymore|no more/iu;

const FINDING_CAP = 20;

function ageOf(iso: string, now: Date): number {
	const t = Date.parse(iso);
	return Number.isNaN(t) ? 0 : now.getTime() - t;
}

function projectOf(record: Candidate | FormalMemory): string | null {
	return record.project ? record.project : null;
}

function hasCorrectionMarker(text: string): boolean {
	return CORRECTION_MARKERS.test(text);
}

function clockOf(record: Candidate | FormalMemory): string {
	if ('createdAt' in record) return record.eventAt ?? record.createdAt;
	return record.eventAt ?? record.approvedAt;
}

type TokenCache = Map<string, Set<string>>;

function tokensFor(text: string, cache: TokenCache): Set<string> {
	let value = cache.get(text);
	if (!value) {
		value = tokens(text);
		cache.set(text, value);
	}
	return value;
}

interface PreparedRecord {
	record: Candidate | FormalMemory;
	tokens: Set<string>;
	scope: string | null;
	marker: boolean;
	clock: string;
}

function prepareRecords(
	records: Array<Candidate | FormalMemory>,
	cache: TokenCache,
): PreparedRecord[] {
	return records.map((record) => ({
		record,
		tokens: tokensFor(record.text, cache),
		scope: projectOf(record) ? resolveProjectAnchor(projectOf(record)!) : null,
		marker: hasCorrectionMarker(record.text),
		clock: clockOf(record),
	}));
}

/** 是否有相似材料重新出现。`project === null` 表示个人全局记忆：跨项目匹配（找不到项目就无从判定）。
 *  注意：采集材料按保留期（默认 7 天）过期清理，本检查只能看到当前留存的材料，
 *  因此不能断言「整个阈值窗口内从未重新出现」——outcome 只描述「留存材料中未见再学习」。 */
function relearnedAfter(
	captures: readonly CaptureRecord[],
	text: string,
	project: string | null,
	sinceIso: string,
	cache: TokenCache,
): boolean {
	const since = Date.parse(sinceIso);
	const target = tokensFor(text, cache);
	return captures.some((record) => {
		if (
			project !== null &&
			resolveProjectAnchor(record.project) !== resolveProjectAnchor(project)
		)
			return false;
		if (Date.parse(record.at) < since) return false;
		return setSimilarity(target, tokensFor(record.text, cache)) >= 0.3;
	});
}

function duplicateFindings(records: Array<Candidate | FormalMemory>, cache: TokenCache): Finding[] {
	const items = prepareRecords(records, cache);
	const findings: Finding[] = [];
	for (let i = 0; i < items.length && findings.length < FINDING_CAP; i += 1) {
		for (let j = i + 1; j < items.length && findings.length < FINDING_CAP; j += 1) {
			const a = items[i]!;
			const b = items[j]!;
			if (a.scope !== b.scope) continue;
			const score = setSimilarity(a.tokens, b.tokens);
			if (score < DOCTOR_DUPLICATE_THRESHOLD) continue;
			const [older, newer] = a.clock <= b.clock ? [a.record, b.record] : [b.record, a.record];
			findings.push({
				kind: 'duplicate',
				severity: 0,
				detail: `近似重复：${a.record.id} 与 ${b.record.id}（相似度 ${score.toFixed(2)}）`,
				ids: [a.record.id, b.record.id],
				command: `supersede ${older.id} ${newer.id}`,
			});
		}
	}
	return findings;
}

function contradictionFindings(
	records: Array<Candidate | FormalMemory>,
	cache: TokenCache,
): Finding[] {
	const items = prepareRecords(records, cache);
	const findings: Finding[] = [];
	for (let i = 0; i < items.length && findings.length < FINDING_CAP; i += 1) {
		for (let j = i + 1; j < items.length && findings.length < FINDING_CAP; j += 1) {
			const a = items[i]!;
			const b = items[j]!;
			if (a.scope !== b.scope) continue;
			if (!a.marker && !b.marker) continue;
			const score = setSimilarity(a.tokens, b.tokens);
			if (score < DOCTOR_CONTRADICTION_THRESHOLD) continue;
			// 带更正措辞的一条应作为「取代方」（newer），不能只按钟点定方向：
			// 带所述时刻（eventAt）的更正候选可能钟点更早，按钟点排会建议把更正方取代掉。
			let older: Candidate | FormalMemory;
			let newer: Candidate | FormalMemory;
			if (a.marker !== b.marker) {
				[older, newer] = a.marker ? [b.record, a.record] : [a.record, b.record];
			} else {
				[older, newer] = a.clock <= b.clock ? [a.record, b.record] : [b.record, a.record];
			}
			const markerNote = a.marker && b.marker ? '两者都带更正措辞' : '后者带更正措辞';
			findings.push({
				kind: 'contradiction',
				severity: 1,
				detail: `可能矛盾：${older.id} 与 ${newer.id}（相似度 ${score.toFixed(2)}，${markerNote}）`,
				ids: [older.id, newer.id],
				command: `supersede ${older.id} ${newer.id}`,
			});
		}
	}
	return findings;
}

function danglingFindings(records: Array<Candidate | FormalMemory>): Finding[] {
	const ids = new Set(records.map((item) => item.id));
	const findings: Finding[] = [];
	for (const record of records) {
		if (record.supersededBy && !ids.has(record.supersededBy)) {
			findings.push({
				kind: 'dangling-supersede',
				severity: 0,
				detail: `${record.id} 的取代指针指向不存在的记录 ${record.supersededBy}`,
				ids: [record.id],
			});
		}
		if (record.supersedes && !ids.has(record.supersedes)) {
			findings.push({
				kind: 'dangling-supersede',
				severity: 0,
				detail: `${record.id} 的取代来源指向不存在的记录 ${record.supersedes}`,
				ids: [record.id],
			});
		}
	}
	return findings;
}

function windowOverflowFindings(root: string): Finding[] {
	const captures = readCapture(root);
	const byProject = new Map<string, CaptureRecord[]>();
	for (const record of captures) {
		const key = resolveProjectAnchor(record.project);
		const list = byProject.get(key) ?? [];
		list.push(record);
		byProject.set(key, list);
	}
	const findings: Finding[] = [];
	for (const [project, records] of byProject) {
		const overflow = records.length - CONSOLIDATION_WINDOW;
		if (overflow <= 0) continue;
		findings.push({
			kind: 'window-overflow',
			severity: 2,
			detail: `项目 ${project} 有 ${overflow} 条采集材料超出一轮整理窗口（${CONSOLIDATION_WINDOW} 条），本次整理不会读到`,
			ids: [],
			thresholdWeeks: undefined,
		});
	}
	return findings;
}

function candidateFindings(root: string, now: Date, cache: TokenCache): Finding[] {
	const candidates = listCandidates(root);
	const captures = readCapture(root);
	const served = summarizeServed(root);
	const findings: Finding[] = [];
	for (const candidate of candidates) {
		if (candidate.status !== 'pending') continue;
		if (isCandidateKept(candidate, now)) continue;
		const age = ageOf(candidate.createdAt, now);
		const kind = candidate.kind;
		const staleWeeks = KIND_STALE_WEEKS[kind];
		const unusedWeeks = KIND_UNUSED_WEEKS[kind];
		const servedSummary = served.get(candidate.id);
		// 候选按 ADR-0182 D3 不进入上下文，两处判据（14 天提示 与 kind 未服务窗口）必然同时命中；
		// 合并成一条发现：越过 kind 窗口后升级成按 kind 阈值的那条，同一候选只被点名一次。
		if ((servedSummary?.sessions ?? 0) === 0) {
			if (age >= unusedWeeks * WEEK_MS) {
				findings.push({
					kind: 'never-served-candidate',
					severity: 1,
					detail: `${candidate.id}（${kind}）超过未服务阈值 ${unusedWeeks} 周`,
					ids: [candidate.id],
					memoryKind: kind,
					thresholdWeeks: unusedWeeks,
				});
			} else if (age >= NEVER_SERVED_DAYS * DAY_MS) {
				findings.push({
					kind: 'never-served-candidate',
					severity: 1,
					detail: `${candidate.id}（${kind}）已存在 ${Math.floor(age / DAY_MS)} 天，从未被任何会话取用`,
					ids: [candidate.id],
					memoryKind: kind,
					thresholdWeeks: Math.round((NEVER_SERVED_DAYS / 7) * 10) / 10,
				});
			}
		}
		if (
			age >= staleWeeks * WEEK_MS &&
			!relearnedAfter(captures, candidate.text, candidate.project, candidate.createdAt, cache)
		) {
			findings.push({
				kind: 'stale-candidate-unrediscovered',
				severity: 1,
				detail: `${candidate.id}（${kind}）已存在 ${staleWeeks} 周，留存材料中未见相似再学习（仅基于当前留存的采集材料判断）`,
				ids: [candidate.id],
				memoryKind: kind,
				thresholdWeeks: staleWeeks,
			});
		}
	}
	return findings;
}

function servedIgnoredFindings(root: string, now: Date, cache: TokenCache): Finding[] {
	const memories = listMemories(root, now);
	const served = summarizeServed(root);
	const captures = readCapture(root);
	const findings: Finding[] = [];
	for (const memory of memories) {
		const summary = served.get(memory.id);
		if (!summary || summary.sessions < SERVED_IGNORED_MIN_SESSIONS) continue;
		const staleWeeks = KIND_STALE_WEEKS[memory.kind];
		const age = ageOf(memory.approvedAt, now);
		if (age < (staleWeeks * WEEK_MS) / 2) continue;
		if (relearnedAfter(captures, memory.text, memory.project, memory.approvedAt, cache))
			continue;
		findings.push({
			kind: 'served-ignored',
			severity: 2,
			detail: `${memory.id}（${memory.kind}）被 ${summary.sessions} 个会话取用过但没有任何回应，已过 ${Math.floor(age / DAY_MS)} 天（无再学习判据仅基于留存的采集材料）`,
			ids: [memory.id],
			memoryKind: memory.kind,
			thresholdWeeks: Math.round(staleWeeks / 2),
		});
	}
	return findings;
}

function quarantineFindings(root: string): Finding[] {
	const entries = listQuarantine(root);
	if (!entries.length) return [];
	return [
		{
			kind: 'quarantine',
			severity: 0,
			detail: `隔离区有 ${entries.length} 条待人工查看的脱敏摘录（不自动释放）`,
			ids: entries.map((entry) => entry.id),
		},
	];
}

/**
 * 体检（ADR-0185 D1）：只读。不取代、不删除、不合并、不解除隔离、不改任何状态。
 * 所有阈值是按 kind 区分的代码内常量（见 limits.ts）。
 */
export function runDoctor(root: string, now = new Date()): DoctorReport {
	const candidates = listCandidates(root);
	const pending = candidates.filter((candidate) => candidate.status === 'pending');
	const memories = listMemories(root, now);
	const records: Array<Candidate | FormalMemory> = [...pending, ...memories];
	const tokenCache: TokenCache = new Map();
	const findings: Finding[] = [
		...duplicateFindings(records, tokenCache),
		...contradictionFindings(records, tokenCache),
		...danglingFindings([...candidates, ...listAllMemories(root)]),
		...windowOverflowFindings(root),
		...candidateFindings(root, now, tokenCache),
		...servedIgnoredFindings(root, now, tokenCache),
		...quarantineFindings(root),
	];
	const counts: Partial<Record<FindingKind, number>> = {};
	for (const finding of findings) counts[finding.kind] = (counts[finding.kind] ?? 0) + 1;
	return {
		at: now.toISOString(),
		findings,
		counts,
		urgency: findings.reduce((sum, finding) => sum + finding.severity, 0),
	};
}

export function formatDoctorReport(report: DoctorReport): string {
	if (!report.findings.length) return '体检：未发现问题';
	const cliPath = join(import.meta.dirname, '..', 'cli.ts');
	const lines = [`体检：${report.findings.length} 条发现（紧急度 ${report.urgency}）`];
	for (const finding of report.findings) {
		lines.push(`  [${finding.kind}] ${finding.detail}`);
		if (finding.command) lines.push(`    可执行：node ${cliPath} ${finding.command}`);
	}
	return lines.join('\n');
}
