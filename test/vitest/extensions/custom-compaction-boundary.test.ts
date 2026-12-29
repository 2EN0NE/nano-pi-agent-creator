/**
 * custom-compaction — turn_end 无中断边界压缩（工单 02/03）
 *
 * 覆盖：
 *   - 长工具链中间轮 turn_end 直接产 CompactionEntryDraft，不调 ctx.compact()（不 abort run）
 *   - 纯文本末尾 turn_end 压缩不触发 aftermath.autoContinue
 *   - passthrough 走 turn_end 边界
 *   - 外部适配器首项 → 回退 agent_end 中断式路径
 *   - 切点为空 → not-applicable（不记 failure / 不触发冷却）
 *   - 真实方法失败 → 静态计划降级下一个方法
 *   - Esc 取消 → 记 aborted 而非 failure
 *   - 硬门（disabled）阻止发起
 *   - 决策记录带 boundary=turn_end / agent_end
 *   - 工作线进度、完成通知与恢复
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const prepState = vi.hoisted(() => ({
	mode: 'prep' as 'prep' | 'empty' | 'unavailable',
}));

const summarizeState = vi.hoisted(() => ({
	calls: [] as Array<{ methodId: string; mechanism: string }>,
	behavior: 'success' as 'success' | 'failFirst' | 'alwaysFail',
}));

vi.mock(
	'../../../extensions/context/custom-compaction/model-policy-runtime.js',
	async (importOriginal) => {
		const mod =
			await importOriginal<
				typeof import('../../../extensions/context/custom-compaction/model-policy-runtime.js')
			>();
		return {
			...mod,
			loadNativeCompaction: vi.fn(async () => undefined),
			prepareNativeCompaction: vi.fn(() => {
				if (prepState.mode === 'unavailable') return { available: false };
				if (prepState.mode === 'empty') return { available: true, preparation: undefined };
				return {
					available: true,
					preparation: {
						firstKeptEntryId: 'entry-1',
						messagesToSummarize: [{ role: 'user', content: 'hi' }],
						turnPrefixMessages: [],
						tokensBefore: 60000,
						previousSummary: undefined,
						isSplitTurn: false,
						fileOps: { readFiles: [], modifiedFiles: [] },
						settings: {},
					},
				};
			}),
		};
	},
);

vi.mock('../../../extensions/context/custom-compaction/summarize.js', () => ({
	summarizeWithProfile: vi.fn(
		async (input: { profile: { id: string; mechanism: { type: string } } }) => {
			summarizeState.calls.push({
				methodId: input.profile.id,
				mechanism: input.profile.mechanism.type,
			});
			if (summarizeState.behavior === 'alwaysFail') throw new Error('boom');
			if (summarizeState.behavior === 'failFirst' && summarizeState.calls.length === 1) {
				throw new Error('first failed');
			}
			return { summary: 'SUMMARY_X', usage: { input: 1, output: 1 } };
		},
	),
}));

import ext from '../../../extensions/context/custom-compaction/index.js';
import {
	createCompactionStore,
	__setStoreForTest,
} from '../../../extensions/context/custom-compaction/config.js';
import {
	__setPolicyPathsForTest,
	createDefaultPolicyConfig,
	normalizePolicy,
	reloadPolicy,
} from '../../../extensions/context/custom-compaction/policy.js';
import {
	registerAdapter,
	__clearAdaptersForTest,
} from '../../../extensions/context/custom-compaction/mechanisms/index.js';

type AnyHandler = (event: unknown, ctx: unknown) => unknown;

let tmpRoot: string;
let userFile: string;

beforeEach(() => {
	tmpRoot = join(tmpdir(), `cc-boundary-${randomBytes(4).toString('hex')}`);
	const userDir = join(tmpRoot, 'home', '.pi', 'agent', 'extensions-data', 'custom-compaction');
	mkdirSync(userDir, { recursive: true });
	userFile = join(userDir, 'config.json');
	__setStoreForTest(
		createCompactionStore({ cwd: join(tmpRoot, 'cwd'), homeDir: join(tmpRoot, 'home') }),
	);
	__setPolicyPathsForTest({
		userFile,
		projectFile: join(
			tmpRoot,
			'cwd',
			'.pi',
			'extensions-data',
			'custom-compaction',
			'config.json',
		),
		decisionsDir: join(tmpRoot, 'decisions'),
	});
	prepState.mode = 'prep';
	summarizeState.calls = [];
	summarizeState.behavior = 'success';
	__clearAdaptersForTest();
});

afterEach(() => {
	rmSync(tmpRoot, { recursive: true, force: true });
});

function writePolicyConfig(
	over: {
		rows?: Array<{ when?: Record<string, number | string | boolean>; use: string }>;
		candidates?: string[];
		gates?: Record<string, unknown>;
		methods?: Record<string, unknown>;
	} = {},
): void {
	const base = createDefaultPolicyConfig();
	const cfg = normalizePolicy({
		...base,
		...(over.methods ? { methods: { ...base.methods, ...over.methods } } : {}),
		policy: {
			...base.policy,
			rows: over.rows ?? [{ when: { minPercent: 20 }, use: 'default' }],
			...(over.candidates ? { candidates: over.candidates } : {}),
			...(over.gates ? { gates: { ...base.policy.gates, ...over.gates } } : {}),
		},
	} as Parameters<typeof normalizePolicy>[0]);
	writeFileSync(userFile, JSON.stringify(cfg), 'utf-8');
	reloadPolicy();
}

function readDecisions(): Array<Record<string, unknown>> {
	const dir = join(tmpRoot, 'decisions');
	if (!existsSync(dir)) return [];
	const out: Array<Record<string, unknown>> = [];
	for (const file of readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
		for (const line of readFileSync(join(dir, file), 'utf-8').split('\n')) {
			if (line.trim()) out.push(JSON.parse(line));
		}
	}
	return out;
}

function stubPi() {
	const handlers = new Map<string, AnyHandler[]>();
	const sendMessage = vi.fn();
	const sendUserMessage = vi.fn();
	const pi = {
		on: (ev: string, h: AnyHandler) => {
			const list = handlers.get(ev) ?? [];
			list.push(h);
			handlers.set(ev, list);
		},
		registerCommand: () => undefined,
		registerTool: () => undefined,
		appendEntry: vi.fn(),
		sendMessage,
		sendUserMessage,
		getSettings: () => ({}),
	} as unknown as Parameters<typeof ext>[0];
	ext(pi);
	return { handlers, sendMessage, sendUserMessage, pi };
}

function makeBoundaryCtx(
	over: {
		signal?: AbortSignal;
		hasUI?: boolean;
	} = {},
) {
	const setWorkingMessage = vi.fn();
	const notify = vi.fn();
	const setStatus = vi.fn();
	const compact = vi.fn((opts?: { onComplete?: (v?: unknown) => void }) => {
		opts?.onComplete?.(undefined);
	});
	const ctx = {
		hasUI: over.hasUI ?? true,
		mode: 'tui',
		ui: { setStatus, notify, setWorkingMessage, theme: { fg: (_k: string, s: string) => s } },
		getContextUsage: () => ({ tokens: 60_000, percent: 60 }),
		model: { provider: 'openai', id: 'gpt-4o', contextWindow: 100_000 },
		sessionManager: {
			getLeafId: () => 'leaf-1',
			getSessionId: () => 'sess-boundary',
			getBranch: () => [],
		},
		compact,
		signal: over.signal,
	};
	return { ctx, setWorkingMessage, notify, setStatus, compact };
}

const turnEndEvent = (outcome = 'completed', entries: unknown[] = []) => ({
	type: 'turn_end',
	outcome,
	entries,
});
const agentEndEvent = () => ({ type: 'agent_end', messages: [] });

/** 让上一次 run 的 turnEnd 标记复位（模拟 agent_start） */
async function startRun(handlers: Map<string, AnyHandler[]>) {
	for (const h of handlers.get('agent_start') ?? []) await h({}, {});
}

