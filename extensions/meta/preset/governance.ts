/**
 * preset 人工确认的偏好沉淀与漂移治理（ADR-0181）。
 *
 * 纯数据/文件层：证据存储、提升预览与事务写入、撤销、漂移事件归因、Pi 宿主停用计划。
 * 本模块不 import pi runtime，全部可在 vitest 中直接驱动。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { readJsonFile, resolveConfigPaths, writeJsonAtomic } from '@zenone/pi-config';
import { createLogger } from '@zenone/pi-logger';
import { applyToolEntries, stripJsonComments, type PresetPolicy } from './chain.js';

const log = createLogger('preset-governance');

export const PREFERENCE_THRESHOLD = 3;
export const DRIFT_SESSION_THRESHOLD = 2;
export const EVIDENCE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
export const DRIFT_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
export const EVIDENCE_MAX_RECORDS = 200;
export const DRIFT_MAX_EVENTS = 2000;
export const UNDO_MAX_RECORDS = 20;

export type GovernanceDimension = 'tools' | 'skills';
export type PreferenceDirection = 'enable' | 'disable';
export type PreferenceSourceKind = 'named-preset' | 'cwd-chain' | 'no-preset';
export type PromotionScope = 'project' | 'user';

export interface PreferenceEvidenceInput {
	project: string;
	source: PreferenceSourceKind;
	preset: string;
	dimension: GovernanceDimension;
	item: string;
	direction: PreferenceDirection;
	sessionId: string;
}

export interface PreferenceEvidenceRecord extends PreferenceEvidenceInput {
	key: string;
	sessions: string[];
	firstAt: string;
	lastAt: string;
}

export interface PreferenceUndoChange {
	kind: 'preference';
	source: PreferenceSourceKind;
	dimension: GovernanceDimension;
	/** 具名 preset 的目标名；cwd-chain 不需要。 */
	targetPresetName?: string;
	/** 本次提升是否新建了目标 preset（撤销时要求目标 preset 仍未变化）。 */
	createdPreset?: boolean;
	/** createdPreset 为真时，记录本次写出的整份 preset 供撤销校验。 */
	afterPreset?: unknown;
	hadBeforeValue: boolean;
	beforeValue?: unknown;
	afterValue: unknown;
}

export interface UndoRecord {
	id: string;
	/** 发起这次写入的项目（`resolve(cwd)`）：证据库是全局一份，撤销必须按项目隔离。 */
	project: string;
	planKind?: 'preference' | 'disable-extension';
	summary: string;
	targetPath: string;
	beforeContent: string | null;
	afterContent: string;
	createdAt: string;
	candidateKey?: string;
	/** 偏好提升的结构化改动；缺省时沿用整文件精确匹配（旧记录/停用扩展）。 */
	undoChange?: PreferenceUndoChange;
}

export interface EvidenceStore {
	version: 1;
	records: PreferenceEvidenceRecord[];
	ignored: string[];
	undos: UndoRecord[];
	/**
	 * 偏好提升**撤销**后的候选抑制时间（候选键 → 撤销时刻 ISO）。
	 * 撤销不算反向反馈，但也不能立即重提原建议：只有晚于该时刻的新人工确认
	 * （`record.lastAt > undoSuppress[key]`）才让候选重新出现。旧的「忽略」是永久的，
	 * 不走这里。
	 */
	undoSuppress?: Record<string, string>;
}

export interface ConfigChangePlan {
	kind: 'preference' | 'disable-extension';
	cwd: string;
	targetLabel: string;
	targetPath: string;
	beforeContent: string | null;
	afterContent: string;
	summary: string;
	details: string[];
	canApply: boolean;
	reason?: string;
	candidateKey?: string;
	undoChange?: PreferenceUndoChange;
}

export interface PreferenceCandidate extends PreferenceEvidenceRecord {
	count: number;
	reverseCount: number;
	reverseLastAt?: string;
}

export type DriftWriterCategory =
	'extension-tool-provider' | 'dynamic-registration' | 'session-restore' | 'unattributed';

export interface DriftEventRecord {
	time: string;
	sessionId: string;
	project: string;
	presetSource: string;
	preset: string;
	dimension: string;
	item: string;
	direction: 'added' | 'removed';
	writerCategory: DriftWriterCategory;
	extensionId?: string;
	/** 宿主 `SourceInfo.scope`：'user' | 'project' | 'temporary'（可控性判据之一）。 */
	extensionScope?: string;
	/** 宿主 `SourceInfo.origin`：'top-level'（自动发现/顶层）| 'package'（包提供）。 */
	extensionOrigin?: string;
	expected: string[];
	actual: string[];
}

export interface DriftCandidate {
	key: string;
	project: string;
	presetSource: string;
	preset: string;
	dimension: string;
	item: string;
	direction: 'added' | 'removed';
	writerCategory: DriftWriterCategory;
	extensionId?: string;
	extensionScope?: string;
	extensionOrigin?: string;
	extensionName?: string;
	count: number;
	sessions: number;
	lastAt: string;
	expected: string[];
	actual: string[];
	disableEligible: boolean;
	/** 哪些写入作用域的 Pi 配置确实能阻止该扩展加载（ADR-0181 D7）。 */
	disableScopes: PromotionScope[];
	disabledReason?: string;
}

export function agentDir(): string {
	const raw = process.env.PI_CODING_AGENT_DIR?.trim();
	if (!raw) return join(homedir(), '.pi', 'agent');
	// 与 pi 的 getAgentDir() 同口径：`~` 展开（`--agent-dir` 会先展开，手写 env 不一定）。
	if (raw === '~') return homedir();
	if (raw.startsWith('~/')) return join(homedir(), raw.slice(2));
	return raw;
}

/**
 * preset 的用户级/项目级配置路径。
 *
 * `PI_CODING_AGENT_DIR` 显式设置时（`--agent-dir`、e2e 的 pi-home-guard、多 profile）用户级根
 * 跟随 pi 的 agent 目录，与 pi 自身及本文件的 `userSettingsPath()` 同根；未设置时保持原解析
 * （`~/.pi/agent`）。证据/漂移文件的落点由它推导，读写两端必须走同一函数，否则会在重定向环境里
 * 出现「写进 agentDir、读的是 HOME」或把证据写进真实 `~/.pi/agent`（pi-state「跟随 agentDir」约定）。
 */
export function presetConfigPaths(cwd: string): { userFile: string; projectFile: string } {
	const agentDirEnv = process.env.PI_CODING_AGENT_DIR?.trim();
	return resolveConfigPaths('preset', {
		cwd,
		...(agentDirEnv ? { agentDir: agentDir() } : {}),
	});
}

export function evidenceFilePath(cwd: string): string {
	const { userFile } = presetConfigPaths(cwd);
	return join(dirname(userFile), 'preference-evidence.json');
}

export function driftEventsFilePath(cwd: string): string {
	return join(dirname(evidenceFilePath(cwd)), 'drift-events.jsonl');
}

export function projectSettingsPath(cwd: string): string {
	return join(cwd, '.pi', 'settings.json');
}

export function userSettingsPath(): string {
	return join(agentDir(), 'settings.json');
}

export function makePreferenceKey(input: PreferenceEvidenceInput): string {
	return [
		resolve(input.project),
		input.source,
		input.preset,
		input.dimension,
		input.item,
		input.direction,
	].join('\u0000');
}

function emptyStore(): EvidenceStore {
	return { version: 1, records: [], ignored: [], undos: [] };
}

function isStore(v: unknown): v is EvidenceStore {
	return typeof v === 'object' && v !== null && (v as EvidenceStore).version === 1;
}

/**
 * 证据库条目级结构校验：字段不符时抛出（与语法损坏同待遇）。
 * 静默丢掉一条坏记录会让下次写入把它永久抹掉，事后无从查证——与「不得降级为空库覆写」同一条理由。
 */
