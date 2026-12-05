/**
 * review — `/end-review` 总结失败后的降级计划（ADR-0147 D3 修订）
 *
 * ## 为什么单独测这一层
 *
 * D3 说「总结失败不再把人留在分支上」，降级成免模型的「仅返回」——但降级只约束**落点**，
 * 不表示要丢掉该选项的第二个动作。旧实现把「返回并修复」静默降成「仅返回」：用户点的
 * 那个动作没发生，通知里也没说，于是复跑一次 `/end-review` 才发现发现项一条都没修。
 *
 * 这类失败模式（动作被静默丢弃）只能靠断言「有第二个动作 + 通知说清未生成总结」拦住，
 * 而 `/end-review` 的 handler 在扩展工厂闭包里，vitest 里没有可用的 `ExtensionContext`
 * （真实导航、会话树、模型调用都要有），故把降级计划抽成纯函数在这里钉住，调用点用源码
 * 扫描守住（与 `review.test.ts` 对闭包内比较值的做法一致）。
 *
 * @see extensions/verification/review/index.ts 的 summaryFailurePlan()
 * @see docs/adr/0139-review-loop-failure-landing.md
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
	summaryFailurePlan,
	type EndReviewAction,
} from '../../../extensions/verification/review/index.js';

const SOURCE_FILE = resolve(__dirname, '../../../extensions/verification/review/index.ts');

describe('summaryFailurePlan — 降级只影响落点，不丢第二个动作', () => {
	it('「返回并修复」：仍安排修复，并在通知里点明未生成总结', () => {
		const plan = summaryFailurePlan('returnAndFix', 'model 503');
		expect(plan.scheduleFix).toBe(true);
		expect(plan.notice).toContain('安排了后续修复任务');
		// 「未生成总结」必须在文案里：否则用户以为总结成功、只是没显示
		expect(plan.notice).toContain('未生成总结');
		// 失败原因要带上（与其余 `/end-review` 文案同一口径）
		expect(plan.notice).toContain('model 503');
	});

	it('「返回并总结」：不再安排修复（总结已失败，再排一轮总结没有意义）', () => {
		const plan = summaryFailurePlan('returnAndSummarize', 'model 503');
		expect(plan.scheduleFix).toBe(false);
		expect(plan.notice).toContain('未生成总结');
		expect(plan.notice).not.toContain('安排了后续修复任务');
	});

	it('「仅返回」：本就不涉及第二个动作', () => {
		const plan = summaryFailurePlan('returnOnly', 'model 503');
		expect(plan.scheduleFix).toBe(false);
		expect(plan.notice).toContain('已返回主分支');
	});

	it('只有 returnAndFix 会安排修复（三个选项全覆盖，不漏档）', () => {
		const actions: EndReviewAction[] = ['returnOnly', 'returnAndFix', 'returnAndSummarize'];
		expect(actions.filter((action) => summaryFailurePlan(action, 'e').scheduleFix)).toEqual([
			'returnAndFix',
		]);
	});
});

describe('降级分支的调用点', () => {
	/**
	 * 回归（审查发现 P2）：计划正确但调用点写成「返回并修复 → 只返回」，行为仍然被静默降级。
	 * handler 在闭包里无法实例化，故扫源码：必须由 `plan.scheduleFix` 门控，且把 `action` 传下去。
	 */
	it('由计划驱动：scheduleFixPass 受 plan.scheduleFix 门控', () => {
		const source = readFileSync(SOURCE_FILE, 'utf8');
		const at = source.indexOf('const plan = summaryFailurePlan(action, summaryResult.error)');
		expect(at, '降级分支未使用 summaryFailurePlan()').toBeGreaterThanOrEqual(0);
		const branch = source.slice(at, at + 400);
		expect(branch).toContain('if (plan.scheduleFix) scheduleFixPass(ctx, profile, action);');
		expect(branch).toContain("ctx.ui.notify(plan.notice, 'warning');");
	});
});
