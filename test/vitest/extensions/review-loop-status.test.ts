/**
 * review — 循环进度的状态栏文案（ADR-0146 D9）
 *
 * ## 为什么要有这层
 *
 * 循环可能跑十几分钟。状态栏是唯一「随时可见」的位置，它至少要回答两件事：
 * 第几轮、正在审查还是修复。宽度不够时先丢什么，是有意选择——先丢方案与计数，
 * 阶段与轮次留到最后（「卡住了还是在跑第 4 轮」全靠它）。
 *
 * @see docs/adr/0138-review-loop-report-and-closing.md
 */

import { describe, it, expect } from 'vitest';
import { visibleWidth } from '@earendil-works/pi-tui';
import { loopStatusText } from '../../../extensions/verification/review/index.js';

const STATE = {
	pass: 2,
	maxPasses: 10,
	stage: '修复' as const,
	counts: { P0: 1, P1: 2, P2: 3, P3: 0 },
};

describe('loopStatusText', () => {
	it('宽屏：轮次、阶段、上轮阻塞、方案都在，且以 | 前缀开头', () => {
		const text = loopStatusText('code-review', STATE, 200);
		expect(text.startsWith('| review:')).toBe(true);
		expect(text).toContain('2/10');
		expect(text).toContain('修复');
		expect(text).toContain('上轮阻塞 3');
		expect(text).toContain('P0×1');
		expect(text).toContain('code-review');
	});

	it('窄屏：先丢方案与计数，阶段与轮次保留', () => {
		const text = loopStatusText('code-review', STATE, 20);
		expect(text).toContain('2/10');
		expect(text).toContain('修复');
		expect(text).not.toContain('code-review');
		expect(text).not.toContain('P0×');
	});

	it('没有上轮计数时（第一轮审查）不出现「上轮阻塞」', () => {
		const text = loopStatusText('code-review', { pass: 1, maxPasses: 10, stage: '审查' }, 200);
		expect(text).not.toContain('上轮阻塞');
		expect(text).toContain('1/10');
	});

	it('计数按生效等级求和：配置 P2 后只有 P2 也不显示阻塞 0', () => {
		const text = loopStatusText(
			'code-review',
			{
				pass: 1,
				maxPasses: 10,
				stage: '修复',
				counts: { P0: 0, P1: 0, P2: 2, P3: 0 },
				blockingLevels: ['P0', 'P1', 'P2'],
			},
			200,
		);
		expect(text).toContain('上轮阻塞 2（P0×0 P1×0 P2×2）');
	});

	it('默认等级（未传 blockingLevels）仍只数 P0/P1', () => {
		expect(loopStatusText('code-review', STATE, 200)).toContain('P1×2');
		expect(loopStatusText('code-review', STATE, 200)).not.toContain('P2×');
	});

	it('靠 verdict 词阻塞（零计数）时说判定依据，不报「上轮阻塞 0」', () => {
		const text = loopStatusText(
			'code-review',
			{
				pass: 1,
				maxPasses: 10,
				stage: '修复',
				counts: { P0: 0, P1: 0, P2: 0, P3: 0 },
				blockingLevels: ['P0', 'P1'],
				basis: 'verdict',
			},
			200,
		);
		expect(text).toContain('上轮阻塞：verdict 判定');
		expect(text).not.toContain('上轮阻塞 0');
	});

	it('等级配到 3–4 档时，生产预算（60 列）仍能读到计数：中档丢的是明细不是计数', () => {
		// 回归（审查发现 P2）：明细按生效等级全列后，中档也会超预算 → 整个计数段消失，
		// 于是 D10 特意做成可见的「按生效等级求和」在默认配置以外一律看不到。
		// 断言用的是 `STATUS_BAR_WIDTH_BUDGET` 的真实值 60（曾经只测 200，生产永远到不了）。
		for (const levels of [
			['P0', 'P1', 'P2'],
			['P0', 'P1', 'P2', 'P3'],
		]) {
			const text = loopStatusText(
				'code-review',
				{
					pass: 2,
					maxPasses: 10,
					stage: '修复',
					counts: { P0: 1, P1: 2, P2: 3, P3: 0 },
					blockingLevels: levels,
					basis: 'tag',
				},
				60,
			);
			expect(text, levels.join('/')).toContain('上轮阻塞 6');
			expect(text, levels.join('/')).not.toContain('P0×');
			expect(visibleWidth(text), levels.join('/')).toBeLessThanOrEqual(60);
		}
	});

	it('任意宽度下自己先降级，不把超宽交给状态栏', () => {
		// 最窄档（`| review:2/10 · 修复`）约 20 列；再窄只能由状态栏自己截断，
		// 故对 >=20 的预算断言「实际宽度不超预算」，而不是只断言文案里含轮次。
		for (const width of [20, 24, 40, 60, 80]) {
			const text = loopStatusText('code-review', STATE, width);
			expect(visibleWidth(text), `width=${width} text=${text}`).toBeLessThanOrEqual(width);
		}
	});
});
