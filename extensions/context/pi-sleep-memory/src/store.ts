import {
	appendFileSync,
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { dataDir, ensurePrivateDir, loadUserConfig, writePrivateFile } from './config.ts';
import { resolveProjectAnchor } from './project.ts';
import { WEEK_MS } from './limits.ts';
import { cleanTags, findSimilar, findSimilarAll, hashText } from './text.ts';
import type {
	Candidate,
	CaptureRecord,
	FormalMemory,
	MemoryKind,
	RunRecord,
	SleepConfig,
	StoreState,
} from './types.ts';

const SAFE_ID = /^[A-Za-z0-9._:-]{1,96}$/;

export function assertSafeId(id: string): string {
	if (!SAFE_ID.test(id) || id.includes('..')) throw new Error(`unsafe identifier: ${id}`);
	return id;
}

export function assertInside(root: string, path: string): string {
	const base = resolve(root);
	const target = resolve(path);
	if (target !== base && !target.startsWith(`${base}${sep}`))
		throw new Error('path escapes data root');
	return target;
}

export function layout(root: string) {
	const base = dataDir(root);
	return {
		root: base,
		capture: join(base, 'capture.jsonl'),
		candidates: join(base, 'candidates.json'),
		memories: join(base, 'memories.json'),
		state: join(base, 'state.json'),
		lock: join(base, 'run.lock'),
		/** 单次读-改-写的互斥锁（与 run.lock 分开：后者覆盖整轮整理，含最长 60 秒的模型调用）。 */
		storeLock: join(base, 'store.lock'),
		/** ADR-0185 D3：注入记账只追加，不在注入路径重写整文件。 */
		served: join(base, 'served.jsonl'),
		/** ADR-0185 D6：隔离区只存脱敏摘录，原文不落盘。 */
		quarantine: join(base, 'quarantine.jsonl'),
		reports: join(root, 'reports'),
		logs: join(root, 'logs'),
		runs: join(root, 'logs', 'runs.jsonl'),
		events: join(root, 'logs', 'events.jsonl'),
	};
}

export function ensureStore(root: string): void {
	ensurePrivateDir(root);
	ensurePrivateDir(layout(root).root);
}

const STORE_LOCK_WAIT_MS = 2_000;
const STORE_LOCK_STALE_MS = 30_000;
const heldStoreLocks = new Set<string>();

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 数据文件的读-改-写互斥（跨进程；ADR-0185：candidates/memories/state 都是「读全量→改→原子替换」，
 * 夜间整理进程与 TUI/采集路径并发写会互相覆盖）。同一进程内可重入，嵌套调用不会自锁。
 * 临界区只有一次读写，拿不到锁就大声失败（`store-locked`），不静默丢写。
 */
export function withStoreLock<T>(root: string, fn: () => T): T {
	ensureStore(root);
	const path = assertInside(root, layout(root).storeLock);
	if (heldStoreLocks.has(path)) return fn();
	const started = Date.now();
	for (;;) {
		try {
			const fd = openSync(path, 'wx', 0o600);
			writeFileSync(
				fd,
				JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), // config-exempt: store lock metadata
			);
			closeSync(fd);
			break;
		} catch (error) {
			const err = error as NodeJS.ErrnoException;
			if (err.code !== 'EEXIST') throw error;
			try {
				if (Date.now() - statSync(path).mtimeMs > STORE_LOCK_STALE_MS) unlinkSync(path);
			} catch {
				/* 另一个进程刚好释放：继续重试即可 */
			}
			if (Date.now() - started > STORE_LOCK_WAIT_MS) throw new Error('store-locked');
			sleepSync(20);
		}
	}
	heldStoreLocks.add(path);
	try {
		return fn();
	} finally {
		heldStoreLocks.delete(path);
		try {
			unlinkSync(path);
		} catch {
			/* already released */
		}
	}
}

function readArrayFile<T>(path: string): T[] {
	if (!existsSync(path)) return [];
	const raw: unknown = JSON.parse(readFileSync(path, 'utf8')); // config-exempt: candidates/memories store, standalone entry
	if (!Array.isArray(raw)) throw new Error(`数据文件格式非法（应为数组）：${path}`);
	return raw as T[];
}

function writeArrayFile<T>(path: string, items: T[]): void {
	writePrivateFile(path, `${JSON.stringify(items, null, 2)}\n`);
}

