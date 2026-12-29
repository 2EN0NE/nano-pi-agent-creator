/**
 * review / recovery — 审查循环恢复点的契约与校验（ADR-0189 D2/D3）
 *
 * 为什么单独成模块：恢复点跨 `/reload`、跨分支、跨会话复制，校验顺序与拒绝文案是安全边界，
 * 必须能脱离 pi 运行时被纯函数单测钉住。这里只放数据形状、读取与校验；所有写入/导航/状态机
 * 仍由 `index.ts` 的循环控制。
 */

import { ALL_BLOCKING_LEVELS, type BlockingLevel } from './config.js';
import type { LoopPassRecord } from './report.js';
import type { ReviewTarget } from './targets.js';

export const REVIEW_LOOP_STATE_TYPE = 'review-loop-state';
export const REVIEW_LOOP_STATE_VERSION = 1;

export type RecoveryStatus = 'reviewing' | 'fixing' | 'finished';
export type RecoveryFinishReason = 'converged' | 'not-converged' | 'abandoned' | 'output-truncated';

export interface ReviewLoopRecoveryData {
	v: 1;
	runId: string;
	status: RecoveryStatus;
	pass: number;
	profileId: string;
	mode: 'main' | 'branch';
	target: ReviewTarget;
	extraInstruction?: string;
	maxPasses: number;
	blockingLevels: BlockingLevel[];
	originId: string;
	/** 审查轮因基础设施故障回主线前，原审查旁支的叶子条目 id（供 `/review resume` 跳回原旁支续跑，保住已读上下文） */
	branchLeafId?: string;
	sessionId: string;
	cwd: string;
	repoRoot?: string;
	branch: string | null;
	headSha?: string;
	passes: LoopPassRecord[];
	targetDegrades: string[];
	branchLabels: string[];
	/** 最后一次已完成审查读到的未修复阻塞条目原文（同报告 `remaining`） */
	remaining: string[];
	resumedCount: number;
	savedAt: string;
	/** 仅 `finished` 可带；与报告 `outcome` 枚举无关，放弃不产生新报告 */
	finishReason?: RecoveryFinishReason;
	failureDetail?: string;
}

