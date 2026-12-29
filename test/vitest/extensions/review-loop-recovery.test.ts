/**
 * review — 审查循环恢复点的契约与校验顺序（ADR-0189 D2/D3）
 *
 * 纯函数单测：不依赖 pi 运行时，钉住 schema 拒绝、固定校验顺序、终态遮蔽与 HEAD 漂移提示。
 */

import { describe, it, expect } from 'vitest';
import {
	REVIEW_LOOP_STATE_TYPE,
	evaluateRecoveryPoint,
	findLatestRecoveryEntry,
	findLatestRecoveryStateForRun,
	parseReviewLoopRecoveryData,
	validateRecoveryPoint,
	type RecoveryEntryLike,
	type RecoveryValidationContext,
	type ReviewLoopRecoveryData,
} from '../../../extensions/verification/review/recovery.js';

function point(overrides: Partial<ReviewLoopRecoveryData> = {}): ReviewLoopRecoveryData {
	return {
		v: 1,
		runId: 'run-1',
		status: 'reviewing',
		pass: 2,
		profileId: 'code-review',
		mode: 'main',
		target: { type: 'uncommitted' },
		maxPasses: 10,
		blockingLevels: ['P0', 'P1'],
		originId: 'start-1',
		sessionId: 'session-1',
		cwd: '/repo',
		repoRoot: '/repo',
		branch: 'main',
		headSha: 'aaa',
		passes: [
			{
				pass: 1,
				blocking: true,
				counts: { P0: 0, P1: 1, P2: 0, P3: 0 },
				basis: 'tag',
				blockingLines: ['- [P1] a.ts:1 问题'],
			},
		],
		targetDegrades: [],
		branchLabels: ['code-review p1'],
		remaining: ['- [P1] a.ts:1 问题'],
		resumedCount: 0,
		savedAt: '2026-12-27T00:00:00.000Z',
		...overrides,
	};
}

function stateEntry(data: ReviewsLoopStateDataLike, id = 'e1'): RecoveryEntryLike {
	return { id, type: 'custom', customType: REVIEW_LOOP_STATE_TYPE, data };
}
type ReviewsLoopStateDataLike = ReviewLoopRecoveryData | Record<string, unknown> | undefined;

function context(overrides: Partial<RecoveryValidationContext> = {}): RecoveryValidationContext {
	return {
		sessionId: 'session-1',
		cwd: '/repo',
		repoRoot: '/repo',
		lastProfileId: 'code-review',
		branch: 'main',
		headSha: 'aaa',
		entryExists: (id) => id === 'start-1',
		allEntries: [],
		...overrides,
	};
}

describe('parseReviewLoopRecoveryData', () => {
	it('接受合法 v1 恢复点（reviewing / fixing / finished）', () => {
		expect(parseReviewLoopRecoveryData(point())).not.toBeNull();
		expect(
			parseReviewLoopRecoveryData(point({ branchLeafId: 'leaf-review-1' })),
		).not.toBeNull();
		expect(
			parseReviewLoopRecoveryData(point({ status: 'fixing', pass: 2, resumedCount: 1 })),
		).not.toBeNull();
		expect(
			parseReviewLoopRecoveryData(
				point({
					status: 'finished',
					finishReason: 'converged',
					savedAt: '2026-12-27T00:00:00Z',
				}),
			),
		).not.toBeNull();
		expect(
			parseReviewLoopRecoveryData(point({ status: 'finished', finishReason: 'abandoned' })),
		).not.toBeNull();
		expect(
			parseReviewLoopRecoveryData(
				point({ status: 'finished', finishReason: 'output-truncated' }),
			),
		).not.toBeNull();
	});

	it('拒绝版本不支持、字段残缺或非法值', () => {
		expect(parseReviewLoopRecoveryData(point({ v: 2 as 1 }))).toBeNull();
		expect(parseReviewLoopRecoveryData(point({ pass: 0 }))).toBeNull();
		expect(parseReviewLoopRecoveryData(point({ blockingLevels: [] }))).toBeNull();
		expect(parseReviewLoopRecoveryData(point({ blockingLevels: ['P9'] as any }))).toBeNull();
		expect(
			parseReviewLoopRecoveryData(point({ target: { type: 'unknown' } as any })),
		).toBeNull();
		expect(parseReviewLoopRecoveryData(point({ status: 'finished' }))).toBeNull();
		expect(
			parseReviewLoopRecoveryData(point({ status: 'reviewing', finishReason: 'converged' })),
		).toBeNull();
		expect(parseReviewLoopRecoveryData(point({ savedAt: '' }))).toBeNull();
		expect(parseReviewLoopRecoveryData(point({ branchLeafId: '' }))).toBeNull();
		expect(
			parseReviewLoopRecoveryData(point({ branchLeafId: 123 as unknown as string })),
		).toBeNull();
		expect(parseReviewLoopRecoveryData(undefined)).toBeNull();
		expect(parseReviewLoopRecoveryData({ v: 1 })).toBeNull();
	});
});