function assertStoreShape(raw: Record<string, unknown>, path: string): EvidenceStore {
	const fail = (detail: string): never => {
		throw new Error(`偏好证据库结构不受支持（${detail}）：${path}`);
	};
	if (!isStore(raw)) return fail('version 必须为 1');
	if (!Array.isArray(raw.records) || !Array.isArray(raw.ignored) || !Array.isArray(raw.undos)) {
		return fail('records/ignored/undos 必须是数组');
	}
	if (!raw.ignored.every((k) => typeof k === 'string')) {
		return fail('ignored 必须是字符串数组');
	}
	for (const r of raw.records as unknown[]) {
		const rec = r as Partial<PreferenceEvidenceRecord> | null;
		if (!rec || typeof rec !== 'object') return fail('records 条目不是对象');
		// 这些字段会直接进入候选列表、证据键与写盘计划（dimension 还是 JSON(C) 的键名），
		// 缺一个就会带着 undefined 走到写入而不是在这里失败。
		const stringFields = [
			'key',
			'firstAt',
			'lastAt',
			'project',
			'source',
			'preset',
			'item',
		] as const;
		for (const field of stringFields) {
			if (typeof rec[field] !== 'string') {
				return fail(`records 条目缺少/不符字段：${field}`);
			}
		}
		if (rec.dimension !== 'tools' && rec.dimension !== 'skills') {
			return fail('records 条目缺少/不符字段：dimension');
		}
		if (rec.direction !== 'enable' && rec.direction !== 'disable') {
			return fail('records 条目缺少/不符字段：direction');
		}
		if (!Array.isArray(rec.sessions) || !rec.sessions.every((s) => typeof s === 'string')) {
			return fail('records 条目缺少/不符字段：sessions');
		}
	}
	for (const u of raw.undos as unknown[]) {
		const undo = u as Partial<UndoRecord> | null;
		if (!undo || typeof undo !== 'object') return fail('undos 条目不是对象');
		const stringFields = [
			'id',
			'project',
			'summary',
			'createdAt',
			'targetPath',
			'afterContent',
		] as const;
		for (const field of stringFields) {
			if (typeof undo[field] !== 'string') {
				return fail(`undos 条目缺少/不符字段：${field}`);
			}
		}
		if (!(undo.beforeContent === null || typeof undo.beforeContent === 'string')) {
			return fail('undos 条目缺少/不符字段：beforeContent');
		}
	}
	if (raw.undoSuppress !== undefined) {
		const suppress = raw.undoSuppress;
		if (typeof suppress !== 'object' || suppress === null || Array.isArray(suppress)) {
			return fail('undoSuppress 必须是「候选键 → 时间」映射');
		}
		for (const [key, at] of Object.entries(suppress as Record<string, unknown>)) {
			if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) {
				return fail(`undoSuppress 条目时间无法解析：${key}`);
			}
		}
	}
	return raw as EvidenceStore;
}

function pruneStore(store: EvidenceStore, now: Date): EvidenceStore {
	const cutoff = now.getTime() - EVIDENCE_MAX_AGE_MS;
	const records = store.records
		.filter((r) => {
			if (!r || !Array.isArray(r.sessions) || r.sessions.length === 0) return false;
			const t = Date.parse(r.lastAt);
			return Number.isFinite(t) && t >= cutoff;
		})
		.sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt))
		.slice(0, EVIDENCE_MAX_RECORDS);
	const ignored = [...new Set(store.ignored)].slice(-EVIDENCE_MAX_RECORDS);
	const undos = store.undos
		.filter((u) => {
			const t = Date.parse(u.createdAt);
			return Number.isFinite(t) && t >= cutoff;
		})
		.slice(-UNDO_MAX_RECORDS);
	const undoSuppress = store.undoSuppress
		? Object.fromEntries(
				Object.entries(store.undoSuppress)
					.filter(([, at]) => Number.isFinite(Date.parse(at)) && Date.parse(at) >= cutoff)
					.sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]))
					.slice(0, EVIDENCE_MAX_RECORDS),
			)
		: undefined;
	return {
		version: 1,
		records,
		ignored,
		undos,
		...(undoSuppress ? { undoSuppress } : {}),
	};
}

/**
 * 读取证据库。损坏或未知版本必须**抛出**（`strict`），不得降级为空库——空库会被下一次
 * `saveEvidenceStore` 整份覆写，把全部偏好证据与撤销记录静默抹掉。文件不存在返回空库。
 */
export function loadEvidenceStore(cwd: string, now = new Date()): EvidenceStore {
	const path = evidenceFilePath(cwd);
	const raw = readJsonFile(path, { strict: true });
	if (raw === null) return emptyStore();
	const store = assertStoreShape(raw, path);
	return pruneStore(store, now);
}

export function saveEvidenceStore(cwd: string, store: EvidenceStore): void {
	writeJsonAtomic(evidenceFilePath(cwd), store);
}

export function recordPreferenceEvidence(
	cwd: string,
	input: PreferenceEvidenceInput,
	now = new Date(),
): PreferenceEvidenceRecord {
	const store = loadEvidenceStore(cwd, now);
	const normalized: PreferenceEvidenceInput = {
		...input,
		project: resolve(input.project),
	};
	const key = makePreferenceKey(normalized);
	const ts = now.toISOString();
	let record = store.records.find((r) => r.key === key);
	if (!record) {
		record = {
			...normalized,
			key,
			sessions: [normalized.sessionId],
			firstAt: ts,
			lastAt: ts,
		};
		store.records.push(record);
	} else if (!record.sessions.includes(normalized.sessionId)) {
		record.sessions.push(normalized.sessionId);
		record.lastAt = ts;
	}
	saveEvidenceStore(cwd, pruneStore(store, now));
	return record;
}

export function ignorePreferenceCandidate(cwd: string, key: string, now = new Date()): void {
	const store = loadEvidenceStore(cwd, now);
	if (!store.ignored.includes(key)) store.ignored.push(key);
	saveEvidenceStore(cwd, store);
}

export function listPreferenceCandidates(cwd: string, now = new Date()): PreferenceCandidate[] {
	const store = loadEvidenceStore(cwd, now);
	const ignored = new Set(store.ignored);
	const undoSuppress = store.undoSuppress ?? {};
	const project = resolve(cwd);
	const candidates: PreferenceCandidate[] = [];
	for (const record of store.records) {
		// 证据库是全局一份：与 listDriftCandidates / listUndoRecords 同口径按项目过滤，
		// 否则 A 项目的候选会在 B 项目的面板里被处置。
		if (resolve(record.project) !== project) continue;
		if (ignored.has(record.key)) continue;
		// 撤销后不立即重提：只有晚于撤销时刻的新人工确认（lastAt 更新）才让候选回来。
		const suppressedAt = undoSuppress[record.key];
		if (suppressedAt && Date.parse(record.lastAt) <= Date.parse(suppressedAt)) continue;
		if (record.sessions.length < PREFERENCE_THRESHOLD) continue;
		const reverseDirection: PreferenceDirection =
			record.direction === 'enable' ? 'disable' : 'enable';
		const reverse = store.records.find(
			(r) =>
				r.project === record.project &&
				r.source === record.source &&
				r.preset === record.preset &&
				r.dimension === record.dimension &&
				r.item === record.item &&
				r.direction === reverseDirection,
		);
		candidates.push({
			...record,
			count: record.sessions.length,
			reverseCount: reverse?.sessions.length ?? 0,
			reverseLastAt: reverse?.lastAt,
		});
	}
	return candidates.sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt));
}

export function candidateSatisfiedByPreset(
	preset: PresetPolicy | undefined,
	dimension: GovernanceDimension,
	item: string,
	direction: PreferenceDirection,
): boolean {
	const list = preset?.[dimension];
	if (direction === 'enable') {
		if (list === undefined) return true;
		return list.includes(item);
	}
	if (list === undefined) return false;
	return !list.includes(item);
}

function clonePreset(preset: PresetPolicy): PresetPolicy {
	return structuredClone(preset);
}

