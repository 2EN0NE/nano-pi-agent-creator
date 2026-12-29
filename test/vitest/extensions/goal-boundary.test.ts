/**
 * goal — agent_before_settle 续跑迁移（工单 05）
 *
 * 覆盖：
 *   - 正常完成后的自动续跑迁至 agent_before_settle（返回 custom_message draft + continue:true）
 *   - agent_end 不再向队列排 followUp 续跑
 *   - 礼让：已有 event.continue / 存在待处理消息时不注入
 *   - agent_end 保留账务（token/time）与停机分支（预算/错误/空转/中止）
 *   - 中止后选「暂停」→ 状态暂停；选「继续」→ agent_settled 触发一次恢复续跑
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import goalExtension from '../../../extensions/context/goal/index.js';

type AnyHandler = (event: unknown, ctx: unknown) => unknown;
type AnyCommand = { handler: (args: string, ctx: unknown) => Promise<void> };

function buildPi() {
	const handlers = new Map<string, AnyHandler[]>();
	const commands = new Map<string, AnyCommand>();
	const entries: Array<{ type: string; customType?: string; data?: unknown }> = [];
	let leafCounter = 0;
	let leaf = 'leaf-0';
	const sendMessage = vi.fn();
	const appendEntry = vi.fn((customType: string, data: unknown) => {
		entries.push({ type: 'custom', customType, data });
		leaf = `leaf-${++leafCounter}`;
	});
	const pi = {
		on: (ev: string, h: AnyHandler) => {
			const list = handlers.get(ev) ?? [];
			list.push(h);
			handlers.set(ev, list);
		},
		registerCommand: (name: string, opts: AnyCommand) => commands.set(name, opts),
		registerTool: () => undefined,
		sendMessage,
		appendEntry,
	};
	return {
		pi,
		handlers,
		commands,
		sendMessage,
		appendEntry,
		entries,
		getLeaf: () => leaf,
	};
}

function makeCtx(
	over: {
		hasUI?: boolean;
		confirm?: (title: string, message: string) => Promise<boolean>;
		branch?: unknown[];
		leaf?: () => string;
	} = {},
) {
	const notify = vi.fn();
	const setStatus = vi.fn();
	const branch = over.branch ?? [];
	const ctx = {
		hasUI: over.hasUI ?? true,
		mode: 'tui',
		cwd: '/tmp',
		isIdle: () => true,
		hasPendingMessages: () => false,
		ui: {
			notify,
			setStatus,
			confirm: over.confirm ?? (async () => true),
			theme: { fg: (_k: string, s: string) => s },
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getLeafId: () => (over.leaf ? over.leaf() : 'leaf-0'),
			getEntry: () => undefined,
			getSessionId: () => 'sess-goal',
		},
	};
	return { ctx, notify, setStatus };
}

async function emit(
	handlers: Map<string, AnyHandler[]>,
	event: string,
	payload: unknown,
	ctx: unknown,
) {
	const results: unknown[] = [];
	for (const h of handlers.get(event) ?? []) results.push(await h(payload, ctx));
	return results;
}

const continuationCalls = (sendMessage: ReturnType<typeof vi.fn>) =>
	sendMessage.mock.calls.filter(
		(call) => (call[0] as { customType?: string })?.customType === 'goal-continuation',
	);

describe('goal — agent_before_settle 续跑迁移', () => {
	let setup: ReturnType<typeof buildPi>;
	let ctx: ReturnType<typeof makeCtx>['ctx'];

	beforeEach(async () => {
		setup = buildPi();
		goalExtension(setup.pi as never);
		const made = makeCtx({ leaf: setup.getLeaf, branch: setup.entries });
		ctx = made.ctx;
		await emit(setup.handlers, 'session_start', {}, ctx);
		// 设置目标（命令入口会立即排一条 command 续跑消息）
		await setup.commands.get('goal')!.handler('完成迁移', ctx);
		setup.sendMessage.mockClear();
		await emit(setup.handlers, 'agent_start', {}, ctx);
	});

	it('正常完成后 agent_end 不再排续跑', async () => {
		await emit(setup.handlers, 'agent_end', { messages: [] }, ctx);
		expect(continuationCalls(setup.sendMessage)).toHaveLength(0);
	});

	it('agent_before_settle 返回 custom_message draft + continue:true', async () => {
		const results = await emit(
			setup.handlers,
			'agent_before_settle',
			{
				entries: [],
				continue: false,
				context: { pendingMessages: [] },
				outcome: 'completed',
			},
			ctx,
		);
		const res = results[0] as
			{ entries?: Array<Record<string, unknown>>; continue?: boolean } | undefined;
		expect(res?.continue).toBe(true);
		expect(res?.entries).toHaveLength(1);
		const draft = res!.entries![0];
		expect(draft.type).toBe('custom_message');
		expect(draft.customType).toBe('goal-continuation');
		expect(draft.display).toBe(false);
		expect(String(draft.content)).toContain('完成迁移');
	});

	it('礼让：已有扩展请求续跑（continue=true）时不再注入', async () => {
		const results = await emit(
			setup.handlers,
			'agent_before_settle',
			{ entries: [], continue: true, context: { pendingMessages: [] }, outcome: 'completed' },
			ctx,
		);
		expect(results[0]).toBeUndefined();
	});

	it('礼让：存在未消费的待处理消息时不再注入', async () => {
		const results = await emit(
			setup.handlers,
			'agent_before_settle',
			{
				entries: [],
				continue: false,
				context: { pendingMessages: [{ role: 'user', content: 'x' }] },
				outcome: 'completed',
			},
			ctx,
		);
		expect(results[0]).toBeUndefined();
	});

	it('中止后选「暂停」→ 状态暂停，不恢复', async () => {
		const made = makeCtx({
			leaf: setup.getLeaf,
			branch: setup.entries,
			confirm: async () => true,
		});
		// 通过 paused 的持久状态与 agent_settled 无 sendMessage 验证
		await emit(
			setup.handlers,
			'agent_end',
			{ messages: [{ role: 'assistant', stopReason: 'aborted' }] },
			made.ctx,
		);
		const uiMessages = setup.sendMessage.mock.calls.filter(
			(call) => (call[0] as { customType?: string })?.customType === 'goal-ui',
		);
		expect(
			uiMessages.some((call) =>
				String((call[0] as { content?: string })?.content).includes('目标已暂停'),
			),
		).toBe(true);
		await emit(setup.handlers, 'agent_settled', { aborted: true }, made.ctx);
		expect(continuationCalls(setup.sendMessage)).toHaveLength(0);
		// 状态栏显示已暂停
		expect(made.setStatus.mock.calls.at(-1)?.[1]).toContain('目标已暂停');
	});

	it('中止后选「继续」→ agent_settled 触发一次恢复续跑', async () => {
		const made = makeCtx({
			leaf: setup.getLeaf,
			branch: setup.entries,
			confirm: async () => false,
		});
		await emit(
			setup.handlers,
			'agent_end',
			{ messages: [{ role: 'assistant', stopReason: 'aborted' }] },
			made.ctx,
		);
		expect(continuationCalls(setup.sendMessage)).toHaveLength(0);
		await emit(setup.handlers, 'agent_settled', { aborted: true }, made.ctx);
		expect(continuationCalls(setup.sendMessage)).toHaveLength(1);
	});

	it('assistant error 仍在 agent_end 停机（转 blocked），不再续跑', async () => {
		await emit(
			setup.handlers,
			'agent_end',
			{
				messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'boom' }],
			},
			ctx,
		);
		expect(continuationCalls(setup.sendMessage)).toHaveLength(0);
		const results = await emit(
			setup.handlers,
			'agent_before_settle',
			{ entries: [], continue: false, context: { pendingMessages: [] }, outcome: 'error' },
			ctx,
		);
		expect(results[0]).toBeUndefined();
	});

	it.each(['error', 'aborted'] as const)(
		'非 completed（outcome=%s）时 agent_before_settle 直接返回 undefined（不依赖 agent_end 先改状态）',
		async (outcome) => {
			const results = await emit(
				setup.handlers,
				'agent_before_settle',
				{ entries: [], continue: false, context: { pendingMessages: [] }, outcome },
				ctx,
			);
			expect(results[0]).toBeUndefined();
		},
	);

	it('agent_before_settle 不残留 continuationQueued，中止后 /goal edit 仍可正常触发续跑', async () => {
		// 1. agent_before_settle 返回续跑草稿，但假设在下一轮 agent_start 前被中止（不发 agent_start）
		const res = (await emit(
			setup.handlers,
			'agent_before_settle',
			{
				entries: [],
				continue: false,
				context: { pendingMessages: [] },
				outcome: 'completed',
			},
			ctx,
		)) as Array<{ continue?: boolean } | undefined>;
		expect(res[0]?.continue).toBe(true);

		// 2. 用户编辑仍为 active 的目标：不能因脏标志跳过 queueContinuation
		setup.sendMessage.mockClear();
		await setup.commands.get('goal')!.handler('edit 修订后的目标', ctx);
		expect(continuationCalls(setup.sendMessage)).toHaveLength(1);
	});
});
