import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	GrowthForecast,
	previewModelPolicy,
} from '../../../extensions/context/custom-compaction/model-policy-runtime.js';
import {
	__setPolicyPathsForTest,
	createDefaultPolicyConfig,
	decide,
	loadPolicyForWrite,
	normalizePolicy,
	sameRowIdentity,
} from '../../../extensions/context/custom-compaction/policy.js';

function config() {
	const cfg = createDefaultPolicyConfig();
	return normalizePolicy({
		...cfg,
		v: 2,
		policy: {
			...cfg.policy,
			modelGroups: [
				{ model: 'a/sonnet', rows: [{ when: { minPercent: 55 }, use: 'default' }] },
				{ rows: [{ when: { minPercent: 35 }, use: 'default' }] },
			],
		},
	});
}

const input = {
	modelSpec: 'a/sonnet',
	usage: { tokens: 40_000, percent: 40 },
	available: ['default', 'passthrough'],
};

describe('model-scoped compaction', () => {
	it('forecasts from retained growth, never carries an estimate across model/window or reset', () => {
		const forecast = new GrowthForecast();
		for (const tokens of [100, 120, 140]) forecast.observe('a/sonnet', tokens, 1000);
		expect(forecast.remaining('a/sonnet', 140, 1000)).toBeUndefined();
		forecast.observe('a/sonnet', 170, 1000);
		expect(forecast.remaining('a/sonnet', 170, 1000)).toBe(800);
		expect(forecast.remaining('a/other', 170, 1000)).toBeUndefined();
		expect(forecast.remaining('a/sonnet', 170, 900)).toBeUndefined();
		forecast.reset();
		expect(forecast.remaining('a/sonnet', 170, 1000)).toBeUndefined();
	});

	it('only predicts Pi threshold when enabled and uses the session model override', () => {
		const usage = { ...input, usage: { ...input.usage, window: 100_000 } };
		const compaction = {
			enabled: true,
			reserveTokens: 5000,
			modelOverrides: { 'a/sonnet': { reserveTokens: 70_000 } },
		};
		expect(previewModelPolicy(config(), usage, () => ({ compaction })).waitingForPi).toBe(true);
		expect(
			previewModelPolicy(config(), usage, () => ({
				compaction: { ...compaction, enabled: false },
			})).waitingForPi,
		).toBe(false);
	});
	it('手写配置写了 modelGroups 但漏 v:2 时不丢弃专用组', () => {
		const base = createDefaultPolicyConfig();
		const normalized = normalizePolicy({
			...base,
			// 故意漏掉 `v`：手写配置最常见的缺口
			policy: {
				...base.policy,
				modelGroups: [
					{ model: 'a/sonnet', rows: [{ when: { minPercent: 55 }, use: 'default' }] },
				],
			},
		});
		expect(normalized.v).toBe(2);
		expect(normalized.policy.modelGroups).toHaveLength(1);
		// 丢字段会让专用模型静默回落到全局阈值，这正是要防的
		expect(decide(normalized.policy, normalized.methods, input)).toMatchObject({
			kind: 'wait',
			group: 'a/sonnet',
		});
	});

	it('行身份按可读描述比对：同下标不同内容不算同一行', () => {
		const a = { when: { minPercent: 55 }, use: 'default' } as const;
		expect(sameRowIdentity(a, { when: { minPercent: 55 }, use: 'default' })).toBe(true);
		expect(sameRowIdentity(a, { when: { minPercent: 60 }, use: 'default' })).toBe(false);
		expect(sameRowIdentity(undefined, a)).toBe(false);
	});

	it('does not fall through to the common group when the exact group has no match', () => {
		const { policy, methods } = config();
		expect(decide(policy, methods, input)).toMatchObject({ kind: 'wait', group: 'a/sonnet' });
		expect(decide(policy, methods, { ...input, modelSpec: 'b/sonnet' })).toMatchObject({
			plan: ['default'],
			rowIndex: 0,
		});
	});

	it('skips unavailable rows, never invents replacements, and checks replacement evidence', () => {
		const { policy, methods } = config();
		policy.modelGroups![0].rows = [
			{ use: 'missing' },
			{
				use: 'default',
				alternatives: ['passthrough'],
				when: { minCompressibleTokens: 20_000 },
			},
		];
		expect(
			decide(policy, methods, {
				...input,
				compressibleTokens: { default: 25_000, passthrough: 5000 },
			}),
		).toMatchObject({
			plan: ['default'],
			rowIndex: 1,
			skipped: [{ index: 0, reason: 'method-missing' }],
		});
		expect(
			decide(policy, methods, {
				...input,
				compressibleTokens: { default: 25_000, passthrough: 22_000 },
			}).plan,
		).toEqual(['default', 'passthrough']);
	});

	it('reports missing, not-enabled and executor-unavailable as distinct skip reasons', () => {
		const { policy, methods } = config();
		policy.modelGroups![0].rows = [
			{ use: 'missing' },
			{ use: 'display-only' },
			{ use: 'default' },
		];
		methods['display-only'] = {
			...methods.default,
			id: 'display-only',
			executor: { kind: 'passthrough' },
			// 方法存在、执行体可用，但不在候选启用集
		};
		const decision = decide(policy, methods, input);
		expect(decision.rowIndex).toBe(2);
		expect(decision.skipped).toEqual([
			{ index: 0, reason: 'method-missing' },
			{ index: 1, reason: 'method-not-enabled' },
		]);
		// 执行体不可用走另一个原因：方法与候选都在，只是 adapter 没注册
		const second = config();
		second.policy.modelGroups![0].rows = [{ use: 'default' }];
		expect(decide(second.policy, second.methods, { ...input, available: [] })).toMatchObject({
			skipped: [{ index: 0, reason: 'method-unavailable' }],
		});
	});

	it('引用失效优先于条件求值：带可压历史条件的缺方法行报 method-missing', () => {
		const { policy, methods } = config();
		policy.modelGroups![0].rows = [{ use: 'missing', when: { minCompressibleTokens: 20_000 } }];
		// 查不到 missing 的可压历史量（`compressibleTokens` 里没有它）不应变成「证据未知」：
		// 真实原因是这个方法压根不存在，改条件修不好。
		expect(decide(policy, methods, { ...input, compressibleTokens: {} })).toMatchObject({
			skipped: [{ index: 0, reason: 'method-missing' }],
		});
	});

	it('组内无条件行遮蔽后继行：maskedRows 必须给出，不再是空数组', () => {
		const { policy, methods } = config();
		policy.modelGroups![0].rows = [
			{ when: { minPercent: 55 }, use: 'default' },
			{ use: 'default' },
			{ when: { minPercent: 10 }, use: 'wait' },
		];
		expect(decide(policy, methods, input).maskedRows).toEqual([2]);
		// 没有命中（fallback）时同样要报遮蔽：这是静态事实，不依赖哪条命中
		expect(
			decide(policy, methods, { ...input, usage: { tokens: 0, percent: 0 } }).maskedRows,
		).toEqual([2]);
	});

	it('组内 `when: {}`（清空条件后的残留）同样算遮蔽', () => {
		const { policy, methods } = config();
		policy.modelGroups![0].rows = [
			{ when: { minPercent: 55 }, use: 'default' },
			{ when: {}, use: 'default' },
			{ when: { minPercent: 10 }, use: 'wait' },
		];
		expect(decide(policy, methods, input).maskedRows).toEqual([2]);
	});

	it('does not replace unknown forecast with zero and honors explicit wait', () => {
		const { policy, methods } = config();
		policy.modelGroups![0].rows = [
			{ use: 'default', when: { projectedRemainingAtMost: 10_000 } },
			{ use: 'wait' },
			{ use: 'default' },
		];
		expect(decide(policy, methods, input)).toMatchObject({ kind: 'wait', rowIndex: 1 });
		expect(decide(policy, methods, { ...input, projectedRemaining: 5000 })).toMatchObject({
			plan: ['default'],
			rowIndex: 0,
		});
	});
});

