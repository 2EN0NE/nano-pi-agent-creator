/**
 * custom-compaction 规则级人工反馈与提升候选（ADR-0180 / SPEC-0008）。
 *
 * 只有用户对一条已命中的自动规则明确选择的替代方法才进入证据；
 * 手动压缩、重压、回退不写入这里。证据按项目、规则身份、语义指纹、原方法/目标方法聚合，
 * 规则条件或原方法实质变化后旧证据自然不再匹配当前候选。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readJsonFile, writeJsonAtomic } from '@zenone/pi-config';
import { createLogger } from '@zenone/pi-logger';
import {
	activePolicyScope,
	assignStableRuleIds,
	describeRow,
	policyPaths,
	reloadPolicy,
	ruleIdentity,
	ruleSemanticFingerprint,
	type ConditionRow,
	type PolicyConfig,
} from './policy.js';
import { methodLabel } from './labels.js';
import type { DecisionRecord } from './decisions.js';

const log = createLogger('custom-compaction:rule-promotion');

export const RULE_FEEDBACK_THRESHOLD = 3;
export const RULE_FEEDBACK_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
export const RULE_FEEDBACK_MAX_RECORDS = 200;
/** 撤销记录容量上限（与 preset 的 `UNDO_MAX_RECORDS` 同口径）。 */
export const RULE_UNDO_MAX_RECORDS = 20;

export interface RuleFeedbackRecord {
	key: string;
	project: string;
	ruleId: string;
	fingerprint: string;
	ruleText: string;
	/** 命中所在 modelGroup 的 `model`（兜底分组记 `*`）；顶层 rows 的规则没有该字段。 */
	group?: string;
	fromMethod: string;
	toMethod: string;
	sessions: string[];
	firstAt: string;
	lastAt: string;
}

export interface RulePromotionUndoRecord {
	id: string;
	project: string;
	targetPath: string;
	beforeContent: string | null;
	afterContent: string;
	createdAt: string;
	candidateKey: string;
	ruleId: string;
	/** 对应 RuleFeedbackRecord.group：定位撤销目标时必须与评估用同一张规则表。 */
	group?: string;
	fingerprint: string;
	afterFingerprint: string;
	fromMethod: string;
	toMethod: string;
	/** 本次采纳是否为旧规则补写了显式 id（撤销时一并移除，回到采纳前形态）。 */
	addedRuleId?: boolean;
}

export interface RulePromotionStore {
	version: 1;
	records: RuleFeedbackRecord[];
	ignored: string[];
	undos: RulePromotionUndoRecord[];
	/**
	 * 撤销后的候选抑制时间（候选键 → 撤销时刻 ISO）。撤销不算反向反馈，但也不能立即
	 * 重提原建议：只有晚于该时刻的新人工确认（`record.lastAt` 更新）才让候选回来。
	 */
	undoSuppress?: Record<string, string>;
}

export interface RulePromotionCandidate extends RuleFeedbackRecord {
	row: ConditionRow;
	rowIndex: number;
	groupIndex?: number;
}

export interface RulePromotionPreview {
	targetPath: string;
	beforeContent: string | null;
	scope: 'user' | 'project';
	summary: string;
	details: string[];
	canApply: boolean;
	reason?: string;
}

type PathOpts = { cwd?: string; homeDir?: string };

function pathOpts(cwdOrOpts?: string | PathOpts): PathOpts {
	if (typeof cwdOrOpts === 'string') return { cwd: cwdOrOpts };
	return cwdOrOpts ?? {};
}

export function ruleFeedbackFilePath(cwdOrOpts?: string | PathOpts): string {
	// 证据文件与策略文件同目录（用户级），只取 `userFile` 的目录名——与 cwd/仓库锚点无关。
	const { userFile } = policyPaths({ homeDir: pathOpts(cwdOrOpts).homeDir });
	return join(dirname(userFile), 'rule-evidence.json');
}

function emptyStore(): RulePromotionStore {
	return { version: 1, records: [], ignored: [], undos: [] };
}

function assertUndoSuppressShape(suppress: unknown, failStore: (detail: string) => Error): void {
	if (typeof suppress !== 'object' || suppress === null || Array.isArray(suppress)) {
		throw failStore('undoSuppress 必须是「候选键 → 时间」映射');
	}
	for (const [key, at] of Object.entries(suppress as Record<string, unknown>)) {
		if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) {
			throw failStore(`undoSuppress 条目时间无法解析：${key}`);
		}
	}
}

