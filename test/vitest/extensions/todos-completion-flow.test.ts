/**
 * todos completion-flow — 流程层（ADR-0162 工单 01）
 *
 * 覆盖：会话归属筛选、判定计划（纯函数）、事件驱动的冷却/关闭守卫。
 * 这些用例锁住「抽流程」前的既有行为：抽错会在这里先红。
 */
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
	belongsToSession,
	createCompletionFlow,
	pickJudgeCandidates,
	planCompletionAction,
	selectOpenSessionTodos,
	type CompletionTurnState,
} from '../../../extensions/accuracy/todos/completion-flow.js';
import type { TodoFrontMatter } from '../../../extensions/accuracy/todos/types.js';
import { serializeTodo } from '../../../extensions/accuracy/todos/storage.js';

const todo = (over: Partial<TodoFrontMatter> & { id: string }): TodoFrontMatter => ({
	title: `todo ${over.id}`,
	tags: [],
	status: 'open',
	created_at: '2026-12-01T00:00:00.000Z',
	...over,
});

const state = (over: Partial<CompletionTurnState> = {}): CompletionTurnState => ({
	shuttingDown: false,
	lastAssistantText: '全部完成了。',
	lastMessages: [],
	...over,
});

// ── 会话归属与未解决筛选 ─────────────────────────────

describe('selectOpenSessionTodos', () => {
	const todos = [
		todo({ id: 'a', assigned_to_session: 'S1' }),
		todo({ id: 'b', assigned_to_session: 'S1', status: 'done' }),
		todo({ id: 'c', assigned_to_session: 'S1', status: 'close' }),
		todo({ id: 'd', assigned_to_session: 'S2' }),
		todo({ id: 'e' }),
	];

	it('keeps only this session and unresolved', () => {
		expect(selectOpenSessionTodos(todos, 'S1').map((t) => t.id)).toEqual(['a']);
	});

	it('returns nothing without a session id', () => {
		expect(selectOpenSessionTodos(todos, undefined)).toEqual([]);
		expect(selectOpenSessionTodos(todos, '')).toEqual([]);
	});

	it('belongsToSession requires an id', () => {
		expect(belongsToSession(todo({ id: 'x', assigned_to_session: 'S1' }), 'S1')).toBe(true);
		expect(belongsToSession(todo({ id: 'x', assigned_to_session: 'S1' }), undefined)).toBe(
			false,
		);
	});
});

// ── 判定计划（纯函数） ───────────────────────────────

describe('planCompletionAction', () => {
	const open = [todo({ id: 'a', assigned_to_session: 'S1' })];

	it('does nothing while shutting down', () => {
		expect(planCompletionAction({ state: state({ shuttingDown: true }), todos: open })).toEqual(
			{
				type: 'none',
				reason: 'shutdown',
			},
		);
	});

	it('does nothing without assistant text', () => {
		expect(
			planCompletionAction({ state: state({ lastAssistantText: null }), todos: open }),
		).toEqual({ type: 'none', reason: 'no-text' });
	});

	it('does nothing without open todos', () => {
		expect(planCompletionAction({ state: state(), todos: [] })).toEqual({
			type: 'none',
			reason: 'no-open-todos',
		});
	});

	it('does nothing below the keyword threshold', () => {
		expect(
			planCompletionAction({
				state: state({ lastAssistantText: '让我看看。' }),
				todos: open,
			}),
		).toEqual({ type: 'none', reason: 'below-threshold' });
	});

	it('reminds when completion is claimed and todos stay open', () => {
		const action = planCompletionAction({ state: state(), todos: open });
		expect(action.type).toBe('remind');
		if (action.type !== 'remind') throw new Error('unreachable');
		expect(action.todos).toHaveLength(1);
		expect(action.score).toBeGreaterThanOrEqual(2);
	});

	it('negated completion does not plan a reminder', () => {
		expect(
			planCompletionAction({
				state: state({ lastAssistantText: '这个还没完成。' }),
				todos: open,
			}),
		).toEqual({ type: 'none', reason: 'below-threshold' });
	});
});