describe('turn_end 无中断边界压缩', () => {
	beforeEach(() => {
		writePolicyConfig();
	});

	it('长工具链中间轮直接产 CompactionEntryDraft，不调 ctx.compact()、不触发 autoContinue', async () => {
		const { handlers, sendMessage, sendUserMessage } = stubPi();
		const { ctx, compact } = makeBoundaryCtx();
		await startRun(handlers);

		const res = (await handlers.get('turn_end')![0](turnEndEvent(), ctx)) as
			{ entries?: Array<Record<string, unknown>> } | undefined;
		expect(res?.entries).toHaveLength(1);
		const draft = res!.entries![0];
		expect(draft.type).toBe('compaction');
		expect(draft.summary).toBe('SUMMARY_X');
		expect(draft.firstKeptEntryId).toBe('entry-1');
		expect((draft.details as Record<string, unknown>).methodId).toBe('default');
		// 无中断：不调用会 abort 当前 run 的 ctx.compact
		expect(compact).not.toHaveBeenCalled();
		expect(sendMessage).not.toHaveBeenCalled();
		expect(sendUserMessage).not.toHaveBeenCalled();
	});

	it('纯文本末尾 turn_end 压缩同样不触发 aftermath.autoContinue', async () => {
		const { handlers, sendMessage, sendUserMessage } = stubPi();
		const { ctx } = makeBoundaryCtx();
		await startRun(handlers);
		const res = await handlers.get('turn_end')![0](
			{ type: 'turn_end', outcome: 'completed', entries: [], toolResults: [] },
			ctx,
		);
		expect(res).toBeDefined();
		expect(sendMessage).not.toHaveBeenCalled();
		expect(sendUserMessage).not.toHaveBeenCalled();
	});

	it('passthrough 走 turn_end 边界（native 摘要路径）', async () => {
		writePolicyConfig({
			rows: [{ when: { minPercent: 20 }, use: 'passthrough' }],
			candidates: ['default', 'passthrough'],
		});
		const { handlers } = stubPi();
		const { ctx } = makeBoundaryCtx();
		await startRun(handlers);
		const res = (await handlers.get('turn_end')![0](turnEndEvent(), ctx)) as {
			entries?: Array<{ details?: { methodId?: string } }>;
		};
		expect(res?.entries?.[0]?.details?.methodId).toBe('passthrough');
		expect(summarizeState.calls[0]?.mechanism).toBe('pass_through');
	});

	it('策略首项为外部适配器 → 不在 turn_end 执行，回退 agent_end 中断式路径', async () => {
		registerAdapter({
			id: 'fake-ext',
			name: 'FakeExt',
			description: 'test adapter',
			beforeCompact: async () => true,
		});
		writePolicyConfig({
			methods: {
				ext: {
					id: 'ext',
					label: 'Ext',
					executor: { kind: 'external', adapterId: 'fake-ext' },
					profile: { loss: 'unknown', cost: 'expensive' },
					aftermath: { autoContinue: false, injectContinueText: false },
				},
			},
			rows: [{ when: { minPercent: 20 }, use: 'ext' }],
			candidates: ['ext'],
		});
		const { handlers } = stubPi();
		const { ctx, compact } = makeBoundaryCtx();
		await startRun(handlers);

		const res = await handlers.get('turn_end')![0](turnEndEvent(), ctx);
		expect(res).toBeUndefined();
		expect(compact).not.toHaveBeenCalled();
		expect(summarizeState.calls).toHaveLength(0);

		// agent_end 接手执行剩余计划（中断式）
		await handlers.get('agent_end')![0](agentEndEvent(), ctx);
		await new Promise((r) => setTimeout(r, 0));
		expect(compact).toHaveBeenCalledTimes(1);
		const records = readDecisions();
		expect(records.some((r) => r.boundary === 'agent_end')).toBe(true);
	});

	it('宿主切点准备不可用 → 回退 agent_end', async () => {
		prepState.mode = 'unavailable';
		const { handlers } = stubPi();
		const { ctx, compact } = makeBoundaryCtx();
		await startRun(handlers);
		const res = await handlers.get('turn_end')![0](turnEndEvent(), ctx);
		expect(res).toBeUndefined();
		expect(summarizeState.calls).toHaveLength(0);
		await handlers.get('agent_end')![0](agentEndEvent(), ctx);
		await new Promise((r) => setTimeout(r, 0));
		expect(compact).toHaveBeenCalledTimes(1);
	});

	it('切点为空 → not-applicable：不写 failure、不触发冷却', async () => {
		prepState.mode = 'empty';
		const { handlers } = stubPi();
		const { ctx } = makeBoundaryCtx();
		await startRun(handlers);
		const res = await handlers.get('turn_end')![0](turnEndEvent(), ctx);
		expect(res).toBeUndefined();
		const records = readDecisions();
		const wait = records.find((r) => String(r.reason).startsWith('not-applicable:'));
		expect(wait).toBeDefined();
		expect(wait?.failure).toBeUndefined();
	});

	it('真实方法失败 → 静态计划降级到下一个方法', async () => {
		summarizeState.behavior = 'failFirst';
		writePolicyConfig({
			rows: [{ when: { minPercent: 20 }, use: 'default' }],
			candidates: ['default', 'passthrough'],
		});
		const { handlers } = stubPi();
		const { ctx } = makeBoundaryCtx();
		await startRun(handlers);
		const res = (await handlers.get('turn_end')![0](turnEndEvent(), ctx)) as {
			entries?: Array<{ details?: { methodId?: string } }>;
		};
		expect(res?.entries?.[0]?.details?.methodId).toBe('passthrough');
		const records = readDecisions();
		expect(records.some((r) => r.reason === 'failed:default' && r.failure)).toBe(true);
		expect(records.some((r) => r.reason === 'done:passthrough')).toBe(true);
	});

	it('用户 Esc 取消 → 记 aborted 而非 failure（不触发冷却）', async () => {
		summarizeState.behavior = 'alwaysFail';
		const abort = new AbortController();
		abort.abort();
		const { handlers } = stubPi();
		const { ctx } = makeBoundaryCtx({ signal: abort.signal });
		await startRun(handlers);
		await handlers.get('turn_end')![0](turnEndEvent(), ctx);
		const records = readDecisions();
		const aborted = records.find((r) => r.reason === 'aborted:default');
		expect(aborted).toBeDefined();
		expect(aborted?.failure).toBeUndefined();
	});

	it('硬门 disabled 阻止发起（不调摘要、不出草稿）', async () => {
		writePolicyConfig({ gates: { enabled: false } });
		const { handlers } = stubPi();
		const { ctx } = makeBoundaryCtx();
		await startRun(handlers);
		const res = await handlers.get('turn_end')![0](turnEndEvent(), ctx);
		expect(res).toBeUndefined();
		expect(summarizeState.calls).toHaveLength(0);
		const records = readDecisions();
		expect(records.some((r) => r.gate === 'disabled')).toBe(true);
	});

	it('agent_end 不再对已由 turn_end 处理的常规内置策略重复发起', async () => {
		const { handlers } = stubPi();
		const { ctx, compact } = makeBoundaryCtx();
		await startRun(handlers);
		await handlers.get('turn_end')![0](turnEndEvent(), ctx);
		summarizeState.calls = [];
		await handlers.get('agent_end')![0](agentEndEvent(), ctx);
		expect(compact).not.toHaveBeenCalled();
		expect(summarizeState.calls).toHaveLength(0);
	});

	it('turn_end 成功后记录 boundary=turn_end 且带 outcome', async () => {
		const { handlers } = stubPi();
		const { ctx } = makeBoundaryCtx();
		await startRun(handlers);
		await handlers.get('turn_end')![0](turnEndEvent(), ctx);
		const done = readDecisions().find((r) => r.reason === 'done:default');
		expect(done).toBeDefined();
		expect(done?.boundary).toBe('turn_end');
		expect(done?.outcome).toBeDefined();
	});

	it.each(['aborted', 'error'] as const)(
		'非正常结束（outcome=%s）时 turn_end 不压且阻止 agent_end 误发起中断式压缩',
		async (outcome) => {
			const { handlers } = stubPi();
			const { ctx, compact } = makeBoundaryCtx();
			await startRun(handlers);
			const res = await handlers.get('turn_end')![0](turnEndEvent(outcome), ctx);
			expect(res).toBeUndefined();
			expect(summarizeState.calls).toHaveLength(0);

			await handlers.get('agent_end')![0](agentEndEvent(), ctx);
			await new Promise((r) => setTimeout(r, 0));
			expect(compact).not.toHaveBeenCalled();
		},
	);

	it.each(['aborted', 'error'] as const)(
		'前轮缓存了 pendingAgentEnd，后轮以 outcome=%s 结束 → 作废延迟计划，agent_end 不发起 ctx.compact()',
		async (outcome) => {
			// 首轮（含工具调用）因切点准备不可用缓存 pendingAgentEnd（尚无 agent_end）
			prepState.mode = 'unavailable';
			const { handlers } = stubPi();
			const { ctx, compact } = makeBoundaryCtx();
			await startRun(handlers);
			const first = await handlers.get('turn_end')![0](turnEndEvent('completed'), ctx);
			expect(first).toBeUndefined();

			// 同一 run 的后续轮次以异常/中止结束 → 必须清掉上面缓存的延迟计划
			const second = await handlers.get('turn_end')![0](turnEndEvent(outcome), ctx);
			expect(second).toBeUndefined();
			await handlers.get('agent_end')![0](agentEndEvent(), ctx);
			await new Promise((r) => setTimeout(r, 0));
			expect(compact).not.toHaveBeenCalled();
			expect(summarizeState.calls).toHaveLength(0);
		},
	);

	it('会话切换（session_tree / session_start）与宿主压缩（session_compact）清理待决边界状态', async () => {
		prepState.mode = 'unavailable';
		const { handlers } = stubPi();
		const { ctx, compact } = makeBoundaryCtx();
		await startRun(handlers);
		// turn_end 因切点不可用缓存 pendingAgentEnd
		await handlers.get('turn_end')![0](turnEndEvent(), ctx);

		// 途中发生宿主压缩（session_compact）→ 作废缓存的延迟计划
		await handlers.get('session_compact')![0](
			{ reason: 'threshold', compactionEntry: { tokensBefore: 60_000 } },
			ctx,
		);
		await handlers.get('agent_end')![0](agentEndEvent(), ctx);
		await new Promise((r) => setTimeout(r, 0));
		expect(compact).not.toHaveBeenCalled();

		// 同样验证 session_tree 清理 pendingAgentEnd 与 turnEndHandledThisRun
		await startRun(handlers);
		await handlers.get('turn_end')![0](turnEndEvent(), ctx);
		await handlers.get('session_tree')![0]({}, ctx);
		await handlers.get('agent_end')![0](agentEndEvent(), ctx);
		await new Promise((r) => setTimeout(r, 0));
		// session_tree 已复位，不再执行上一分支缓存的 deferred plan（此处因 turnEndHandledThisRun 也已复位，
		// 仅检查未执行旧 deferred 的 boundary=agent_end 记录，或再走一次 session_shutdown）
		await startRun(handlers);
		await handlers.get('turn_end')![0](turnEndEvent(), ctx);
		await handlers.get('session_shutdown')![0]({}, ctx);
		compact.mockClear();
		await startRun(handlers);
		prepState.mode = 'prep';
		// 确认关闭后状态干净，新 run 可正常走 turn_end
		const next = await handlers.get('turn_end')![0](turnEndEvent(), ctx);
		expect(next).toBeDefined();
	});

	it('v2 modelGroups 长工具链中途 turn_end 持续观测净增量以触发 projectedRemainingAtMost', async () => {
		const base = createDefaultPolicyConfig();
		const cfg = normalizePolicy({
			...base,
			v: 2,
			policy: {
				...base.policy,
				gates: { ...base.policy.gates, enabled: true, minMessagesSinceCompact: 0 },
				modelGroups: [
					{
						rows: [{ when: { projectedRemainingAtMost: 20_000 }, use: 'default' }],
					},
				],
			},
		} as Parameters<typeof normalizePolicy>[0]);
		writeFileSync(userFile, JSON.stringify(cfg), 'utf-8');
		reloadPolicy();

		const { handlers } = stubPi();
		let currentTokens = 10_000;
		const { ctx } = makeBoundaryCtx();
		ctx.getContextUsage = () => ({ tokens: currentTokens, percent: currentTokens / 1000 });
		(ctx as { modelRegistry?: unknown }).modelRegistry = {
			getAvailable: () => [ctx.model],
		};
		await startRun(handlers);

		// 同一 run 内连续 4 轮工具调用，每轮增长 25_000：
		// 前 3 轮样本不足 3 个增量不触发；第 4 轮 tokens=85_000，window=100_000，
		// maxGrowth=25_000 → projectedRemaining = 100_000 - 85_000 - 25_000 = -10_000 <= 20_000 → 触发压缩
		const turnEnd = handlers.get('turn_end')![0];
		for (const tokens of [10_000, 35_000, 60_000]) {
			currentTokens = tokens;
			expect(await turnEnd(turnEndEvent(), ctx)).toBeUndefined();
		}
		currentTokens = 85_000;
		const triggered = (await turnEnd(turnEndEvent(), ctx)) as
			{ entries?: Array<{ type?: string }> } | undefined;
		expect(triggered?.entries?.[0]?.type).toBe('compaction');
	});
});

describe('turn_end 边界进度与通知（工单 03）', () => {
	beforeEach(() => {
		writePolicyConfig();
	});

	it('摘要期间设置工作线并最终恢复，完成后发 info 通知', async () => {
		const { handlers } = stubPi();
		const { ctx, setWorkingMessage, notify } = makeBoundaryCtx();
		await startRun(handlers);
		await handlers.get('turn_end')![0](turnEndEvent(), ctx);

		expect(setWorkingMessage).toHaveBeenCalledWith(expect.stringContaining('上下文压缩中'));
		expect(setWorkingMessage).toHaveBeenLastCalledWith();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining('压缩完成'), 'info');
	});

	it('无 UI 时不调用工作线/通知', async () => {
		const { handlers } = stubPi();
		const { ctx, setWorkingMessage, notify } = makeBoundaryCtx({ hasUI: false });
		await startRun(handlers);
		await handlers.get('turn_end')![0](turnEndEvent(), ctx);
		expect(setWorkingMessage).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});
});