/** 条目级结构校验：字段不符时抛出（与语法损坏同待遇）。静默丢掉坏记录会在下次写入把它永久抹掉。 */
function assertRuleStore(store: RulePromotionStore, file: string): void {
	const failStore = (detail: string): Error =>
		new Error(`规则反馈证据文件结构不受支持（${detail}）：${file}`);
	for (const r of store.records as unknown[]) {
		const rec = r as Partial<RuleFeedbackRecord> | null;
		if (!rec || typeof rec !== 'object') throw failStore('records 条目不是对象');
		for (const field of [
			'key',
			'project',
			'ruleId',
			'fingerprint',
			'ruleText',
			'fromMethod',
			'toMethod',
			'firstAt',
			'lastAt',
		] as const) {
			if (typeof rec[field] !== 'string') {
				throw failStore(`records 条目缺少/不符字段：${field}`);
			}
		}
		if (rec.group !== undefined && typeof rec.group !== 'string') {
			throw failStore('records 条目的 group 必须是字符串');
		}
		const lastAt = String(rec.lastAt);
		const firstAt = String(rec.firstAt);
		if (!Number.isFinite(Date.parse(lastAt)) || !Number.isFinite(Date.parse(firstAt))) {
			throw failStore('records 条目的时间无法解析');
		}
		if (
			!Array.isArray(rec.sessions) ||
			rec.sessions.length === 0 ||
			!rec.sessions.every((s) => typeof s === 'string')
		) {
			throw failStore('records 条目的 sessions 必须是非空字符串数组');
		}
	}
	for (const u of store.undos as unknown[]) {
		const undo = u as Partial<RulePromotionUndoRecord> | null;
		if (!undo || typeof undo !== 'object') throw failStore('undos 条目不是对象');
		for (const field of [
			'id',
			'project',
			'targetPath',
			'afterContent',
			'createdAt',
			'candidateKey',
			'ruleId',
			'fingerprint',
			'afterFingerprint',
			'fromMethod',
			'toMethod',
		] as const) {
			if (typeof undo[field] !== 'string') {
				throw failStore(`undos 条目缺少/不符字段：${field}`);
			}
		}
		if (undo.group !== undefined && typeof undo.group !== 'string') {
			throw failStore('undos 条目的 group 必须是字符串');
		}
		if (undo.addedRuleId !== undefined && typeof undo.addedRuleId !== 'boolean') {
			throw failStore('undos 条目的 addedRuleId 必须是布尔值');
		}
		if (!(undo.beforeContent === null || typeof undo.beforeContent === 'string')) {
			throw failStore('undos 条目缺少/不符字段：beforeContent');
		}
		if (!Number.isFinite(Date.parse(String(undo.createdAt)))) {
			throw failStore('undos 条目的时间无法解析');
		}
	}
	if (!store.ignored.every((entry) => typeof entry === 'string')) {
		throw failStore('ignored 必须是字符串数组');
	}
	if (store.undoSuppress !== undefined) {
		assertUndoSuppressShape(store.undoSuppress, failStore);
	}
}

function readStore(cwdOrOpts: string | PathOpts | undefined, now: Date): RulePromotionStore {
	const file = ruleFeedbackFilePath(cwdOrOpts);
	// 文件缺席 → 空库（首次落盘前同义）；语法损坏 / 顶层不是对象由 strict 抛出，
	// 禁止降级为空库后被下一次写入覆写（证据会永久丢失）。
	if (!existsSync(file)) return emptyStore();
	const parsed = readJsonFile(file, { strict: true }) as unknown;
	if (
		(parsed as { version?: unknown }).version !== 1 ||
		!Array.isArray((parsed as { records?: unknown }).records) ||
		!Array.isArray((parsed as { ignored?: unknown }).ignored) ||
		!Array.isArray((parsed as { undos?: unknown }).undos)
	) {
		throw new Error('规则反馈证据文件结构不受支持（顶层字段或版本不符）');
	}
	const store = parsed as RulePromotionStore;
	assertRuleStore(store, file);
	const cutoff = now.getTime() - RULE_FEEDBACK_MAX_AGE_MS;
	// 按「最近活跃」排序后再截断：文件顺序不等于活跃顺序，长期存在但最近仍被确认的
	// 记录不能先于「新而不活跃」的记录被淘汰。
	const records = store.records
		.filter((r) => Date.parse(r.lastAt) >= cutoff)
		.sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt))
		.slice(0, RULE_FEEDBACK_MAX_RECORDS);
	const undos = store.undos
		.filter((u) => Date.parse(u.createdAt) >= cutoff)
		.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
		.slice(0, RULE_UNDO_MAX_RECORDS);
	const undoSuppress = store.undoSuppress
		? Object.fromEntries(
				Object.entries(store.undoSuppress).filter(
					([, at]) => Number.isFinite(Date.parse(at)) && Date.parse(at) >= cutoff,
				),
			)
		: undefined;
	return {
		version: 1,
		records,
		ignored: [...new Set(store.ignored)],
		undos,
		undoSuppress,
	};
}