// ── judge 模式（ADR-0162 D3/D5 · 工单 05/06）──────────

const judgeModel = { provider: 'typesafe', id: 'jev-latest' } as any;
const okReply = (ids: string[], probability: number) =>
	({
		stopReason: 'stop',
		answers: Object.fromEntries(
			ids.map((id) => [`done:${id}`, { type: 'bool', value: true, probability }]),
		),
		usage: { totalTokens: 10 },
	}) as any;

interface JudgeHarnessOptions {
	todos?: TodoFrontMatter[];
	classify?: any;
	hasUI?: boolean;
	token?: () => string | null;
	mode?: 'off' | 'remind' | 'judge';
	/** 候选正文从该 cwd 的 `.pi/todos/` 读（默认 /tmp/project，文件不存在时正文为空） */
	cwd?: string;
}

function judgeHarness(options: JudgeHarnessOptions = {}) {
	const todos = options.todos ?? [todo({ id: 'a', assigned_to_session: 'S1' })];
	const classify = options.classify ?? (async () => okReply(['a'], 0.95));
	const registry = {
		classify,
		findOfType: () => judgeModel,
		getModelsOfType: () => [judgeModel],
		getAvailableOfType: async () => [judgeModel],
	};
	const pi = { sendUserMessage: vi.fn(async () => {}), appendEntry: vi.fn() };
	const ctx: any = {
		cwd: options.cwd ?? '/tmp/project',
		hasUI: options.hasUI ?? true,
		sessionManager: { getSessionId: () => 'S1' },
		modelRegistry: registry,
		ui: { setWidget: vi.fn(), notify: vi.fn() },
	};
	const markResolved = vi.fn(
		async (
			_ctx: unknown,
			_todo: unknown,
			_note: string,
		): Promise<{ ok: boolean; reason?: string }> => ({ ok: true }),
	);
	const flow = createCompletionFlow(pi as any, {
		refreshWidget: async () => {},
		loadTodos: async () => todos,
		readJudge: () => ({ mode: options.mode ?? 'judge', threshold: 0.9 }),
		readToken: options.token ?? (() => 'epoch:gen'),
		markResolved,
	});
	const event = {
		messages: [
			{ role: 'user', content: 'go' },
			{
				role: 'assistant',
				content: [
					{ type: 'toolCall', name: 'bash', arguments: { command: 'pnpm test' } },
					{ type: 'text', text: '全部完成了。' },
				],
			},
		],
	};
	const run = async () => {
		flow.handleAgentStart();
		await flow.handleAgentEnd(event, ctx);
		await flow.handleSettled({}, ctx);
	};
	return { pi, ctx, flow, run, markResolved, classify };
}

describe('planCompletionAction — modes', () => {
	const open = [todo({ id: 'a', assigned_to_session: 'S1' })];

	it('off does nothing at all', () => {
		expect(planCompletionAction({ state: state(), todos: open, mode: 'off' })).toEqual({
			type: 'none',
			reason: 'mode-off',
		});
	});

	it('judge keeps the keyword prefilter', () => {
		expect(
			planCompletionAction({
				state: state({ lastAssistantText: '让我看看。' }),
				todos: open,
				mode: 'judge',
			}),
		).toEqual({ type: 'none', reason: 'below-threshold' });
	});

	it('judge plans a judge action when the model claimed completion', () => {
		const action = planCompletionAction({ state: state(), todos: open, mode: 'judge' });
		expect(action.type).toBe('judge');
	});
});

describe('pickJudgeCandidates', () => {
	it('takes the newest three', () => {
		const todos = [
			todo({ id: 'old', created_at: '2026-01-01T00:00:00Z' }),
			todo({ id: 'mid', created_at: '2026-02-01T00:00:00Z' }),
			todo({ id: 'new', created_at: '2026-03-01T00:00:00Z' }),
			todo({ id: 'older', created_at: '2025-12-01T00:00:00Z' }),
		];
		expect(pickJudgeCandidates(todos).map((t) => t.id)).toEqual(['new', 'mid', 'old']);
	});
});

