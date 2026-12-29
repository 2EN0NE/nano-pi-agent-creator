import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	initRouterLab,
	initRouterLabInput,
	isResendCorrection,
} from '../../../extensions/auto/pi-model-router/lab-wiring.js';
import {
	appendDecision,
	noteLocalDecisionId,
} from '../../../extensions/auto/pi-model-router/upstream/router-decisions.js';

type Handler = (event: unknown, ctx: unknown) => unknown;

const cleanup: Array<() => void> = [];

afterEach(() => {
	while (cleanup.length > 0) cleanup.pop()?.();
});

describe('pi-model-router lab-wiring 接线（ADR-0194）', () => {
	it('input 记录回合起点后，turn_end 上报本回合 outcome 样本', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'lab-wiring-'));
		const prevRuntime = process.env.PI_MODEL_ROUTER_RUNTIME_DIR;
		process.env.PI_MODEL_ROUTER_RUNTIME_DIR = dir;
		cleanup.push(() => {
			if (prevRuntime === undefined) delete process.env.PI_MODEL_ROUTER_RUNTIME_DIR;
			else process.env.PI_MODEL_ROUTER_RUNTIME_DIR = prevRuntime;
			rmSync(dir, { recursive: true, force: true });
			delete (globalThis as { __labApi?: unknown }).__labApi;
			delete (globalThis as { __piModelRouterExperiment?: unknown })
				.__piModelRouterExperiment;
		});

		const calls: Array<{ arm: string; metrics: Record<string, number> }> = [];
		const fakeExperiment = {
			select: async () => 'weighted',
			record: async (armId: string, outcome: { metrics: Record<string, number> }) => {
				calls.push({ arm: armId, metrics: outcome.metrics });
			},
		};
		(globalThis as { __labApi?: unknown }).__labApi = {
			getExperimentManager: () => ({
				registerWeakExperiment: () => fakeExperiment,
			}),
		};

		const handlers = new Map<string, Handler>();
		const pi = {
			on: (event: string, handler: Handler) => {
				handlers.set(event, handler);
			},
		};
		initRouterLab(pi as never);

		const ctx = {
			sessionManager: {
				getSessionId: () => 's1',
				getBranch: () => [],
				getLabel: () => undefined,
			},
		};
		await handlers.get('session_start')!({}, ctx);
		await handlers.get('input')!({ text: 'hello' }, ctx);

		await new Promise((resolve) => setTimeout(resolve, 5));
		appendDecision({
			ts: new Date().toISOString(),
			kind: 'dispatch',
			decisionId: 'd1',
			tier: 'general',
			tierSource: 'inline',
			model: 'p/m1',
			candidatePool: ['p/m1'],
			skipped: [],
			classifierCostUsd: null,
			promptTokens: null,
			taskSignal: 'general',
		});
		noteLocalDecisionId('d1');
		// 并发 pi 进程写下的别人家的 dispatch/outcome：不得被当成本会话样本
		appendDecision({
			ts: new Date().toISOString(),
			kind: 'dispatch',
			decisionId: 'd-other-process',
			tier: 'frontier',
			tierSource: 'inline',
			model: 'p/m2',
			candidatePool: ['p/m2'],
			skipped: [],
			classifierCostUsd: null,
			promptTokens: null,
			taskSignal: 'general',
		});
		appendDecision({
			ts: new Date().toISOString(),
			kind: 'outcome',
			decisionId: 'd-other-process',
			model: 'p/m2',
			candidatePool: [],
			skipped: [],
			classifierCostUsd: null,
			promptTokens: null,
			outcome: 'success',
			durationMs: 5,
		});
		appendDecision({
			ts: new Date().toISOString(),
			kind: 'outcome',
			decisionId: 'd1',
			model: 'p/m1',
			candidatePool: [],
			skipped: [],
			classifierCostUsd: null,
			promptTokens: null,
			outcome: 'success',
			durationMs: 5,
		});
		// 让 turn_end 时刻晚于 outcome 记录，覆盖「未写入起点时全部被过滤」的回归
		await new Promise((resolve) => setTimeout(resolve, 5));
		await handlers.get('turn_end')!({ messageEntryId: 'e1' }, ctx);

		expect(calls.some((call) => call.metrics.task_success === 1)).toBe(true);
		// 只有本进程派发的 d1 被上报（effectiveness + strategy 各一次），d-other-process 被跳过
		expect(calls.length).toBe(2);

		// 短间隔重发纠正：user_rollback 应归因到上一轮实际派发的 p/m1，而不是本轮/下一轮样本
		await handlers.get('input')!({ text: 'hello' }, ctx);
		const rollbackCalls = calls.filter((call) => call.metrics.user_rollback === 1);
		expect(rollbackCalls.length).toBe(2);
		expect(rollbackCalls.every((call) => call.metrics.task_success === undefined)).toBe(true);
		expect(rollbackCalls.some((call) => call.arm === 'p/m1')).toBe(true);
	});

	it('未经过 input 事件的回合不做时间过滤，仍上报 outcome（不静默丢样本）', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'lab-wiring-no-input-'));
		const prevRuntime = process.env.PI_MODEL_ROUTER_RUNTIME_DIR;
		process.env.PI_MODEL_ROUTER_RUNTIME_DIR = dir;
		cleanup.push(() => {
			if (prevRuntime === undefined) delete process.env.PI_MODEL_ROUTER_RUNTIME_DIR;
			else process.env.PI_MODEL_ROUTER_RUNTIME_DIR = prevRuntime;
			rmSync(dir, { recursive: true, force: true });
			delete (globalThis as { __labApi?: unknown }).__labApi;
			delete (globalThis as { __piModelRouterExperiment?: unknown })
				.__piModelRouterExperiment;
		});

		const calls: Array<{ arm: string; metrics: Record<string, number> }> = [];
		const fakeExperiment = {
			select: async () => 'weighted',
			record: async (armId: string, outcome: { metrics: Record<string, number> }) => {
				calls.push({ arm: armId, metrics: outcome.metrics });
			},
		};
		(globalThis as { __labApi?: unknown }).__labApi = {
			getExperimentManager: () => ({
				registerWeakExperiment: () => fakeExperiment,
			}),
		};

		const handlers = new Map<string, Handler>();
		const pi = {
			on: (event: string, handler: Handler) => {
				handlers.set(event, handler);
			},
		};
		initRouterLab(pi as never);
		const ctx = {
			sessionManager: {
				getSessionId: () => 's3',
				getBranch: () => [],
				getLabel: () => undefined,
			},
		};
		await handlers.get('session_start')!({}, ctx);
		appendDecision({
			ts: new Date().toISOString(),
			kind: 'dispatch',
			decisionId: 'd-no-input',
			tier: 'general',
			tierSource: 'inline',
			model: 'p/m1',
			candidatePool: ['p/m1'],
			skipped: [],
			classifierCostUsd: null,
			promptTokens: null,
			taskSignal: 'general',
		});
		noteLocalDecisionId('d-no-input');
		appendDecision({
			ts: new Date().toISOString(),
			kind: 'outcome',
			decisionId: 'd-no-input',
			model: 'p/m1',
			candidatePool: [],
			skipped: [],
			classifierCostUsd: null,
			promptTokens: null,
			outcome: 'success',
			durationMs: 5,
		});
		await new Promise((resolve) => setTimeout(resolve, 5));
		await handlers.get('turn_end')!({ messageEntryId: 'e1' }, ctx);

		expect(calls.length).toBe(2);
		expect(calls.some((call) => call.metrics.task_success === 1)).toBe(true);
	});

	it('取消回合与预算降级下的对照臂仍上报 strategy；仅 experiment.blocked 阻断策略归因', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'lab-wiring-blocked-'));
		const prevRuntime = process.env.PI_MODEL_ROUTER_RUNTIME_DIR;
		process.env.PI_MODEL_ROUTER_RUNTIME_DIR = dir;
		cleanup.push(() => {
			if (prevRuntime === undefined) delete process.env.PI_MODEL_ROUTER_RUNTIME_DIR;
			else process.env.PI_MODEL_ROUTER_RUNTIME_DIR = prevRuntime;
			rmSync(dir, { recursive: true, force: true });
			delete (globalThis as { __labApi?: unknown }).__labApi;
			delete (globalThis as { __piModelRouterExperiment?: unknown })
				.__piModelRouterExperiment;
		});

		const calls: Array<{ arm: string; metrics: Record<string, number> }> = [];
		const fakeExperiment = {
			select: async () => 'weighted',
			record: async (armId: string, outcome: { metrics: Record<string, number> }) => {
				calls.push({ arm: armId, metrics: outcome.metrics });
			},
		};
		(globalThis as { __labApi?: unknown }).__labApi = {
			getExperimentManager: () => ({
				registerWeakExperiment: () => fakeExperiment,
			}),
		};

		const handlers = new Map<string, Handler>();
		const pi = {
			on: (event: string, handler: Handler) => {
				handlers.set(event, handler);
			},
		};
		initRouterLab(pi as never);
		const ctx = {
			sessionManager: {
				getSessionId: () => 's4',
				getBranch: () => [],
				getLabel: () => undefined,
			},
		};
		await handlers.get('session_start')!({}, ctx);

		const appendOutcome = async (
			decisionId: string,
			outcome: 'success' | 'cancelled',
			dispatchExtra: Record<string, unknown>,
		) => {
			appendDecision({
				ts: new Date().toISOString(),
				kind: 'dispatch',
				decisionId,
				tier: 'general',
				tierSource: 'inline',
				model: 'p/m1',
				candidatePool: ['p/m1'],
				skipped: [],
				classifierCostUsd: null,
				promptTokens: null,
				taskSignal: 'general',
				...dispatchExtra,
			});
			noteLocalDecisionId(decisionId);
			appendDecision({
				ts: new Date().toISOString(),
				kind: 'outcome',
				decisionId,
				model: 'p/m1',
				candidatePool: [],
				skipped: [],
				classifierCostUsd: null,
				promptTokens: null,
				outcome,
				durationMs: 5,
			});
		};

		// 预算降级（对照臂生效，未 blocked）+ 取消回合：两个实验都应上报，strategy 省略 task_success
		appendOutcome('db-off', 'cancelled', {
			experiment: { arm: 'weighted' },
			budget: { status: 'degraded', dailyUsd: 2, sessionUsd: 2 },
		});
		await new Promise((resolve) => setTimeout(resolve, 5));
		await handlers.get('turn_end')!({ messageEntryId: 'e1' }, ctx);
		expect(calls.length).toBe(2);
		expect(calls.every((call) => !('task_success' in call.metrics))).toBe(true);

		// 分配的探索臂被阻断（blocked:true）：只报 effectiveness，不报 strategy
		calls.length = 0;
		appendOutcome('db-blocked', 'success', {
			experiment: { arm: 'weighted', blocked: true },
		});
		await new Promise((resolve) => setTimeout(resolve, 5));
		await handlers.get('turn_end')!({ messageEntryId: 'e2' }, ctx);
		expect(calls.length).toBe(1);
		expect(calls[0]?.metrics.task_success).toBe(1);
	});

	it('GOOD/BAD 标签只在首次观察到该 entry 标签时计入一次（ADR-0194 D3 幂等）', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'lab-wiring-labels-'));
		const prevRuntime = process.env.PI_MODEL_ROUTER_RUNTIME_DIR;
		process.env.PI_MODEL_ROUTER_RUNTIME_DIR = dir;
		cleanup.push(() => {
			if (prevRuntime === undefined) delete process.env.PI_MODEL_ROUTER_RUNTIME_DIR;
			else process.env.PI_MODEL_ROUTER_RUNTIME_DIR = prevRuntime;
			rmSync(dir, { recursive: true, force: true });
			delete (globalThis as { __labApi?: unknown }).__labApi;
			delete (globalThis as { __piModelRouterExperiment?: unknown })
				.__piModelRouterExperiment;
		});

		const calls: Array<{ arm: string; metrics: Record<string, number> }> = [];
		const fakeExperiment = {
			select: async () => 'weighted',
			record: async (armId: string, outcome: { metrics: Record<string, number> }) => {
				calls.push({ arm: armId, metrics: outcome.metrics });
			},
		};
		(globalThis as { __labApi?: unknown }).__labApi = {
			getExperimentManager: () => ({
				registerWeakExperiment: () => fakeExperiment,
			}),
		};

		const handlers = new Map<string, Handler>();
		const pi = {
			on: (event: string, handler: Handler) => {
				handlers.set(event, handler);
			},
		};
		initRouterLab(pi as never);
		const ctx = {
			sessionManager: {
				getSessionId: () => 's2',
				getBranch: () => [{ id: 'e1' }],
				getLabel: (id: string) => (id === 'e1' ? 'GOOD' : undefined),
			},
		};
		await handlers.get('session_start')!({}, ctx);

		const appendTurn = async (decisionId: string, entryId: string) => {
			await handlers.get('input')!({ text: `task ${decisionId}` }, ctx);
			await new Promise((resolve) => setTimeout(resolve, 5));
			appendDecision({
				ts: new Date().toISOString(),
				kind: 'dispatch',
				decisionId,
				tier: 'general',
				tierSource: 'inline',
				model: 'p/m1',
				candidatePool: ['p/m1'],
				skipped: [],
				classifierCostUsd: null,
				promptTokens: null,
				taskSignal: 'general',
			});
			noteLocalDecisionId(decisionId);
			appendDecision({
				ts: new Date().toISOString(),
				kind: 'outcome',
				decisionId,
				model: 'p/m1',
				candidatePool: [],
				skipped: [],
				classifierCostUsd: null,
				promptTokens: null,
				outcome: 'success',
				durationMs: 5,
			});
			await new Promise((resolve) => setTimeout(resolve, 5));
			await handlers.get('turn_end')!({ messageEntryId: entryId }, ctx);
		};

		await appendTurn('dg1', 'e1');
		expect(calls.some((call) => call.metrics.user_good === 1)).toBe(true);
		const firstTurnCalls = calls.length;
		// 第二轮：标签仍留在 e1 上并被重新扫描到，但不得再计一次
		await appendTurn('dg2', 'e2');
		const secondTurnCalls = calls.slice(firstTurnCalls);
		expect(secondTurnCalls.length).toBeGreaterThan(0);
		expect(secondTurnCalls.every((call) => call.metrics.user_good === undefined)).toBe(true);
	});

	it('中间 turn_end（无 outcome）不消耗 GOOD 标签，最终轮仍能计入 user_good', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'lab-wiring-labels-pending-'));
		const prevRuntime = process.env.PI_MODEL_ROUTER_RUNTIME_DIR;
		process.env.PI_MODEL_ROUTER_RUNTIME_DIR = dir;
		cleanup.push(() => {
			if (prevRuntime === undefined) delete process.env.PI_MODEL_ROUTER_RUNTIME_DIR;
			else process.env.PI_MODEL_ROUTER_RUNTIME_DIR = prevRuntime;
			rmSync(dir, { recursive: true, force: true });
			delete (globalThis as { __labApi?: unknown }).__labApi;
			delete (globalThis as { __piModelRouterExperiment?: unknown })
				.__piModelRouterExperiment;
		});

		const calls: Array<{ arm: string; metrics: Record<string, number> }> = [];
		const fakeExperiment = {
			select: async () => 'weighted',
			record: async (armId: string, outcome: { metrics: Record<string, number> }) => {
				calls.push({ arm: armId, metrics: outcome.metrics });
			},
		};
		(globalThis as { __labApi?: unknown }).__labApi = {
			getExperimentManager: () => ({
				registerWeakExperiment: () => fakeExperiment,
			}),
		};

		const handlers = new Map<string, Handler>();
		const pi = {
			on: (event: string, handler: Handler) => {
				handlers.set(event, handler);
			},
		};
		initRouterLab(pi as never);
		const ctx = {
			sessionManager: {
				getSessionId: () => 's3',
				getBranch: () => [{ id: 'e1' }],
				getLabel: (id: string) => (id === 'e1' ? 'GOOD' : undefined),
			},
		};
		await handlers.get('session_start')!({}, ctx);

		await handlers.get('input')!({ text: 'task pending label' }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 5));
		noteLocalDecisionId('dg-pending');
		appendDecision({
			ts: new Date().toISOString(),
			kind: 'dispatch',
			decisionId: 'dg-pending',
			tier: 'general',
			tierSource: 'inline',
			model: 'p/m1',
			candidatePool: ['p/m1'],
			skipped: [],
			classifierCostUsd: null,
			promptTokens: null,
			taskSignal: 'general',
		});
		// 中间 toolUse 轮：只有 dispatch，还没有 outcome → 本轮不上报任何样本
		await new Promise((resolve) => setTimeout(resolve, 5));
		await handlers.get('turn_end')!({ messageEntryId: 'e1' }, ctx);
		expect(calls.length).toBe(0);

		// 最终轮：outcome 落盘后同一标签仍应被上报一次
		appendDecision({
			ts: new Date().toISOString(),
			kind: 'outcome',
			decisionId: 'dg-pending',
			model: 'p/m1',
			candidatePool: [],
			skipped: [],
			classifierCostUsd: null,
			promptTokens: null,
			outcome: 'success',
			durationMs: 5,
		});
		await new Promise((resolve) => setTimeout(resolve, 5));
		await handlers.get('turn_end')!({ messageEntryId: 'e2' }, ctx);
		expect(calls.some((call) => call.metrics.user_good === 1)).toBe(true);
	});
});

