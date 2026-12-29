/**
 * loop — 迁至 agent_before_settle 并消除双重压缩（工单 06）
 *
 * 覆盖：
 *   - 不再注册 session_before_compact（不与 custom-compaction 双重摘要互盖）
 *   - before_agent_start 注入循环状态与跳出条件（未激活不注入）
 *   - 正常完成续跑迁至 agent_before_settle（draft + continue:true，loopCount 递增）
 *   - 礼让：已有 event.continue / 待处理消息时不注入
 *   - agent_end 正常完成不再 sendMessage
 *   - 中止后选「不中断」→ agent_settled 恢复；选「中断」→ 清循环不恢复
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import loopExtension from '../../../extensions/auto/loop/index.js';

type AnyHandler = (event: unknown, ctx: unknown) => unknown;
type AnyCommand = { handler: (args: string, ctx: unknown) => Promise<void> };

function buildPi() {
	const handlers = new Map<string, AnyHandler[]>();
	const commands = new Map<string, AnyCommand>();
	const sendMessage = vi.fn();
	const appendEntry = vi.fn();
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
	return { pi, handlers, commands, sendMessage, appendEntry };
}

function makeCtx(
	over: { hasUI?: boolean; confirm?: (t: string, m: string) => Promise<boolean> } = {},
) {
	const notify = vi.fn();
	const setWidget = vi.fn();
	const ctx = {
		hasUI: over.hasUI ?? true,
		mode: 'tui',
		cwd: '/tmp',
		hasPendingMessages: () => false,
		isIdle: () => true,
		ui: {
			notify,
			setWidget,
			confirm: over.confirm ?? (async () => true),
			theme: { fg: (_k: string, s: string) => s },
		},
		sessionManager: {
			getEntries: () => [],
			getBranch: () => [],
			getLeafId: () => 'leaf-0',
			getEntry: () => undefined,
			getSessionId: () => 'sess-loop',
		},
	};
	return { ctx, notify, setWidget };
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

describe('loop — agent_before_settle 与去掉双压', () => {
	let setup: ReturnType<typeof buildPi>;
	let ctx: ReturnType<typeof makeCtx>['ctx'];

	beforeEach(async () => {
		setup = buildPi();
		loopExtension(setup.pi as never);
		const made = makeCtx();
		ctx = made.ctx;
		await emit(setup.handlers, 'session_start', {}, ctx);
	});

	it('不再注册 session_before_compact 处理器（无双压）', () => {
		expect(setup.handlers.has('session_before_compact')).toBe(false);
	});

	it('未激活时 before_agent_start 不注入系统提示', async () => {
		const options = { sections: {} as Record<string, string> };
		const results = await emit(
			setup.handlers,
			'before_agent_start',
			{ systemPrompt: 'BASE', systemPromptOptions: options },
			ctx,
		);
		expect(results[0]).toBeUndefined();
		expect(options.sections.loop_state).toBeUndefined();
	});

	it('/loop 启动后 before_agent_start 注入循环状态与跳出条件', async () => {
		await setup.commands.get('loop')!.handler('tests', ctx);
		const options = { sections: {} as Record<string, string> };
		const results = await emit(
			setup.handlers,
			'before_agent_start',
			{ systemPrompt: 'BASE', systemPromptOptions: options },
			ctx,
		);
		// 就地写 section，不返回整段 systemPrompt（不触发 forceSystemPrompt，保留 section diff）
		expect(results[0]).toBeUndefined();
		expect(options.sections.loop_state).toContain('激活的 /loop 循环');
		expect(options.sections.loop_state).toContain('tests pass');
	});

	it('正常完成后 agent_end 不直接续跑', async () => {
		await setup.commands.get('loop')!.handler('tests', ctx);
		setup.sendMessage.mockClear();
		await emit(setup.handlers, 'agent_start', {}, ctx);
		await emit(
			setup.handlers,
			'agent_end',
			{ messages: [{ role: 'assistant', stopReason: 'end_turn' }] },
			ctx,
		);
		expect(setup.sendMessage).not.toHaveBeenCalled();
	});

	it('agent_before_settle 返回 custom_message draft + continue:true 并递增 loopCount', async () => {
		await setup.commands.get('loop')!.handler('tests', ctx);
		setup.appendEntry.mockClear();
		await emit(setup.handlers, 'agent_start', {}, ctx);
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
		expect(draft.customType).toBe('loop');
		expect(String(draft.content)).toContain('运行所有测试');
		// loopCount 递增并写入持久状态
		const persisted = setup.appendEntry.mock.calls.at(-1)?.[1] as { loopCount?: number };
		expect(persisted?.loopCount).toBe(2);
	});

	it('礼让：已有扩展请求续跑（continue=true）时不注入', async () => {
		await setup.commands.get('loop')!.handler('tests', ctx);
		const results = await emit(
			setup.handlers,
			'agent_before_settle',
			{ entries: [], continue: true, context: { pendingMessages: [] }, outcome: 'completed' },
			ctx,
		);
		expect(results[0]).toBeUndefined();
	});

	it('礼让：存在未消费的待处理消息时不注入', async () => {
		await setup.commands.get('loop')!.handler('tests', ctx);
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

	it('中止后选「不中断」→ agent_settled 恢复续跑一次', async () => {
		const made = makeCtx({ confirm: async () => false });
		loopExtension(setup.pi as never);
		await emit(setup.handlers, 'session_start', {}, made.ctx);
		await setup.commands.get('loop')!.handler('tests', made.ctx);
		setup.sendMessage.mockClear();
		await emit(setup.handlers, 'agent_start', {}, made.ctx);
		await emit(
			setup.handlers,
			'agent_end',
			{ messages: [{ role: 'assistant', stopReason: 'aborted' }] },
			made.ctx,
		);
		expect(setup.sendMessage).not.toHaveBeenCalled();
		await emit(setup.handlers, 'agent_settled', { aborted: true }, made.ctx);
		expect(setup.sendMessage).toHaveBeenCalledTimes(1);
	});

	it('中止后选「中断」→ 清循环、不恢复', async () => {
		const made = makeCtx({ confirm: async () => true });
		await setup.commands.get('loop')!.handler('tests', made.ctx);
		setup.sendMessage.mockClear();
		await emit(setup.handlers, 'agent_start', {}, made.ctx);
		await emit(
			setup.handlers,
			'agent_end',
			{ messages: [{ role: 'assistant', stopReason: 'aborted' }] },
			made.ctx,
		);
		await emit(setup.handlers, 'agent_settled', { aborted: true }, made.ctx);
		expect(setup.sendMessage).not.toHaveBeenCalled();
		// 已清除：before_agent_start 不再注入
		const results = await emit(
			setup.handlers,
			'before_agent_start',
			{ systemPrompt: 'BASE', systemPromptOptions: { sections: {} } },
			made.ctx,
		);
		expect(results[0]).toBeUndefined();
	});

	it('非交互中止（!isAttended）→ 清除循环，不在 agent_settled 静默续跑', async () => {
		const made = makeCtx({ hasUI: false });
		await setup.commands.get('loop')!.handler('tests', made.ctx);
		setup.sendMessage.mockClear();
		await emit(setup.handlers, 'agent_start', {}, made.ctx);
		await emit(
			setup.handlers,
			'agent_end',
			{ messages: [{ role: 'assistant', stopReason: 'aborted' }] },
			made.ctx,
		);
		await emit(setup.handlers, 'agent_settled', { aborted: true }, made.ctx);
		expect(setup.sendMessage).not.toHaveBeenCalled();
		// 状态已清除：before_agent_start 不再注入
		const options = { sections: {} as Record<string, string> };
		await emit(
			setup.handlers,
			'before_agent_start',
			{ systemPrompt: 'BASE', systemPromptOptions: options },
			made.ctx,
		);
		expect(options.sections.loop_state).toBeUndefined();
	});

	it.each(['error', 'aborted'] as const)(
		'非 completed 结束（outcome=%s）时 agent_before_settle 不续跑（防错误自旋）',
		async (outcome) => {
			await setup.commands.get('loop')!.handler('tests', ctx);
			// 等待 /loop 后台 summarizeBreakoutCondition 落完初始摘要，再清空观测点
			await new Promise((r) => setTimeout(r, 0));
			setup.appendEntry.mockClear();
			const results = await emit(
				setup.handlers,
				'agent_before_settle',
				{ entries: [], continue: false, context: { pendingMessages: [] }, outcome },
				ctx,
			);
			expect(results[0]).toBeUndefined();
			expect(setup.appendEntry).not.toHaveBeenCalled();
		},
	);

	it('上游设置了 forceSystemPrompt 时 before_agent_start 同步追加 loop_state（兼容 /goal 同载）', async () => {
		await setup.commands.get('loop')!.handler('tests', ctx);
		const options: { sections: Record<string, string>; forceSystemPrompt?: string } = {
			sections: {},
			forceSystemPrompt: 'FORCED_BY_GOAL',
		};
		const results = await emit(
			setup.handlers,
			'before_agent_start',
			{ systemPrompt: 'FORCED_BY_GOAL', systemPromptOptions: options },
			ctx,
		);
		expect(results[0]).toBeUndefined();
		expect(options.sections.loop_state).toContain('激活的 /loop 循环');
		expect(options.forceSystemPrompt).toContain('FORCED_BY_GOAL');
		expect(options.forceSystemPrompt).toContain('激活的 /loop 循环');
		expect(options.forceSystemPrompt).toContain('tests pass');
	});
});