function applyPreferenceToPreset(
	preset: PresetPolicy,
	dimension: GovernanceDimension,
	item: string,
	direction: PreferenceDirection,
	allItems: string[],
): { changed: boolean; closedWhitelist?: { included: string[]; excluded: string[] } } {
	const current = preset[dimension];
	if (direction === 'enable') {
		if (current === undefined) return { changed: false };
		if (current.includes(item)) return { changed: false };
		preset[dimension] = [...current, item];
		return { changed: true };
	}
	if (current === undefined) {
		const included = allItems.filter((x) => x !== item);
		preset[dimension] = included;
		return {
			changed: true,
			closedWhitelist: { included, excluded: allItems.filter((x) => x === item) },
		};
	}
	if (!current.includes(item)) return { changed: false };
	preset[dimension] = current.filter((x) => x !== item);
	return { changed: true };
}

function applyPreferenceToChainLayer(
	layer: Record<string, unknown>,
	dimension: GovernanceDimension,
	item: string,
	direction: PreferenceDirection,
): boolean {
	const raw = layer[dimension];
	const desired = `${direction === 'enable' ? '+' : '-'}${item}`;
	if (raw === undefined || raw === null) {
		layer[dimension] = [desired];
		return true;
	}
	if (!Array.isArray(raw) || !raw.every((v) => typeof v === 'string')) return false;
	const list = [...raw] as string[];
	// 先按读取端同一语义（applyToolEntries）判定该项在本层是否已满足：
	// 已满足时若照旧重写（先删后补），会把数组重排成语义相同的伪改动并覆写手写文件。
	const enabledNow = applyToolEntries([item], list).includes(item);
	if (direction === 'enable' ? enabledNow : !enabledNow) return true;
	// `[]` 是「空集」（ADR-0071），属于纯名白名单而非修饰项层：必须走白名单分支，
	// 否则会落成 `+item`（在上一层/基线上增减），把本层原本禁用的其它项静默放开。
	const hasPure = list.length === 0 || list.some((v) => !v.startsWith('+') && !v.startsWith('-'));
	if (hasPure) {
		// 同项的 `+item`/`-item` 必须一并剔除：`applyToolEntries` 先取纯名再顺序施加修饰项，
		// 残留的 `-item` 会把刚加进白名单的项再删掉（写成功但语义反转）。
		const own = [`+${item}`, `-${item}`];
		const next = list.filter((v) => v !== item && !own.includes(v));
		if (direction === 'enable') next.push(item);
		layer[dimension] = next;
		return true;
	}
	const opposite = `${direction === 'enable' ? '-' : '+'}${item}`;
	const next = list.filter((v) => v !== desired && v !== opposite);
	next.push(desired);
	layer[dimension] = next;
	return true;
}

function describeTarget(
	scope: PromotionScope,
	source: PreferenceSourceKind,
	preset: string,
): string {
	if (source === 'cwd-chain') {
		return scope === 'project' ? '当前项目目录策略' : '用户级目录策略';
	}
	return `${scope === 'project' ? '项目级' : '用户级'}预设「${preset}」`;
}

// ── JSONC 定点改写（`.agents/preset.jsonc` 是手写文件，注释必须原样保留）──────────
// 策略文件允许 `//` 与 `/* */` 注释，`chain.ts` 明确写着「注释是它存在的理由」。
// 因此这里不做「去注释→改对象→整文件重排」，而是只替换目标维度的值文本区间；
// 定位不到就拒绝写入（返回 null），绝不回退到整文件重序列化。

const JSONC_WHITESPACE = /[ \t\n\r]/;

function skipJsoncTrivia(text: string, i: number): number {
	while (i < text.length) {
		const ch = text[i]!;
		if (JSONC_WHITESPACE.test(ch)) {
			i++;
			continue;
		}
		if (ch === '/' && text[i + 1] === '/') {
			const nl = text.indexOf('\n', i);
			i = nl === -1 ? text.length : nl + 1;
			continue;
		}
		if (ch === '/' && text[i + 1] === '*') {
			const end = text.indexOf('*/', i + 2);
			i = end === -1 ? text.length : end + 2;
			continue;
		}
		break;
	}
	return i;
}

/** `text[i] === '"'`，返回闭合引号之后的下标；未闭合返回 -1。 */
function skipJsonString(text: string, i: number): number {
	let j = i + 1;
	while (j < text.length) {
		if (text[j] === '\\') {
			j += 2;
			continue;
		}
		if (text[j] === '"') return j + 1;
		j++;
	}
	return -1;
}

/** 从值起点扫到值结束（不含尾随空白），失败返回 -1。 */
function scanValueEnd(text: string, start: number): number {
	const first = text[start];
	if (first === undefined) return -1;
	if (first === '"') return skipJsonString(text, start);
	if (first === '[' || first === '{') {
		let depth = 0;
		let i = start;
		while (i < text.length) {
			const ch = text[i]!;
			if (ch === '"') {
				const end = skipJsonString(text, i);
				if (end < 0) return -1;
				i = end;
				continue;
			}
			if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
				i = skipJsoncTrivia(text, i);
				continue;
			}
			if (ch === '[' || ch === '{') depth++;
			else if (ch === ']' || ch === '}') {
				depth--;
				if (depth === 0) return i + 1;
			}
			i++;
		}
		return -1;
	}
	let i = start;
	while (i < text.length && !/[\s,}\]]/.test(text[i]!)) i++;
	return i;
}

/** 根对象里指定键的键/值区间；键不存在返回 null。 */
function findTopLevelEntrySpan(
	text: string,
	key: string,
): { keyStart: number; valueStart: number; valueEnd: number } | null {
	let i = skipJsoncTrivia(text, 0);
	if (text[i] !== '{') return null;
	i++;
	let depth = 1;
	while (i < text.length) {
		i = skipJsoncTrivia(text, i);
		const ch = text[i];
		if (ch === undefined) return null;
		if (ch === '{' || ch === '[') {
			depth++;
			i++;
			continue;
		}
		if (ch === '}' || ch === ']') {
			depth--;
			i++;
			if (depth === 0) return null;
			continue;
		}
		if (ch === ',') {
			i++;
			continue;
		}
		if (ch === '"') {
			const keyStart = i;
			const end = skipJsonString(text, i);
			if (end < 0) return null;
			const raw = text.slice(i, end);
			i = end;
			if (depth !== 1) continue;
			const colon = skipJsoncTrivia(text, i);
			if (text[colon] !== ':') continue; // 这是值位置的字符串，不是键
			const valueStart = skipJsoncTrivia(text, colon + 1);
			const valueEnd = scanValueEnd(text, valueStart);
			if (valueEnd < 0) return null;
			let decoded: string;
			try {
				decoded = JSON.parse(raw) as string;
			} catch {
				return null;
			}
			if (decoded === key) return { keyStart, valueStart, valueEnd };
			i = valueEnd;
			continue;
		}
		// 字面量（数字 / true / false / null）
		const end = scanValueEnd(text, i);
		if (end <= i) return null;
		i = end;
	}
	return null;
}

function findTopLevelValueSpan(text: string, key: string): { start: number; end: number } | null {
	const span = findTopLevelEntrySpan(text, key);
	return span ? { start: span.valueStart, end: span.valueEnd } : null;
}

/** 根对象收尾 `}` 的下标。 */
function findRootObjectClose(text: string): number {
	let i = skipJsoncTrivia(text, 0);
	if (text[i] !== '{') return -1;
	let depth = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch === '"') {
			const end = skipJsonString(text, i);
			if (end < 0) return -1;
			i = end;
			continue;
		}
		if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
			i = skipJsoncTrivia(text, i);
			continue;
		}
		if (ch === '{' || ch === '[') depth++;
		else if (ch === '}' || ch === ']') {
			depth--;
			if (depth === 0) return i;
		}
		i++;
	}
	return -1;
}

/** 顶层键的缩进（首个键所在行的前导空白），用于新增键的排版。 */
function detectTopLevelIndent(text: string): string {
	const open = skipJsoncTrivia(text, 0);
	const keyStart = skipJsoncTrivia(text, open + 1);
	if (text[keyStart] !== '"') return '  ';
	const lineStart = text.lastIndexOf('\n', keyStart) + 1;
	const indent = text.slice(lineStart, keyStart);
	return /^[ \t]*$/.test(indent) ? indent : '  ';
}

/** 解析 JSONC 顶层对象，失败/非对象返回 null（仅用于写后自检，不参与读取路径）。 */
function safeParseJsoncObject(text: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(stripJsonComments(text)) as unknown;
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
	if (value && typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
	}
	return JSON.stringify(value) ?? 'null';
}