function saveStore(cwdOrOpts: string | PathOpts | undefined, store: RulePromotionStore): void {
	writeJsonAtomic(ruleFeedbackFilePath(cwdOrOpts), store);
}

function feedbackKey(input: {
	project: string;
	ruleId: string;
	fingerprint: string;
	group?: string;
	fromMethod: string;
	toMethod: string;
}): string {
	return [
		input.project,
		input.ruleId,
		input.fingerprint,
		input.group ?? '',
		input.fromMethod,
		input.toMethod,
	].join('\u0000');
}

export function recordRuleFeedback(
	cwd: string,
	input: {
		row: ConditionRow;
		toMethod: string;
		sessionId: string;
		/** 命中所在 modelGroup 的 `model`（兜底分组 `*`）；顶层 rows 的规则不传。 */
		group?: string;
		now?: Date;
	},
): RuleFeedbackRecord | undefined {
	if (!input.sessionId || input.toMethod === 'wait' || input.toMethod === input.row.use) {
		return undefined;
	}
	const now = input.now ?? new Date();
	const project = resolve(cwd);
	const record: RuleFeedbackRecord = {
		key: '',
		project,
		ruleId: ruleIdentity(input.row),
		fingerprint: ruleSemanticFingerprint(input.row),
		ruleText: describeRow(input.row),
		group: input.group,
		fromMethod: input.row.use,
		toMethod: input.toMethod,
		sessions: [input.sessionId],
		firstAt: now.toISOString(),
		lastAt: now.toISOString(),
	};
	record.key = feedbackKey(record);
	const store = readStore(cwd, now);
	const existing = store.records.find((r) => r.key === record.key);
	if (existing) {
		if (!existing.sessions.includes(input.sessionId)) existing.sessions.push(input.sessionId);
		existing.lastAt = record.lastAt;
	} else {
		store.records.push(record);
	}
	saveStore(cwd, store);
	// 累计值取自落库后的记录（existing 已被追加本次会话）：用新建的 record 会让日志恒报 1/3。
	const stored = existing ?? record;
	log.info(
		'rule feedback recorded: %s (%d/%d sessions)',
		stored.ruleText,
		stored.sessions.length,
		RULE_FEEDBACK_THRESHOLD,
	);
	return stored;
}

/**
 * 命中的分组键：`decideModelGroup` 把命中归属记成 `selected?.model ?? '*'`（兜底分组的
 * `model` 为 undefined，记作 `*`）。
 */
function groupKeyOf(policy: PolicyConfig, groupIndex: number | undefined): string | undefined {
	if (groupIndex === undefined) return undefined;
	const group = policy.policy.modelGroups?.[groupIndex];
	return group ? (group.model ?? '*') : undefined;
}

type RuleLocationQuery = {
	ruleId: string;
	fingerprint?: string;
	fromMethod?: string;
	group?: string;
};

function rowMatchesRule(row: ConditionRow, record: RuleLocationQuery): boolean {
	if (ruleIdentity(row) !== record.ruleId) return false;
	if (record.fingerprint !== undefined && ruleSemanticFingerprint(row) !== record.fingerprint) {
		return false;
	}
	return record.fromMethod === undefined || row.use === record.fromMethod;
}

