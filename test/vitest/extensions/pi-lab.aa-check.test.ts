/**
 * pi-lab AA 自检 — Vitest tests
 *
 * Covers:
 *   - checkSRM：样本比例失配检查（等权 / 偏离 / 边界）
 *   - aaCalibration：AA 场景的后验校准提示
 */
import { describe, it, expect } from 'vitest';
import { aaCalibration, checkSRM } from '../../../extensions/meta/pi-lab/core/aa-check.js';

describe('checkSRM', () => {
	it('empty sample → ok', () => {
		expect(checkSRM([]).ok).toBe(true);
		expect(checkSRM([0, 0]).ok).toBe(true);
	});

	it('single arm → no SRM meaning', () => {
		expect(checkSRM([5]).ok).toBe(true);
		expect(checkSRM([5]).detail).toContain('单臂');
	});

	it('equal samples → ok', () => {
		const r = checkSRM([10, 10]);
		expect(r.ok).toBe(true);
		expect(r.detail).toContain('SRM 正常');
	});

	it('slight imbalance below chi2 threshold → ok', () => {
		// [10, 20]: Yate's 校正后 χ² = (4.5²+4.5²)/15 = 2.7 < 3.84
		expect(checkSRM([10, 20]).ok).toBe(true);
	});

	it('severe imbalance → not ok', () => {
		// [100, 0]: χ² ≈ 98 > 3.84
		const r = checkSRM([100, 0]);
		expect(r.ok).toBe(false);
		expect(r.detail).toContain('SRM 偏离');
	});

	it('small sample below expected frequency → not judged (avoid false positive)', () => {
		// [5, 0]：无护栏时 χ²=5.0>3.84 会误报，但精确二项 p≈0.0625 不显著；
		// 期望频数 2.5<5 → 判 ok 不误报
		const r = checkSRM([5, 0]);
		expect(r.ok).toBe(true);
		expect(r.detail).toContain('样本过少');
	});

	it('three-arm equal → ok', () => {
		expect(checkSRM([10, 10, 10]).ok).toBe(true);
	});
});

describe('aaCalibration', () => {
	it('returns null for non-AA experiment', () => {
		expect(aaCalibration([0.97, 0.03], [100, 100], false)).toBeNull();
	});

	it('returns null for healthy AA (win ~50/50)', () => {
		expect(aaCalibration([0.52, 0.48], [100, 100], true)).toBeNull();
	});

	it('returns hint when AA arm wins overwhelmingly with sufficient samples', () => {
		const hint = aaCalibration([0.97, 0.03], [100, 100], true);
		expect(hint).not.toBeNull();
		expect(hint).toContain('AA 自检');
	});

	it('returns null when any arm lacks minimum samples (tiny-sample guard)', () => {
		// [5, 0]：一臂 0 样本，胜出概率由先验主导，不应触发假阳性告警
		expect(aaCalibration([0.97, 0.03], [5, 0], true)).toBeNull();
		// [100, 0]：同样一侧 0 样本（SRM 已覆盖失衡，校准需双侧有数据）
		expect(aaCalibration([1.0, 0.0], [100, 0], true)).toBeNull();
	});

	it('returns null for single arm', () => {
		expect(aaCalibration([1.0], [100], true)).toBeNull();
	});
});

describe('checkSRM 加权期望（ADR-0192 D1）', () => {
	it('符合声明权重比例的非等权样本不误报', () => {
		// 70 / 15 / 15：总 100 → 期望 70/15/15，实测完全一致
		const r = checkSRM([70, 15, 15], [70, 15, 15]);
		expect(r.ok).toBe(true);
		expect(r.detail).toContain('SRM 正常');
	});

	it('非等权权重下真实偏离仍被判出', () => {
		// 声明 70/15/15，实测 10/45/45 → 严重偏离
		const r = checkSRM([10, 45, 45], [70, 15, 15]);
		expect(r.ok).toBe(false);
		expect(r.detail).toContain('声明权重');
	});

	it('缺省权重保持等权语义（向后兼容）', () => {
		expect(checkSRM([10, 10]).ok).toBe(true);
		expect(checkSRM([100, 0]).ok).toBe(false);
	});

	it('weight: 0 与 stableHashAssign 同义（零份额），不兜底成 1 制造假阳性', () => {
		// 声明 [1, 0]：第二臂永远拿不到样本是预期行为
		const r = checkSRM([100, 0], [1, 0]);
		expect(r.ok).toBe(true);
		// 零权重臂期望为 0，不应触发小样本护栏而跳过判定
		const skewed = checkSRM([10, 90], [1, 0]);
		expect(skewed.ok).toBe(false);
	});

	it('零权重臂不虚增自由度与取消 Yates 校正（按有效臂数判定）', () => {
		// 声明 [1, 0, 1]：有效臂 2（df=1、阈值 3.84、Yates 校正）；实测 62/0/38 → χ²≈5.29
		// 若按 3 臂 df=2（阈值 5.99）且不做连续性校正，会漏报为 SRM 正常
		expect(checkSRM([62, 0, 38], [1, 0, 1]).ok).toBe(false);
	});
});
