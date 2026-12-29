/**
 * review — 审查旁支标签的落点（ADR-0179）
 *
 * ## 为什么要有这层
 *
 * 标签原先写在分叉点（会话第一条 user 消息）上，而分叉点是所有分支的共享祖先：
 * 主线也会显示一条几百轮前的 `code-review p1`，多轮循环还会互相覆盖（同一节点后写盖前写）。
 * 这里锁住两条新契约：① 标签打在**旁支长出第一个节点**之后；② 旧布局留在分叉点的自身标签
 * 能被精确摘掉（保留用户标签 / `#` 规则标签）。
 */

import { describe, it, expect } from 'vitest';
import {
	findNewUserMessageId,
	labelReviewBranch,
	stripLegacyReviewLabels,
} from '../../../extensions/verification/review/branch-label.js';

describe('findNewUserMessageId', () => {
	it('只认新增的 user 消息：journal 的 custom 条目（appendFact）不算', () => {
		const seen = new Set(['u0', 'fact-0']);
		const entries = [
			{ id: 'u0', type: 'message', message: { role: 'user' } },
			{ id: 'fact-1', type: 'custom' },
		];
		expect(findNewUserMessageId(entries, seen)).toBeUndefined();
		entries.push({ id: 'prompt-1', type: 'message', message: { role: 'user' } });
		expect(findNewUserMessageId(entries, seen)).toBe('prompt-1');
	});

	it('历史里的旧 user 消息（已在 seen 中）不被选作本轮提示词节点', () => {
		const seen = new Set(['u0', 'u1']);
		const entries = [
			{ id: 'u0', type: 'message', message: { role: 'user' } },
			{ id: 'u1', type: 'message', message: { role: 'user' } },
		];
		expect(findNewUserMessageId(entries, seen)).toBeUndefined();
	});
});

describe('labelReviewBranch', () => {
	it('提示词节点落盘后才打标，且打在那个节点上', async () => {
		const nodes: Array<string | undefined> = [undefined, undefined, 'prompt-1'];
		let i = 0;
		const calls: Array<[string, string]> = [];
		const outcome = await labelReviewBranch({
			label: 'code-review p1',
			getPromptNodeId: () => nodes[Math.min(i++, nodes.length - 1)],
			setLabel: (entryId, label) => calls.push([entryId, label]),
			timeoutMs: 200,
			pollMs: 1,
		});
		expect(outcome).toBe('labeled');
		expect(calls).toEqual([['prompt-1', 'code-review p1']]);
	});

	it('提示词始终没落盘（超时）→ 不打标、返回 timeout，不抛', async () => {
		const calls: Array<[string, string]> = [];
		const outcome = await labelReviewBranch({
			label: 'code-review p1',
			getPromptNodeId: () => undefined,
			setLabel: (entryId, label) => calls.push([entryId, label]),
			timeoutMs: 20,
			pollMs: 1,
		});
		expect(outcome).toBe('timeout');
		expect(calls).toEqual([]);
	});

	it('setLabel 抛错 → 返回 set-label-failed（标签失败不得中断审查）', async () => {
		const outcome = await labelReviewBranch({
			label: 'code-review p1',
			getPromptNodeId: () => 'prompt-1',
			setLabel: () => {
				throw new Error('entry not found');
			},
			timeoutMs: 50,
			pollMs: 1,
		});
		expect(outcome).toBe('set-label-failed');
	});
});

describe('stripLegacyReviewLabels', () => {
	it('整串就是旧 review 标签 → 清成 undefined', () => {
		expect(stripLegacyReviewLabels('code-review', 'code-review')).toBeUndefined();
		expect(stripLegacyReviewLabels('code-review p3', 'code-review')).toBeUndefined();
		expect(stripLegacyReviewLabels('code-review p12', 'adr-review')).toBe('code-review p12');
	});

	it('多片段：只摘自身标签，保留用户标签与 # 规则标签', () => {
		expect(stripLegacyReviewLabels('code-review p2, 好#清晰', 'code-review')).toBe('好#清晰');
		expect(stripLegacyReviewLabels('好,#不清晰,code-review p2', 'code-review')).toBe(
			'好,#不清晰',
		);
	});

	it('保留未匹配片段的原有分隔形态（不归一化 `, `）', () => {
		expect(stripLegacyReviewLabels('好, #不清晰, code-review p2', 'code-review')).toBe(
			'好, #不清晰',
		);
	});

	it('没有可摘片段 → 原样返回（不触发多余写入）', () => {
		expect(stripLegacyReviewLabels('好', 'code-review')).toBe('好');
		expect(stripLegacyReviewLabels('code-review-extra p1', 'code-review')).toBe(
			'code-review-extra p1',
		);
		expect(stripLegacyReviewLabels(undefined, 'code-review')).toBeUndefined();
	});

	it('profile id 里的正则元字符按字面匹配', () => {
		expect(stripLegacyReviewLabels('adr.review p1', 'adr.review')).toBeUndefined();
		expect(stripLegacyReviewLabels('adrXreview p1', 'adr.review')).toBe('adrXreview p1');
	});
});
