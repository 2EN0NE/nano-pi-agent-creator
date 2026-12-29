import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	STRATEGY_ARMS,
	strategyArmFor,
	registerRouterLab,
	recordRouterSample,
	effectivenessArmsFor,
} from '../../../extensions/auto/pi-model-router/lab-experiments.js';

describe('pi-lab 双正交在线实验（ADR-0194）', () => {
	it('70/15/15 稳定分桶：同会话恒定，分布近似权重', () => {
		expect(STRATEGY_ARMS.map((a) => a.weight)).toEqual([70, 15, 15]);
		expect(strategyArmFor('session-x')).toBe(strategyArmFor('session-x'));
		const counts: Record<string, number> = {};
		for (let i = 0; i < 4000; i++) {
			const arm = strategyArmFor(`s-${i}`);
			counts[arm] = (counts[arm] ?? 0) + 1;
		}
		expect(counts.weighted).toBeGreaterThan(2400);
		expect(counts['in-pool-explore']).toBeGreaterThan(300);
		expect(counts['pool-judgment']).toBeGreaterThan(300);
	});

	it('效果实验臂把池子串模式按注册表展开为真实派发模型键', () => {
		const dir = mkdtempSync(join(tmpdir(), 'router-arms-'));
		const agentDir = mkdtempSync(join(tmpdir(), 'router-arms-agent-'));
		mkdirSync(join(dir, '.pi', 'extensions-data', 'pi-model-router'), { recursive: true });
		writeFileSync(
			join(dir, '.pi', 'extensions-data', 'pi-model-router', 'config.json'),
			JSON.stringify({ models: { general: ['claude', 'fixture/exact'] } }),
			'utf8',
		);
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			const arms = effectivenessArmsFor(dir, [
				{ provider: 'anthropic', id: 'claude-sonnet' },
				{ provider: 'fixture', id: 'exact' },
				{ provider: 'x', id: 'claude-classifier', type: 'classifier' },
			]).map((arm) => arm.id);
			expect(arms).toContain('anthropic/claude-sonnet');
			expect(arms).toContain('fixture/exact');
			// 模式原文不是模型键，不得作为臂；classifier 模型也不得进入臂
			expect(arms).not.toContain('claude');
			expect(arms).not.toContain('x/claude-classifier');
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(dir, { recursive: true, force: true });
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it('pi-lab 缺失时静默降级（注册返回空句柄、record 不抛错）', async () => {
		const handles = registerRouterLab();
		expect(typeof handles).toBe('object');
		await expect(
			recordRouterSample(handles, {
				sessionId: 's1',
				tier: 'general',
				model: 'cli-proxy-api/deepseek-v4.1-flash',
				signal: 'code',
				outcome: 'success',
				costUsd: 0.01,
				durationMs: 1200,
			}),
		).resolves.toBeUndefined();
	});

	it('model-mismatch 不计成功；exploreBlocked 时不上报策略实验', async () => {
		const recorded: Array<{ arm: string; metrics: Record<string, number> }> = [];
		const fake: never = {
			record: async (armId: string, outcome: { metrics: Record<string, number> }) => {
				recorded.push({ arm: armId, metrics: outcome.metrics });
			},
		} as never;
		await recordRouterSample(
			{ effectiveness: fake, strategy: fake },
			{
				sessionId: 's1',
				tier: 'general',
				model: 'm1',
				signal: 'code',
				outcome: 'success',
				attribution: 'model-mismatch',
				costUsd: 0,
			},
		);
		// 两个实验都上报，但 model-mismatch 不计入成功统计（省略 task_success，而非记 0）
		expect(recorded.length).toBe(2);
		expect(recorded.every((r) => !('task_success' in r.metrics))).toBe(true);
		// 已知 $0 费用仍应写入成本指标（不与未知混淆）
		expect(recorded.every((r) => r.metrics.turn_cost_usd === 0)).toBe(true);

		recorded.length = 0;
		await recordRouterSample(
			{ effectiveness: fake, strategy: fake },
			{
				sessionId: 's1',
				tier: 'general',
				model: 'm1',
				signal: 'code',
				outcome: 'success',
				exploreBlocked: true,
			},
		);
		// 只上报 model-effectiveness，不上报 strategy
		expect(recorded.length).toBe(1);
		expect(recorded[0]?.metrics.task_success).toBe(1);
	});
	it('cancelled 回合省略 task_success（不把用户取消计为模型失败）', async () => {
		const recorded: Array<{ arm: string; metrics: Record<string, number> }> = [];
		const fake: never = {
			record: async (armId: string, outcome: { metrics: Record<string, number> }) => {
				recorded.push({ arm: armId, metrics: outcome.metrics });
			},
		} as never;
		await recordRouterSample(
			{ effectiveness: fake, strategy: fake },
			{
				sessionId: 's1',
				tier: 'general',
				model: 'm1',
				signal: 'code',
				outcome: 'cancelled',
				exploreBlocked: true,
			},
		);
		expect(recorded.length).toBe(1);
		expect('task_success' in recorded[0]!.metrics).toBe(false);
	});
});

import {
	effectiveStrategyArm,
	strategyArmFor as stableArm,
} from '../../../extensions/auto/pi-model-router/upstream/experiment-arms.js';

describe('策略臂阻断与效果信号归因（T08）', () => {
	it('effectiveStrategyArm：预算降档 / 权威阻断 / 池内选模不可用时退回 weighted 并标 blocked', () => {
		expect(
			effectiveStrategyArm({
				assigned: 'in-pool-explore',
				authorityBlocked: false,
				budgetBlocked: false,
				poolJudgmentEnabled: false,
			}),
		).toEqual({ arm: 'in-pool-explore', blocked: false });

		expect(
			effectiveStrategyArm({
				assigned: 'in-pool-explore',
				authorityBlocked: false,
				budgetBlocked: true,
				poolJudgmentEnabled: false,
			}),
		).toEqual({ arm: 'weighted', blocked: true });

		expect(
			effectiveStrategyArm({
				assigned: 'weighted',
				authorityBlocked: true,
				budgetBlocked: false,
				poolJudgmentEnabled: true,
			}),
		).toEqual({ arm: 'weighted', blocked: false });

		expect(
			effectiveStrategyArm({
				assigned: 'pool-judgment',
				authorityBlocked: false,
				budgetBlocked: false,
				poolJudgmentEnabled: false,
			}),
		).toEqual({ arm: 'weighted', blocked: true });
		expect(stableArm('session-x')).toBe(strategyArmFor('session-x'));
	});

	it('效果信号：工具报错率 / 回退 / GOOD/BAD 标签 / 实际策略臂写入两个实验', async () => {
		const calls: Array<{
			exp: string;
			arm: string;
			metrics: Record<string, number>;
			ctx: unknown;
		}> = [];
		const mk = (exp: string): never =>
			({
				record: async (
					armId: string,
					outcome: { metrics: Record<string, number> },
					context?: unknown,
				) => {
					calls.push({ exp, arm: armId, metrics: outcome.metrics, ctx: context });
				},
			}) as never;
		await recordRouterSample(
			{ strategy: mk('strategy'), effectiveness: mk('effectiveness') },
			{
				sessionId: 's1',
				tier: 'frontier',
				model: 'p/m1',
				signal: 'code',
				outcome: 'success',
				costUsd: 0.02,
				durationMs: 800,
				toolErrorRate: 0.5,
				userRollback: true,
				userGood: true,
				strategyArm: 'in-pool-explore',
			},
		);
		const eff = calls.find((c) => c.exp === 'effectiveness');
		expect(eff?.arm).toBe('p/m1');
		expect(eff?.ctx).toEqual({ bucket: 'frontier:code' });
		expect(eff?.metrics).toMatchObject({
			task_success: 1,
			tool_error_rate: 0.5,
			user_rollback: 1,
			user_good: 1,
			turn_cost_usd: 0.02,
			turn_latency_ms: 800,
		});
		const strat = calls.find((c) => c.exp === 'strategy');
		expect(strat?.arm).toBe('in-pool-explore');
		expect(strat?.ctx).toEqual({ tier: 'frontier', sessionId: 's1' });
	});
});

describe('pi-lab 与模型路由本地分桶等价性（单一事实源守护）', () => {
	it('strategyArmFor 与 pi-lab stableHashAssign 在 70/15/15 臂上同口径', async () => {
		const { stableHashAssign } =
			await import('../../../extensions/meta/pi-lab/core/allocation.js');
		const arms = STRATEGY_ARMS.map((a) => ({ id: a.id, label: a.label, weight: a.weight }));
		const ids = ['session-x', 's-0', 's-1', 's-42', '', 'unknown-session'];
		for (let i = 0; i < 500; i++) ids.push(`session-${i}-${(i * 7919) % 10007}`);
		for (const id of ids) {
			expect(strategyArmFor(id)).toBe(stableHashAssign(id, arms));
		}
	});
});
