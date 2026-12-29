/**
 * /answer — 收口取消（undefined）与用户取消（null）必须分开（ADR-0161 D3 约束 2）
 *
 * 回归：生效期收口让 `ctx.ui.custom` 立即返回 undefined，而本命令原来只判 `null`——
 * 结果是解引用 undefined 直接 TypeError；只补第一处判空则会把 `undefined` 拼进
 * 「I answered your questions…」当作人类回答发出去。两条用例各钉一个。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type AnyFn = (...args: unknown[]) => unknown;

const ASSISTANT_TURN = [
	{
		type: 'message',
		message: {
			role: 'assistant',
			stopReason: 'stop',
			content: [{ type: 'text', text: '你希望用哪个方案？' }],
		},
	},
];

async function load() {
	vi.resetModules();
	const commands = new Map<string, AnyFn>();
	const sent: unknown[] = [];
	const pi = {
		registerCommand: (name: string, def: { handler: AnyFn }) => commands.set(name, def.handler),
		registerShortcut: () => {},
		on: () => () => {},
		sendMessage: (message: unknown) => sent.push(message),
	};
	const mod = await import('../../../extensions/tui/answer/index');
	(mod.default as AnyFn)(pi);
	return { commands, sent };
}

/** `custom` 按调用顺序返回：第一次是提取 loader，第二次是问答面板 */
function makeCtx(replies: unknown[]) {
	const notify = vi.fn();
	const ctx = {
		hasUI: true,
		mode: 'tui',
		model: { id: 'mock-model', provider: 'mock' },
		modelRegistry: {},
		sessionManager: { getBranch: () => ASSISTANT_TURN },
		ui: {
			custom: async () => replies.shift(),
			notify,
			setStatus: vi.fn(),
		},
	};
	return { ctx, notify };
}

beforeEach(() => {
	vi.resetModules();
});

describe('/answer — 收口取消不得被当成用户作答', () => {
	it('提取面板返回 undefined（收口取消）→ 提示并返回，不发消息', async () => {
		const { commands, sent } = await load();
		const { ctx, notify } = makeCtx([undefined]);
		await commands.get('answer')?.({}, ctx);

		expect(notify).toHaveBeenCalledWith(
			'面板已被免确认模式取消（/no-agent off 可恢复）',
			'warning',
		);
		expect(sent).toHaveLength(0);
	});

	it('问答面板返回 undefined → 不得把 undefined 当成回答发出去', async () => {
		const { commands, sent } = await load();
		const { ctx, notify } = makeCtx([
			{ status: 'ok', result: { questions: [{ question: '你希望用哪个方案？' }] } },
			undefined,
		]);
		await commands.get('answer')?.({}, ctx);

		expect(sent).toHaveLength(0);
		expect(notify).toHaveBeenCalledWith(
			'面板已被免确认模式取消（/no-agent off 可恢复）',
			'warning',
		);
	});

	it('对照：用户取消（null）仍是「已取消」，答完才发消息', async () => {
		const { commands, sent } = await load();
		const cancelled = makeCtx([
			{ status: 'ok', result: { questions: [{ question: '你希望用哪个方案？' }] } },
			null,
		]);
		await commands.get('answer')?.({}, cancelled.ctx);
		expect(sent).toHaveLength(0);
		expect(cancelled.notify).toHaveBeenCalledWith('已取消', 'info');

		const answered = await load();
		const ok = makeCtx([
			{ status: 'ok', result: { questions: [{ question: '你希望用哪个方案？' }] } },
			'方案 A',
		]);
		await answered.commands.get('answer')?.({}, ok.ctx);
		expect(answered.sent).toHaveLength(1);
		expect(JSON.stringify(answered.sent[0])).toContain('方案 A');
	});
});
