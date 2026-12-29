/**
 * btw 会话重建事实的**发射时机**（ADR-0159 D3）
 *
 * 纯函数测试（btw.identity.test.ts）只证明事实形状对；这里钉的是
 * 「`ensureSideSession` 判定身份变化时真的写了事实，判定不变时不写，重建失败时也不写」。
 * ADR-0159「验证方式」原先把这一环留给人工 `/journal` 兜底——本条补上自动化保护。
 *
 * 全部 pi SDK 依赖用替身：不碰真实模型、不落盘、不需要 PTY。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FACT_ENTRY_TYPE } from '@zenone/pi-journal/types';

const mocks = vi.hoisted(() => ({ createAgentSession: vi.fn() }));

vi.mock('@earendil-works/pi-coding-agent', () => ({
	createAgentSession: mocks.createAgentSession,
	convertToLlm: (messages: unknown[]) => messages,
	SessionManager: {
		inMemory: () => ({
			getCwd: () => '/repo',
			appendMessage: () => 'm1',
			appendCompaction: () => 'c1',
		}),
	},
	buildSessionContext: () => ({ messages: [] }),
	createExtensionRuntime: () => ({}),
	getMarkdownTheme: () => ({}),
}));

type AppendedEntry = { type: string; data: unknown };

/** 假 AgentSession：`prompt()` 落一条 user + 一条 assistant，`getLastAssistantMessage` 就能读到。 */
function makeSideSession() {
	const state = { messages: [] as unknown[] };
	return {
		// 真 AgentSession 的 `state` 是 `agent.state` 的投影，两条路径都要在
		state,
		agent: { state },
		subscribe: () => () => {},
		abort: async () => {},
		dispose: () => {},
		prompt: async (question: string) => {
			state.messages.push({ role: 'user', content: [{ type: 'text', text: question }] });
			state.messages.push({
				role: 'assistant',
				content: [{ type: 'text', text: 'mock answer' }],
				stopReason: 'stop',
				provider: 'fake',
				model: 'm1',
			});
		},
	};
}

const TARGET = {
	sessionId: 'sess-1',
	sessionFile: '/tmp/sess-1.jsonl' as string | undefined,
	cwd: '/repo',
	name: 'first' as string | undefined,
};

function makeCtx() {
	return {
		mode: 'tui',
		hasUI: false,
		model: { provider: 'fake', id: 'm1' },
		modelRegistry: {
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'k', headers: {} }),
		},
		getSystemPrompt: () => 'main system prompt',
		sessionManager: {
			getSessionId: () => TARGET.sessionId,
			getSessionFile: () => TARGET.sessionFile,
			getCwd: () => TARGET.cwd,
			getSessionName: () => TARGET.name,
			getEntries: () => [],
			getLeafId: () => null,
			getBranch: () => [],
		},
	};
}

function makeFakePi() {
	const appended: AppendedEntry[] = [];
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const pi = {
		on() {},
		registerFlag() {},
		registerCommand(
			name: string,
			def: { handler: (args: string, ctx: unknown) => Promise<void> },
		) {
			commands.set(name, def.handler);
		},
		appendEntry(type: string, data: unknown) {
			appended.push({ type, data });
		},
		getThinkingLevel: () => 'off',
	};
	return { pi, commands, appended };
}

function rebuildFacts(appended: AppendedEntry[]): AppendedEntry[] {
	return appended.filter((entry) => entry.type === FACT_ENTRY_TYPE);
}

describe('btw 重建事实的发射时机', () => {
	beforeEach(() => {
		mocks.createAgentSession.mockReset();
		mocks.createAgentSession.mockImplementation(async () => ({ session: makeSideSession() }));
		process.env.PI_JOURNAL = 'on';
		TARGET.name = 'first';
	});

	afterEach(() => {
		delete process.env.PI_JOURNAL;
	});

	async function boot() {
		const { default: btwExtension } = await import('../../../extensions/tui/btw/index.js');
		const { pi, commands, appended } = makeFakePi();
		btwExtension(pi as never);
		const ask = commands.get('btw');
		if (!ask) throw new Error('btw 扩展没有注册 /btw 命令');
		return { ask, appended };
	}

	it('身份不变 → 不重建、不写事实', async () => {
		const { ask, appended } = await boot();
		const ctx = makeCtx();

		await ask('第一条', ctx);
		await ask('第二条', ctx);

		expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);
		expect(rebuildFacts(appended)).toHaveLength(0);
	});

	it('会话改名 → 重建一次，并写下带变化字段的 rebuild 事实', async () => {
		const { ask, appended } = await boot();
		const ctx = makeCtx();

		await ask('第一条', ctx);
		TARGET.name = 'renamed';
		await ask('第二条', ctx);

		expect(mocks.createAgentSession).toHaveBeenCalledTimes(2);
		const facts = rebuildFacts(appended);
		expect(facts).toHaveLength(1);
		expect(facts[0].data).toMatchObject({
			kind: 'rebuild',
			writer: 'btw',
			mode: 'tui',
			detail: { route: 'btw-rebuild', changed: ['sessionName'] },
		});
	});

	it('重建失败 → 不写「已重建」事实（事实不能先于重建结果）', async () => {
		const { ask, appended } = await boot();
		const ctx = makeCtx();

		await ask('第一条', ctx);
		TARGET.name = 'renamed';
		mocks.createAgentSession.mockRejectedValueOnce(new Error('凭证失效'));

		await expect(ask('第二条', ctx)).rejects.toThrow('凭证失效');
		expect(rebuildFacts(appended)).toHaveLength(0);
	});
});