/**
 * 在策略里定位规则。**搜索范围必须与 `decide()` 评估的范围一致**：`policy.modelGroups`
 * 存在时（含空数组）`decide()` 只评估各分组的行，顶层 `rows` 是死配置；若先扫顶层 rows，
 * 同语义的分组行会被误定位到那条永不生效的规则上（采纳写「成功」但行为不变）。
 */
function findRuleLocation(
	policy: PolicyConfig,
	record: RuleLocationQuery,
): { row: ConditionRow; rowIndex: number; groupIndex?: number } | undefined {
	const groups = policy.policy.modelGroups;
	if (groups) {
		for (const [groupIndex, group] of groups.entries()) {
			if (record.group !== undefined && (group.model ?? '*') !== record.group) continue;
			for (const [rowIndex, row] of (group.rows ?? []).entries()) {
				if (rowMatchesRule(row, record)) return { row, rowIndex, groupIndex };
			}
		}
		return undefined;
	}
	for (const [rowIndex, row] of (policy.policy.rows ?? []).entries()) {
		if (rowMatchesRule(row, record)) return { row, rowIndex };
	}
	return undefined;
}

/**
 * 在**磁盘原文**解析出的策略里定位规则。原文里的行可能没有显式 id（旧配置），因此先按
 * 与读路径同一个 `assignStableRuleIds` 算法算出 id 再比对；命中的行再按同下标映射回
 * 原文对象——写入必须落在原文对象上，不能写进带 id 的副本。
 */
function locateInConfig(
	config: PolicyConfig,
	query: RuleLocationQuery,
): { row: ConditionRow; rowIndex: number; groupIndex?: number } | undefined {
	const view: PolicyConfig = {
		...config,
		policy: {
			...config.policy,
			rows: assignStableRuleIds(config.policy.rows ?? []),
			modelGroups: config.policy.modelGroups?.map((group) => ({
				...group,
				rows: assignStableRuleIds(group.rows ?? []),
			})),
		},
	};
	const location = findRuleLocation(view, query);
	if (!location) return undefined;
	if (location.groupIndex === undefined) {
		const row = config.policy.rows?.[location.rowIndex];
		return row ? { row, rowIndex: location.rowIndex } : undefined;
	}
	const row = config.policy.modelGroups?.[location.groupIndex]?.rows?.[location.rowIndex];
	return row ? { row, rowIndex: location.rowIndex, groupIndex: location.groupIndex } : undefined;
}

export interface AutoRuleHit {
	row: ConditionRow;
	rowIndex: number;
	groupIndex?: number;
	use: string;
	ruleText: string;
	/** 命中所在 modelGroup 的 `model`（兜底分组 `*`）；顶层 rows 的规则没有该字段。 */
	group?: string;
}

/** 从决策记录尾部找最近一次自动规则命中；手动压缩记录不会成为反馈目标。 */
export function latestAutoRuleHit(
	policy: PolicyConfig,
	records: readonly DecisionRecord[],
): AutoRuleHit | undefined {
	for (let i = records.length - 1; i >= 0; i--) {
		const record = records[i];
		if (!record || record.initiator === 'manual' || record.decision !== 'compact') continue;
		const ref = record.rows?.[0];
		if (!ref || typeof ref.id !== 'string' || typeof ref.fingerprint !== 'string') continue;
		if (typeof ref.use !== 'string') continue;
		const location = findRuleLocation(policy, {
			ruleId: ref.id,
			fingerprint: ref.fingerprint,
			fromMethod: ref.use,
			group: typeof ref.group === 'string' ? ref.group : undefined,
		});
		if (!location) continue;
		const group = groupKeyOf(policy, location.groupIndex);
		return {
			...location,
			use: ref.use,
			ruleText: describeRow(location.row),
			group,
		};
	}
	return undefined;
}

export function listRuleCandidates(
	cwd: string,
	policy: PolicyConfig,
	now = new Date(),
): RulePromotionCandidate[] {
	const project = resolve(cwd);
	const store = readStore(cwd, now);
	const ignored = new Set(store.ignored);
	const undoSuppress = store.undoSuppress ?? {};
	const out: RulePromotionCandidate[] = [];
	for (const record of store.records) {
		if (record.project !== project || ignored.has(record.key)) continue;
		// 撤销不算反向反馈，但也不能立即重提：只有晚于撤销时刻的新人工确认才让候选回来。
		const suppressedAt = undoSuppress[record.key];
		if (suppressedAt && Date.parse(record.lastAt) <= Date.parse(suppressedAt)) continue;
		if (record.sessions.length < RULE_FEEDBACK_THRESHOLD) continue;
		const location = findRuleLocation(policy, record);
		if (!location) continue;
		out.push({ ...record, ...location });
	}
	return out;
}