describe('可写层读取（防止跨层覆盖）', () => {
	const roots: string[] = [];
	function paths() {
		const root = mkdtempSync(join(tmpdir(), 'cc-write-'));
		roots.push(root);
		return {
			root,
			userFile: join(root, 'user', 'config.json'),
			projectFile: join(root, 'project', 'config.json'),
			decisionsDir: join(root, 'decisions'),
		};
	}
	afterEach(() => {
		__setPolicyPathsForTest(null);
		for (const root of roots) rmSync(root, { recursive: true, force: true });
		roots.length = 0;
	});

	it('目标层不存在时才用 fallback 初始化', () => {
		const p = paths();
		__setPolicyPathsForTest(p);
		const fallback = createDefaultPolicyConfig();
		const loaded = loadPolicyForWrite('user', fallback);
		expect(loaded).toMatchObject({ ok: true, created: true, file: p.userFile });
	});

	it('文件读不出来时返回错误，绝不用 fallback 顶上', () => {
		const p = paths();
		__setPolicyPathsForTest(p);
		const { mkdirSync } = require('node:fs') as typeof import('node:fs');
		mkdirSync(join(p.root, 'user'), { recursive: true });
		writeFileSync(p.userFile, '{ not json');
		const loaded = loadPolicyForWrite('user', createDefaultPolicyConfig());
		expect(loaded.ok).toBe(false);
		if (!loaded.ok) expect(loaded.error).toContain('无法解析');
	});

	it('旧形状与非法形状都报错，不静默覆盖', () => {
		const p = paths();
		__setPolicyPathsForTest(p);
		const { mkdirSync } = require('node:fs') as typeof import('node:fs');
		mkdirSync(join(p.root, 'user'), { recursive: true });
		writeFileSync(p.userFile, JSON.stringify({ profiles: {}, enabledProfileIds: [] }));
		const legacy = loadPolicyForWrite('user', createDefaultPolicyConfig());
		expect(legacy.ok).toBe(false);
		if (!legacy.ok) expect(legacy.error).toContain('旧形状');
		writeFileSync(p.userFile, JSON.stringify({ foo: 1 }));
		expect(loadPolicyForWrite('user', createDefaultPolicyConfig()).ok).toBe(false);
	});

	it('已有合法配置按文件读回（不拿 fallback 顶替）', () => {
		const p = paths();
		__setPolicyPathsForTest(p);
		const { mkdirSync } = require('node:fs') as typeof import('node:fs');
		mkdirSync(join(p.root, 'user'), { recursive: true });
		writeFileSync(
			p.userFile,
			JSON.stringify({
				v: 2,
				methods: {},
				policy: { modelGroups: [{ rows: [{ use: 'default' }] }] },
			}),
		);
		const loaded = loadPolicyForWrite('user', createDefaultPolicyConfig());
		expect(loaded).toMatchObject({ ok: true, created: false });
		if (loaded.ok) expect(loaded.config.policy.modelGroups).toHaveLength(1);
	});
});

describe('跳过原因区分未满足与未知', () => {
	it('条件未满足与证据未知给出不同 reason', () => {
		const { policy, methods } = config();
		policy.modelGroups![0].rows = [
			{ use: 'default', when: { minPercent: 90 } },
			{ use: 'default', when: { projectedRemainingAtMost: 10_000 } },
			{ use: 'wait' },
		];
		const unmet = decide(policy, methods, { ...input, projectedRemaining: 1 });
		expect(unmet.skipped?.[0]?.reason).toBe('condition-unmet');
		const unknown = decide(policy, methods, {
			...input,
			usage: { ...input.usage, percent: null },
		});
		expect(unknown.skipped?.[1]?.reason).toBe('condition-unknown');
	});
});