/** `text` 中最后一个「非空白、非注释」字符的下标（字符串内容不算）；找不到返回 -1。 */
function findLastSignificantIndex(text: string): number {
	let last = -1;
	let i = 0;
	while (i < text.length) {
		const ch = text[i]!;
		if (ch === '"') {
			const end = skipJsonString(text, i);
			if (end < 0) return -1;
			last = end - 1;
			i = end;
			continue;
		}
		if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
			const next = skipJsoncTrivia(text, i);
			i = next > i ? next : i + 1;
			continue;
		}
		if (!JSONC_WHITESPACE.test(ch)) last = i;
		i++;
	}
	return last;
}

/** 值区间内是否含注释（字符串内容不算）。 */
function valueSpanHasComment(text: string, start: number, end: number): boolean {
	let i = start;
	while (i < end) {
		const ch = text[i]!;
		if (ch === '"') {
			const next = skipJsonString(text, i);
			if (next < 0 || next > end) return true;
			i = next;
			continue;
		}
		if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) return true;
		i++;
	}
	return false;
}

/** 某一行（`index` 所在行）的前导空白；该行前有不属于空白的内容时返回 ''。 */
function lineIndentAt(text: string, index: number): string {
	const lineStart = text.lastIndexOf('\n', index - 1) + 1;
	const prefix = text.slice(lineStart, index);
	return /^[ \t]*$/.test(prefix) ? prefix : '';
}

/**
 * 多行数组值的原地改写：沿用原文件的元素缩进与收尾缩进，只换元素内容（不把多行压成一行）。
 * 返回 null = 排版不认得 / 不是字符串数组，拒绝改写（不猜排版）。
 */
function rewriteMultilineArrayValue(
	original: string,
	keyIndent: string,
	value: unknown,
): string | null {
	if (
		!Array.isArray(value) ||
		!original.startsWith('[') ||
		!value.every((v) => typeof v === 'string')
	) {
		return null;
	}
	if (value.length === 0) return '[]';
	const lines = original.split('\n');
	const firstAfter = lines[1];
	if (firstAfter === undefined) return null;
	const elementIndent = /^[ \t]*/.exec(firstAfter)?.[0] ?? '';
	if (elementIndent.length <= keyIndent.length) return null;
	const lastLine = lines[lines.length - 1] ?? '';
	if (!/^[ \t]*\]$/.test(lastLine)) return null;
	const closeIndent = /^[ \t]*/.exec(lastLine)?.[0] ?? keyIndent;
	const body = value.map((v) => `${elementIndent}${JSON.stringify(v)}`).join(',\n');
	return `[\n${body}\n${closeIndent}]`;
}

/**
 * 只改 `text` 里顶层对象的一个键，其它字节（注释、空行、键序、格式）原样保留。
 * 返回 null = 定位不到安全改写位置，调用方必须放弃这次写入。
 */
export function patchJsoncTopLevelValue(text: string, key: string, value: unknown): string | null {
	const valueText = JSON.stringify(value);
	if (valueText === undefined) return null;
	const span = findTopLevelValueSpan(text, key);
	if (span) {
		// 值区间里若含手写注释，整段替换会把它删掉——拒绝改写，交给用户手动编辑。
		if (valueSpanHasComment(text, span.start, span.end)) return null;
		const original = text.slice(span.start, span.end);
		const replacement = original.includes('\n')
			? rewriteMultilineArrayValue(original, lineIndentAt(text, span.start), value)
			: valueText;
		if (replacement === null) return null;
		return text.slice(0, span.start) + replacement + text.slice(span.end);
	}
	const close = findRootObjectClose(text);
	if (close < 0) return null;
	const before = text.slice(0, close);
	// 逗号必须插在最后一个「有效字符」之后、尾随注释之前——否则以 `// 尾注` 收尾的文件
	// 会把逗号拼进注释里（`// 尾注,`），产出无效 JSONC。尾随的空白与注释原样留在新键之前。
	const lastSig = findLastSignificantIndex(before);
	if (lastSig < 0) return null;
	const head = before.slice(0, lastSig + 1);
	const rest = before.slice(lastSig + 1);
	const needsComma = before[lastSig] !== '{' && before[lastSig] !== ',';
	const indent = detectTopLevelIndent(text);
	// `rest === ''`（如 `{}` 或 `{"a":1}` 紧贴 `}`）时也要换行，否则新键会拼在上一字符后。
	const newline = rest.endsWith('\n') ? '' : '\n';
	return `${head}${needsComma ? ',' : ''}${rest}${newline}${indent}${JSON.stringify(key)}: ${valueText}\n${text.slice(close)}`;
}

/** 删除根对象里的一个顶层键，尽量保留其它键与注释。定位/自检失败返回 null。 */
function removeJsoncTopLevelKey(text: string, key: string): string | null {
	const span = findTopLevelEntrySpan(text, key);
	if (!span) return null;
	const lineStart = text.lastIndexOf('\n', span.keyStart - 1) + 1;
	const prefix = text.slice(lineStart, span.keyStart);
	const start = /^[ \t]*$/.test(prefix) ? lineStart : span.keyStart;
	let after = span.valueEnd;
	while (text[after] === ' ' || text[after] === '\t') after++;
	let end = after;
	let hasTrailingComma = false;
	if (text[end] === ',') {
		hasTrailingComma = true;
		end++;
		while (text[end] === ' ' || text[end] === '\t') end++;
	}
	if (text[end] === '\r' && text[end + 1] === '\n') end += 2;
	else if (text[end] === '\n') end++;
	let out = text.slice(0, start) + text.slice(end);
	if (!hasTrailingComma) {
		const prev = findLastSignificantIndex(text.slice(0, start));
		if (prev >= 0 && text[prev] === ',') {
			out = out.slice(0, prev) + out.slice(prev + 1);
		}
	}
	const parsed = safeParseJsoncObject(out);
	if (!parsed || Object.hasOwn(parsed, key)) return null;
	return out;
}