/** 忽略一条候选：只抑制提醒（加入 ignored），保留证据、不改配置。 */
export function ignoreRuleCandidate(cwd: string, key: string, now = new Date()): void {
	const store = readStore(cwd, now);
	if (store.ignored.includes(key)) return;
	store.ignored.push(key);
	saveStore(cwd, store);
}

export function buildRulePromotionPreview(
	_cwd: string,
	policy: PolicyConfig,
	candidate: RulePromotionCandidate,
): RulePromotionPreview {
	// 策略层锚点必须与读路径（`loadPolicy` → `policyPaths()` → `repoRootFor()`，ADR-0112 D7）同源：
	// 传 `{ cwd }` 会把会话 cwd 当锚点，子目录/worktree 下会算到另一个文件与另一个活跃层，
	// 预览写成用户级、把仓库级项目策略整份抄进用户配置（policy.ts 明确禁止 `cwd: ctx.cwd`）。
	const scope = activePolicyScope();
	const paths = policyPaths();
	const targetPath = scope === 'project' ? paths.projectFile : paths.userFile;
	const beforeContent = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : null;
	const fail = (reason: string): RulePromotionPreview => ({
		targetPath,
		beforeContent,
		scope,
		summary: `替换规则方法：${candidate.ruleText}`,
		details: [`目标文件：${targetPath}`, `原因：${reason}`],
		canApply: false,
		reason,
	});
	const location = findRuleLocation(policy, candidate);
	if (!location) return fail('目标规则已变化，旧反馈不再计入，请重新确认当前自动规则');
	if (!policy.methods[candidate.toMethod]) return fail(`目标方法不存在：${candidate.toMethod}`);
	if (candidate.toMethod === location.row.use) return fail('目标方法与原方法相同，无需修改');
	const details = [
		`目标文件：${targetPath}`,
		`证据：${candidate.sessions.length} 个独立会话明确选择（最近 ${candidate.lastAt}）`,
		`目标规则：${candidate.ruleText}（规则 ${candidate.ruleId}，指纹 ${candidate.fingerprint}${
			candidate.group !== undefined ? `，分组 ${candidate.group}` : ''
		}）`,
		`拟替换方法：${methodLabel(candidate.fromMethod)}（${candidate.fromMethod}） → ${methodLabel(candidate.toMethod)}（${candidate.toMethod}）`,
		`优先级：当前命中规则位于第 ${location.rowIndex + 1} 条；只改方法，不改规则顺序与匹配条件`,
		`作用域：${scope === 'project' ? '项目级' : '用户级'}压缩策略；仅替换该既有规则的方法，不改阈值、不扩大作用域`,
		'生效时机：保存后下一次策略评估生效',
		'撤销：采纳后仅恢复该规则的原方法，不覆盖其它后续编辑',
		'状态：仅预览；确认后才会写入，写入前若目标配置变化会拒绝覆盖',
	];
	return {
		targetPath,
		beforeContent,
		scope,
		summary: `替换规则方法：${candidate.ruleText} → ${methodLabel(candidate.toMethod)}`,
		details,
		canApply: true,
	};
}

export interface RulePromotionPlan extends RulePromotionPreview {
	kind: 'rule-promotion';
	candidateKey: string;
	ruleId: string;
	/** 命中所在 modelGroup 的 `model`（兜底 `*`）；顶层 rows 的规则为 undefined。 */
	group?: string;
	/** 本次采纳是否补写了显式 id（撤销时一并移除）。 */
	addedRuleId: boolean;
	beforeFingerprint: string;
	afterFingerprint: string;
	fromMethod: string;
	toMethod: string;
	afterContent: string;
	/** 待写入的策略对象（与 `afterContent` 同源，供原子写直接用对象落盘）。 */
	afterConfig?: PolicyConfig;
}

/**
 * 按 ruleId（+ 可选分组）定位规则。与 `findRuleLocation` 同口径：`config.policy.modelGroups`
 * 存在时只搜索各分组行（`decide()` 不评估顶层 rows）。
 */
