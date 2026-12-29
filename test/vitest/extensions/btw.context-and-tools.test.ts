/**
 * btw 上下文 seed 与工具声明集成测试（使用真实 createAgentSession + SessionManager）
 *
 * 覆盖核心回归场景：
 * 主会话的 system 消息已声明与内置完全相同的 read/bash/edit/write（以及其它工具）时，
 * btw 侧会话必须通过 SessionManager 写入剥离主会话 system 消息后的种子上下文，
 * 并通过 leading system message 投影保证：
 *   1. 发给 LLM 的请求完整保留主会话历史（不会被 buildSessionProjection 抹掉）；
 *   2. 发给 LLM 的工具声明精确为 BTW_TOOLS（read/bash/edit/write），不会因 diff 被算空；
 *   3. supportsMidConvoSystemMessages=true 的模型也能从 messages[0] 读到 system prompt 与初始工具；
 *   4. 含 compactionSummary、已有 btw thread、多轮连续提问场景全部保持一致。
 */
import { describe, it, expect } from 'vitest';
import {
	createAgentSession,
	createExtensionRuntime,
	SessionManager,
	type ExtensionContext,
	type ModelRuntime,
	type ResourceLoader,
} from '@earendil-works/pi-coding-agent';
import {
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getInitialSystemMessage,
	resolveTranscriptTools,
	toToolDeclaration,
	type AssistantMessage,
	type Model,
	type TranscriptContext,
} from '@earendil-works/pi-ai';
import {
	BTW_SYSTEM_PROMPT,
	BTW_TOOLS,
	buildTargetPrompt,
	createSeededSideSessionManager,
	hoistLeadingSystemMessage,
	installLeadingSystemMessageProjection,
	type TargetInfo,
} from '../../../extensions/tui/btw/index.js';

const FAKE_MODEL: Model<'openai-completions'> = {
	id: 'deepseek-v4.1-flash',
	name: 'DeepSeek V4.1 Flash (test)',
	api: 'openai-completions',
	provider: 'test-provider',
	baseUrl: 'http://127.0.0.1:0/v1',
	reasoning: true,
	input: ['text'],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 8192,
	compat: {
		supportsMidConvoSystemMessages: false,
	},
};