/** `child` 是否在 `parent` 之下（含相等）。用于判定用户级路径是否真是 cwd 的祖先层。 */
function isWithinDir(parent: string, child: string): boolean {
	const p = resolve(parent);
	const c = resolve(child);
	return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

export function buildPreferencePromotionPlan(opts: {
	cwd: string;
	candidate: PreferenceCandidate;
	scope: PromotionScope;
	basePreset?: PresetPolicy;
	allItems?: string[];
	targetPresetName?: string;
	/**
	 * 目标文件**不存在**时要沿用的基底（用户级 = 内存里的内置默认 preset 集）。
	 * 空对象起手只会写出被改的那一个 preset，其余内置默认项会从用户配置里消失。
	 */
	absentRoot?: Record<string, PresetPolicy>;
	/**
	 * 目标配置里没有同名 preset、需整份写入 `basePreset` 时，基底来自哪里
	 * （如「用户级 preset」「会话级 preset」「内置默认 preset」）。仅用于确认页披露。
	 */
	basePresetOrigin?: string;
}): ConfigChangePlan {
	const {
		cwd,
		candidate,
		scope,
		basePreset,
		allItems = [],
		targetPresetName,
		absentRoot,
		basePresetOrigin,
	} = opts;
	if (candidate.source === 'no-preset' && !targetPresetName) {
		return {
			kind: 'preference',
			cwd,
			targetLabel: `${scope === 'project' ? '项目级' : '用户级'}具名 preset`,
			targetPath:
				scope === 'project'
					? presetConfigPaths(cwd).projectFile
					: presetConfigPaths(cwd).userFile,
			beforeContent: null,
			afterContent: '',
			summary: '需要先选择或新建一套具名 preset',
			details: [
				'无 preset 状态下积累的偏好不能自动创建启动规则，也不能自动接管启动；请明确选择目标预设名',
			],
			canApply: false,
			reason: '需要先选择或新建一套具名 preset',
			candidateKey: candidate.key,
		};
	}
	const effectivePresetName =
		candidate.source === 'no-preset' ? (targetPresetName ?? '') : candidate.preset;
	const targetLabel = describeTarget(scope, candidate.source, effectivePresetName);
	const targetPath =
		candidate.source === 'cwd-chain'
			? scope === 'project'
				? join(cwd, '.agents', 'preset.jsonc')
				: join(homedir(), '.agents', 'preset.jsonc')
			: scope === 'project'
				? presetConfigPaths(cwd).projectFile
				: presetConfigPaths(cwd).userFile;
	const beforeContent = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : null;
	const basePlan = {
		kind: 'preference' as const,
		cwd,
		targetLabel,
		targetPath,
		beforeContent,
		summary: `${targetLabel}：${candidate.direction === 'enable' ? '允许' : '禁止'} ${candidate.dimension === 'tools' ? '工具' : '技能'}「${candidate.item}」`,
		candidateKey: candidate.key,
	};
	const timing =
		candidate.source === 'cwd-chain'
			? '生效时机：目录策略下次启动或 /reload 生效'
			: `生效时机：${scope === 'project' ? '项目级' : '用户级'}具名预设下次激活生效`;
	const details = [
		`证据：${candidate.count} 个独立会话确认（最近 ${candidate.lastAt}）；反向选择 ${candidate.reverseCount} 次`,
		`目标文件：${targetPath}`,
		timing,
		'撤销：确认后可在治理面板预览并撤销；只移除/恢复本次提升改动，保留后续无关编辑；无法安全判断时拒绝',
	];
	if (candidate.reverseCount > 0) {
		details.push(
			`注意：存在 ${candidate.reverseCount} 次反向人工确认（最近：${candidate.reverseLastAt ?? '未知'}）`,
		);
	}

	let afterObject: Record<string, unknown>;
	let afterContent: string;
	let undoChange: PreferenceUndoChange | undefined;
	if (candidate.source === 'cwd-chain') {
		// 用户级目录策略只有 `~/.agents/preset.jsonc` 一处。策略链从 cwd 向上逐层扫
		// （见 chain.ts 的 scanPolicyPaths）：cwd 不在 $HOME 之下时它不是任何祖先层，写进去
		// 对当前项目完全不生效——ADR-0181 D5 不允许给这种无效写入按钮。
		if (scope === 'user' && !isWithinDir(homedir(), cwd)) {
			return {
				...basePlan,
				afterContent: beforeContent ?? '',
				details,
				canApply: false,
				reason: `~/.agents/preset.jsonc 不是 ${resolve(cwd)} 的祖先层（当前 cwd 不在 $HOME 之下），写入对当前项目不生效；请改为写当前项目目录策略`,
			};
		}
		try {
			const parsed = beforeContent ? JSON.parse(stripJsonComments(beforeContent)) : {};
			if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
				return {
					...basePlan,
					afterContent: beforeContent ?? '',
					details,
					canApply: false,
					reason: '目标文件顶层不是对象',
				};
			}
			afterObject = { ...(parsed as Record<string, unknown>) };
		} catch (err) {
			return {
				...basePlan,
				afterContent: beforeContent ?? '',
				details,
				canApply: false,
				reason: `目标文件解析失败：${err instanceof Error ? err.message : String(err)}`,
			};
		}
		const beforeField = JSON.stringify(afterObject[candidate.dimension]);
		const hadBeforeValue = Object.hasOwn(afterObject, candidate.dimension);
		const beforeValue = hadBeforeValue
			? structuredClone(afterObject[candidate.dimension])
			: undefined;
		const changed = applyPreferenceToChainLayer(
			afterObject,
			candidate.dimension,
			candidate.item,
			candidate.direction,
		);
		if (!changed) {
			return {
				...basePlan,
				afterContent: beforeContent ?? '',
				details,
				canApply: false,
				reason: '目标层该维度不是合法字符串列表',
			};
		}
		if (JSON.stringify(afterObject[candidate.dimension]) === beforeField) {
			return {
				...basePlan,
				afterContent: beforeContent ?? '',
				details,
				canApply: false,
				reason: '目标已满足该偏好，无需修改',
			};
		}
		if (beforeContent === null) {
			afterContent = JSON.stringify(afterObject, null, 2) + '\n';
		} else {
			// 只改目标维度的值文本：注释、键序、格式原样保留（否则是静默的数据丢失）
			const patched = patchJsoncTopLevelValue(
				beforeContent,
				candidate.dimension,
				afterObject[candidate.dimension],
			);
			const reparsed = patched === null ? null : safeParseJsoncObject(patched);
			if (patched === null || canonicalJson(reparsed) !== canonicalJson(afterObject)) {
				return {
					...basePlan,
					afterContent: beforeContent,
					details,
					canApply: false,
					reason: '无法在保留注释的前提下定位该维度，已拒绝写入',
				};
			}
			afterContent = patched;
		}
		details.push(
			`本层改动：${candidate.dimension} 从 ${beforeField ?? '未声明'} 变为 ${JSON.stringify(afterObject[candidate.dimension])}`,
		);
		details.push('其余内容（注释、其它键）保持不变');
		if (scope === 'user') {
			details.push('范围：用户级策略链（~/.agents/preset.jsonc）影响其下所有目录的启动策略');
			details.push('遮蔽：项目或更深目录的策略层仍可覆盖本层');
		}
		undoChange = {
			kind: 'preference',
			source: candidate.source,
			dimension: candidate.dimension,
			hadBeforeValue,
			...(hadBeforeValue ? { beforeValue } : {}),
			afterValue: structuredClone(afterObject[candidate.dimension]),
		};
	} else {
		let root: Record<string, unknown> = {};
		if (beforeContent !== null) {
			try {
				const parsed = JSON.parse(beforeContent);
				if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
					return {
						...basePlan,
						afterContent: beforeContent,
						details,
						canApply: false,
						reason: '目标配置文件顶层不是对象',
					};
				}
				root = { ...(parsed as Record<string, unknown>) };
			} catch (err) {
				return {
					...basePlan,
					afterContent: beforeContent,
					details,
					canApply: false,
					reason: `目标配置文件解析失败：${err instanceof Error ? err.message : String(err)}`,
				};
			}
		} else if (absentRoot) {
			// 目标文件不存在时以内存里的生效集合为基底（与 loadFilePresets 的
			// `?? DEFAULT_PRESETS` 同源），否则首次写入只留下被改的那一个 preset，
			// 其余内置默认项（implement/raw）会从用户配置里消失。
			root = structuredClone(absentRoot) as Record<string, unknown>;
		}
		const existing = root[effectivePresetName];
		const existingPreset =
			typeof existing === 'object' && existing !== null && !Array.isArray(existing)
				? (existing as PresetPolicy)
				: undefined;
		const base =
			existingPreset ??
			basePreset ??
			(candidate.source === 'no-preset' ? ({} as PresetPolicy) : undefined);
		if (!base) {
			return {
				...basePlan,
				afterContent: beforeContent ?? '',
				details,
				canApply: false,
				reason: '找不到目标 preset 定义，无法生成最小改动',
			};
		}
		// 把「不受约束」的维度关成封闭白名单时，必须拿得到完整清单才能预览纳入/排除项；
		// 清单为空（如技能尚未收集）时写出去的就是 `[]`（全部禁止，ADR-0071），必须拒绝而不是照写。
		if (
			candidate.direction === 'disable' &&
			base[candidate.dimension] === undefined &&
			allItems.length === 0
		) {
			return {
				...basePlan,
				afterContent: beforeContent ?? '',
				details,
				canApply: false,
				reason:
					candidate.dimension === 'skills'
						? '技能清单尚未收集（先打开一次 /skills），无法完整预览封闭白名单的纳入/排除项，已拒绝写入'
						: '工具清单为空，无法完整预览封闭白名单的纳入/排除项，已拒绝写入',
			};
		}
		const existingPresetExisted = existingPreset !== undefined;
		const hadBeforeValue = existingPreset
			? Object.hasOwn(existingPreset, candidate.dimension)
			: false;
		const beforeValue = hadBeforeValue
			? structuredClone(existingPreset![candidate.dimension])
			: undefined;
		const next = clonePreset(base);
		const mutation = applyPreferenceToPreset(
			next,
			candidate.dimension,
			candidate.item,
			candidate.direction,
			allItems,
		);
		if (!mutation.changed) {
			return {
				...basePlan,
				afterContent: beforeContent ?? '',
				details,
				canApply: false,
				reason: '目标已满足该偏好，无需修改',
			};
		}
		// D5「最小改动（写什么/删什么）」：确认页必须看得见这一笔改动，
		// 否则用户无从判断基底是不是被从别的（项目/会话级）定义整份拷过来的。
		details.push(
			`本层改动：${candidate.dimension} 从 ${JSON.stringify(base[candidate.dimension]) ?? '未声明'} 变为 ${JSON.stringify(next[candidate.dimension])}`,
		);
		// 目标配置里没有同名 preset 时，写入的是整份基底（不只改动的那一维）：必须让确认页
		// 看得见被一并复制的字段与基底来源，否则用户会以为只写了一项（ADR-0181 D5）。
		if (!existingPreset && Object.keys(base).length > 0) {
			const copiedFields = Object.keys(base).filter((k) => k !== candidate.dimension);
			details.push(
				`基底：目标配置里没有同名 preset「${effectivePresetName}」，将整份写入${basePresetOrigin ? `${basePresetOrigin} 的` : '已有'}定义（未改动也一并复制的字段：${copiedFields.join(', ') || '(无)'}）`,
			);
			if (scope === 'project' && basePresetOrigin && basePresetOrigin !== '项目级 preset') {
				details.push('影响：写入后成为项目级定义，会遮蔽同名用户级 preset 的后续修改');
			}
		}
		details.push('其余 preset 与条目保持不变');
		if (mutation.closedWhitelist) {
			const { included, excluded } = mutation.closedWhitelist;
			details.push(
				`影响：把不受约束的 ${candidate.dimension} 维度变成封闭白名单——纳入 ${included.length} 项，排除 ${excluded.length} 项`,
			);
			details.push(`白名单纳入项（${included.length}）：${included.join(', ') || '(无)'}`);
			details.push(`白名单排除项（${excluded.length}）：${excluded.join(', ') || '(无)'}`);
		}
		if (scope === 'user') {
			details.push('范围：影响所有未用项目级同名 preset 遮蔽此定义的项目');
			details.push('遮蔽：项目级同名 preset 仍优先于本用户级定义');
		}
		if (candidate.source === 'no-preset') {
			details.push(
				`目标：用户明确选择/新建的${scope === 'project' ? '项目级' : '用户级'}具名 preset「${effectivePresetName}」；不会自动接管启动规则`,
			);
		}
		undoChange = {
			kind: 'preference',
			source: candidate.source,
			dimension: candidate.dimension,
			targetPresetName: effectivePresetName,
			createdPreset: !existingPresetExisted,
			...(existingPresetExisted ? {} : { afterPreset: structuredClone(next) }),
			hadBeforeValue,
			...(hadBeforeValue ? { beforeValue } : {}),
			afterValue: structuredClone(next[candidate.dimension]),
		};
		root[effectivePresetName] = next;
		afterObject = root;
		afterContent = JSON.stringify(afterObject, null, 2) + '\n';
	}

	return {
		...basePlan,
		afterContent,
		details,
		canApply: true,
		...(undoChange ? { undoChange } : {}),
	};
}