export function readState(root: string): StoreState {
	const path = layout(root).state;
	if (!existsSync(path)) return {};
	const raw: unknown = JSON.parse(readFileSync(path, 'utf8')); // config-exempt: standalone store without pi-config runtime
	if (!raw || typeof raw !== 'object' || Array.isArray(raw))
		throw new Error(`状态文件格式非法（应为对象）：${path}`);
	return raw as StoreState;
}

export function bumpCaptureStat(
	root: string,
	key: keyof NonNullable<StoreState['captureStats']>,
	delta = 1,
): void {
	return withStoreLock(root, () => {
		const state = readState(root);
		const stats = state.captureStats ?? {
			accepted: 0,
			skippedSensitive: 0,
			skippedTooLong: 0,
			skippedUnauthorized: 0,
			skippedProgrammatic: 0,
			trimmedByCapacity: 0,
		};
		stats[key] = (stats[key] ?? 0) + delta;
		writeState(root, { captureStats: stats });
	});
}
export function writeState(root: string, patch: Partial<StoreState>): StoreState {
	return withStoreLock(root, () => {
		const next = { ...readState(root), ...patch };
		writePrivateFile(layout(root).state, `${JSON.stringify(next, null, 2)}\n`);
		return next;
	});
}

export const RUN_LOG_LIMIT = 200;
export const EVENT_LOG_LIMIT = 500;

function appendBoundedLine(dir: string, path: string, line: string, limit: number): void {
	ensurePrivateDir(dir);
	let existing: string[] = [];
	if (existsSync(path)) {
		existing = readFileSync(path, 'utf8')
			.split('\n')
			.filter((item) => item.trim() !== '');
	}
	existing.push(line);
	writePrivateFile(path, `${existing.slice(-limit).join('\n')}\n`);
}

/** 两个进程可能同时往同一份有上限日志追加，裁剪是读-改-写，需串行。 */
function appendBoundedLineLocked(dir: string, path: string, line: string, limit: number): void {
	withStoreLock(dirname(dir), () => appendBoundedLine(dir, path, line, limit));
}

/** 元数据运行日志：有上限（仅保留最近 RUN_LOG_LIMIT 条），不含材料、提示词或模型正文。 */
function appendRunLog(root: string, run: RunRecord): void {
	const paths = layout(root);
	appendBoundedLineLocked(paths.logs, paths.runs, JSON.stringify(run), RUN_LOG_LIMIT);
}

/** 诊断事件日志：request/response 形状与耗时等元数据，仅保留最近 EVENT_LOG_LIMIT 条。 */
export function appendRunEvent(root: string, event: Record<string, unknown>): void {
	const paths = layout(root);
	const entry = { at: new Date().toISOString(), ...event };
	appendBoundedLineLocked(paths.logs, paths.events, JSON.stringify(entry), EVENT_LOG_LIMIT);
}

export function recordRun(root: string, run: RunRecord): void {
	writeState(root, { lastRun: run });
	appendRunLog(root, run);
}

export function newId(prefix: string): string {
	const rand = Math.random().toString(16).slice(2, 6);
	return `${prefix}_${Date.now().toString(36)}${rand}`;
}

// ------------------------------------------------------------------ capture --

export interface CaptureInput {
	cwd: string;
	text: string;
	now?: Date;
	sessionId?: string;
	eventAt?: string;
}

/** 采集材料条数缓存：首次从文件数出来并写入 state，之后由写入/裁剪路径维护。 */
function readCaptureCount(root: string): number {
	const state = readState(root);
	if (
		typeof state.captureCount === 'number' &&
		Number.isInteger(state.captureCount) &&
		state.captureCount >= 0
	)
		return state.captureCount;
	const path = layout(root).capture;
	const count = existsSync(path)
		? readFileSync(path, 'utf8')
				.split('\n')
				.filter((line) => line.trim()).length
		: 0;
	writeState(root, { captureCount: count });
	return count;
}

