/**
 * `/smart-context-toggle` 覆盖范围 + `/smart-context` 状态行 — ADR-0103 D5 / D6
 *
 * 事故里 `enabled` 只在 `before_agent_start`（路由）里判，压缩无条件执行 ——
 * 用户想「让这个插件别动我的会话」时无处可关。
 *
 * 契约：关闭后 `context` 处理器直接返回（不返回 messages ⇒ pi 保留原消息）、
 * 不设置 working message；命令回显如实说明覆盖范围。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { notifySpy, createLoggerMock } = vi.hoisted(() => {
	const noop = vi.fn();
	return {
		notifySpy: undefined as unknown,
		createLoggerMock: vi.fn(() => ({
			info: noop,
			debug: noop,
			warn: noop,
			error: noop,
			trace: noop,
		})),
	};
});

vi.mock('@zenone/pi-logger', () => ({ createLogger: createLoggerMock }));

import smartContextExtension from '../../../extensions/context/smart-context/src/index.js';

function makePi() {
	const handlers: Record<string, (event: any, ctx: any) => Promise<unknown> | unknown> = {};
	const commands: Record<string, (args: unknown, ctx: any) => Promise<unknown>> = {};
	const pi = {
		on: (name: string, fn: any) => {
			handlers[name] = fn;
		},
		registerTool: () => {},
		registerCommand: (name: string, def: any) => {
			commands[name] = def.handler;
		},
		setModel: async () => {},
	} as any;
	return { pi, handlers, commands };
}

function makeCtx() {
	const notify = vi.fn();
	const setWorkingMessage = vi.fn();
	return {
		ctx: {
			cwd: '/tmp/smart-context-toggle-test',
			ui: { notify, setWorkingMessage },
			getModel: () => ({ contextWindow: 1_000_000 }),
			getContextUsage: () => ({ tokens: 0 }),
			sessionManager: { getEntries: () => [], getSessionId: () => 's1' },
			modelRegistry: { find: () => undefined, getAll: () => [] },
		} as any,
		notify,
		setWorkingMessage,
	};
}

function messages() {
	return [
		{ role: 'user', content: 'q0' },
		{ role: 'assistant', content: 'a0' },
		{ role: 'user', content: 'q1' },
		{ role: 'assistant', content: 'a1' },
	] as any[];
}

let harness: ReturnType<typeof makePi>;

beforeEach(() => {
	harness = makePi();
	smartContextExtension(harness.pi);
});

describe('D6 开关同时管路由与压缩', () => {
	it('默认开启：context 处理器返回 messages', async () => {
		const { ctx } = makeCtx();
		const out = await harness.handlers['context']({ messages: messages() }, ctx);
		expect(out).toEqual({ messages: expect.any(Array) });
		expect(ctx.ui.setWorkingMessage).toHaveBeenCalled();
	});

	it('关闭后：context 处理器直接返回，不压缩、不设 working message', async () => {
		const { ctx } = makeCtx();
		await harness.commands['smart-context-toggle'](undefined, ctx);

		const out = await harness.handlers['context']({ messages: messages() }, ctx);
		expect(out).toBeUndefined();
		expect(ctx.ui.setWorkingMessage).not.toHaveBeenCalled();
	});

	it('开关回显说明覆盖「路由与压缩」，不只写 routing', async () => {
		const { ctx, notify } = makeCtx();
		await harness.commands['smart-context-toggle'](undefined, ctx);
		expect(String(notify.mock.calls[0][0])).toContain('路由与压缩');
		expect(String(notify.mock.calls[0][0])).toContain('已禁用');

		await harness.commands['smart-context-toggle'](undefined, ctx);
		expect(String(notify.mock.calls[1][0])).toContain('已启用');
	});
});

describe('D5 状态行显示摘要可用性', () => {
	it('摘要可用时状态行写明「摘要：可用」，并与开关状态一致', async () => {
		const { ctx, notify } = makeCtx();
		await harness.commands['smart-context'](undefined, ctx);
		const line = String(notify.mock.calls[0][0]);
		expect(line).toContain('[on]');
		expect(line).toContain('摘要：可用');
	});
});

describe('D6 开关必须覆盖所有压缩入口（回显说「压缩已禁用」就得真禁）', () => {
	function toolResultEvent() {
		return {
			toolName: 'bash',
			content: [{ type: 'text', text: 'same line\n'.repeat(120) }],
		};
	}

	it('开启时：tool_result 处理器会压缩工具结果', async () => {
		const out = (await harness.handlers['tool_result'](
			toolResultEvent(),
			makeCtx().ctx,
		)) as any;
		expect(out?.content?.[0].text.length).toBeLessThan(
			toolResultEvent().content[0].text.length,
		);
	});

	it('关闭后：tool_result 处理器直接返回，不改写工具结果', async () => {
		const { ctx } = makeCtx();
		await harness.commands['smart-context-toggle'](undefined, ctx);

		const out = await harness.handlers['tool_result'](toolResultEvent(), ctx);
		expect(out).toBeUndefined();
	});
});
