/**
 * review — 循环修复的「有效审查目标」回归测试（ADR-0106）
 *
 * ## 判据
 *
 * 循环修复可收敛当且仅当**修复会改变被审工件**：
 *   - `uncommitted` / `baseBranch` / `pullRequest` / `folder` 的工件就是工作区或文件本身 → 收敛
 *   - `staged` 审的是 index，而修复落在工作区（全程无 `git add`）→ 第二轮看到的内容与第一轮完全相同
 *
 * 故 `staged` 首轮照审提交内容，第二轮起降级为 `uncommitted`。
 *
 * ## 行为契约
 *
 *   首轮永远用原目标——「这次提交到底改了什么」的语义不能被降级破坏。
 *
 * @see docs/adr/0104-loop-fixing-target-degradation.md
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
	degradeLoopTarget,
	ReviewTarget,
} from '../../../extensions/verification/review/targets.js';

/** 一个不需要构造 git 环境的普通 diff 目标，用作「原样返回」的样本 */
const baseBranchTarget: ReviewTarget = { type: 'baseBranch', branch: 'main' };

describe('循环目标漂移：首轮不降级', () => {
	it('首轮审查暂存内容时仍然是 staged', () => {
		expect(degradeLoopTarget({ type: 'staged' }, 1)).toEqual({ type: 'staged' });
	});
});

describe('循环目标漂移：第二轮起 staged 降级为 uncommitted', () => {
	it('第二轮把 staged 换成 uncommitted（修复落在工作区）', () => {
		expect(degradeLoopTarget({ type: 'staged' }, 2)).toEqual({ type: 'uncommitted' });
	});

	it('后续每一轮都保持降级，不回退到 staged', () => {
		for (const pass of [3, 5, 10]) {
			expect(degradeLoopTarget({ type: 'staged' }, pass)).toEqual({ type: 'uncommitted' });
		}
	});
});

describe('循环目标漂移：其余目标一律原样', () => {
	it('uncommitted / folder / commit 不受影响', () => {
		const unaffected: ReviewTarget[] = [
			{ type: 'uncommitted' },
			{ type: 'folder', paths: ['src'] },
			{ type: 'commit', sha: 'deadbee' },
			baseBranchTarget,
		];
		for (const target of unaffected) {
			expect(degradeLoopTarget(target, 2), `${target.type} 不应被降级`).toEqual(target);
		}
	});

	it('pullRequest 目标不受影响（含 PR 元数据）', () => {
		const pr: ReviewTarget = {
			type: 'pullRequest',
			prNumber: 7,
			baseBranch: 'main',
			title: 'demo',
		};
		expect(degradeLoopTarget(pr, 2)).toEqual(pr);
	});
});

// 结构门禁（弱断言，知情接受）：`degradeLoopTarget` 的调用点在
// runLoopFixingReview 闭包内，没有公开缝可观测——单测只能证明函数本身正确，
// 证明不了「循环真的在用它」。这条正则挡的是最可能的回归：有人改回传原目标。
// 代价是重命名这类重构会让它红；与 test/vitest/extensions/review.test.ts 的源码扫描先例一致。
describe('循环目标漂移：接线（结构门禁）', () => {
	it('循环把有效目标而不是原目标交给 executeReview', () => {
		const source = readFileSync(
			resolve(__dirname, '../../../extensions/verification/review/runtime.ts'),
			'utf-8',
		);
		expect(source).toMatch(/const effectiveTarget = degradeLoopTarget\(target, pass\)/);
		expect(source).toMatch(/executeReview\(\s*ctx,\s*profile,\s*effectiveTarget,/);
	});

	it('每轮都记录有效目标，便于事后核对漂移（ADR-0106 D4）', () => {
		const source = readFileSync(
			resolve(__dirname, '../../../extensions/verification/review/runtime.ts'),
			'utf-8',
		);
		expect(source).toMatch(/effective target: %s/);
	});
});