export function buildRulePromotionPlan(
	cwd: string,
	policy: PolicyConfig,
	candidate: RulePromotionCandidate,
): RulePromotionPlan {
	const preview = buildRulePromotionPreview(cwd, policy, candidate);
	const base: RulePromotionPlan = {
		...preview,
		kind: 'rule-promotion',
		candidateKey: candidate.key,
		ruleId: candidate.ruleId,
		group: candidate.group,
		addedRuleId: false,
		beforeFingerprint: candidate.fingerprint,
		afterFingerprint: candidate.fingerprint,
		fromMethod: candidate.fromMethod,
		toMethod: candidate.toMethod,
		afterContent: '',
	};
	if (!preview.canApply) return base;
	let next: PolicyConfig;
	try {
		if (preview.beforeContent === null) {
			next = structuredClone(policy);
		} else {
			const parsed = JSON.parse(preview.beforeContent) as PolicyConfig;
			if (!parsed || typeof parsed !== 'object' || !parsed.policy || !parsed.methods) {
				return { ...base, canApply: false, reason: '目标配置不是策略形状' };
			}
			next = parsed;
		}
	} catch (err) {
		return {
			...base,
			canApply: false,
			reason: `目标配置解析失败：${err instanceof Error ? err.message : String(err)}`,
		};
	}
	const location = locateInConfig(next, candidate);
	if (!location) {
		return { ...base, canApply: false, reason: '目标规则已变化，请重新预览' };
	}
	const row = location.row;
	// 本次采纳除了改方法，还可能(A)给没有 `id` 的旧规则补写稳定 id、(B)目标文件不存在时
	// 落盘当前生效策略全量内容——必须在确认页披露，否则「只改方法」与落盘内容不符（SPEC-0008 C2）。
	const hadExplicitId = typeof row.id === 'string' && row.id.trim() !== '';
	const addsExplicitId = !hadExplicitId;
	row.id = candidate.ruleId;
	row.use = candidate.toMethod;
	const afterFingerprint = ruleSemanticFingerprint(row);
	const details = [
		...preview.details.filter((line) => !line.startsWith('状态：')),
		`本层改动：规则 ${candidate.ruleId} 的方法 ${candidate.fromMethod} → ${candidate.toMethod}`,
		...(addsExplicitId
			? [`同时为该规则补写稳定 id（${candidate.ruleId}）；匹配条件与规则顺序不变`]
			: []),
		...(preview.beforeContent === null
			? [
					'目标文件尚不存在：将落盘当前生效策略的全量内容（全部规则与方法定义），不只是本次改动',
				]
			: []),
	];
	return {
		...base,
		details,
		addedRuleId: addsExplicitId,
		afterFingerprint,
		afterContent: `${JSON.stringify(next, null, 2)}\n`,
		afterConfig: next,
		canApply: true,
	};
}