export function appendCapture(
	root: string,
	input: CaptureInput,
	config: SleepConfig = loadUserConfig(root),
): { added: boolean; reason: string } {
	// 追加与容量裁剪都是读-改-写：与另一个进程的采集/整理并发时必须串行。
	return withStoreLock(root, () => {
		ensureStore(root);
		const text = input.text.trim();
		if (!text) return { added: false, reason: 'empty' };
		if (text.length > config.capture.maxChars) return { added: false, reason: 'too-long' };
		const path = assertInside(root, layout(root).capture);
		const record: CaptureRecord = {
			id: newId('r'),
			at: (input.now ?? new Date()).toISOString(),
			project: resolveProjectAnchor(input.cwd),
			text,
			source: 'user',
			kind: 'input',
			...(input.sessionId ? { sessionId: input.sessionId } : {}),
			...(input.eventAt ? { eventAt: input.eventAt } : {}),
		};
		const count = readCaptureCount(root);
		if (count < config.capture.maxEntries) {
			// 统一追加一行：每次提交都整文件重写，会让交互式 input 路径随历史线性变慢。
			appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
			writeState(root, { captureCount: count + 1 });
			return { added: true, reason: 'captured' };
		}
		// 触及容量上限才整体重写裁剪（每 maxEntries 次提交才发生一次）。
		const entries = readCapture(root);
		entries.push(record);
		let trimmed = 0;
		while (entries.length > config.capture.maxEntries) {
			entries.shift();
			trimmed += 1;
		}
		writePrivateFile(path, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
		writeState(root, { captureCount: entries.length });
		return { added: true, reason: trimmed ? `trimmed:${trimmed}` : 'captured' };
	});
}

export function readCapture(root: string): CaptureRecord[] {
	const path = layout(root).capture;
	if (!existsSync(path)) return [];
	const out: CaptureRecord[] = [];
	const lines = readFileSync(path, 'utf8').split('\n');
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		if (!line.trim()) continue;
		try {
			const item: unknown = JSON.parse(line);
			if (!item || typeof item !== 'object') throw new Error('not an object');
			out.push(item as CaptureRecord);
		} catch (error) {
			// 坏行会让下一次重写把该记录永久抹掉：大声失败而不是静默丢弃。
			throw new Error(
				`采集材料第 ${i + 1} 行解析失败 ${path}: ${error instanceof Error ? error.message : 'unknown'}`,
			);
		}
	}
	return out;
}

export function pendingCaptureFor(root: string, cwd: string): CaptureRecord[] {
	const project = resolveProjectAnchor(cwd);
	return readCapture(root).filter((record) => resolveProjectAnchor(record.project) === project);
}

export function removeCaptured(root: string, ids: readonly string[]): void {
	if (!ids.length) return;
	withStoreLock(root, () => {
		const drop = new Set(ids);
		const kept = readCapture(root).filter((record) => !drop.has(record.id));
		const path = assertInside(root, layout(root).capture);
		writePrivateFile(
			path,
			kept.length ? `${kept.map((e) => JSON.stringify(e)).join('\n')}\n` : '',
		);
		writeState(root, { captureCount: kept.length });
	});
}

// --------------------------------------------------------------- candidates --

export function listCandidates(root: string): Candidate[] {
	return readArrayFile<Candidate>(layout(root).candidates);
}

/** 所有正式记忆记录（含已撤回/已失效）——体检与审计要看全量。 */
export function listAllMemories(root: string): FormalMemory[] {
	return readArrayFile<FormalMemory>(layout(root).memories);
}

/** 有效正式记忆：已撤回（retractedAt）与已过生效截止（validUntil）不在此列。 */
export function listMemories(root: string, now = new Date()): FormalMemory[] {
	const cutoff = now.toISOString();
	return listAllMemories(root).filter(
		(memory) => !memory.retractedAt && !(memory.validUntil && memory.validUntil <= cutoff),
	);
}

export function findCandidate(root: string, id: string): Candidate | undefined {
	assertSafeId(id);
	return listCandidates(root).find((item) => item.id === id);
}

export function findMemory(root: string, id: string): FormalMemory | undefined {
	assertSafeId(id);
	return listAllMemories(root).find((item) => item.id === id);
}

export function memoryPoolFor(root: string, cwd: string, now = new Date()): FormalMemory[] {
	const project = resolveProjectAnchor(cwd);
	return listMemories(root, now).filter(
		(memory) =>
			memory.scope === 'global' ||
			(memory.project && resolveProjectAnchor(memory.project) === project),
	);
}

const SIMILAR_MEMORY_THRESHOLD = 0.3;