function writeTextAtomic(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, content, 'utf8');
	renameSync(tmp, path);
}

export function commitConfigPlan(
	cwd: string,
	plan: ConfigChangePlan,
	now = new Date(),
): { ok: boolean; reason?: string; undo?: UndoRecord } {
	if (!plan.canApply) return { ok: false, reason: plan.reason ?? '改动不可应用' };
	const current = existsSync(plan.targetPath) ? readFileSync(plan.targetPath, 'utf8') : null;
	if (current !== plan.beforeContent) {
		return { ok: false, reason: '目标配置在预览后已被修改，请重新预览' };
	}
	// 先读证据库再动配置文件：证据库解析失败必须在写入**之前**暴露，
	// 否则会留下「配置已改但没有撤销记录」的不可回退状态。
	let store: EvidenceStore;
	try {
		store = loadEvidenceStore(cwd, now);
	} catch (err) {
		return {
			ok: false,
			reason: `偏好证据库读取失败，未改动任何配置：${err instanceof Error ? err.message : String(err)}`,
		};
	}
	try {
		writeTextAtomic(plan.targetPath, plan.afterContent);
	} catch (err) {
		return {
			ok: false,
			reason: `写入目标配置失败：${err instanceof Error ? err.message : String(err)}`,
		};
	}
	const undo: UndoRecord = {
		id: `${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
		project: resolve(cwd),
		planKind: plan.kind,
		summary: plan.summary,
		targetPath: plan.targetPath,
		beforeContent: plan.beforeContent,
		afterContent: plan.afterContent,
		createdAt: now.toISOString(),
		candidateKey: plan.candidateKey,
		...(plan.undoChange ? { undoChange: plan.undoChange } : {}),
	};
	// 已处置的候选（偏好提升 / 停用扩展）不再反复提示；撤销时会被移除，候选重新出现
	if (plan.candidateKey && !store.ignored.includes(plan.candidateKey)) {
		store.ignored.push(plan.candidateKey);
	}
	store.undos.push(undo);
	try {
		saveEvidenceStore(cwd, pruneStore(store, now));
	} catch (err) {
		return {
			ok: false,
			reason: `配置已写入但撤销记录保存失败：${err instanceof Error ? err.message : String(err)}`,
		};
	}
	return { ok: true, undo };
}

function undosOfProject(cwd: string, now: Date): UndoRecord[] {
	// 证据库是全局一份：必须按项目过滤，否则 A 项目的撤销条目会在 B 项目的面板里被处置。
	const project = resolve(cwd);
	return loadEvidenceStore(cwd, now).undos.filter(
		(u) => typeof u.project === 'string' && resolve(u.project) === project,
	);
}

export function listUndoRecords(cwd: string, now = new Date()): UndoRecord[] {
	return undosOfProject(cwd, now);
}

function undoPreferenceContent(
	undo: UndoRecord,
	current: string | null,
): { ok: boolean; content?: string | null; reason?: string } {
	const change = undo.undoChange;
	if (!change) return { ok: false, reason: '缺少偏好提升的撤销改动信息' };
	if (current === null) return { ok: false, reason: '目标配置已不存在，无法撤销' };

	if (change.source === 'cwd-chain') {
		const parsed = safeParseJsoncObject(current);
		if (!parsed) return { ok: false, reason: '目标配置无法解析，无法安全撤销' };
		if (canonicalJson(parsed[change.dimension]) !== canonicalJson(change.afterValue)) {
			return { ok: false, reason: '目标规则已变化，无法安全撤销' };
		}
		const nextText = change.hadBeforeValue
			? patchJsoncTopLevelValue(current, change.dimension, change.beforeValue)
			: removeJsoncTopLevelKey(current, change.dimension);
		if (nextText === null) {
			return { ok: false, reason: '无法在保留注释的前提下安全撤销该规则' };
		}
		const nextParsed = safeParseJsoncObject(nextText);
		if (!nextParsed) return { ok: false, reason: '撤销结果无法解析，已拒绝' };
		if (change.hadBeforeValue) {
			if (canonicalJson(nextParsed[change.dimension]) !== canonicalJson(change.beforeValue)) {
				return { ok: false, reason: '撤销结果与预期不符，已拒绝' };
			}
		} else if (Object.hasOwn(nextParsed, change.dimension)) {
			return { ok: false, reason: '撤销后目标键仍存在，已拒绝' };
		}
		if (undo.beforeContent === null) {
			// 写入前文件不存在：只有目标文件仍是本次写入的原文时才恢复「文件缺席」；
			// 已被别处改过（用户手写/后续提升）就必须把撤掉本次键之后的剩余内容写回去，
			// 直接删文件会把后来的编辑一起抹掉。
			if (current === undo.afterContent) return { ok: true, content: null };
			return { ok: true, content: nextText };
		}
		return { ok: true, content: nextText };
	}

	let root: Record<string, unknown>;
	try {
		const parsed = JSON.parse(current) as unknown;
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			return { ok: false, reason: '目标配置顶层不是对象，无法安全撤销' };
		}
		root = { ...(parsed as Record<string, unknown>) };
	} catch {
		return { ok: false, reason: '目标配置无法解析，无法安全撤销' };
	}
	const name = change.targetPresetName;
	if (!name) return { ok: false, reason: '缺少目标预设名，无法安全撤销' };
	const currentPreset = root[name];
	if (
		typeof currentPreset !== 'object' ||
		currentPreset === null ||
		Array.isArray(currentPreset)
	) {
		return { ok: false, reason: '目标预设已变化，无法安全撤销' };
	}
	if (change.createdPreset) {
		if (
			change.afterPreset === undefined ||
			canonicalJson(currentPreset) !== canonicalJson(change.afterPreset)
		) {
			return { ok: false, reason: '目标预设已变化，无法安全撤销' };
		}
		delete root[name];
	} else {
		const preset = currentPreset as Record<string, unknown>;
		if (canonicalJson(preset[change.dimension]) !== canonicalJson(change.afterValue)) {
			return { ok: false, reason: '目标规则已变化，无法安全撤销' };
		}
		if (change.hadBeforeValue) {
			preset[change.dimension] = structuredClone(change.beforeValue);
		} else {
			delete preset[change.dimension];
		}
	}
	// 写入前目标文件**不存在**（用户级提升以 `absentRoot` 的内置默认集合起手）：撤销要恢复的
	// 是「文件缺席」。按 `root` 是否为空判会把剩余的内置默认 preset 落盘——文件一旦存在，
	// 内置默认 preset 就不再生效（GLOSSARY「内置默认 preset」），撤销反而留下了副作用。
	// 仅当文件仍是本次写入的原文（或撤完空无一物）才删文件；否则必须把剩余内容写回去，
	// 不能把后来的提升/手写条目一起删掉。
	if (
		undo.beforeContent === null &&
		(current === undo.afterContent || Object.keys(root).length === 0)
	) {
		return { ok: true, content: null };
	}
	return { ok: true, content: JSON.stringify(root, null, 2) + '\n' };
}

export function applyUndoRecord(
	cwd: string,
	undoId: string,
	now = new Date(),
): { ok: boolean; reason?: string } {
	let store: EvidenceStore;
	try {
		store = loadEvidenceStore(cwd, now);
	} catch (err) {
		return {
			ok: false,
			reason: `偏好证据库读取失败：${err instanceof Error ? err.message : String(err)}`,
		};
	}
	const project = resolve(cwd);
	const undo = store.undos.find(
		(u) => u.id === undoId && typeof u.project === 'string' && resolve(u.project) === project,
	);
	if (!undo) return { ok: false, reason: '找不到撤销记录' };
	const current = existsSync(undo.targetPath) ? readFileSync(undo.targetPath, 'utf8') : null;
	let nextContent: string | null;
	if (undo.undoChange) {
		const applied = undoPreferenceContent(undo, current);
		if (!applied.ok) return { ok: false, reason: applied.reason };
		nextContent = applied.content ?? null;
	} else {
		if (current !== undo.afterContent) {
			return { ok: false, reason: '目标配置在撤销前已被修改，请重新确认' };
		}
		nextContent = undo.beforeContent;
	}
	try {
		if (nextContent === null) {
			if (existsSync(undo.targetPath)) rmSync(undo.targetPath);
		} else {
			writeTextAtomic(undo.targetPath, nextContent);
		}
	} catch (err) {
		return {
			ok: false,
			reason: `撤销写入失败：${err instanceof Error ? err.message : String(err)}`,
		};
	}
	store.undos = store.undos.filter((u) => u.id !== undoId);
	// 撤销偏好提升不算反向反馈，但也不能立即重提原建议：把候选从 ignored 移到
	// undoSuppress（带撤销时刻），只有出现更晚的人工确认才重新提示；停用扩展撤销则
	// 直接恢复漂移报告。
	if (undo.candidateKey && undo.planKind !== 'preference') {
		store.ignored = store.ignored.filter((k) => k !== undo.candidateKey);
	} else if (undo.candidateKey) {
		store.ignored = store.ignored.filter((k) => k !== undo.candidateKey);
		store.undoSuppress = {
			...(store.undoSuppress ?? {}),
			[undo.candidateKey]: now.toISOString(),
		};
	}
	try {
		saveEvidenceStore(cwd, store);
	} catch (err) {
		return {
			ok: false,
			reason: `配置已撤销但撤销记录更新失败：${err instanceof Error ? err.message : String(err)}`,
		};
	}
	return { ok: true };
}

export function loadDriftEvents(cwd: string, now = new Date()): DriftEventRecord[] {
	const path = driftEventsFilePath(cwd);
	if (!existsSync(path)) return [];
	const cutoff = now.getTime() - DRIFT_MAX_AGE_MS;
	const out: DriftEventRecord[] = [];
	const lines = readFileSync(path, 'utf8').split('\n');
	for (let i = 0; i < lines.length; i++) {
		const trimmed = lines[i]!.trim();
		if (!trimmed) continue;
		try {
			const rec = JSON.parse(trimmed) as Partial<DriftEventRecord> | null;
			const invalidReason =
				typeof rec !== 'object' || rec === null
					? '不是对象'
					: typeof rec.time !== 'string'
						? '缺少 time'
						: !Number.isFinite(Date.parse(rec.time))
							? 'time 无法解析'
							: !Array.isArray(rec.expected) || !Array.isArray(rec.actual)
								? 'expected/actual 不是数组'
								: undefined;
			if (invalidReason) {
				log.warn('drift event line ignored', { path, line: i + 1, reason: invalidReason });
				continue;
			}
			const event = rec as DriftEventRecord;
			if (Date.parse(event.time) < cutoff) continue;
			out.push(event);
		} catch (err) {
			// JSONL 追加写的残行不能拖垮读取，但绝不能静默吞掉：计数失真必须可见（带行号）
			log.warn('drift event line ignored', {
				path,
				line: i + 1,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
	return out.slice(-DRIFT_MAX_EVENTS);
}

export function appendDriftEvents(cwd: string, events: DriftEventRecord[], now = new Date()): void {
	if (events.length === 0) return;
	const existing = loadDriftEvents(cwd, now);
	const all = [...existing, ...events].slice(-DRIFT_MAX_EVENTS);
	const path = driftEventsFilePath(cwd);
	writeTextAtomic(path, all.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

/**
 * 该扩展能否被「某个作用域的 Pi 配置」真正阻止加载（ADR-0181 D7）。
 *
 * 宿主 `package-manager.js` 的 `extensions` 设置**只对自动发现的顶层资源生效，且按作用域各管一层**：
 * `projectSettings.extensions` 只套在项目自动发现（`<cwd>/.pi/extensions/`）与内置扩展上，
 * `globalSettings.extensions` 只套在用户自动发现（`~/.pi/agent/extensions/`）与内置扩展上；
 * 包（`origin: 'package'`）提供的资源由清单/包过滤器决定，不受该数组控制；`-e` 显式加载的
 * 来源是 `temporary` 作用域，同样不受控。写进去只会是无效按钮，必须判为不可控。
 */
export function isExtensionConfigControllable(opts: {
	extensionPath: string | undefined;
	sourceScope?: string;
	sourceOrigin?: string;
	targetScope: PromotionScope;
}): boolean {
	const { extensionPath, sourceScope, sourceOrigin, targetScope } = opts;
	if (!extensionPath || !isAbsolute(extensionPath)) return false;
	if (extensionPath.startsWith('builtin:')) return false;
	const tempRoot = join(agentDir(), 'tmp', 'extensions');
	if (resolve(extensionPath).startsWith(resolve(tempRoot) + sep)) return false;
	const argv = process.argv;
	for (let i = 0; i < argv.length - 1; i++) {
		if (argv[i] !== '-e' && argv[i] !== '--extension') continue;
		const explicit = argv[i + 1];
		if (explicit && resolve(explicit) === resolve(extensionPath)) return false;
	}
	// 来源未知（老事件没记 scope/origin）时不敢断言可控，按不可控处理。
	if (sourceOrigin !== 'top-level') return false;
	return sourceScope === targetScope;
}

/**
 * 哪些写入作用域的 Pi 配置确实能阻止该扩展加载（ADR-0181 D6/D7）。
 *
 * `extension-tool-provider` 只能由**真实写者证据**产生（谁调用了活动集写入口）。
 * 「这个工具由谁提供」不是写者证据：别的扩展重置活动集、会话装载都会让某扩展的工具
 * 出现在活动集里，按提供者停用会停错对象、连带移除正常能力（D6 明令归因不明不猜、
 * 不给停用建议）。`rollbackDrift` 因此没有写者身份时只记 `unattributed`。
 */
function disableScopesFor(last: DriftEventRecord): { scopes: PromotionScope[]; reason?: string } {
	if (last.writerCategory !== 'extension-tool-provider') {
		return { scopes: [], reason: '归因不足，仅报告差异' };
	}
	if (last.direction !== 'added') {
		return { scopes: [], reason: '缺失项无法可靠归因到单个扩展' };
	}
	const scopes: PromotionScope[] = [];
	for (const scope of ['project', 'user'] as const) {
		if (
			isExtensionConfigControllable({
				extensionPath: last.extensionId,
				sourceScope: last.extensionScope,
				sourceOrigin: last.extensionOrigin,
				targetScope: scope,
			})
		) {
			scopes.push(scope);
		}
	}
	if (scopes.length > 0) return { scopes };
	const origin = last.extensionOrigin;
	const scope = last.extensionScope;
	const reason =
		origin === 'package'
			? '包提供的扩展不受 Pi 的 extensions 配置控制，仅报告差异'
			: scope === 'temporary'
				? '该扩展由显式 -e/临时来源加载，宿主配置无法控制'
				: '宿主配置无法控制该加载来源';
	return { scopes: [], reason };
}

export function listDriftCandidates(cwd: string, now = new Date()): DriftCandidate[] {
	// 证据文件是全局一份：必须按项目过滤，否则 A 项目的漂移会在 B 项目的面板里被处置
	const project = resolve(cwd);
	const ignored = new Set(loadEvidenceStore(cwd, now).ignored);
	const events = loadDriftEvents(cwd, now).filter(
		(ev) => typeof ev.project === 'string' && resolve(ev.project) === project,
	);
	const groups = new Map<string, { events: DriftEventRecord[]; sessions: Set<string> }>();
	for (const ev of events) {
		// 分组键用 resolve 后的项目路径：与上面的过滤口径一致，避免同一项目的不同书写形式
		// （尾斜杠/相对路径）拆成多个候选，或让 ignored 里记的 candidateKey 失配。
		const key = [
			project,
			ev.presetSource,
			ev.preset,
			ev.dimension,
			ev.item,
			ev.direction,
			ev.writerCategory,
			ev.extensionId ?? '',
		].join('\u0000');
		const g = groups.get(key) ?? { events: [], sessions: new Set<string>() };
		g.events.push(ev);
		g.sessions.add(ev.sessionId || 'unknown');
		groups.set(key, g);
	}
	const candidates: DriftCandidate[] = [];
	for (const [key, g] of groups) {
		if (ignored.has(key)) continue;
		if (g.sessions.size < DRIFT_SESSION_THRESHOLD) continue;
		const last = g.events[g.events.length - 1]!;
		const { scopes: disableScopes, reason: disabledReason } = disableScopesFor(last);
		candidates.push({
			key,
			project: last.project,
			presetSource: last.presetSource,
			preset: last.preset,
			dimension: last.dimension,
			item: last.item,
			direction: last.direction,
			writerCategory: last.writerCategory,
			extensionId: last.extensionId,
			extensionScope: last.extensionScope,
			extensionOrigin: last.extensionOrigin,
			extensionName: last.extensionId
				? basename(last.extensionId).replace(/\.(ts|js|mjs|cjs)$/, '')
				: undefined,
			count: g.events.length,
			sessions: g.sessions.size,
			lastAt: last.time,
			expected: last.expected,
			actual: last.actual,
			disableEligible: disableScopes.length > 0,
			disableScopes,
			disabledReason,
		});
	}
	return candidates.sort(
		(a, b) => b.count - a.count || Date.parse(b.lastAt) - Date.parse(a.lastAt),
	);
}

export function buildDisableExtensionPlan(opts: {
	cwd: string;
	extensionPath: string;
	extensionName?: string;
	scope: PromotionScope;
	observedCount?: number;
	/** 已观察到偏离的项（不是扩展提供的完整资源清单，不得当作全部连带影响展示）。 */
	affectedItems?: string[];
	sourceScope?: string;
	sourceOrigin?: string;
	candidateKey?: string;
}): ConfigChangePlan {
	const {
		cwd,
		extensionPath,
		extensionName,
		scope,
		observedCount,
		affectedItems = [],
		sourceScope,
		sourceOrigin,
		candidateKey,
	} = opts;
	const targetPath = scope === 'project' ? projectSettingsPath(cwd) : userSettingsPath();
	const targetLabel = scope === 'project' ? '项目级 Pi 配置' : '用户级 Pi 配置';
	const beforeContent = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : null;
	const details = [
		`扩展：${extensionName || basename(extensionPath)}（${extensionPath}）`,
		`目标文件：${targetPath}`,
		`作用域：${scope === 'project' ? '项目级（默认）' : '用户级（显式）'}`,
		observedCount
			? `漂移记录：已观察到 ${observedCount} 次重复偏离`
			: '漂移记录：见策略漂移报告',
		'连带影响：停用后该扩展提供的全部工具、命令、技能与资源都不再加载',
		...(affectedItems.length > 0 ? [`已观察到偏离的项：${affectedItems.join(', ')}`] : []),
		'生效时机：下次启动或 /reload（不是立即卸载当前进程）',
		'撤销：确认后可在治理面板预览并撤销',
	];
	const base = {
		kind: 'disable-extension' as const,
		cwd,
		targetLabel,
		targetPath,
		beforeContent,
		summary: `${targetLabel}停用扩展「${extensionName || basename(extensionPath)}」`,
		details,
		...(candidateKey ? { candidateKey } : {}),
	};
	// D5/D7 兜底：所选作用域的 Pi 配置控制不了这个加载来源时，绝不给出可写入的计划。
	if (
		!isExtensionConfigControllable({
			extensionPath,
			sourceScope,
			sourceOrigin,
			targetScope: scope,
		})
	) {
		return {
			...base,
			afterContent: beforeContent ?? '',
			canApply: false,
			reason: '该扩展的加载来源不受所选作用域的 Pi extensions 配置控制（包提供 / -e 显式加载 / 作用域不匹配），已拒绝生成写入',
		};
	}
	let obj: Record<string, unknown> = {};
	if (beforeContent !== null) {
		try {
			const parsed = JSON.parse(beforeContent);
			if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
				return {
					...base,
					afterContent: beforeContent,
					canApply: false,
					reason: 'Pi settings 顶层不是对象',
				};
			}
			obj = { ...(parsed as Record<string, unknown>) };
		} catch (err) {
			return {
				...base,
				afterContent: beforeContent,
				canApply: false,
				reason: `Pi settings 解析失败：${err instanceof Error ? err.message : String(err)}`,
			};
		}
	}
	const rawExt = obj.extensions;
	let extensions: string[];
	if (rawExt === undefined) extensions = [];
	else if (Array.isArray(rawExt) && rawExt.every((v) => typeof v === 'string'))
		extensions = [...rawExt];
	else
		return {
			...base,
			afterContent: beforeContent ?? '',
			canApply: false,
			reason: 'Pi settings 的 extensions 不是字符串列表',
		};
	const exclusion = `-${extensionPath}`;
	if (extensions.includes(exclusion)) {
		return {
			...base,
			afterContent: beforeContent ?? '',
			canApply: false,
			reason: '该扩展已在目标作用域停用',
		};
	}
	extensions.push(exclusion);
	obj.extensions = extensions;
	return { ...base, afterContent: JSON.stringify(obj, null, 2) + '\n', canApply: true };
}