export function commitRulePromotionPlan(
	cwd: string,
	plan: RulePromotionPlan,
	now = new Date(),
): { ok: boolean; reason?: string; undo?: RulePromotionUndoRecord } {
	if (!plan.canApply) return { ok: false, reason: plan.reason ?? '改动不可应用' };
	if (activePolicyScope() !== plan.scope) {
		return { ok: false, reason: '策略生效层在预览后已变化，请重新预览' };
	}
	const current = existsSync(plan.targetPath) ? readFileSync(plan.targetPath, 'utf8') : null;
	if (current !== plan.beforeContent) {
		return { ok: false, reason: '目标配置在预览后已被修改，请重新预览' };
	}
	let store: RulePromotionStore;
	try {
		store = readStore(cwd, now);
	} catch (err) {
		return {
			ok: false,
			reason: `规则反馈证据文件读取失败，未改动配置：${err instanceof Error ? err.message : String(err)}`,
		};
	}
	if (!plan.afterConfig) return { ok: false, reason: '缺少待写入的策略内容，请重新预览' };
	try {
		writeJsonAtomic(plan.targetPath, plan.afterConfig);
	} catch (err) {
		return {
			ok: false,
			reason: `目标配置写入失败：${err instanceof Error ? err.message : String(err)}`,
		};
	}
	const undo: RulePromotionUndoRecord = {
		id: `${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
		project: resolve(cwd),
		targetPath: plan.targetPath,
		beforeContent: plan.beforeContent,
		afterContent: plan.afterContent,
		createdAt: now.toISOString(),
		candidateKey: plan.candidateKey,
		ruleId: plan.ruleId,
		group: plan.group,
		addedRuleId: plan.addedRuleId,
		fingerprint: plan.beforeFingerprint,
		afterFingerprint: plan.afterFingerprint,
		fromMethod: plan.fromMethod,
		toMethod: plan.toMethod,
	};
	if (!store.ignored.includes(plan.candidateKey)) store.ignored.push(plan.candidateKey);
	store.undos.push(undo);
	try {
		saveStore(cwd, store);
	} catch (err) {
		return {
			ok: false,
			reason: `配置已写入但撤销记录保存失败：${err instanceof Error ? err.message : String(err)}`,
		};
	}
	reloadPolicy();
	return { ok: true, undo };
}

export function listRulePromotionUndos(cwd: string, now = new Date()): RulePromotionUndoRecord[] {
	const project = resolve(cwd);
	return readStore(cwd, now).undos.filter(
		(u) => typeof u.project === 'string' && resolve(u.project) === project,
	);
}

export function applyRulePromotionUndo(
	cwd: string,
	undoId: string,
	now = new Date(),
): { ok: boolean; reason?: string } {
	let store: RulePromotionStore;
	try {
		store = readStore(cwd, now);
	} catch (err) {
		return {
			ok: false,
			reason: `规则反馈证据文件读取失败：${err instanceof Error ? err.message : String(err)}`,
		};
	}
	const project = resolve(cwd);
	const undo = store.undos.find(
		(u) => u.id === undoId && typeof u.project === 'string' && resolve(u.project) === project,
	);
	if (!undo) return { ok: false, reason: '找不到撤销记录' };
	const current = existsSync(undo.targetPath) ? readFileSync(undo.targetPath, 'utf8') : null;
	if (current === null) return { ok: false, reason: '目标配置已不存在，无法安全撤销' };
	let config: PolicyConfig;
	try {
		const parsed = JSON.parse(current) as PolicyConfig;
		if (!parsed || typeof parsed !== 'object' || !parsed.policy || !parsed.methods) {
			return { ok: false, reason: '目标配置不是策略形状，无法安全撤销' };
		}
		config = parsed;
	} catch {
		return { ok: false, reason: '目标配置无法解析，无法安全撤销' };
	}
	const location = locateInConfig(config, {
		ruleId: undo.ruleId,
		group: undo.group,
	});
	if (!location) return { ok: false, reason: '目标规则已变化，无法安全撤销' };
	if (
		location.row.use !== undo.toMethod ||
		ruleSemanticFingerprint(location.row) !== undo.afterFingerprint
	) {
		return {
			ok: false,
			reason: `目标规则已变化，无法安全撤销；请手动把方法改回 ${undo.fromMethod}`,
		};
	}
	location.row.use = undo.fromMethod;
	// 采纳时补写的稳定 id 一并移除，回到采纳前形态（后续其它规则与编辑保留）
	if (undo.addedRuleId) location.row.id = undefined;
	try {
		writeJsonAtomic(undo.targetPath, config);
	} catch (err) {
		return {
			ok: false,
			reason: `撤销写入失败：${err instanceof Error ? err.message : String(err)}`,
		};
	}
	// 配置已回滚 → 立即刷新内存策略，即使下面的撤销记录落盘失败也不会让内存与磁盘脱节。
	reloadPolicy();
	store.undos = store.undos.filter((u) => u.id !== undoId);
	// 撤销不算反向反馈，但也不能立即重提原建议：把候选从 ignored 移到 undoSuppress
	// （带撤销时刻），只有出现更晚的人工确认才重新提示。
	store.ignored = store.ignored.filter((k) => k !== undo.candidateKey);
	store.undoSuppress = {
		...(store.undoSuppress ?? {}),
		[undo.candidateKey]: now.toISOString(),
	};
	try {
		saveStore(cwd, store);
	} catch (err) {
		// 与 commitRulePromotionPlan 同型：说清「配置已改、记录没落盘」，不假装成功。
		return {
			ok: false,
			reason: `配置已撤销但撤销记录更新失败：${err instanceof Error ? err.message : String(err)}`,
		};
	}
	return { ok: true };
}