describe('createCompletionFlow — judge mode', () => {
	it('writes completion without asking the main model', async () => {
		const h = judgeHarness();
		await h.run();
		expect(h.markResolved).toHaveBeenCalledTimes(1);
		const [, , note] = h.markResolved.mock.calls[0] as unknown as [unknown, unknown, string];
		expect(note).toContain('typesafe/jev-latest');
		expect(note).toContain('p=0.95');
		expect(h.pi.sendUserMessage).not.toHaveBeenCalled();
		expect(h.ctx.ui.notify).toHaveBeenCalled();
	});

	it('records a fact without a derived initiator/actor field (ADR-0107 D1)', async () => {
		const h = judgeHarness();
		await h.run();
		const judgeFacts = h.pi.appendEntry.mock.calls
			.map((call) => call[1] as any)
			.filter((fact) => fact?.detail?.route === 'completion-judge');
		expect(judgeFacts).toHaveLength(1);
		expect(judgeFacts[0].detail.resolved_by).toBe('policy');
		// 介入归类只能由消费端派生，写入点不得自带（ADR-0107 D1）
		expect(judgeFacts[0].detail).not.toHaveProperty('actor');
		expect(judgeFacts[0].detail).not.toHaveProperty('initiator');
		expect(judgeFacts[0].detail).not.toHaveProperty('executor');
	});

	it('falls back to the reminder when one answer is missing (D2: 没答不等于否)', async () => {
		// 缺答案分支沿用 stopReason='stop'：只按 stopReason 判失败会把它当「低于阈值」
		// 而静默吞掉提醒（ADR-0162 D2/D5），这里锁住「必须退回提醒」。
		const todos = [
			todo({ id: 'a', assigned_to_session: 'S1' }),
			todo({ id: 'b', assigned_to_session: 'S1' }),
		];
		const h = judgeHarness({ todos, classify: async () => okReply(['a'], 0.95) });
		await h.run();
		expect(h.markResolved).not.toHaveBeenCalled();
		expect(h.pi.sendUserMessage).toHaveBeenCalledTimes(1);
	});

	it('stays silent below the threshold (no reminder either)', async () => {
		const h = judgeHarness({ classify: async () => okReply(['a'], 0.5) });
		await h.run();
		expect(h.markResolved).not.toHaveBeenCalled();
		expect(h.pi.sendUserMessage).not.toHaveBeenCalled();
	});

	it('falls back to the reminder when candidates were truncated by the cap', async () => {
		// 4 条会话待办 > 候选上限 3：最老的那条模型根本没看过，静默会把它永久留在 open 上
		const todos = ['d', 'c', 'b', 'a'].map((id, index) =>
			todo({
				id,
				assigned_to_session: 'S1',
				created_at: `2026-01-0${index + 1}T00:00:00.000Z`,
			}),
		);
		const h = judgeHarness({ todos, classify: async () => okReply(['d', 'c', 'b', 'a'], 0.5) });
		await h.run();
		expect(h.markResolved).not.toHaveBeenCalled();
		expect(h.pi.sendUserMessage).toHaveBeenCalledTimes(1);
	});

	it('falls back to the reminder when the model fails', async () => {
		const h = judgeHarness({
			classify: async () => {
				throw new Error('boom');
			},
		});
		await h.run();
		expect(h.markResolved).not.toHaveBeenCalled();
		expect(h.pi.sendUserMessage).toHaveBeenCalledTimes(1);
	});

	it('falls back to the reminder when no classifier is usable', async () => {
		const h = judgeHarness();
		h.ctx.modelRegistry.getAvailableOfType = async () => [];
		h.ctx.modelRegistry.getModelsOfType = () => [];
		await h.run();
		expect(h.markResolved).not.toHaveBeenCalled();
		expect(h.pi.sendUserMessage).toHaveBeenCalledTimes(1);
	});

	it('never calls the model when the gate is disabled', async () => {
		const h = judgeHarness({ token: () => null });
		await h.run();
		expect(h.markResolved).not.toHaveBeenCalled();
		expect(h.pi.sendUserMessage).toHaveBeenCalledTimes(1);
	});

	it('discards results when the gate changed between the two checks', async () => {
		let calls = 0;
		const h = judgeHarness({
			token: () => {
				calls += 1;
				return calls === 1 ? 'epoch:gen' : 'epoch:gen2';
			},
		});
		await h.run();
		expect(h.markResolved).not.toHaveBeenCalled();
		expect(h.pi.sendUserMessage).toHaveBeenCalledTimes(1);
	});

	it('keeps write rights off but still reminds when unattended', async () => {
		// D3 边界 4 只管写权：没人看着不写状态，但提醒是发给主模型的 followUp，不能一起吃掉
		const h = judgeHarness({ hasUI: false });
		await h.run();
		expect(h.markResolved).not.toHaveBeenCalled();
		expect(h.pi.sendUserMessage).toHaveBeenCalledTimes(1);
	});

	it('writes back to the todo own directory (global todo under $HOME)', async () => {
		// 候选来自 listAllTodos（项目 + 全局合并），写回必须跟着这条待办自己的目录，
		// 否则全局目录里被认领的待办会永远停在「未找到待办」并被每轮重复判定。
		const home = await fs.mkdtemp(path.join(os.tmpdir(), 'todos-flow-home-'));
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'todos-flow-proj-'));
		const previousHome = process.env.HOME;
		try {
			await fs.mkdir(path.join(home, '.pi', 'todos'), { recursive: true });
			const globalFile = path.join(home, '.pi', 'todos', 'a0000001.md');
			await fs.writeFile(
				globalFile,
				serializeTodo({
					id: 'a0000001',
					title: '全局待办',
					tags: [],
					status: 'open',
					created_at: '2026-12-01T00:00:00.000Z',
					assigned_to_session: 'S1',
					project_id: 'global',
					body: '已经在别处交付。',
				}),
				'utf8',
			);
			process.env.HOME = home;

			const registry = {
				classify: async () => okReply(['a0000001'], 0.95),
				findOfType: () => judgeModel,
				getModelsOfType: () => [judgeModel],
				getAvailableOfType: async () => [judgeModel],
			};
			const pi = { sendUserMessage: vi.fn(async () => {}), appendEntry: vi.fn() };
			const ctx: any = {
				cwd,
				hasUI: true,
				sessionManager: { getSessionId: () => 'S1' },
				modelRegistry: registry,
				ui: { setWidget: vi.fn(), notify: vi.fn() },
			};
			const flow = createCompletionFlow(pi as any, {
				refreshWidget: async () => {},
				loadTodos: async () => [
					todo({ id: 'a0000001', assigned_to_session: 'S1', project_id: 'global' }),
				],
				readJudge: () => ({ mode: 'judge', threshold: 0.9 }),
				readToken: () => 'epoch:gen',
			});

			flow.handleAgentStart();
			await flow.handleAgentEnd(
				{
					messages: [
						{ role: 'assistant', content: [{ type: 'text', text: '全部完成了。' }] },
					],
				},
				ctx,
			);
			await flow.handleSettled({}, ctx);

			expect(await fs.readFile(globalFile, 'utf8')).toContain('"status": "done"');
			expect(ctx.ui.notify).toHaveBeenCalled();
		} finally {
			process.env.HOME = previousHome;
			await fs.rm(home, { recursive: true, force: true });
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it('reads the body from the todo own directory (global todo under $HOME)', async () => {
		// 证据面读取必须与写回同判据：固定用项目目录会让全局待办的正文永远读不到
		const home = await fs.mkdtemp(path.join(os.tmpdir(), 'todos-flow-home-'));
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'todos-flow-proj-'));
		const previousHome = process.env.HOME;
		try {
			await fs.mkdir(path.join(home, '.pi', 'todos'), { recursive: true });
			await fs.writeFile(
				path.join(home, '.pi', 'todos', 'b0000001.md'),
				serializeTodo({
					id: 'b0000001',
					title: '全局待办',
					tags: [],
					status: 'open',
					created_at: '2026-12-01T00:00:00.000Z',
					assigned_to_session: 'S1',
					project_id: 'global',
					body: '全局目录里的正文证据。',
				}),
				'utf8',
			);
			process.env.HOME = home;

			let seen: any;
			const h = judgeHarness({
				cwd,
				todos: [todo({ id: 'b0000001', assigned_to_session: 'S1', project_id: 'global' })],
				classify: async (_m: unknown, context: unknown) => {
					seen = context;
					return okReply(['b0000001'], 0.95);
				},
			});
			await h.run();
			expect(seen.state.todos[0].bodyExcerpt).toContain('全局目录里的正文证据。');
		} finally {
			process.env.HOME = previousHome;
			await fs.rm(home, { recursive: true, force: true });
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it('sends only the body excerpt, not the whole body (D2)', async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'todos-flow-'));
		try {
			await fs.mkdir(path.join(cwd, '.pi', 'todos'), { recursive: true });
			const longBody = Array.from({ length: 120 }, (_, i) => `line ${i}`).join('\n');
			await fs.writeFile(
				path.join(cwd, '.pi', 'todos', 'a.md'),
				serializeTodo({
					id: 'a',
					title: 'todo a',
					tags: [],
					status: 'open',
					created_at: '2026-12-01T00:00:00.000Z',
					assigned_to_session: 'S1',
					body: longBody,
				}),
				'utf8',
			);
			let seen: any;
			const h = judgeHarness({
				cwd,
				classify: async (_m: unknown, context: unknown) => {
					seen = context;
					return okReply(['a'], 0.95);
				},
			});
			await h.run();
			expect(seen.state.todos[0].bodyExcerpt.split('\n')).toHaveLength(40);
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it('does nothing in off mode', async () => {
		const h = judgeHarness({ mode: 'off' });
		await h.run();
		expect(h.markResolved).not.toHaveBeenCalled();
		expect(h.pi.sendUserMessage).not.toHaveBeenCalled();
	});

	it('keeps lock-held writes out of the way and still reports', async () => {
		const h = judgeHarness();
		h.markResolved.mockResolvedValue({ ok: false, reason: 'lock-held' });
		await h.run();
		expect(h.markResolved).toHaveBeenCalledTimes(1);
		expect(h.ctx.ui.notify).not.toHaveBeenCalled();
		// 一条都没写成功就不落「已自动完成」事实：否则按 detail.resolved 统计会高估
		const judgeFacts = h.pi.appendEntry.mock.calls
			.map((call) => call[1] as any)
			.filter((fact) => fact?.detail?.route === 'completion-judge');
		expect(judgeFacts).toHaveLength(0);
	});

	it('still judges with an empty excerpt when the body is unreadable (current tradeoff)', async () => {
		// 已知取舍（2026-12-14 审查 P3）：正文读不到时当前仍把该候选送判，只在日志里留痕。
		// 锁住现状，避免「悄悄降级成凭标题判定」而无人察觉；改成「退出本轮判定」需同时定义
		// 「部分候选未判」的提醒口径，属于 D2 的后续工单。
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'todos-flow-nobody-'));
		try {
			let seen: any;
			const classify = vi.fn(async (_m: unknown, context: unknown) => {
				seen = context;
				return okReply(['a'], 0.5);
			});
			const h = judgeHarness({ cwd, classify });
			await h.run();
			expect(classify).toHaveBeenCalledTimes(1);
			expect(seen.state.todos[0].bodyExcerpt).toBe('');
			expect(h.markResolved).not.toHaveBeenCalled();
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});
});

interface Harness {
	pi: { sendUserMessage: ReturnType<typeof vi.fn>; appendEntry: ReturnType<typeof vi.fn> };
	ctx: any;
	flow: ReturnType<typeof createCompletionFlow>;
	event: (text: string) => unknown;
}

function harness(todos: TodoFrontMatter[]): Harness {
	const pi = { sendUserMessage: vi.fn(async () => {}), appendEntry: vi.fn() };
	const ctx = {
		cwd: '/tmp/project',
		hasUI: false,
		sessionManager: { getSessionId: () => 'S1' },
		ui: { setWidget: vi.fn() },
	};
	const flow = createCompletionFlow(pi as any, {
		refreshWidget: async () => {},
		loadTodos: async () => todos,
	});
	const event = (text: string) => ({
		messages: [
			{ role: 'user', content: 'go' },
			{ role: 'assistant', content: [{ type: 'text', text }] },
		],
	});
	return { pi, ctx, flow, event };
}

describe('createCompletionFlow', () => {
	const open = [todo({ id: 'a', assigned_to_session: 'S1' })];

	it('reminds once on settled', async () => {
		const h = harness(open);
		await h.flow.handleAgentEnd(h.event('全部完成了。'), h.ctx);
		await h.flow.handleSettled({}, h.ctx);
		expect(h.pi.sendUserMessage).toHaveBeenCalledTimes(1);
		const [text, opts] = h.pi.sendUserMessage.mock.calls[0];
		expect(text).toContain('TODO-a');
		expect(opts).toEqual({ deliverAs: 'followUp' });
	});

	it('cools down for exactly one turn', async () => {
		const h = harness(open);
		await h.flow.handleAgentStart();
		await h.flow.handleAgentEnd(h.event('全部完成了。'), h.ctx);
		await h.flow.handleSettled({}, h.ctx);
		expect(h.pi.sendUserMessage).toHaveBeenCalledTimes(1);

		// 冷却轮的 agent_end 既不缓存文本，也不再提醒（agent_start 已清空上一轮文本）
		await h.flow.handleAgentStart();
		await h.flow.handleAgentEnd(h.event('全部完成了。'), h.ctx);
		await h.flow.handleSettled({}, h.ctx);
		expect(h.pi.sendUserMessage).toHaveBeenCalledTimes(1);

		// 再下一轮恢复
		await h.flow.handleAgentStart();
		await h.flow.handleAgentEnd(h.event('又全部完成了。'), h.ctx);
		await h.flow.handleSettled({}, h.ctx);
		expect(h.pi.sendUserMessage).toHaveBeenCalledTimes(2);
	});

	it('does not remind without session todos', async () => {
		const h = harness([todo({ id: 'other', assigned_to_session: 'S9' })]);
		await h.flow.handleAgentEnd(h.event('全部完成了。'), h.ctx);
		await h.flow.handleSettled({}, h.ctx);
		expect(h.pi.sendUserMessage).not.toHaveBeenCalled();
	});

	it('does not remind after shutdown', async () => {
		const h = harness(open);
		await h.flow.handleAgentEnd(h.event('全部完成了。'), h.ctx);
		h.flow.handleShutdown();
		await h.flow.handleSettled({}, h.ctx);
		expect(h.pi.sendUserMessage).not.toHaveBeenCalled();
	});

	it('reset clears the cooldown of the previous session', async () => {
		const h = harness(open);
		await h.flow.handleAgentEnd(h.event('全部完成了。'), h.ctx);
		await h.flow.handleSettled({}, h.ctx);
		h.flow.reset();
		await h.flow.handleAgentEnd(h.event('全部完成了。'), h.ctx);
		await h.flow.handleSettled({}, h.ctx);
		expect(h.pi.sendUserMessage).toHaveBeenCalledTimes(2);
	});
});