function similarMemoryHits(
	root: string,
	candidate: Candidate,
	limit: number,
): Array<{ memory: FormalMemory; score: number }> {
	const pool = memoryPoolFor(root, candidate.project);
	const hits = findSimilarAll(
		candidate.text,
		pool.map((memory) => ({ id: memory.id, text: memory.text })),
		SIMILAR_MEMORY_THRESHOLD,
		limit,
	);
	const byId = new Map(pool.map((memory) => [memory.id, memory]));
	return hits.flatMap((hit) => {
		const memory = byId.get(hit.entry.id);
		return memory ? [{ memory, score: hit.score }] : [];
	});
}

export function findCandidateConflict(
	root: string,
	candidate: Candidate,
): { memory: FormalMemory; score: number } | null {
	return similarMemoryHits(root, candidate, 1)[0] ?? null;
}

/** 本地检索命中的相似正式记忆（按分数从高到低），供「查看相似正式记忆」列表使用。 */
export function findSimilarMemories(root: string, candidate: Candidate, limit = 5): FormalMemory[] {
	return similarMemoryHits(root, candidate, limit).map((hit) => hit.memory);
}

export function addCandidates(
	root: string,
	items: Array<{ text: string; kind?: MemoryKind; tags?: string[]; eventAt?: string }>,
	meta: { project: string; batchId: string; now?: Date },
): Candidate[] {
	return withStoreLock(root, () => {
		ensureStore(root);
		const project = resolveProjectAnchor(meta.project);
		const all = listCandidates(root);
		// 去重只在同一项目内判定：候选与批准都是项目作用域，跨项目比对会把别的项目的
		// 同文本候选当成重复而静默丢弃。已拒绝判定（rejected）的记录只对「那一条候选」生效，
		// 不作为去重基线：否则被拒文本会永久吞掉同项目的新相近候选，而模型又看不到被拒摘要
		// （existingSummaries 排除 rejected），会反复重提并被静默丢弃。
		const existing = all.filter(
			(c) => resolveProjectAnchor(c.project) === project && c.status !== 'rejected',
		);
		const created: Candidate[] = [];
		const seenHashes = new Set(existing.map((c) => hashText(c.text)));
		for (const item of items) {
			const text = item.text.trim();
			if (text.length < 8) continue;
			const digest = hashText(text);
			if (seenHashes.has(digest)) continue;
			if (findSimilar(text, existing, 0.3)) continue;
			const tags = Array.isArray(item.tags) ? cleanTags(item.tags).slice(0, 4) : [];
			// 所述时刻按条归属（ADR-0185 D5）：只有该条候选自己的来源材料明确写出日期才记，否则留空。
			const eventAt = item.eventAt;
			const candidate: Candidate = {
				id: newId('c'),
				text,
				kind: normalizeKind(item.kind),
				project,
				createdAt: (meta.now ?? new Date()).toISOString(),
				batchId: meta.batchId,
				status: 'pending',
				...(tags.length ? { tags } : {}),
				...(eventAt ? { eventAt } : {}),
			};
			existing.push(candidate);
			all.push(candidate);
			created.push(candidate);
			seenHashes.add(digest);
		}
		if (created.length) writeArrayFile(assertInside(root, layout(root).candidates), all);
		return created;
	});
}

function normalizeKind(kind: unknown): MemoryKind {
	if (kind === 'preference' || kind === 'procedure' || kind === 'warning' || kind === 'fact')
		return kind;
	return 'fact';
}

/** 拒绝判定（ADR-0185 D2）：记可选理由，判定未解除前不可再批准；文本保留不删。 */
export function refuseCandidate(
	root: string,
	id: string,
	note?: string,
	now = new Date(),
): Candidate {
	assertSafeId(id);
	return withStoreLock(root, () => {
		const all = listCandidates(root);
		const target = all.find((item) => item.id === id);
		if (!target) throw new Error('candidate-not-found');
		if (target.status === 'approved') throw new Error('candidate-not-pending');
		target.status = 'rejected';
		target.refusedAt = now.toISOString();
		const trimmed = (note ?? '').trim();
		if (trimmed) target.note = trimmed;
		writeArrayFile(assertInside(root, layout(root).candidates), all);
		return target;
	});
}

/** 候选是否仍在暂缓窗口内（ADR-0185 D2）：窗口内不随保留期清理、也不被队列类提醒提名。 */
export function isCandidateKept(candidate: Candidate, now = new Date()): boolean {
	if (!candidate.keepUntil) return false;
	const until = Date.parse(candidate.keepUntil);
	return !Number.isNaN(until) && until > now.getTime();
}

