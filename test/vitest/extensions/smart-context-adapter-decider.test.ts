/**
 * 可插拔适配器（issues/07）：注册校验 + 降级链里的行为。
 *
 * 契约：缺画像的注册被拒（面板无法说明「付了什么」）；未注册的 id 跳过而不是崩；
 * 适配器抛错只影响本次决策，由下一环接手。
 */
import { describe, expect, it } from 'vitest';
import { validateAdapter } from '../../../extensions/context/smart-context/src/assembly/deciders/adapter.js';
import { createChainRunner } from '../../../extensions/context/smart-context/src/assembly/deciders/chain.js';
import { createRuleDecider } from '../../../extensions/context/smart-context/src/assembly/deciders/rule.js';
import type { Decider } from '../../../extensions/context/smart-context/src/assembly/types.js';

const good: Decider = {
	id: 'my-rule',
	label: '自建判定',
	profile: { cost: 'free', latency: 'instant' },
	choose: async () => ({ packId: 'model/claude', reason: 'lookup' }),
};

describe('注册校验', () => {
	it('合法注册通过', () => {
		expect(validateAdapter(good)).toEqual({ ok: true });
	});

	it('缺 id / 缺 choose / 缺画像 被拒（画像不是可选装饰）', () => {
		expect(validateAdapter({ ...good, id: '' })).toMatchObject({ ok: false });
		expect(validateAdapter({ ...good, choose: undefined })).toMatchObject({ ok: false });
		expect(validateAdapter({ ...good, profile: undefined })).toMatchObject({ ok: false });
		expect(validateAdapter({ ...good, profile: { cost: 'free' } })).toMatchObject({
			ok: false,
		});
	});

	it('id 与内置决策器冲突时被拒（rule / classifier:* / pin）', () => {
		for (const id of ['rule', 'pin', 'classifier:typesafe/jev-latest']) {
			expect(validateAdapter({ ...good, id })).toMatchObject({ ok: false });
		}
	});
});

describe('降级链中的适配器', () => {
	const input = { model: { provider: 'p', id: 'claude-x' }, family: 'claude' };
	const ctx = { families: ['claude'] } as never;

	it('未注册的 id 被跳过（不崩），由下一环产出', async () => {
		const run = createChainRunner({
			resolve: (s) => (s.kind === 'rule' ? createRuleDecider() : null),
		});
		const out = await run({ specs: ['adapter:missing', 'rule'], input, ctx });
		expect(out.decision).toMatchObject({ packId: 'model/claude' });
		expect(out.failedOver[0]?.deciderId).toBe('adapter:missing');
		expect(out.effectiveDeciderId).toBe('rule');
	});

	it('适配器抛错 → 顺延到下一环，错误留在 failedOver 里', async () => {
		const boom: Decider = {
			...good,
			id: 'boom',
			choose: async () => {
				throw new Error('kaboom');
			},
		};
		const run = createChainRunner({
			resolve: (s) =>
				s.kind === 'rule'
					? createRuleDecider()
					: s.kind === 'adapter' && s.id === 'boom'
						? boom
						: null,
		});
		const out = await run({ specs: ['adapter:boom', 'rule'], input, ctx });
		expect(out.effectiveDeciderId).toBe('rule');
		expect(out.failedOver[0]?.reason).toContain('kaboom');
	});

	it('适配器返回 null = 本次不作决定（不是失败也不是强选）', async () => {
		const optOut: Decider = { ...good, id: 'optout', choose: async () => null };
		const run = createChainRunner({
			resolve: (s) =>
				s.kind === 'rule' ? createRuleDecider() : s.kind === 'adapter' ? optOut : null,
		});
		const out = await run({ specs: ['adapter:optout', 'rule'], input, ctx });
		expect(out.effectiveDeciderId).toBe('rule');
		expect(out.failedOver[0]).toMatchObject({ deciderId: 'optout', reason: '本次不作决定' });
	});
});
