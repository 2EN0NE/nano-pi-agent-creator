import { describe, expect, it } from 'vitest';
import {
	createDefaultPolicyConfig,
	decide,
	normalizePolicy,
	ruleIdentity,
	ruleSemanticFingerprint,
	type ConditionRow,
} from '../../../extensions/context/custom-compaction/policy.js';
import { buildDecisionRecord } from '../../../extensions/context/custom-compaction/decisions.js';

function policyWithRows(rows: ConditionRow[]) {
	const base = createDefaultPolicyConfig();
	return { ...base, policy: { ...base.policy, rows } };
}

describe('custom-compaction 规则身份与命中绑定', () => {
	it('旧配置无 id 时归一化补全稳定身份，顺序变化不改变身份', () => {
		const a: ConditionRow = { when: { minPercent: 40 }, use: 'default' };
		const b: ConditionRow = { when: { minPercent: 70 }, use: 'passthrough' };
		const first = normalizePolicy(policyWithRows([a, b]));
		const reordered = normalizePolicy(policyWithRows([b, a]));
		expect(
			first.policy.rows.every((row) => typeof row.id === 'string' && row.id.length > 0),
		).toBe(true);
		expect(first.policy.rows[0]?.id).toBeTruthy();
		expect(first.policy.rows[0]?.id).not.toBe(first.policy.rows[1]?.id);
		const byUseFirst = Object.fromEntries(
			first.policy.rows.map((row) => [row.use, ruleIdentity(row)]),
		);
		const byUseReordered = Object.fromEntries(
			reordered.policy.rows.map((row) => [row.use, ruleIdentity(row)]),
		);
		expect(byUseReordered).toEqual(byUseFirst);
	});

	it('条件或方法实质变化改变语义指纹，仅换顺序保持指纹', () => {
		const row: ConditionRow = { when: { minPercent: 40 }, use: 'default' };
		const clone: ConditionRow = { when: { minPercent: 40 }, use: 'default' };
		const changedThreshold: ConditionRow = { when: { minPercent: 50 }, use: 'default' };
		const changedMethod: ConditionRow = { when: { minPercent: 40 }, use: 'passthrough' };
		expect(ruleSemanticFingerprint(row)).toBe(ruleSemanticFingerprint(clone));
		expect(ruleSemanticFingerprint(row)).not.toBe(ruleSemanticFingerprint(changedThreshold));
		expect(ruleSemanticFingerprint(row)).not.toBe(ruleSemanticFingerprint(changedMethod));
	});

	it('自动决策返回命中规则身份、语义指纹与当时使用的方法', () => {
		const cfg = normalizePolicy(
			policyWithRows([
				{ when: { minPercent: 80 }, use: 'default' },
				{ when: { minPercent: 40 }, use: 'passthrough' },
			]),
		);
		const row = cfg.policy.rows[1]!;
		const usage = { tokens: 50_000, percent: 50, window: 100_000 };
		const decision = decide(cfg.policy, cfg.methods, {
			usage,
			available: Object.keys(cfg.methods),
		});
		expect(decision.kind).toBe('compact');
		expect(decision.rowIndex).toBe(1);
		expect(decision.matchedRule).toMatchObject({
			id: ruleIdentity(row),
			fingerprint: ruleSemanticFingerprint(row),
			use: 'passthrough',
			index: 1,
		});
		const record = buildDecisionRecord({
			initiator: 'policy',
			decision,
			usage,
			candidates: cfg.policy.candidates,
		});
		expect(record.rows[0]).toMatchObject({
			index: 1,
			id: ruleIdentity(row),
			fingerprint: ruleSemanticFingerprint(row),
			use: 'passthrough',
		});
	});

	it('显式 id 在条件变化后保持身份，但指纹变化用于使旧反馈失效', () => {
		const before: ConditionRow = {
			id: 'rule-stable',
			when: { minPercent: 40 },
			use: 'default',
		};
		const after: ConditionRow = { id: 'rule-stable', when: { minPercent: 60 }, use: 'default' };
		expect(ruleIdentity(before)).toBe('rule-stable');
		expect(ruleIdentity(after)).toBe('rule-stable');
		expect(ruleSemanticFingerprint(before)).not.toBe(ruleSemanticFingerprint(after));
	});
});