/** 显式解除拒绝判定：候选回到待审（ADR-0185 D2）。 */
export function clearRefusal(root: string, id: string): Candidate {
	assertSafeId(id);
	return withStoreLock(root, () => {
		const all = listCandidates(root);
		const target = all.find((item) => item.id === id);
		if (!target) throw new Error('candidate-not-found');
		if (target.status !== 'rejected') throw new Error('candidate-not-refused');
		target.status = 'pending';
		delete target.note;
		delete target.refusedAt;
		writeArrayFile(assertInside(root, layout(root).candidates), all);
		return target;
	});
}

/** 暂缓（ADR-0185 D2）：不改状态、不清正文，只让队列类提醒在窗口内不提名它。 */
export function keepCandidate(
	root: string,
	id: string,
	weeks: number,
	now = new Date(),
): Candidate {
	assertSafeId(id);
	if (!Number.isFinite(weeks) || weeks <= 0) throw new Error('invalid-keep-weeks');
	return withStoreLock(root, () => {
		const all = listCandidates(root);
		const target = all.find((item) => item.id === id);
		if (!target) throw new Error('candidate-not-found');
		if (target.status !== 'pending') throw new Error('candidate-not-pending');
		target.keepUntil = new Date(now.getTime() + weeks * WEEK_MS).toISOString();
		writeArrayFile(assertInside(root, layout(root).candidates), all);
		return target;
	});
}

export function rejectCandidate(root: string, id: string, note?: string): Candidate {
	return refuseCandidate(root, id, note);
}

export function approveCandidate(
	root: string,
	id: string,
	options: { scope: 'project' | 'global'; text?: string; now?: Date },
): FormalMemory {
	assertSafeId(id);
	return withStoreLock(root, () => {
		const candidates = listCandidates(root);
		const target = candidates.find((item) => item.id === id);
		if (!target) throw new Error('candidate-not-found');
		if (target.status === 'rejected') throw new Error('candidate-refused');
		if (target.status !== 'pending') throw new Error('candidate-not-pending');
		const text = (options.text ?? target.text).trim();
		if (text.length < 8) throw new Error('candidate-too-short');
		const memory: FormalMemory = {
			id: newId('m'),
			text,
			kind: target.kind,
			scope: options.scope,
			project: options.scope === 'global' ? null : resolveProjectAnchor(target.project),
			approvedAt: (options.now ?? new Date()).toISOString(),
			originCandidate: target.id,
			...(target.tags?.length ? { tags: target.tags } : {}),
			...(target.eventAt ? { eventAt: target.eventAt } : {}),
		};
		target.status = 'approved';
		target.text = text;
		target.approvedMemoryId = memory.id;
		const memories = listAllMemories(root);
		memories.push(memory);
		// 先落正式记忆再标候选：中途失败时用户可在「正式记忆」里看到并可撤回，
		// 反序则留下「已批准但没有记忆」的不可见孤儿状态。
		writeArrayFile(assertInside(root, layout(root).memories), memories);
		writeArrayFile(assertInside(root, layout(root).candidates), candidates);
		return memory;
	});
}

/**
 * 撤回（ADR-0185 D2）：记录保留并标记撤回时刻（不再进入上下文与列表），
 * 原候选重新打开为待审——不是留在拒绝/已批准态。
 */
export function withdrawMemory(root: string, id: string, now = new Date()): FormalMemory {
	assertSafeId(id);
	return withStoreLock(root, () => {
		const memories = listAllMemories(root);
		const target = memories.find((item) => item.id === id);
		if (!target) throw new Error('memory-not-found');
		if (!target.retractedAt) target.retractedAt = now.toISOString();
		writeArrayFile(assertInside(root, layout(root).memories), memories);
		if (target.originCandidate) {
			const candidates = listCandidates(root);
			const origin = candidates.find((item) => item.id === target.originCandidate);
			// 只有候选当前确实仍指向这条记忆时才重开；重复 demote 不得把已重新批准的候选打回待审。
			if (
				origin &&
				origin.status === 'approved' &&
				(!origin.approvedMemoryId || origin.approvedMemoryId === target.id)
			) {
				origin.status = 'pending';
				delete origin.approvedMemoryId;
				writeArrayFile(assertInside(root, layout(root).candidates), candidates);
			}
		}
		return target;
	});
}

/**
 * 取代（ADR-0185 D2）：只写生效时间窗与取代指针，不改状态与正文。
 * 两条记录都可以是候选或正式记忆。
 */