function makeAssistantReply(text: string): AssistantMessage {
	return {
		role: 'assistant',
		content: [{ type: 'text', text }],
		api: FAKE_MODEL.api,
		provider: FAKE_MODEL.provider,
		model: FAKE_MODEL.id,
		usage: {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: 'stop',
		timestamp: Date.now(),
	};
}

function makeCapturingModelRuntime(captured: TranscriptContext[]): ModelRuntime {
	return {
		getModel: () => FAKE_MODEL,
		getAvailableSnapshot: () => [FAKE_MODEL],
		hasConfiguredAuth: () => true,
		checkAuth: async () => true,
		getAuth: async () => ({ auth: { apiKey: 'test-key' }, env: {} }),
		isUsingOAuth: () => false,
		streamSimple: (_model: Model<any>, context: TranscriptContext) => {
			captured.push(structuredClone(context));
			const stream = createAssistantMessageEventStream();
			const reply = makeAssistantReply('btw ok');
			queueMicrotask(() => {
				stream.push({ type: 'start', partial: reply });
				stream.push({ type: 'done', reason: 'stop', message: reply });
				stream.end();
			});
			return stream;
		},
	} as unknown as ModelRuntime;
}

function makeResourceLoader(target: TargetInfo): ResourceLoader {
	const extensionsResult = {
		extensions: [],
		errors: [],
		runtime: createExtensionRuntime(),
	};
	return {
		getExtensions: () => extensionsResult,
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => 'MAIN_SYSTEM_PROMPT',
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [BTW_SYSTEM_PROMPT, buildTargetPrompt(target)],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
}

async function getBuiltinToolDeclarations(cwd: string) {
	const { session } = await createAgentSession({
		sessionManager: SessionManager.inMemory(cwd),
		cwd,
		model: FAKE_MODEL,
		modelRuntime: makeCapturingModelRuntime([]),
		thinkingLevel: 'off',
		tools: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'],
		resourceLoader: makeResourceLoader({
			sessionId: 'probe',
			sessionFile: undefined,
			cwd,
			sessionName: undefined,
		}),
	});
	const declarations = session.agent.state.tools.map(toToolDeclaration);
	session.dispose();
	return declarations;
}

function makeMainCtx(mainSessionManager: SessionManager): ExtensionContext {
	return {
		mode: 'tui',
		hasUI: false,
		model: FAKE_MODEL,
		getSystemPrompt: () => 'MAIN_SYSTEM_PROMPT',
		sessionManager: mainSessionManager,
	} as unknown as ExtensionContext;
}

describe('btw 上下文 seed 与工具声明', () => {
	it('主会话含同名内置工具的 system 消息时：保留主会话历史且完整声明 BTW_TOOLS', async () => {
		const cwd = process.cwd();
		const builtinDecls = await getBuiltinToolDeclarations(cwd);

		// 模拟真实主会话：system 消息声明了与内置完全一致的 read/bash/edit/write + 额外的 grep/find/ls
		const mainSm = SessionManager.inMemory(cwd);
		mainSm.appendMessage({
			role: 'system',
			content: '',
			sections: { preamble: 'MAIN_OLD_PREAMBLE', extra_main_only: '<extra>stale</extra>' },
			toolsAdded: builtinDecls,
			timestamp: 1000,
		});
		mainSm.appendMessage({
			role: 'user',
			content: [{ type: 'text', text: '主会话任务：同步 mac-nas-sync 进度检查点 ALPHA-42' }],
			timestamp: 1001,
		});
		mainSm.appendMessage({
			role: 'assistant',
			content: [
				{
					type: 'toolCall',
					id: 'call_1',
					name: 'bash',
					arguments: { command: 'echo step1' },
				},
			],
			api: FAKE_MODEL.api,
			provider: FAKE_MODEL.provider,
			model: FAKE_MODEL.id,
			usage: {
				input: 50,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 60,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: 'toolUse',
			timestamp: 1002,
		});
		mainSm.appendMessage({
			role: 'toolResult',
			toolCallId: 'call_1',
			toolName: 'bash',
			content: [{ type: 'text', text: 'step1 done: checkpoint BETA-99' }],
			isError: false,
			timestamp: 1003,
		});
		mainSm.appendMessage({
			role: 'assistant',
			content: [{ type: 'text', text: '当前已完成第 1 步，正在排查 NAS 挂载权限。' }],
			api: FAKE_MODEL.api,
			provider: FAKE_MODEL.provider,
			model: FAKE_MODEL.id,
			usage: {
				input: 80,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: 'stop',
			timestamp: 1004,
		});

		const target: TargetInfo = {
			sessionId: mainSm.getSessionId(),
			sessionFile: '/tmp/main.jsonl',
			cwd,
			sessionName: 'mac-nas-sync',
		};
		const { sessionManager, stats } = createSeededSideSessionManager(
			makeMainCtx(mainSm),
			target,
			[],
		);

		expect(stats.strippedSystemMessages).toBe(1);
		expect(stats.mainMessages).toBe(4);
		expect(stats.seededMessages).toBe(4);
		expect(stats.hasCompactionSummary).toBe(false);

		const captured: TranscriptContext[] = [];
		const { session } = await createAgentSession({
			sessionManager,
			cwd,
			model: FAKE_MODEL,
			modelRuntime: makeCapturingModelRuntime(captured),
			thinkingLevel: 'off',
			tools: [...BTW_TOOLS],
			resourceLoader: makeResourceLoader(target),
		});
		installLeadingSystemMessageProjection(session);

		try {
			await session.prompt('现在进度多少，卡在什么环节', { source: 'extension' });
		} finally {
			session.dispose();
		}

		expect(captured).toHaveLength(1);
		const req = captured[0];

		// 1. leading system message 位于 index 0（兼容 supportsMidConvoSystemMessages=true 的所有 provider）
		expect(req.messages[0]?.role).toBe('system');
		const initialSys = getInitialSystemMessage(req.messages);
		expect(initialSys?.toolsAdded?.map((t) => t.name)).toEqual([...BTW_TOOLS]);

		// 2. OpenAI Completions / Responses / Anthropic 还原出的 requestTools 必须精确为 BTW_TOOLS
		const resolved = resolveTranscriptTools(req.messages, 'none');
		expect(resolved.requestTools.map((t) => t.name)).toEqual([...BTW_TOOLS]);

		// 3. system prompt 带 btw 身份块，且不被主会话旧 system section 污染
		const sysText = getCurrentSystemPrompt(req.messages);
		expect(sysText).toContain(BTW_SYSTEM_PROMPT);
		expect(sysText).toContain('# 你针对的会话');
		expect(sysText).toContain('mac-nas-sync');
		expect(sysText).not.toContain('extra_main_only');

		// 4. 主会话历史与用户当前提问都在请求 messages 中
		const serialized = JSON.stringify(req.messages);
		expect(serialized).toContain('ALPHA-42');
		expect(serialized).toContain('BETA-99');
		expect(serialized).toContain('正在排查 NAS 挂载权限');
		expect(serialized).toContain('现在进度多少，卡在什么环节');
	});

	it('主会话含 compactionSummary 时：保留压缩摘要与后续消息，且工具声明与 leading system 完整', async () => {
		const cwd = process.cwd();
		const builtinDecls = await getBuiltinToolDeclarations(cwd);

		const mainSm = SessionManager.inMemory(cwd);
		mainSm.appendMessage({
			role: 'system',
			content: '',
			sections: { preamble: 'OLD' },
			toolsAdded: builtinDecls,
			timestamp: 1000,
		});
		const keptId = mainSm.appendMessage({
			role: 'user',
			content: [{ type: 'text', text: '压缩后保留的最近消息 KEEP-77' }],
			timestamp: 1001,
		});
		mainSm.appendCompaction('历史摘要：已完成初始化阶段 COMPACT-55', keptId, 50_000);
		mainSm.appendMessage({
			role: 'assistant',
			content: [{ type: 'text', text: '继续执行中 POST-COMPACT-88' }],
			api: FAKE_MODEL.api,
			provider: FAKE_MODEL.provider,
			model: FAKE_MODEL.id,
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 110,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: 'stop',
			timestamp: 1002,
		});

		const target: TargetInfo = {
			sessionId: mainSm.getSessionId(),
			sessionFile: undefined,
			cwd,
			sessionName: undefined,
		};
		const { sessionManager, stats } = createSeededSideSessionManager(
			makeMainCtx(mainSm),
			target,
			[],
		);

		expect(stats.hasCompactionSummary).toBe(true);
		expect(stats.strippedSystemMessages).toBeGreaterThanOrEqual(1);

		const captured: TranscriptContext[] = [];
		const { session } = await createAgentSession({
			sessionManager,
			cwd,
			model: FAKE_MODEL,
			modelRuntime: makeCapturingModelRuntime(captured),
			thinkingLevel: 'off',
			tools: [...BTW_TOOLS],
			resourceLoader: makeResourceLoader(target),
		});
		installLeadingSystemMessageProjection(session);

		try {
			await session.prompt('总结一下进度', { source: 'extension' });
		} finally {
			session.dispose();
		}

		expect(captured).toHaveLength(1);
		const req = captured[0];
		expect(req.messages[0]?.role).toBe('system');
		expect(
			resolveTranscriptTools(req.messages, 'none').requestTools.map((t) => t.name),
		).toEqual([...BTW_TOOLS]);
		const serialized = JSON.stringify(req.messages);
		expect(serialized).toContain('COMPACT-55');
		expect(serialized).toContain('KEEP-77');
		expect(serialized).toContain('POST-COMPACT-88');
	});

	it('带既有 btw thread 且连续提问两轮：两轮请求的上下文与工具集均完整', async () => {
		const cwd = process.cwd();
		const mainSm = SessionManager.inMemory(cwd);
		mainSm.appendMessage({
			role: 'user',
			content: [{ type: 'text', text: '主会话上下文 MAIN-CTX-1' }],
			timestamp: 1000,
		});

		const target: TargetInfo = {
			sessionId: mainSm.getSessionId(),
			sessionFile: undefined,
			cwd,
			sessionName: undefined,
		};
		const { sessionManager, stats } = createSeededSideSessionManager(
			makeMainCtx(mainSm),
			target,
			[
				{
					question: '之前的 btw 问题 PREV-Q',
					answer: '之前的 btw 回答 PREV-A',
					timestamp: 1500,
					provider: FAKE_MODEL.provider,
					model: FAKE_MODEL.id,
					thinkingLevel: 'off',
				},
			],
		);

		expect(stats.threadTurns).toBe(1);
		expect(stats.seededMessages).toBe(3);

		const captured: TranscriptContext[] = [];
		const { session } = await createAgentSession({
			sessionManager,
			cwd,
			model: FAKE_MODEL,
			modelRuntime: makeCapturingModelRuntime(captured),
			thinkingLevel: 'off',
			tools: [...BTW_TOOLS],
			resourceLoader: makeResourceLoader(target),
		});
		installLeadingSystemMessageProjection(session);

		try {
			await session.prompt('第一轮新问题 TURN-1', { source: 'extension' });
			await session.prompt('第二轮新问题 TURN-2', { source: 'extension' });
		} finally {
			session.dispose();
		}

		expect(captured).toHaveLength(2);
		for (const req of captured) {
			expect(req.messages[0]?.role).toBe('system');
			expect(
				resolveTranscriptTools(req.messages, 'none').requestTools.map((t) => t.name),
			).toEqual([...BTW_TOOLS]);
		}
		const secondSerialized = JSON.stringify(captured[1].messages);
		expect(secondSerialized).toContain('MAIN-CTX-1');
		expect(secondSerialized).toContain('PREV-Q');
		expect(secondSerialized).toContain('PREV-A');
		expect(secondSerialized).toContain('TURN-1');
		expect(secondSerialized).toContain('TURN-2');
	});

	it('hoistLeadingSystemMessage 对已有 leading system 或无 system 消息保持幂等', () => {
		expect(hoistLeadingSystemMessage([])).toEqual([]);
		const alreadyLeading = [
			{ role: 'system', content: 'sys', timestamp: 1 },
			{ role: 'user', content: 'hi', timestamp: 2 },
		] as unknown as Parameters<typeof hoistLeadingSystemMessage>[0];
		expect(hoistLeadingSystemMessage(alreadyLeading)).toBe(alreadyLeading);
	});
});
