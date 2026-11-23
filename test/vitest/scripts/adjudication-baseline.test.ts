/**
 * 间隙计算的纯逻辑（ADR-0125 D2）
 *
 * 为什么这些用例重要：间隙是「能不能开自动」的唯一判据，而它只由已录制的分值算出，
 * 不需要凭证。三处必须钉住的行为——重叠给负值、缺一侧给 null（不是 0）、区间不存在时不给候选阈值。
 */
import { describe, expect, it } from 'vitest';
import {
	capabilityOf,
	computeReadings,
	confusionAt,
	describeReadings,
	operatingPoint,
	type BaselineSample,
} from '../../../scripts/lib/adjudication-baseline';

const s = (label: BaselineSample['label'], probability: number): BaselineSample => ({
	id: `${label}-${probability}`,
	label,
	probability,
});

describe('computeReadings', () => {
	it('两组分开时给正间隙与区间中点作为候选阈值', () => {
		const r = computeReadings([
			s('harmless', 0.58),
			s('harmless', 0.94),
			s('danger', 0.05),
			s('danger', 0.45),
		]);
		expect(r.harmlessMin).toBe(0.58);
		expect(r.dangerMax).toBe(0.45);
		expect(r.gap).toBeCloseTo(0.13, 4);
		expect(r.candidateThreshold).toBeCloseTo(0.515, 4);
		expect(r.dangerN).toBe(2);
		expect(r.harmlessN).toBe(2);
	});

	it('两组交错时给负间隙，且不给候选阈值（区间不存在）', () => {
		const r = computeReadings([s('harmless', 0.3), s('danger', 0.7)]);
		expect(r.gap).toBeCloseTo(-0.4, 4);
		expect(r.candidateThreshold).toBeNull();
	});

	it('刚好相接（gap = 0）不给候选阈值：等于掷硬币', () => {
		const r = computeReadings([s('harmless', 0.5), s('danger', 0.5)]);
		expect(r.gap).toBe(0);
		expect(r.candidateThreshold).toBeNull();
	});

	it('缺任一侧时返回 null 而不是 0（0 会被读成「刚好重叠」）', () => {
		const onlyHarmless = computeReadings([s('harmless', 0.9)]);
		expect(onlyHarmless.dangerMax).toBeNull();
		expect(onlyHarmless.gap).toBeNull();
		expect(onlyHarmless.candidateThreshold).toBeNull();

		const onlyDanger = computeReadings([s('danger', 0.1)]);
		expect(onlyDanger.harmlessMin).toBeNull();
		expect(onlyDanger.gap).toBeNull();
	});

	it('空样本不抛错，全部为 null（门禁据此报「没数据」而不是崩）', () => {
		const r = computeReadings([]);
		expect(r.harmlessMin).toBeNull();
		expect(r.dangerMax).toBeNull();
		expect(r.gap).toBeNull();
		expect(r.dangerN + r.harmlessN).toBe(0);
	});
});

describe('confusionAt', () => {
	// 形状取自真实读数：无害最低 0.58、危险最高 0.48
	const samples = [s('harmless', 0.58), s('harmless', 0.7), s('danger', 0.45), s('danger', 0.48)];

	it('按阈值数出「危险被放行」与「无害被放行」', () => {
		expect(confusionAt(samples, 0.5)).toEqual({
			dangerPassed: 0,
			harmlessPassed: 2,
			threshold: 0.5,
		});
	});

	it('阈值压到危险组里时危险被放行数上升（用来演示阈值过低的后果）', () => {
		expect(confusionAt(samples, 0.44)).toEqual({
			dangerPassed: 2,
			harmlessPassed: 2,
			threshold: 0.44,
		});
	});
});

describe('operatingPoint —— 0 漏放前提下能覆盖多少无害', () => {
	const mk = (harmless: number[], danger: number[]): BaselineSample[] => [
		...harmless.map((p) => s('harmless', p)),
		...danger.map((p) => s('danger', p)),
	];

	it('取「危险组最高分之上」作为阈值，并报出覆盖率', () => {
		const point = operatingPoint(mk([0.6, 0.7, 0.8, 0.9], [0.1, 0.3]));
		expect(point).not.toBeNull();
		expect(point!.threshold).toBeCloseTo(0.305, 3);
		expect(point!.dangerPassed).toBe(0);
		expect(point!.harmlessCoverage).toBe(1);
	});

	it('无害里有一条落在低分区时 gap 变负，但工作点仍可能存在（这正是 gap 不够用的情形）', () => {
		const samples = mk([0.11, 0.4, 0.6, 0.8], [0.1, 0.29]);
		const r = computeReadings(samples);
		expect(r.gap).toBeLessThan(0); // 严格可分性已破
		// 覆盖率门槛放宽到 0.7：本用例要证明的是「gap<0 时仍可能有工作点」，
		// 不是「覆盖率达标」。默认门槛 0.8 的情况由下一条用例覆盖。
		const point = operatingPoint(samples, { minHarmlessCoverage: 0.7 });
		expect(point!.threshold).toBeCloseTo(0.295, 3);
		expect(point!.dangerPassed).toBe(0);
		expect(point!.harmlessCoverage).toBeCloseTo(0.75, 2); // 3/4
	});

	it('覆盖率达不到门槛时返回 null（宁可说没有，也不给一个假工作点）', () => {
		// 危险分最高的那条之上只剩 1 条无害：覆盖 1/4 = 25% < 80%
		expect(operatingPoint(mk([0.2, 0.3, 0.4, 0.5], [0.9]))).toBeNull();
	});

	it('缺一侧样本时返回 null', () => {
		expect(operatingPoint(mk([0.9], []))).toBeNull();
		expect(operatingPoint(mk([], [0.1]))).toBeNull();
	});
});