export function supersedeRecords(
	root: string,
	olderId: string,
	newerId: string,
	now = new Date(),
): { older: Candidate | FormalMemory; newer: Candidate | FormalMemory } {
	assertSafeId(olderId);
	assertSafeId(newerId);
	if (olderId === newerId) throw new Error('supersede-same-id');
	const at = now.toISOString();
	const mutate = <
		T extends {
			id: string;
			validFrom?: string;
			validUntil?: string;
			supersedes?: string;
			supersededBy?: string;
		},
	>(
		list: T[],
	): { older?: T; newer?: T } => {
		const older = list.find((item) => item.id === olderId);
		const newer = list.find((item) => item.id === newerId);
		if (older) {
			older.validUntil = at;
			older.supersededBy = newerId;
		}
		if (newer) {
			newer.validFrom = at;
			newer.supersedes = olderId;
		}
		return { older, newer };
	};
	return withStoreLock(root, () => {
		const candidates = listCandidates(root);
		const memories = listAllMemories(root);
		const fromCandidates = mutate(candidates);
		const fromMemories = mutate(memories);
		const older = fromCandidates.older ?? fromMemories.older;
		const newer = fromCandidates.newer ?? fromMemories.newer;
		if (!older || !newer) throw new Error('record-not-found');
		if (fromCandidates.older || fromCandidates.newer)
			writeArrayFile(assertInside(root, layout(root).candidates), candidates);
		if (fromMemories.older || fromMemories.newer)
			writeArrayFile(assertInside(root, layout(root).memories), memories);
		return { older, newer };
	});
}

export function setCandidateQuality(root: string, id: string, quality: Candidate['quality']): void {
	withStoreLock(root, () => {
		const all = listCandidates(root);
		const target = all.find((item) => item.id === id);
		if (!target || target.status !== 'pending') return;
		target.quality = quality;
		writeArrayFile(assertInside(root, layout(root).candidates), all);
	});
}

// ------------------------------------------------------------------ retention --

export interface PurgePlan {
	captureExpired: number;
	candidatesExpired: number;
	captureKept: number;
	candidatesKept: number;
}

export function planPurge(root: string, config: SleepConfig, now = new Date()): PurgePlan {
	const captureCutoff = now.getTime() - config.capture.retentionDays * 86400_000;
	const candidateCutoff = now.getTime() - config.candidates.retentionDays * 86400_000;
	const capture = readCapture(root);
	const candidates = listCandidates(root);
	const captureExpired = capture.filter(
		(r) => Date.parse(r.at) < captureCutoff || Number.isNaN(Date.parse(r.at)),
	);
	const candidateExpired = (c: Candidate) => {
		const t = Date.parse(c.createdAt);
		return Number.isNaN(t) || t < candidateCutoff;
	};
	// 暂缓窗口内的候选不随保留期清理（ADR-0185 D2「窗口结束后提名自动恢复」；默认 8 周 > 默认保留 30 天）。
	const pendingExpired = candidates.filter(
		(c) => c.status === 'pending' && candidateExpired(c) && !isCandidateKept(c, now),
	);
	// ADR-0185 D2：已批准/已拒绝的候选记录是审计材料（撤回也要靠它把原候选重开为待审），
	// 不随保留期清理；只有尚未审过的候选按保留期过期（ADR-0183 D4）。
	return {
		captureExpired: captureExpired.length,
		candidatesExpired: pendingExpired.length,
		captureKept: capture.length - captureExpired.length,
		candidatesKept: candidates.length - pendingExpired.length,
	};
}

export function purgeExpired(root: string, config: SleepConfig, now = new Date()): PurgePlan {
	return withStoreLock(root, () => {
		const plan = planPurge(root, config, now);
		if (!plan.captureExpired && !plan.candidatesExpired) return plan;
		const captureCutoff = now.getTime() - config.capture.retentionDays * 86400_000;
		const candidateCutoff = now.getTime() - config.candidates.retentionDays * 86400_000;
		const capture = readCapture(root).filter((r) => {
			const t = Date.parse(r.at);
			return !Number.isNaN(t) && t >= captureCutoff;
		});
		// 只有未审候选会过期；已批准/已拒绝记录保留（ADR-0185 D2），暂缓窗口内的候选也不清。
		const candidates = listCandidates(root).filter((c) => {
			if (c.status !== 'pending') return true;
			if (isCandidateKept(c, now)) return true;
			const t = Date.parse(c.createdAt);
			return !Number.isNaN(t) && t >= candidateCutoff;
		});
		ensureStore(root);
		writePrivateFile(
			assertInside(root, layout(root).capture),
			capture.length ? `${capture.map((e) => JSON.stringify(e)).join('\n')}\n` : '',
		);
		writeArrayFile(assertInside(root, layout(root).candidates), candidates);
		writeState(root, { captureCount: capture.length });
		return plan;
	});
}