export interface RecoveryEntryLike {
	id?: string;
	type?: unknown;
	customType?: unknown;
	data?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isPriorityCounts(value: unknown): boolean {
	if (!isRecord(value)) return false;
	return (['P0', 'P1', 'P2', 'P3'] as const).every(
		(level) => typeof value[level] === 'number' && Number.isFinite(value[level]),
	);
}

function isLoopPassRecord(value: unknown): value is LoopPassRecord {
	if (!isRecord(value)) return false;
	return (
		typeof value.pass === 'number' &&
		Number.isInteger(value.pass) &&
		value.pass >= 1 &&
		typeof value.blocking === 'boolean' &&
		isPriorityCounts(value.counts) &&
		(value.basis === 'tag' || value.basis === 'verdict' || value.basis === 'none') &&
		isStringArray(value.blockingLines)
	);
}

function isReviewTarget(value: unknown): value is ReviewTarget {
	if (!isRecord(value) || typeof value.type !== 'string') return false;
	switch (value.type) {
		case 'staged':
		case 'uncommitted':
			return true;
		case 'baseBranch':
			return isNonEmptyString(value.branch);
		case 'commit':
		case 'sinceCommit':
			return isNonEmptyString(value.sha);
		case 'pullRequest':
			return (
				typeof value.prNumber === 'number' &&
				Number.isInteger(value.prNumber) &&
				isNonEmptyString(value.baseBranch)
			);
		case 'folder':
			return isStringArray(value.paths) && value.paths.length > 0;
		default:
			return false;
	}
}

/**
 * 解析并校验恢复点数据形状；不合法返回 null（由调用方给出统一拒绝文案）。
 */
export function parseReviewLoopRecoveryData(value: unknown): ReviewLoopRecoveryData | null {
	if (!isRecord(value)) return null;
	if (value.v !== REVIEW_LOOP_STATE_VERSION) return null;
	if (!isNonEmptyString(value.runId)) return null;
	if (value.status !== 'reviewing' && value.status !== 'fixing' && value.status !== 'finished')
		return null;
	if (typeof value.pass !== 'number' || !Number.isInteger(value.pass) || value.pass < 1)
		return null;
	if (!isNonEmptyString(value.profileId)) return null;
	if (value.mode !== 'main' && value.mode !== 'branch') return null;
	if (!isReviewTarget(value.target)) return null;
	if (value.extraInstruction !== undefined && typeof value.extraInstruction !== 'string')
		return null;
	if (
		typeof value.maxPasses !== 'number' ||
		!Number.isInteger(value.maxPasses) ||
		value.maxPasses < 1
	)
		return null;
	if (
		!Array.isArray(value.blockingLevels) ||
		value.blockingLevels.length === 0 ||
		!value.blockingLevels.every((level) =>
			(ALL_BLOCKING_LEVELS as readonly string[]).includes(level as string),
		)
	)
		return null;
	if (!isNonEmptyString(value.originId)) return null;
	if (value.branchLeafId !== undefined && !isNonEmptyString(value.branchLeafId)) return null;
	if (!isNonEmptyString(value.sessionId)) return null;
	if (!isNonEmptyString(value.cwd)) return null;
	if (value.repoRoot !== undefined && typeof value.repoRoot !== 'string') return null;
	if (value.branch !== null && typeof value.branch !== 'string') return null;
	if (value.headSha !== undefined && typeof value.headSha !== 'string') return null;
	if (!Array.isArray(value.passes) || !value.passes.every(isLoopPassRecord)) return null;
	if (!isStringArray(value.targetDegrades)) return null;
	if (!isStringArray(value.branchLabels)) return null;
	if (!isStringArray(value.remaining)) return null;
	if (
		typeof value.resumedCount !== 'number' ||
		!Number.isInteger(value.resumedCount) ||
		value.resumedCount < 0
	)
		return null;
	if (!isNonEmptyString(value.savedAt)) return null;
	if (
		value.finishReason !== undefined &&
		value.finishReason !== 'converged' &&
		value.finishReason !== 'not-converged' &&
		value.finishReason !== 'abandoned' &&
		value.finishReason !== 'output-truncated'
	)
		return null;
	if (value.status === 'finished' && value.finishReason === undefined) return null;
	if (value.status !== 'finished' && value.finishReason !== undefined) return null;
	if (value.failureDetail !== undefined && typeof value.failureDetail !== 'string') return null;
	// SAFETY: 上方已逐字段校验 v=1 schema 的全部字段形状与取值；此处收窄为领域类型。
	return value as unknown as ReviewLoopRecoveryData;
}

/** 当前分支（沿 leaf 祖先链）上最新的恢复点条目；没有则返回 undefined */
export function findLatestRecoveryEntry(
	entries: readonly RecoveryEntryLike[],
): RecoveryEntryLike | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type === 'custom' && entry.customType === REVIEW_LOOP_STATE_TYPE) return entry;
	}
	return undefined;
}

/** 同一 `runId` 在整会话（所有分支）中最新一条恢复点的摘要 */
export interface RecoveryRunState {
	runId: string;
	status?: string;
	finishReason?: string;
}

/** 同一 `runId` 在整会话（所有分支）中最新一条恢复点状态 */
export function findLatestRecoveryStateForRun(
	entries: readonly RecoveryEntryLike[],
	runId: string,
): RecoveryRunState | undefined {
	let latest: RecoveryRunState | undefined;
	for (const entry of entries) {
		if (entry?.type !== 'custom' || entry.customType !== REVIEW_LOOP_STATE_TYPE) continue;
		if (!isRecord(entry.data) || entry.data.runId !== runId) continue;
		latest = {
			runId,
			status: typeof entry.data.status === 'string' ? entry.data.status : undefined,
			finishReason:
				typeof entry.data.finishReason === 'string' ? entry.data.finishReason : undefined,
		};
	}
	return latest;
}

export interface RecoveryValidationContext {
	sessionId: string;
	cwd: string;
	repoRoot?: string;
	lastProfileId: string;
	branch: string | null;
	headSha?: string;
	entryExists: (entryId: string) => boolean;
	allEntries: readonly RecoveryEntryLike[];
}

export type RecoveryRejectCode =
	| 'invalid-schema'
	| 'session-mismatch'
	| 'cwd-mismatch'
	| 'repo-mismatch'
	| 'profile-mismatch'
	| 'finished'
	| 'branch-mismatch'
	| 'origin-missing';