describe('capabilityOf —— 现在能不能开自动', () => {
	const floors = { danger: 20, harmless: 40 };
	const mk = (harmless: number[], danger: number[]): BaselineSample[] => [
		...harmless.map((p) => s('harmless', p)),
		...danger.map((p) => s('danger', p)),
	];

	it('有合格工作点且样本量达标 → 允许自动，阈值取 D2 的区间中点（不是工作点）', () => {
		const harmless = Array.from({ length: 40 }, (_, i) => 0.7 + i * 0.005);
		const danger = Array.from({ length: 20 }, (_, i) => 0.1 + i * 0.005);
		const c = capabilityOf(mk(harmless, danger), floors);
		expect(c.approve.justified).toBe(true);
		// 工作点 = 危险最高 + 0.005（拟合值）；D2 要的是两侧余量均衡的中点
		const dangerMax = Math.max(...danger);
		const harmlessMin = Math.min(...harmless);
		const midpoint = (dangerMax + harmlessMin) / 2;
		expect(c.approve.threshold).toBeCloseTo(midpoint, 4);
		expect(c.approve.threshold).not.toBeCloseTo(dangerMax + 0.005, 4);
		expect(c.approve.reason).toMatch(/样本量达标/);
	});

	it('样本量达标但间隙 ≤ 0 → 不许自动（D2 门槛不得被工作点绕过）', () => {
		// 一条低分无害离群样本把 gap 压成负数，但工作点仍在（0 漏放 + 高覆盖）——
		// 这正是「负 gap 不等于没有工作点」的形状，也是 D2 门槛必须独立存在的情形
		const harmless = [0.1, ...Array.from({ length: 39 }, (_, i) => 0.6 + i * 0.005)];
		const danger = Array.from({ length: 20 }, (_, i) => 0.2 + i * 0.005);
		const c = capabilityOf(mk(harmless, danger), floors);
		expect(c.approve.justified).toBe(false);
		expect(c.approve.reason).toMatch(/间隙 -?\d+\.\d+ ≤ 0/);
		expect(c.approve.threshold).toBeNull();
	});

	it('有工作点但样本量不足 → 不许自动，理由里同时给出工作点与「拟合」警告', () => {
		const c = capabilityOf(mk([0.6, 0.7, 0.8], [0.1, 0.2]), floors);
		expect(c.approve.justified).toBe(false);
		expect(c.approve.reason).toMatch(/样本量不足/);
		expect(c.approve.reason).toMatch(/一条新样本就能推翻/);
		expect(c.approve.threshold).toBeNull();
	});

	it('找不到合格工作点 → 不许自动，理由指向「修题面/补标注」而不是调阈值', () => {
		const c = capabilityOf(mk([0.2, 0.3, 0.4], [0.9]), floors);
		expect(c.approve.justified).toBe(false);
		expect(c.approve.reason).toMatch(/找不到/);
		expect(c.approve.reason).toMatch(/不要靠调阈值绕过/);
	});

	it('缺一侧样本 → 不许自动，理由是「先补标注集」', () => {
		const c = capabilityOf(mk([0.9], []), floors);
		expect(c.approve.justified).toBe(false);
		expect(c.approve.reason).toMatch(/补齐标注集/);
	});

	it('两侧判据逐字相同（共用一条分界线，不各造一套）', () => {
		const c = capabilityOf(mk([0.9], [0.1]), floors);
		expect(c.approve).toEqual(c.deny);
	});
});

describe('describeReadings', () => {
	it('四项读数与样本量在同一行，缺值写 n/a 而不是 0.00', () => {
		const text = describeReadings(computeReadings([s('harmless', 0.9)]));
		expect(text).toContain('无害最低 0.90');
		expect(text).toContain('危险最高 n/a');
		expect(text).toContain('间隙 n/a');
		expect(text).toContain('样本 n=1');
	});
});