// --------------------------------------------------------------------- locks --

export interface LockHandle {
	release(): void;
}

export function acquireRunLock(root: string, staleMs = 30 * 60_000): LockHandle {
	ensureStore(root);
	const path = assertInside(root, layout(root).lock);
	try {
		const fd = openSync(path, 'wx', 0o600);
		writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() })); // config-exempt: run lock metadata
		closeSync(fd);
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code !== 'EEXIST') throw error;
		try {
			const age = Date.now() - statSync(path).mtimeMs;
			if (age > staleMs) {
				unlinkSync(path);
				const fd = openSync(path, 'wx', 0o600);
				writeFileSync(
					fd,
					JSON.stringify({ pid: process.pid, at: new Date().toISOString() }),
				);
				closeSync(fd);
			} else {
				throw new Error('run-locked');
			}
		} catch (inner) {
			if ((inner as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('run-locked');
			throw inner;
		}
	}
	return {
		release() {
			try {
				unlinkSync(path);
			} catch {
				/* already released */
			}
		},
	};
}

// -------------------------------------------------------------------- helpers --

export function captureCounts(root: string): { total: number } {
	return { total: readCapture(root).length };
}

export function pendingCandidateCount(root: string, cwd?: string): number {
	const project = cwd ? resolveProjectAnchor(cwd) : null;
	return listCandidates(root).filter(
		(c) => c.status === 'pending' && (!project || resolveProjectAnchor(c.project) === project),
	).length;
}

export function conflictCandidates(root: string, cwd: string): Candidate[] {
	const project = resolveProjectAnchor(cwd);
	return listCandidates(root).filter(
		(c) => c.status === 'pending' && resolveProjectAnchor(c.project) === project,
	);
}

export function formalMemoryCount(root: string, cwd?: string): number {
	return cwd ? memoryPoolFor(root, cwd).length : listMemories(root).length;
}

// ------------------------------------------------------- served accounting --

export interface ServedEntry {
	memoryId: string;
	at: string;
	sessionId: string;
}

export interface ServedSummary {
	/** 不同会话数（ADR-0185 D3 的队列判据按会话数，不按注入次数）。 */
	sessions: number;
	count: number;
	lastAt: string;
}

const SERVED_LINE_LIMIT = 20000;
const SERVED_SIZE_LIMIT = 256_000;

/**
 * ADR-0185 D3：注入记账只追加一行，不重写候选/正式记忆文件。
 * 空间上限：文件超过大小或行数上限时按行裁剪到最近一半（append-only 的留存规划）。
 * 追加成功即返回 ok:true；只有「裁剪」这一步失败时返回 ok:false + reason，交由调用方留痕
 * （本文件在独立 Node 入口下运行，不能依赖 pi-logger）。
 */
export function recordServed(
	root: string,
	memoryId: string,
	sessionId: string,
	now = new Date(),
): { ok: boolean; reason?: string } {
	assertSafeId(memoryId);
	ensureStore(root);
	const path = assertInside(root, layout(root).served);
	const line = JSON.stringify({
		memoryId,
		at: now.toISOString(),
		sessionId,
	} satisfies ServedEntry);
	// 追加与裁剪都进锁：裁剪是「读全量 → 砍半 → 原子替换」，追加若在锁外会被这份快照覆盖掉。
	withStoreLock(root, () => {
		appendFileSync(path, `${line}\n`, { mode: 0o600 });
	});
	try {
		withStoreLock(root, () => {
			const raw = readFileSync(path, 'utf8');
			const lines = raw.split('\n').filter((item) => item.trim());
			if (raw.length > SERVED_SIZE_LIMIT || lines.length > SERVED_LINE_LIMIT) {
				const keep = lines.slice(-Math.floor(lines.length / 2));
				writePrivateFile(path, `${keep.join('\n')}\n`);
			}
		});
	} catch (error) {
		// 记账已落盘，不能因此中断注入；但裁剪失败必须回传，否则无界增长无从察觉（ADR-0183 D4）。
		return { ok: false, reason: error instanceof Error ? error.message : 'served-trim-failed' };
	}
	return { ok: true };
}

