import { createLogger } from '@zenone/pi-logger';
import { REVIEW_LOOP_START_POLL_MS, REVIEW_LOOP_START_TIMEOUT_MS } from './constants.js';
import { sleep } from './turn.js';

const log = createLogger('review');

export function findNewUserMessageId(
	entries: ReadonlyArray<{ id: string; type: string; message?: { role?: string } }>,
	seenIds: ReadonlySet<string>,
): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (
			entry &&
			entry.type === 'message' &&
			entry.message?.role === 'user' &&
			!seenIds.has(entry.id)
		) {
			return entry.id;
		}
	}
	return undefined;
}

/** `labelReviewBranch` 的结果：区分成功、超时、写入失败（日志口径不同，ADR-0179 D3）。 */
export type LabelReviewBranchOutcome = 'labeled' | 'timeout' | 'set-label-failed';

/** `labelReviewBranch` 的入参（DI 以便单测：真实调用由 executeReview 注入 ctx/pi）。 */
export interface LabelReviewBranchInput {
	label: string;
	/** 审查提示词节点 id；尚未落盘时返回 `undefined` */
	getPromptNodeId: () => string | undefined;
	setLabel: (entryId: string, label: string) => void;
	timeoutMs?: number;
	pollMs?: number;
}

/**
 * 等审查提示词落盘（旁支长出 user 消息节点），把标签打在**该节点**上（ADR-0179 D1）。
 *
 * 不打在分叉点上：分叉点（会话第一条 user 消息）是所有分支的共享祖先，主线也会显示它，
 * 于是状态行常驻一条几百轮前的 `code-review pN`。返回 `'labeled'` 表示已打上；
 * 等待超时返回 `'timeout'`，`setLabel` 抛错返回 `'set-label-failed'`（不抛——标签失败
 * 不得中断审查，ADR-0179 D3）。
 */
export async function labelReviewBranch(
	input: LabelReviewBranchInput,
): Promise<LabelReviewBranchOutcome> {
	const deadline = Date.now() + (input.timeoutMs ?? REVIEW_LOOP_START_TIMEOUT_MS);
	const pollMs = input.pollMs ?? REVIEW_LOOP_START_POLL_MS;
	for (;;) {
		const nodeId = input.getPromptNodeId();
		if (nodeId) {
			try {
				input.setLabel(nodeId, input.label);
				return 'labeled';
			} catch (error) {
				// 边界：标签失败不得中断审查（ADR-0179 D3），但原因必须落地可查。
				log.warn('Review branch label failed: %s', String(error));
				return 'set-label-failed';
			}
		}
		if (Date.now() >= deadline) return 'timeout';
		await sleep(pollMs);
	}
}

/**
 * 从分叉点的 label 里摘掉旧布局的 review 标签（ADR-0179 D2）。
 *
 * 旧布局把 `<profileId>` / `<profileId> p<N>` 整串写在分叉点上（`navigateTree` 的 label 是
 * **替换**，通常只剩这一串；但用户/规则可能后来又叠了别的片段）。只摘匹配的片段、保留其余
 * （用户标签、`#` 规则标签等）；没有任何片段被摘掉时**原样返回**（不触发多余的 label 写入）。
 */
export function stripLegacyReviewLabels(
	existing: string | undefined,
	profileId: string,
): string | undefined {
	if (!existing) return existing;
	const escaped = profileId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const legacy = new RegExp(`^${escaped}(?: p\\d+)?$`);
	// 保留未匹配片段的原样文本（含原有 `, ` 间隔），只摘匹配的整段。
	let removed = false;
	const kept: string[] = [];
	for (const part of existing.split(',')) {
		const trimmed = part.trim();
		if (legacy.test(trimmed)) {
			removed = true;
			continue;
		}
		if (trimmed !== '') kept.push(part);
	}
	if (!removed) return existing;
	const joined = kept.join(',').trim();
	return joined === '' ? undefined : joined;
}
