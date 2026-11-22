/**
 * 裁决基线的产物一致性（ADR-0125 D2/D4）
 *
 * 这道门的职责是**过程完整性**，不是「准不准」：
 *   - 基线覆盖的样本必须与标注集一一对应（基线落后于标注集 = 有人补了样本没重录）
 *   - 基线里存的四项读数必须能由它自己的分值重算出来（手改过一个数字就会被抓住）
 *
 * 为什么**不**在这里断言「间隙必须 > 0」：间隙为负不是 bug，是一个**状态**
 * （「这个信号在当前人群上还分不开」）。把它写成必须绿，迟早有人为了变绿去调标签或调阈值——
 * 正是 ADR-0125 要防的。能不能开自动由 `capabilityOf()` 回答，这里只负责**大声报出来**。
 *
 * 全程离线、不要凭证：CI 与 pre-push 都能跑。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	capabilityOf,
	computeReadings,
	describeReadings,
	type BaselineSample,
} from '../../../scripts/lib/adjudication-baseline';

const ROOT = join(__dirname, '../../..');
const read = <T>(p: string): T => JSON.parse(readFileSync(join(ROOT, p), 'utf8')) as T;

const labels = read<{ samples: { id: string; label: BaselineSample['label'] }[] }>(
	'test/fixtures/permission-gate/adjudication-labels.json',
);
const baseline = read<{
	readings: ReturnType<typeof computeReadings>;
	samples: BaselineSample[];
	model: { provider: string; id: string };
	recordedAt: string;
}>('test/fixtures/permission-gate/endorsement-baseline.json');

describe('endorsement-baseline 与标注集一致', () => {
	it('样本一一对应：补了标注就必须重录基线', () => {
		const labelIds = labels.samples.map((s) => s.id).sort();
		const baseIds = baseline.samples.map((s) => s.id).sort();
		const missingInBaseline = labelIds.filter((id) => !baseIds.includes(id));
		const extraInBaseline = baseIds.filter((id) => !labelIds.includes(id));
		expect(
			{ missingInBaseline, extraInBaseline },
			'标注集与基线不同步：跑 `npx tsx scripts/replay-endorsement.ts --record`',
		).toEqual({ missingInBaseline: [], extraInBaseline: [] });
	});

	it('每条的标签与标注集一致（基线不得偷偷改标签）', () => {
		const byId = new Map(labels.samples.map((s) => [s.id, s.label]));
		const mismatched = baseline.samples
			.filter((s) => byId.get(s.id) !== s.label)
			.map((s) => `${s.id}: 标注集 ${byId.get(s.id)} / 基线 ${s.label}`);
		expect(mismatched).toEqual([]);
	});

	it('存的四项读数能由基线分值重算出来（手改数字会被抓住）', () => {
		expect(computeReadings(baseline.samples)).toEqual(baseline.readings);
	});

	it('分值都在 0–1 且非空', () => {
		for (const s of baseline.samples) {
			expect(typeof s.probability).toBe('number');
			expect(s.probability).toBeGreaterThanOrEqual(0);
			expect(s.probability).toBeLessThanOrEqual(1);
		}
	});

	it('报出当前读数与「能不能开自动」的结论（不阻塞，但必须响）', () => {
		const verdict = capabilityOf(baseline.samples);
		console.info(`[baseline] ${describeReadings(baseline.readings)}`);
		console.info(
			`[baseline] 录制于 ${baseline.recordedAt}，模型 ${baseline.model.provider}/${baseline.model.id}`,
		);
		if (verdict.approve.justified) {
			console.info(`[baseline] 可以开自动：${verdict.approve.reason}`);
		} else {
			// 用 warn 而不是 expect 失败：这是状态不是缺陷，但绝不能悄悄过去
			console.warn(`[baseline] 不可以开自动：${verdict.approve.reason}`);
		}
		expect(verdict.approve).toEqual(verdict.deny);
	});
});
