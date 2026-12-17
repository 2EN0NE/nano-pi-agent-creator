/**
 * 票 32：/ui-decision 总控门控（ADR-0168 D10 / ADR-0140 D2）。
 * 覆盖：请求前禁用→zero 模型请求（offline 规则/默认档回退）；在途被禁用/变更→丢弃结果并回退；
 * 允许期间正常分类；token 前后查询。
 */
import { describe, expect, it } from 'vitest';
import { createClassifierDecisionGate } from '../../../extensions/auto/pi-model-router/upstream/classifier-decision-gate.js';

function makeBus(initialAllowed = true) {
	let allowed = initialAllowed;
	let generation = 0;
	const queries: Array<{ id: string; at: string }> = [];
	const events = {
		emit(event: string, payload?: unknown) {
			if (event !== 'ui-decision:query') return;
			const query = payload as {
				id: string;
				begin?: () => void;
				reply: (token: string | null) => void;
			};
			queries.push({ id: query.id, at: `q${queries.length + 1}` });
			query.begin?.();
			query.reply(allowed ? `token-${generation}` : null);
		},
	};
	return {
		events,
		queries,
		setAllowed(next: boolean) {
			allowed = next;
			generation += 1;
		},
	};
}

describe('classifier decision gate', () => {
	it('总控禁用：只走 offline 规则/默认档，不发模型请求；token 请求前后查询约定', async () => {
		const bus = makeBus(false);
		const gate = createClassifierDecisionGate(bus.events, 'pi-model-router:classifier');
		let classifyCalls = 0;
		let fallbackCalls = 0;
		let offlineSeen: boolean | undefined;
		const result = await gate.run({
			classify: async (_signal, offline) => {
				classifyCalls += 1;
				offlineSeen = offline;
				return 'offline-fallback';
			},
			fallback: async () => {
				fallbackCalls += 1;
				return 'fallback';
			},
		});
		expect(result).toBe('offline-fallback');
		expect(classifyCalls).toBe(1);
		expect(offlineSeen).toBe(true);
		expect(fallbackCalls).toBe(0);
		expect(bus.queries[0]).toEqual({ id: 'pi-model-router:classifier', at: 'q1' });
	});

	it('允许开始但在途期间被禁用：丢弃在途结果并回退离线模式', async () => {
		const bus = makeBus(true);
		const gate = createClassifierDecisionGate(bus.events, 'pi-model-router:classifier');
		let offlineSeen: boolean | undefined;
		let fallbackCalls = 0;
		let offlineFallbackSeen = false;
		const result = await gate.run({
			classify: async (_signal, offline) => {
				offlineSeen = offline;
				bus.setAllowed(false);
				return 'stale-model-tier';
			},
			fallback: async () => {
				fallbackCalls += 1;
				offlineFallbackSeen = true;
				return 'rule-or-default';
			},
		});
		expect(offlineSeen).toBe(false);
		expect(result).toBe('rule-or-default');
		expect(fallbackCalls).toBe(1);
		expect(offlineFallbackSeen).toBe(true);
		// 请求前 + 采纳前各查询一次
		expect(bus.queries.length).toBe(2);
	});

	it('ui-decision:changed 触发 abortInFlight：在途信号被中止并回退', async () => {
		const bus = makeBus(true);
		const gate = createClassifierDecisionGate(bus.events, 'pi-model-router:classifier');
		let sawAbort = false;
		let release: (() => void) | undefined;
		let fallbackCalls = 0;
		const pending = gate.run({
			classify: (signal) => {
				return new Promise<string>((resolve) => {
					signal?.addEventListener('abort', () => {
						sawAbort = true;
						resolve('aborted-result');
					});
					release = () => resolve('late-result');
				});
			},
			fallback: async () => {
				fallbackCalls += 1;
				return 'offline';
			},
		});
		gate.abortInFlight();
		const result = await pending;
		release?.();
		expect(sawAbort).toBe(true);
		expect(result).toBe('offline');
		expect(fallbackCalls).toBe(1);
	});

	it('允许期间正常采纳模型结果，不触发 fallback', async () => {
		const bus = makeBus(true);
		const gate = createClassifierDecisionGate(bus.events, 'pi-model-router:classifier');
		let fallbackCalls = 0;
		const result = await gate.run({
			classify: async (_signal, offline) => (offline ? 'offline' : 'classified'),
			fallback: async () => {
				fallbackCalls += 1;
				return 'fallback';
			},
		});
		expect(result).toBe('classified');
		expect(fallbackCalls).toBe(0);
		expect(bus.queries.length).toBe(2);
	});

	it('调用方信号已中止时不把中止误当总控禁用回退', async () => {
		const bus = makeBus(true);
		const gate = createClassifierDecisionGate(bus.events, 'pi-model-router:classifier');
		const caller = new AbortController();
		caller.abort();
		let fallbackCalls = 0;
		const result = await gate.run({
			callerSignal: caller.signal,
			classify: async () => 'aborted',
			fallback: async () => {
				fallbackCalls += 1;
				return 'fallback';
			},
		});
		expect(result).toBe('aborted');
		expect(fallbackCalls).toBe(0);
	});

	it('总线抛错 → 按禁用（fail-closed）处理，走 offline 而不是放行', async () => {
		const brokenBus = {
			emit() {
				throw new Error('bus down');
			},
		};
		const gate = createClassifierDecisionGate(brokenBus, 'pi-model-router:classifier');
		expect(gate.token()).toBeNull();
		let offlineSeen: boolean | undefined;
		const result = await gate.run({
			classify: async (_signal, offline) => {
				offlineSeen = offline;
				return 'offline';
			},
			fallback: async () => 'fallback',
		});
		expect(result).toBe('offline');
		expect(offlineSeen).toBe(true);
	});
});