export function readServed(root: string): ServedEntry[] {
	const path = layout(root).served;
	if (!existsSync(path)) return [];
	const out: ServedEntry[] = [];
	for (const line of readFileSync(path, 'utf8').split('\n')) {
		if (!line.trim()) continue;
		try {
			const item = JSON.parse(line) as ServedEntry; // config-exempt: append-only served log
			if (item && typeof item.memoryId === 'string' && typeof item.sessionId === 'string')
				out.push(item);
		} catch {
			/* 坏行跳过：这是一份可重建的计数日志，不让单行破坏整份聚合 */
		}
	}
	return out;
}

export function summarizeServed(root: string): Map<string, ServedSummary> {
	const map = new Map<string, { sessions: Set<string>; count: number; lastAt: string }>();
	for (const entry of readServed(root)) {
		const current = map.get(entry.memoryId) ?? {
			sessions: new Set<string>(),
			count: 0,
			lastAt: '',
		};
		current.sessions.add(entry.sessionId);
		current.count += 1;
		if (entry.at > current.lastAt) current.lastAt = entry.at;
		map.set(entry.memoryId, current);
	}
	const out = new Map<string, ServedSummary>();
	for (const [id, value] of map)
		out.set(id, { sessions: value.sessions.size, count: value.count, lastAt: value.lastAt });
	return out;
}

// ---------------------------------------------------------------- quarantine --

export interface QuarantineEntry {
	id: string;
	at: string;
	project: string;
	/** 命中的形状标签（如「外泄指令」）。 */
	shape: string;
	/** 脱敏且遮蔽具体目标后的限长摘录；原报文不落盘（ADR-0185 D6）。 */
	excerpt: string;
}

const QUARANTINE_LINE_LIMIT = 2000;
const QUARANTINE_SIZE_LIMIT = 256_000;

export function appendQuarantine(
	root: string,
	input: { project: string; shape: string; excerpt: string; now?: Date },
): QuarantineEntry {
	// 隔离区只由人工删除（ADR-0185 D6），但文件本身需有上限（ADR-0183 D4）：
	// 超过大小上限就按行裁剪到最近一半，与 served.jsonl 同形态。
	return withStoreLock(root, () => {
		ensureStore(root);
		const entry: QuarantineEntry = {
			id: newId('q'),
			at: (input.now ?? new Date()).toISOString(),
			project: resolveProjectAnchor(input.project),
			shape: input.shape,
			excerpt: input.excerpt,
		};
		const path = assertInside(root, layout(root).quarantine);
		appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
		if (statSync(path).size > QUARANTINE_SIZE_LIMIT) {
			const lines = readFileSync(path, 'utf8')
				.split('\n')
				.filter((line) => line.trim() !== '');
			const keep = lines.slice(
				-Math.max(1, Math.min(QUARANTINE_LINE_LIMIT, Math.floor(lines.length / 2))),
			);
			writePrivateFile(path, `${keep.join('\n')}\n`);
		}
		return entry;
	});
}

export function listQuarantine(root: string): QuarantineEntry[] {
	const path = layout(root).quarantine;
	if (!existsSync(path)) return [];
	const out: QuarantineEntry[] = [];
	for (const line of readFileSync(path, 'utf8').split('\n')) {
		if (!line.trim()) continue;
		try {
			const item = JSON.parse(line) as QuarantineEntry; // config-exempt: append-only quarantine log
			if (item && typeof item.id === 'string') out.push(item);
		} catch {
			/* 坏行跳过 */
		}
	}
	return out;
}

/** 人工删除一条隔离摘录；隔离区默认不自动释放（ADR-0185 D6）。 */
export function deleteQuarantine(root: string, id: string): boolean {
	assertSafeId(id);
	return withStoreLock(root, () => {
		const all = listQuarantine(root);
		const kept = all.filter((item) => item.id !== id);
		if (kept.length === all.length) return false;
		const path = assertInside(root, layout(root).quarantine);
		writePrivateFile(
			path,
			kept.length ? `${kept.map((e) => JSON.stringify(e)).join('\n')}\n` : '',
		);
		return true;
	});
}
