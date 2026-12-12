/**
 * 成本缩放：把 `usage.cost` 的各分项按 factor 缩放，`total` 由分项之和重算。
 *
 * 为什么 total 要重算而不是直接乘：pi 的 total 与分项必须自洽，否则
 * footer 与各分析插件的数字会互相矛盾（ADR-0150 D1）。
 */

export interface CostRecord {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	total?: number;
	[key: string]: unknown;
}

const PARTS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

const round9 = (value: number): number => Number(value.toFixed(9));

export function scaleCost<T extends CostRecord>(cost: T, factor: number): T {
	if (factor === 1) return cost;

	const out: CostRecord = { ...cost };
	for (const key of PARTS) {
		const value = out[key];
		if (typeof value === 'number') out[key] = round9(value * factor);
	}

	if (typeof cost.total === 'number') {
		// 缺失的分项按 0 计入求和：`total` 必须**恒等于**四分项之和（SPEC-0005 C3）。
		// 不能回落到 `cost.total × factor`——那会让 total 与自己声称的成本构成互相矛盾，
		// 而折后 total 本来就是插件按分项相加的估算值（ADR-0150 D1）。
		out.total = round9(
			PARTS.reduce((acc, key) => {
				const value = out[key];
				return acc + (typeof value === 'number' ? value : 0);
			}, 0),
		);
		// `totalFromProvider` 是布尔标志（true = `total` 是服务商账单实报，缺席即按估算）。
		// 重算后这个 total 已是插件按分项相加的估算值，标志必须一起去掉，
		// 否则汇总侧（会话总账对标志取 AND）会把折后的估算报成「实报」。
		delete out.totalFromProvider;
	}
	return out as T;
}