describe('isResendCorrection 短输入门槛（审查 P3）', () => {
	it('短输入被子串包含不判为重发；实质重发仍命中', () => {
		expect(isResendCorrection('请帮我继续处理这个文件', '续')).toBe(false);
		expect(isResendCorrection('请帮我继续处理这个文件', 'ok')).toBe(false);
		// bigram 分支同样要求最短输入 ≥4：短追问「继续」→「继续吧」不得判成重发
		expect(isResendCorrection('继续', '继续吧')).toBe(false);
		expect(isResendCorrection('好的', '好的等等')).toBe(false);
		// 较短串占较长串不足一半（4/20）→ 不判为重发
		expect(isResendCorrection('请检查并修复所有失败的测试用例并总结根因', '请检查并修复')).toBe(
			false,
		);
		expect(isResendCorrection('请检查 test 目录并修复失败', '请检查 test 目录并修复失败')).toBe(
			true,
		);
		expect(
			isResendCorrection('请检查 test 目录并修复失败', '请检查 test 目录并修复失败的问题'),
		).toBe(true);
	});
});

describe('lab-wiring input 预注册（审查 P3）', () => {
	it('input 可先于路由扩展注册，initRouterLab 不重复注册同一 pi 实例', () => {
		const counts: Record<string, number> = {};
		const pi = {
			on: (event: string, _handler: Handler) => {
				counts[event] = (counts[event] ?? 0) + 1;
			},
		};
		initRouterLabInput(pi as never);
		expect(counts.input).toBe(1);
		initRouterLab(pi as never);
		expect(counts.input).toBe(1);
		expect(counts.session_start).toBe(1);
		expect(counts.session_tree).toBe(1);
		expect(counts.turn_end).toBe(1);
	});
});