describe('读取与终态遮蔽', () => {
	it('当前分支取最新恢复点条目（只认 custom + review-loop-state）', () => {
		const entries: RecoveryEntryLike[] = [
			{ id: 'x', type: 'message' },
			stateEntry(point({ runId: 'run-old' }), 'e1'),
			{ id: 'y', type: 'custom', customType: 'other', data: {} },
			stateEntry(point({ runId: 'run-new' }), 'e2'),
		];
		expect(findLatestRecoveryEntry(entries)?.id).toBe('e2');
		expect(findLatestRecoveryEntry([])).toBeUndefined();
	});

	it('同一 runId 以整会话最新状态为准（后续 finished 遮蔽旧分支 reviewing）', () => {
		const all: RecoveryEntryLike[] = [
			stateEntry(point({ runId: 'run-1', status: 'reviewing' }), 'old'),
			stateEntry(point({ runId: 'other', status: 'reviewing' }), 'other'),
		];
		expect(findLatestRecoveryStateForRun(all, 'run-1')?.status).toBe('reviewing');
		all.push(
			stateEntry(
				point({ runId: 'run-1', status: 'finished', finishReason: 'abandoned' }),
				'fin',
			),
		);
		const latest = findLatestRecoveryStateForRun(all, 'run-1');
		expect(latest?.status).toBe('finished');
		expect(latest?.finishReason).toBe('abandoned');
	});
});

describe('validateRecoveryPoint 固定校验顺序与拒绝文案', () => {
	it('schema 无效 → invalid-schema', () => {
		const result = validateRecoveryPoint({ v: 2 }, context());
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.code).toBe('invalid-schema');
			expect(result.message).toContain('版本不受支持或数据无效');
		}
	});

	it('sessionId 不符先于 cwd/profile 检查，并给出跨会话原因', () => {
		const result = validateRecoveryPoint(
			point({ sessionId: 'other', cwd: '/other', profileId: 'other-profile' }),
			context(),
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.code).toBe('session-mismatch');
			expect(result.message).toContain('另一个会话');
			expect(result.message).toContain('/fork');
		}
	});

	it('cwd / repoRoot / profile 各自给出记录值 vs 当前值', () => {
		const cwd = validateRecoveryPoint(point({ cwd: '/old' }), context());
		expect(cwd.ok).toBe(false);
		if (!cwd.ok) {
			expect(cwd.code).toBe('cwd-mismatch');
			expect(cwd.message).toContain('/old');
			expect(cwd.message).toContain('/repo');
		}
		const repo = validateRecoveryPoint(point({ repoRoot: '/old-root' }), context());
		expect(repo.ok).toBe(false);
		if (!repo.ok) expect(repo.code).toBe('repo-mismatch');
		const profile = validateRecoveryPoint(point({ profileId: 'adr-review' }), context());
		expect(profile.ok).toBe(false);
		if (!profile.ok) {
			expect(profile.code).toBe('profile-mismatch');
			expect(profile.message).toContain('adr-review');
			expect(profile.message).toContain('code-review');
		}
	});

	it('同 runId 全会话最新终态 finished → finished（即使当前分支条目仍是 reviewing）', () => {
		const p = point({ status: 'reviewing' });
		const allEntries = [
			stateEntry(p, 'branch-copy'),
			stateEntry(
				point({ runId: p.runId, status: 'finished', finishReason: 'abandoned' }),
				'main-terminal',
			),
		];
		const result = validateRecoveryPoint(p, context({ allEntries }));
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.code).toBe('finished');
			expect(result.message).toContain('已放弃');
			expect(result.message).toContain('无需恢复');
		}
		const selfFinished = validateRecoveryPoint(
			point({ status: 'finished', finishReason: 'converged' }),
			context(),
		);
		expect(selfFinished.ok).toBe(false);
		if (!selfFinished.ok) {
			expect(selfFinished.code).toBe('finished');
			expect(selfFinished.message).toContain('已收敛');
		}
	});

	it('分支名不符拒绝；origin 缺失拒绝', () => {
		const branch = validateRecoveryPoint(point(), context({ branch: 'feature/x' }));
		expect(branch.ok).toBe(false);
		if (!branch.ok) {
			expect(branch.code).toBe('branch-mismatch');
			expect(branch.message).toContain('main');
			expect(branch.message).toContain('feature/x');
		}
		const origin = validateRecoveryPoint(point(), context({ entryExists: () => false }));
		expect(origin.ok).toBe(false);
		if (!origin.ok) {
			expect(origin.code).toBe('origin-missing');
			expect(origin.message).toContain('审查起点已不存在');
		}
	});

	it('全部通过时接受；HEAD 漂移只回报提示不拒绝', () => {
		const same = validateRecoveryPoint(point(), context());
		expect(same.ok).toBe(true);
		if (same.ok) expect(same.headDrift).toBeUndefined();

		const drifted = validateRecoveryPoint(point(), context({ headSha: 'bbb' }));
		expect(drifted.ok).toBe(true);
		if (drifted.ok) {
			expect(drifted.headDrift).toEqual({ recorded: 'aaa', current: 'bbb' });
		}
	});
});

describe('evaluateRecoveryPoint', () => {
	it('无条目 → none；非法条目 → rejected；合法 → ok', () => {
		expect(evaluateRecoveryPoint([], context()).status).toBe('none');

		const bad = evaluateRecoveryPoint([stateEntry({ v: 1, runId: '' })], context());
		expect(bad.status).toBe('rejected');
		if (bad.status === 'rejected') expect(bad.code).toBe('invalid-schema');

		const ok = evaluateRecoveryPoint([stateEntry(point())], context());
		expect(ok.status).toBe('ok');
		if (ok.status === 'ok') expect(ok.point.pass).toBe(2);
	});
});