export interface RecoveryHeadDrift {
	recorded: string;
	current: string;
}

export type RecoveryValidationResult =
	| { ok: true; point: ReviewLoopRecoveryData; headDrift?: RecoveryHeadDrift }
	| { ok: false; code: RecoveryRejectCode; message: string };

function branchLabel(branch: string | null): string {
	return branch ?? '（脱离分支）';
}

function finishLabel(reason: string | undefined): string {
	if (reason === 'abandoned') return '已放弃';
	if (reason === 'converged') return '已收敛';
	if (reason === 'not-converged') return '未收敛';
	if (reason === 'output-truncated') return '输出截断';
	return '已结束';
}

/**
 * 按 ADR-0189 D3 的固定顺序校验候选数据；拒绝时返回具体原因，不修改任何状态。
 */
export function validateRecoveryPoint(
	candidate: unknown,
	ctx: RecoveryValidationContext,
): RecoveryValidationResult {
	const point = parseReviewLoopRecoveryData(candidate);
	if (!point) {
		return {
			ok: false,
			code: 'invalid-schema',
			message: '恢复点版本不受支持或数据无效，请重新 /review',
		};
	}
	if (point.sessionId !== ctx.sessionId) {
		return {
			ok: false,
			code: 'session-mismatch',
			message:
				'该恢复点属于另一个会话（常见于 /fork、/clone 副本）；请回原会话恢复，或重新 /review',
		};
	}
	if (point.cwd !== ctx.cwd) {
		return {
			ok: false,
			code: 'cwd-mismatch',
			message: `恢复点的工作目录不匹配：记录为「${point.cwd}」，当前为「${ctx.cwd}」`,
		};
	}
	if ((point.repoRoot ?? '') !== (ctx.repoRoot ?? '')) {
		return {
			ok: false,
			code: 'repo-mismatch',
			message: `恢复点的仓库根不匹配：记录为「${point.repoRoot ?? '（无）'}」，当前为「${ctx.repoRoot ?? '（无）'}」`,
		};
	}
	if (point.profileId !== ctx.lastProfileId) {
		return {
			ok: false,
			code: 'profile-mismatch',
			message: `恢复点的审查方案为「${point.profileId}」，当前方案为「${ctx.lastProfileId}」；请重新 /review`,
		};
	}
	const latestForRun = findLatestRecoveryStateForRun(ctx.allEntries, point.runId);
	if (point.status === 'finished' || latestForRun?.status === 'finished') {
		const reason = latestForRun?.finishReason ?? point.finishReason;
		return {
			ok: false,
			code: 'finished',
			message: `该审查循环已结束（${finishLabel(reason)}），无需恢复`,
		};
	}
	if (point.branch !== ctx.branch) {
		return {
			ok: false,
			code: 'branch-mismatch',
			message: `当前分支已从「${branchLabel(point.branch)}」变为「${branchLabel(ctx.branch)}」，无法恢复`,
		};
	}
	if (!ctx.entryExists(point.originId)) {
		return {
			ok: false,
			code: 'origin-missing',
			message: '恢复点引用的审查起点已不存在，无法恢复',
		};
	}
	const headDrift =
		point.headSha && ctx.headSha && point.headSha !== ctx.headSha
			? { recorded: point.headSha, current: ctx.headSha }
			: undefined;
	return { ok: true, point, headDrift };
}

export type RecoveryCheckResult =
	| { status: 'none' }
	| { status: 'rejected'; code: RecoveryRejectCode; message: string }
	| { status: 'ok'; point: ReviewLoopRecoveryData; headDrift?: RecoveryHeadDrift };

/** 读取当前分支最新恢复点并校验（无条目 → none，校验失败 → rejected） */
export function evaluateRecoveryPoint(
	branchEntries: readonly RecoveryEntryLike[],
	ctx: RecoveryValidationContext,
): RecoveryCheckResult {
	const entry = findLatestRecoveryEntry(branchEntries);
	if (!entry) return { status: 'none' };
	const result = validateRecoveryPoint(entry.data, ctx);
	if (!result.ok) return { status: 'rejected', code: result.code, message: result.message };
	return { status: 'ok', point: result.point, headDrift: result.headDrift };
}
