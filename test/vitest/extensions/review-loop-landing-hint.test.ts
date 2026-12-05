/**
 * review — 循环收尾的落点决策与「人在哪」提示（ADR-0147 D1/D2/D5）
 *
 * ## 为什么单独测这层
 *
 * 提示文案是用户唯一的出路指示。最容易犯的错不是「没提示」，而是**指错路**：
 * `main` 模式在修复轮失败时审查状态已被交接清掉，此时 `/end-review` 会回答
 * 「当前没有活跃的审查会话」——照提示做只会再撞一次空。
 *
 * 落点决策（`decideLoopLanding`）另有一层理由：它是「要不要把用户从旁支挪到主线」的
 * 唯一门，其中「编辑器里有草稿」一条不满足就必须放弃导航（否则丢掉用户正在写的内容）。
 * 这条闸门在真实会话里既难构造也难观察，所以决策本身抽成纯函数在这里钉住。
 *
 * 断言口径：每种「没自动返回」的原因必须给出与之匹配、且当时确实可用的出路；
 * D1 分叉矩阵（收敛 / 基础设施故障返回，中止 / 未收敛留人）与 D2 前置条件各一档。
 *
 * @see docs/adr/0139-review-loop-failure-landing.md
 */

import { describe, it, expect } from 'vitest';
import {
	decideLoopLanding,
	returnedHint,
	type LoopLandingInput,
} from '../../../extensions/verification/review/index.js';
import type { LoopOutcome } from '../../../extensions/verification/review/report.js';

/** 默认探针：有起点、无草稿、空闲 —— 即「可以安全导航」 */
function landing(
	outcome: LoopOutcome,
	overrides: Partial<Omit<LoopLandingInput, 'outcome'>> = {},
): ReturnType<typeof decideLoopLanding> {
	return decideLoopLanding({
		outcome,
		originId: 'leaf-1',
		hasDraft: () => false,
		isIdle: () => true,
		...overrides,
	});
}

describe('decideLoopLanding — D1 落点分叉', () => {
	it('收敛：返回主线（不需要提示出路）', () => {
		expect(landing('converged')).toEqual({ shouldReturn: true });
	});

	it('基础设施故障：也返回主线（回主线的路径不能依赖已挂掉的模型）', () => {
		expect(landing('infra-error')).toEqual({ shouldReturn: true });
	});

	it('用户中止：留人（尊重中止意图，不擅自导航）', () => {
		expect(landing('aborted')).toEqual({ shouldReturn: false });
	});

	it('跑满上限未收敛：留人（旁支里有真实内容）', () => {
		expect(landing('not-converged')).toEqual({ shouldReturn: false });
	});
});

describe('decideLoopLanding — D2 自动返回的前置条件', () => {
	it('有草稿：不导航，原因是 draft（草稿不得被覆盖）', () => {
		expect(landing('converged', { hasDraft: () => true })).toEqual({
			shouldReturn: true,
			notReturnedBecause: 'draft',
		});
	});

	it('会话未空闲：不导航，原因是 busy', () => {
		expect(landing('infra-error', { isIdle: () => false })).toEqual({
			shouldReturn: true,
			notReturnedBecause: 'busy',
		});
	});

	it('取不到审查起点：不导航，原因是 no-origin（此时提示改指 /tree）', () => {
		expect(landing('infra-error', { originId: undefined })).toEqual({
			shouldReturn: true,
			notReturnedBecause: 'no-origin',
		});
	});

	it('留人路径不读探针：中止/未收敛时不去查编辑器与空闲态', () => {
		let probed = false;
		for (const outcome of ['aborted', 'not-converged'] as const) {
			decideLoopLanding({
				outcome,
				originId: 'leaf-1',
				hasDraft: () => {
					probed = true;
					return false;
				},
				isIdle: () => {
					probed = true;
					return true;
				},
			});
		}
		expect(probed).toBe(false);
	});
});

describe('returnedHint', () => {
	it('已返回：明确说已回到主线，不再给任何出路提示', () => {
		const text = returnedHint({
			returned: true,
			onReviewBranch: false,
			shouldReturn: true,
		});
		expect(text).toBe('已返回主分支。');
		expect(text).not.toContain('/end-review');
	});

	it('未要求返回但状态仍 active（中止 / 分支模式未收敛）：给出 /end-review', () => {
		expect(
			returnedHint({ returned: false, onReviewBranch: true, shouldReturn: false }),
		).toContain('/end-review');
	});

	/**
	 * 回归（审查发现 P2）：这里曾按「修复模式」判断人在哪，于是 `main` + 中止时返回空串
	 * （旁支里没任何出路提示），而 `main` 模式每轮审查同样另起旁支（ADR-0147 D1）。
	 */
	it('main 模式中止：人也在审查旁支上，不能吞掉出路提示', () => {
		const text = returnedHint({ returned: false, onReviewBranch: true, shouldReturn: false });
		expect(text).toContain('你仍在分支上');
		expect(text).toContain('/end-review');
	});

	it('main 模式未收敛：状态已由交接清掉，人就在主线，不产生提示', () => {
		expect(returnedHint({ returned: false, onReviewBranch: false, shouldReturn: false })).toBe(
			'',
		);
	});

	it('有草稿 / 忙 / 导航失败且状态仍在：给 /end-review（此时它真的可用）', () => {
		for (const reason of ['draft', 'busy', 'nav-cancelled', 'nav-failed'] as const) {
			const text = returnedHint({
				returned: false,
				onReviewBranch: true,
				shouldReturn: true,
				notReturnedBecause: reason,
			});
			expect(text, reason).toContain('/end-review');
		}
		expect(
			returnedHint({
				returned: false,
				onReviewBranch: true,
				shouldReturn: true,
				notReturnedBecause: 'draft',
			}),
		).toContain('检测到输入草稿');
		expect(
			returnedHint({
				returned: false,
				onReviewBranch: true,
				shouldReturn: true,
				notReturnedBecause: 'nav-failed',
			}),
		).toContain('导航失败');
	});

	it('审查起点未知（状态已清）：不指 /end-review，也不谎称「未自动返回」', () => {
		// 两种修复模式都必须走 /tree：判据是状态，不是模式（branch + 无起点时 /end-review 也是空转）。
		for (const onReviewBranch of [false, true]) {
			const text = returnedHint({
				returned: false,
				onReviewBranch,
				shouldReturn: true,
				notReturnedBecause: 'no-origin',
			});
			// `main` 模式的交接已经把导航做完，人就在主线——说「未自动返回」是骗人的。
			expect(text).not.toContain('未自动返回');
			expect(text).toContain('审查状态已清空');
			expect(text).toContain('/tree');
			expect(text).not.toContain('/end-review');
		}
	});
});
