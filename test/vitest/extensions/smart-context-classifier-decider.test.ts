/**
 * `classifier` 决策器（issues/03）：挑模型 → 组题面 → 判置信度 → 失败一律交回降级链。
 *
 * 关键契约（ADR-0128 D2/D4）：分类器不可用是常态，**不抛错**；
 * 没给概率不能当「有把握」放行；低置信度降级而不是硬选。
 */
import { describe, expect, it, vi } from 'vitest';
import {
	buildQuestion,
	createClassifierDecider,
	type ClassifierRegistryLike,
} from '../../../extensions/context/smart-context/src/assembly/deciders/classifier.js';

function registry(over: Partial<ClassifierRegistryLike> = {}): ClassifierRegistryLike {
	return {
		getAvailableOfType: async () => [{ provider: 'typesafe', id: 'jev-latest' }],
		classify: async () => ({
			stopReason: 'stop',
			answers: {
				pack: {
					type: 'choice',
					choice: 'model/claude',
					probabilities: { 'model/claude': 0.93, default: 0.07 },
				},
			},
		}),
		...over,
	};
}

const input = { model: { provider: 'p', id: 'claude-opus-4-8-v4-pro' }, family: 'claude' };
const ctx = (r: ClassifierRegistryLike) => ({
	families: ['claude', 'deepseek'],
	modelRegistry: r,
	deadlineMs: 200,
});

describe('题面', () => {
	it('候选 = 已声明家族 + default，每个候选都有人话说明', () => {
		const q = buildQuestion(['claude', 'deepseek']);
		expect(Object.keys(q.criteria).sort()).toEqual([
			'default',
			'model/claude',
			'model/deepseek',
		]);
		expect(q.instructions).toContain('default');
	});
});

describe('正常路径', () => {
	it('命中候选且有概率 → 返回带 confidence 的决策', async () => {
		const d = createClassifierDecider({
			provider: 'typesafe',
			id: 'jev-latest',
			minConfidence: 0.6,
		});
		const decision = await d.choose(input, ctx(registry()));
		expect(decision).toMatchObject({ packId: 'model/claude', confidence: 0.93 });
		expect(d.profile).toEqual({ cost: 'cheap', latency: 'fast' });
		expect(d.id).toBe('classifier:typesafe/jev-latest');
	});
});

describe('失败一律带原因上抛（DeciderDecline / ValidationTimeout），由降级链顺延', () => {
	it('无凭证 / 没有该模型条目', async () => {
		const d = createClassifierDecider({
			provider: 'typesafe',
			id: 'jev-latest',
			minConfidence: 0.6,
		});
		// 软失败要带「为什么」，否则面板/日志只剩「无可奉告」（ticket 03）
		await expect(
			d.choose(input, ctx(registry({ getAvailableOfType: async () => [] }))),
		).rejects.toMatchObject({
			name: 'DeciderDecline',
			message: expect.stringContaining('typesafe'),
		});
	});

	it('目录读取抛错', async () => {
		const d = createClassifierDecider({
			provider: 'typesafe',
			id: 'jev-latest',
			minConfidence: 0.6,
		});
		const r = registry({
			getAvailableOfType: async () => {
				throw new Error('boom');
			},
		});
		await expect(d.choose(input, ctx(r))).rejects.toMatchObject({
			name: 'DeciderDecline',
			message: expect.stringContaining('registry 查询失败'),
		});
	});

	it('stopReason 非 stop（报错）', async () => {
		const d = createClassifierDecider({
			provider: 'typesafe',
			id: 'jev-latest',
			minConfidence: 0.6,
		});
		const r = registry({
			classify: async () => ({ stopReason: 'error', errorMessage: 'bad key' }),
		});
		// 原因必须传到链上（否则 failedOver 只剩「本次不作决定」）
		await expect(d.choose(input, ctx(r))).rejects.toMatchObject({
			name: 'DeciderDecline',
			message: expect.stringContaining('error'),
		});
	});

	it('答案类型不符 / 没有概率 / 答案不在候选集', async () => {
		const d = createClassifierDecider({
			provider: 'typesafe',
			id: 'jev-latest',
			minConfidence: 0.6,
		});
		const wrongType = registry({
			classify: async () => ({ stopReason: 'stop', answers: { pack: { type: 'bool' } } }),
		});
		await expect(d.choose(input, ctx(wrongType))).rejects.toMatchObject({
			name: 'DeciderDecline',
		});

		const noProb = registry({
			classify: async () => ({
				stopReason: 'stop',
				answers: { pack: { type: 'choice', choice: 'model/claude' } },
			}),
		});
		await expect(d.choose(input, ctx(noProb))).rejects.toMatchObject({
			name: 'DeciderDecline',
			message: expect.stringContaining('概率'),
		});

		// 不存在的 packId 必须当「答案不符」顺延，不能静默退化成 default
		const offList = registry({
			classify: async () => ({
				stopReason: 'stop',
				answers: {
					pack: {
						type: 'choice',
						choice: 'model/not-declared',
						probabilities: { 'model/not-declared': 0.9 },
					},
				},
			}),
		});
		await expect(d.choose(input, ctx(offList))).rejects.toMatchObject({
			name: 'DeciderDecline',
			message: expect.stringContaining('候选集'),
		});
	});

	it('置信度低于门槛', async () => {
		const d = createClassifierDecider({
			provider: 'typesafe',
			id: 'jev-latest',
			minConfidence: 0.6,
		});
		const low = registry({
			classify: async () => ({
				stopReason: 'stop',
				answers: {
					pack: {
						type: 'choice',
						choice: 'model/claude',
						probabilities: { 'model/claude': 0.41 },
					},
				},
			}),
		});
		await expect(d.choose(input, ctx(low))).rejects.toMatchObject({
			name: 'DeciderDecline',
			message: expect.stringContaining('置信度不足'),
		});
	});

	it('超时必须是独立身份（ValidationTimeout），不能被吞成「本次不作决定」', async () => {
		const d = createClassifierDecider({
			provider: 'typesafe',
			id: 'jev-latest',
			minConfidence: 0.6,
			deadlineMs: 20,
		});
		const slow = registry({
			classify: (_m, _c, opts) =>
				new Promise((resolve) => {
					opts?.signal?.addEventListener('abort', () =>
						resolve({ stopReason: 'aborted' }),
					);
				}),
		});
		await expect(d.choose(input, ctx(slow))).rejects.toMatchObject({
			name: 'ValidationTimeout',
		});
	});
});
