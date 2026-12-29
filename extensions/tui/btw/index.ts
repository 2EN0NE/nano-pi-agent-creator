import {
	buildSessionContext,
	convertToLlm,
	createAgentSession,
	createExtensionRuntime,
	getMarkdownTheme,
	SessionManager,
	type AgentSession,
	type AgentSessionEvent,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type ResourceLoader,
} from '@earendil-works/pi-coding-agent';
import {
	getCurrentSystemMessage,
	type AssistantMessage,
	type ThinkingLevel as AiThinkingLevel,
} from '@earendil-works/pi-ai/compat';
import {
	Container,
	Input,
	Markdown,
	matchesKey,
	truncateToWidth,
	type Focusable,
	type KeybindingsManager,
	type OverlayHandle,
	type TUI,
} from '@earendil-works/pi-tui';
import { appendFact, makeFact } from '@zenone/pi-journal';
import type { JournalFact } from '@zenone/pi-journal/types';
import { createLogger } from '@zenone/pi-logger';
import { bottomBorder, topBorder } from '@zenone/pi-tui-helpers';
import { selectPanel, withPluginHelp } from '@zenone/pi-tui-helpers';

const log = createLogger('btw');

const BTW_ENTRY_TYPE = 'btw-thread-entry';
const BTW_RESET_TYPE = 'btw-thread-reset';
export const BTW_TOOLS = ['read', 'bash', 'edit', 'write'] as const;

export const BTW_SYSTEM_PROMPT = [
	'你是 BTW，主编码会话旁的一条独立对话。',
	'你可以访问主对话上下文 — 用它给出有依据的回答。',
	'帮助回答聚焦问题、做规划、快速探索。',
	'直接而务实。',
].join(' ');

const BTW_SUMMARY_PROMPT =
	'摘要本次 BTW 对话以便交接给主对话。保留关键决策、发现、风险和后续行动。只输出摘要。';

type SessionThinkingLevel = 'off' | AiThinkingLevel;

type BtwDetails = {
	question: string;
	answer: string;
	timestamp: number;
	provider: string;
	model: string;
	thinkingLevel: SessionThinkingLevel;
	usage?: AssistantMessage['usage'];
};

type BtwResetDetails = {
	timestamp: number;
};

type OverlayRuntime = {
	handle?: OverlayHandle;
	refresh?: () => void;
	close?: () => void;
	finish?: () => void;
	setDraft?: (value: string) => void;
	closed?: boolean;
};

type SideSessionRuntime = {
	session: AgentSession;
	/** 模型 + 目标会话身份；任一变化就重建 btw 会话（SideSessionRuntime），避免它对着旧对话。 */
	targetKey: string;
	unsubscribe: () => void;
};

type ToolCallInfo = {
	toolCallId: string;
	toolName: string;
	args: string;
	status: 'running' | 'done' | 'error';
};

function stripDynamicSystemPromptFooter(systemPrompt: string): string {
	return systemPrompt
		.replace(/\nCurrent date and time:[^\n]*(?:\nCurrent working directory:[^\n]*)?$/u, '')
		.replace(/\nCurrent working directory:[^\n]*$/u, '')
		.trim();
}

function createBtwResourceLoader(
	ctx: ExtensionContext,
	appendSystemPrompt: string[] = [BTW_SYSTEM_PROMPT],
): ResourceLoader {
	const extensionsResult = {
		extensions: [],
		errors: [],
		runtime: createExtensionRuntime(),
	};
	const systemPrompt = stripDynamicSystemPromptFooter(ctx.getSystemPrompt());

	return {
		getExtensions: () => extensionsResult,
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => systemPrompt,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => appendSystemPrompt,
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
}

function extractText(parts: AssistantMessage['content']): string {
	return parts
		.filter((part) => part.type === 'text')
		.map((part) => part.text)
		.join('\n')
		.trim();
}

function extractEventAssistantText(message: unknown): string {
	if (!message || typeof message !== 'object') {
		return '';
	}

	const maybeMessage = message as { role?: unknown; content?: unknown };
	if (maybeMessage.role !== 'assistant' || !Array.isArray(maybeMessage.content)) {
		return '';
	}

	return maybeMessage.content
		.filter((part): part is { type: 'text'; text: string } => {
			return (
				!!part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
			);
		})
		.map((part) => part.text)
		.join('\n')
		.trim();
}

function getLastAssistantMessage(session: AgentSession): AssistantMessage | null {
	for (let i = session.state.messages.length - 1; i >= 0; i--) {
		const message = session.state.messages[i];
		if (message.role === 'assistant') {
			return message as AssistantMessage;
		}
	}

	return null;
}

/**
 * btw 会话要「知道自己在服务哪条会话」的元信息（不是上下文摘要）。
 * 取主会话 header 层面的身份：id / 落盘文件 / cwd / 会话名。
 */
export type TargetInfo = {
	sessionId: string;
	sessionFile: string | undefined;
	cwd: string;
	sessionName: string | undefined;
};

function readTargetInfo(ctx: ExtensionContext): TargetInfo {
	return {
		sessionId: ctx.sessionManager.getSessionId(),
		sessionFile: ctx.sessionManager.getSessionFile(),
		cwd: ctx.sessionManager.getCwd(),
		sessionName: ctx.sessionManager.getSessionName(),
	};
}

/** 判据 key 的字段顺序；`changedTargetFields` 靠它把拼接串还原成字段名。 */
const TARGET_KEY_FIELDS = ['model', 'sessionId', 'sessionFile', 'cwd', 'sessionName'] as const;

function targetKeyParts(info: TargetInfo, modelKey: string): string[] {
	return [modelKey, info.sessionId, info.sessionFile ?? '', info.cwd, info.sessionName ?? ''];
}

/**
 * btw 会话的重建判据：模型或目标会话身份任一变化就重建。
 *
 * 必须与 {@link buildTargetPrompt} 写进 system prompt 的字段一一对应——
 * 少一个字段，身份块就会对着旧值陈述且永不刷新。
 */
export function buildTargetKey(info: TargetInfo, modelKey: string): string {
	// 用 NUL 分隔：这些字段都可能含 `|`（会话名只做 trim，路径在 POSIX 上任意），
	// 拼接歧义会让两个不同身份撞成同一个 key → 该重建时静默不重建。
	return targetKeyParts(info, modelKey).join('\u0000');
}

/**
 * 前后 key 里哪些字段变了（`model` / `sessionId` / `sessionFile` / `cwd` / `sessionName`）。
 *
 * 只写 key 的话，人读 journal 得逐字节比对才知道是换模型、首次落盘还是改名——三者的
 * 处置完全不同。字段值不可能含 NUL（POSIX 路径与 trim 后的会话名都不行），故可安全拆分。
 */
export function changedTargetFields(previousTargetKey: string, targetKey: string): string[] {
	const previous = previousTargetKey.split('\u0000');
	const next = targetKey.split('\u0000');
	const changed: string[] = [];
	TARGET_KEY_FIELDS.forEach((field, i) => {
		if (previous[i] !== next[i]) changed.push(field);
	});
	return changed;
}

/**
 * 重建事实（ADR-0159 D3）：`writer=btw` + `kind=rebuild` + `detail.route=btw-rebuild`，
 * 带前/后 `targetKey` 与变化字段名。README 与 ADR 按这个形状查，故单独成型以便测试钉住。
 */
export function buildRebuildFact(
	ctx: Pick<ExtensionContext, 'mode'>,
	previousTargetKey: string,
	targetKey: string,
): JournalFact {
	return makeFact({
		kind: 'rebuild',
		writer: 'btw',
		channel: 'command',
		mode: ctx.mode,
		detail: {
			route: 'btw-rebuild',
			previousTargetKey,
			targetKey,
			changed: changedTargetFields(previousTargetKey, targetKey),
		},
	});
}

/** 会话身份 → btw 会话 system prompt 的一段 append 文本。 */
export function buildTargetPrompt(info: TargetInfo): string {
	const lines = [
		'# 你针对的会话',
		'你不是一条与主会话无关的新对话：你服务于下面这条会话，回答围绕它展开。',
		`- Session ID: ${info.sessionId}`,
		`- Session file: ${info.sessionFile ?? '未落盘（会话未持久化，或尚无首条消息）'}`,
		`- Current working directory: ${info.cwd}`,
	];
	if (info.sessionName) {
		lines.push(`- Session name: ${info.sessionName}`);
	}
	return lines.join('\n');
}

type SeedContextMessage = ReturnType<typeof buildSessionContext>['messages'][number];

export type SeedStats = {
	mainMessages: number;
	strippedSystemMessages: number;
	threadTurns: number;
	seededMessages: number;
	hasCompactionSummary: boolean;
};

/**
 * 将主会话上下文与既有 btw 线程写入侧会话的 in-memory SessionManager（而非直接覆写
 * `session.agent.state.messages`）。
 *
 * 原因：pi 1.x 中 `SessionManager` 是请求投影的唯一权威，直接赋值 `agent.state.messages`
 * 会导致两个联动故障：
 * 1) `declareToolChanges` 先拿 `agent.state.messages` 里的主会话 `system` 消息做 diff，
 *    发现同名内置工具（read/bash/edit/write）已存在便省略 `toolsAdded`；
 * 2) `prepareRequest` 随后用 `sessionManager.buildSessionProjection()` 覆盖上下文，
 *    把主会话历史连同旧 `system` 消息一起抹掉，最终发给模型的 `messages` 丢失上下文且 `tools` 为空。
 */
export function createSeededSideSessionManager(
	ctx: ExtensionContext,
	target: TargetInfo,
	thread: BtwDetails[],
): { sessionManager: SessionManager; stats: SeedStats } {
	const sessionManager = SessionManager.inMemory(target.cwd, {
		parentSession: target.sessionFile,
	});
	const stats = seedSideSessionManager(sessionManager, ctx, thread);
	return { sessionManager, stats };
}

function seedSideSessionManager(
	sessionManager: SessionManager,
	ctx: ExtensionContext,
	thread: BtwDetails[],
): SeedStats {
	let mainMessages = 0;
	let strippedSystemMessages = 0;
	let seededMessages = 0;
	let hasCompactionSummary = false;

	try {
		const contextMessages = buildSessionContext(
			ctx.sessionManager.getEntries(),
			ctx.sessionManager.getLeafId(),
		).messages;

		const nonSystemMessages: SeedContextMessage[] = [];
		for (const message of contextMessages) {
			if (!('role' in message)) {
				continue;
			}
			// 主会话的 system 消息携带主会话的 prompt sections 与工具声明，
			// 必须剥离，让 btw 会话在自己的 SessionManager 中干净地声明 BTW_TOOLS。
			if (message.role === 'system') {
				strippedSystemMessages++;
				continue;
			}
			nonSystemMessages.push(message);
		}
		mainMessages = nonSystemMessages.length;

		let startIndex = 0;
		const first = nonSystemMessages[0];
		if (first?.role === 'compactionSummary') {
			sessionManager.appendCompaction(first.summary, null, first.tokensBefore);
			hasCompactionSummary = true;
			seededMessages++;
			startIndex = 1;
		}

		if (startIndex < nonSystemMessages.length) {
			const llmMessages = convertToLlm(nonSystemMessages.slice(startIndex));
			for (const message of llmMessages) {
				if (message.role === 'system') {
					strippedSystemMessages++;
					continue;
				}
				sessionManager.appendMessage(message);
				seededMessages++;
			}
		}
	} catch (error) {
		log.warn(
			'读取主会话上下文失败，降级为空上下文：%s',
			error instanceof Error ? error.message : String(error),
		);
	}

	for (const item of thread) {
		sessionManager.appendMessage({
			role: 'user',
			content: [{ type: 'text', text: item.question }],
			timestamp: item.timestamp,
		});
		sessionManager.appendMessage({
			role: 'assistant',
			content: [{ type: 'text', text: item.answer }],
			provider: item.provider,
			model: item.model,
			api: ctx.model?.api ?? 'openai-responses',
			usage: item.usage ?? {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: 'stop',
			timestamp: item.timestamp,
		});
		seededMessages += 2;
	}

	return {
		mainMessages,
		strippedSystemMessages,
		threadTurns: thread.length,
		seededMessages,
		hasCompactionSummary,
	};
}

/**
 * 种子消息已写入 SessionManager 后，首轮 prompt 生成的 btw system 消息位于种子消息之后。
 * 对 `supportsMidConvoSystemMessages=true` 的模型（如 Claude 5 / Kimi K3 / DeepSeek Flash），
 * provider 直接从 `messages[0]` 读取初始 system prompt 与初始工具集；
 * 请求前把当前 system 状态提升到 index 0，保证全部 provider API 行为一致。
 */
export function hoistLeadingSystemMessage(
	messages: AgentSession['messages'],
): AgentSession['messages'] {
	if (messages.length === 0 || messages[0].role === 'system') {
		return messages;
	}
	const head = getCurrentSystemMessage(messages);
	if (!head) {
		return messages;
	}
	return [head, ...messages.filter((message) => message.role !== 'system')];
}

export function installLeadingSystemMessageProjection(session: AgentSession): void {
	const agent = session.agent;
	if (!agent || typeof agent !== 'object') {
		return;
	}
	const previousTransformContext = agent.transformContext;
	agent.transformContext = async (messages, signal) => {
		const transformed = previousTransformContext
			? await previousTransformContext(messages, signal)
			: messages;
		return hoistLeadingSystemMessage(transformed);
	};
}

function formatThread(thread: BtwDetails[]): string {
	return thread
		.map((item) => `User: ${item.question.trim()}\nAssistant: ${item.answer.trim()}`)
		.join('\n\n---\n\n');
}

function notify(
	ctx: ExtensionContext | ExtensionCommandContext,
	message: string,
	level: 'info' | 'warning' | 'error',
): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, level);
	}
}

const BTW_COMMAND = {
	usage: '/btw [问题]',
	draft: '/btw ',
	description: '打开 btw 面板；带问题直接发送。',
};

export const BTW_OVERLAY_OPTIONS = { width: '100%', anchor: 'bottom-center' } as const;

export class BtwOverlay extends Container implements Focusable {
	private readonly input: Input;
	private readonly tui: TUI;
	private readonly theme: ExtensionContext['ui']['theme'];
	private readonly keybindings: KeybindingsManager;
	private readonly getTranscript: (
		width: number,
		theme: ExtensionContext['ui']['theme'],
	) => string[];
	private readonly getStatus: () => string;
	private readonly onSubmitCallback: (value: string) => void;
	private readonly onDismissCallback: () => void;
	private _focused = false;

	/** 距底部的行数：0 = 跟随最新（tail），>0 = 用户上翻了 N 行（ADR-0160）。 */
	private scrollOffset = 0;
	private lastMaxOffset = 0;
	/** 上一次渲染的正文视口高度与一页步长（留 1 行重叠）。 */
	private lastViewportHeight = 0;
	private pageHeight = 1;
	private lastTranscriptLength = 0;
	private lastWidth = 0;

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	constructor(
		tui: TUI,
		theme: ExtensionContext['ui']['theme'],
		keybindings: KeybindingsManager,
		getTranscript: (width: number, theme: ExtensionContext['ui']['theme']) => string[],
		getStatus: () => string,
		onSubmit: (value: string) => void,
		onDismiss: () => void,
	) {
		super();
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.getTranscript = getTranscript;
		this.getStatus = getStatus;
		this.onSubmitCallback = onSubmit;
		this.onDismissCallback = onDismiss;

		this.input = new Input();
		this.input.onSubmit = (value) => {
			this.onSubmitCallback(value);
		};
		this.input.onEscape = () => {
			this.onDismissCallback();
		};
	}

	handleInput(data: string): void {
		if (this.keybindings.matches(data, 'tui.select.cancel')) {
			this.onDismissCallback();
			return;
		}

		if (this.handleScrollKey(data)) {
			return;
		}

		this.input.handleInput(data);
	}

	/**
	 * 翻页键。offset 以「距底部行数」计：上翻 = +，下翻 = -。
	 * 仅在内容溢出时消费按键；不溢出时返回 false，让按键继续走既有路径。
	 */
	private handleScrollKey(data: string): boolean {
		if (matchesKey(data, 'pageUp') || matchesKey(data, 'shift+pageUp')) {
			return this.scrollBy(this.pageHeight);
		}
		if (matchesKey(data, 'pageDown') || matchesKey(data, 'shift+pageDown')) {
			return this.scrollBy(-this.pageHeight);
		}
		if (matchesKey(data, 'alt+up')) {
			return this.scrollBy(1);
		}
		if (matchesKey(data, 'alt+down')) {
			return this.scrollBy(-1);
		}
		return false;
	}

	private scrollBy(delta: number): boolean {
		if (this.lastMaxOffset <= 0) {
			return false;
		}

		this.scrollOffset = Math.max(0, Math.min(this.lastMaxOffset, this.scrollOffset + delta));
		this.tui.requestRender();
		return true;
	}

	setDraft(value: string): void {
		this.input.setValue(value);
		this.tui.requestRender();
	}

	getDraft(): string {
		return this.input.getValue();
	}

	private frameLine(content: string, innerWidth: number): string {
		// 纯横线范式（ADR-0084）：无竖线，2 空格缩进 + truncate 兜底（与边框同宽）
		return '  ' + truncateToWidth(content, innerWidth, '');
	}

	private borderLine(innerWidth: number, edge: 'top' | 'bottom'): string {
		if (edge === 'top') {
			return this.theme.fg('borderMuted', topBorder('── btw ', innerWidth + 2));
		}
		return this.theme.fg('borderMuted', bottomBorder(innerWidth + 2));
	}

	override render(width: number): string[] {
		const innerWidth = Math.max(1, width - 2);
		const terminalRows = this.tui.terminal.rows;
		// 高度按内容收缩（ADR-0139 D2「短窄屏先收紧面板内容」）：
		// 上限取「半屏」与「至少留 8 行主对话」的较小者；下限 6 行——5 行框架
		//（顶边+状态+输入+提示+底边）之外**至少留 1 行正文**，否则短屏下正文一条都看不到。
		const half = Math.floor(terminalRows / 2);
		const keepConversation = Math.max(5, terminalRows - 8);
		const maxHeight = Math.min(30, Math.max(6, Math.min(half, keepConversation)));

		// Markdown renders to innerWidth already — no manual wrapping needed
		const transcript = this.getTranscript(innerWidth, this.theme);
		// 屏高本身不足 6 行时以屏高为限（此时 `dialogHeight >= 5` 的守卫才会生效）
		const dialogHeight = Math.min(
			terminalRows,
			Math.max(6, Math.min(maxHeight, transcript.length + 5)),
		);
		const transcriptHeight = Math.max(0, dialogHeight - 5);
		this.lastViewportHeight = transcriptHeight;

		// 滚动窗口（ADR-0160）：`scrollOffset` 以「距底部行数」计，0 = 跟随最新。
		const maxOffset = Math.max(0, transcript.length - transcriptHeight);
		this.lastMaxOffset = maxOffset;
		if (width !== this.lastWidth) {
			// 换宽度会重排行数，旧偏移没有可比性 → 回到底部
			this.lastWidth = width;
			this.scrollOffset = 0;
		} else if (transcript.length > this.lastTranscriptLength && this.scrollOffset > 0) {
			// 用户正在上翻时来了新内容：保持正在看的那几行不跳
			this.scrollOffset += transcript.length - this.lastTranscriptLength;
		}
		this.lastTranscriptLength = transcript.length;
		this.scrollOffset = Math.max(0, Math.min(maxOffset, this.scrollOffset));
		this.pageHeight = Math.max(1, transcriptHeight - 1);

		const windowEnd = transcript.length - this.scrollOffset;
		const windowStart = Math.max(0, windowEnd - transcriptHeight);
		const visibleTranscript =
			transcriptHeight > 0 ? transcript.slice(windowStart, windowEnd) : [];
		const transcriptPadding = Math.max(0, transcriptHeight - visibleTranscript.length);

		const status = this.getStatus();

		const inputLine = this.input.render(innerWidth)[0] ?? '';
		const lines = [this.borderLine(innerWidth, 'top')];

		for (const line of visibleTranscript) {
			lines.push(this.frameLine(line, innerWidth));
		}
		for (let i = 0; i < transcriptPadding; i++) {
			lines.push(this.frameLine('', innerWidth));
		}

		if (dialogHeight >= 5)
			lines.push(this.frameLine(this.theme.fg('warning', status), innerWidth));
		lines.push('  ' + inputLine);
		const scrollHint =
			maxOffset > 0
				? this.theme.fg(
						'dim',
						` · PgUp/PgDn 翻页 ${windowStart + 1}-${windowEnd}/${transcript.length}`,
					)
				: '';
		lines.push(
			this.frameLine(
				this.theme.fg('dim', 'Esc 返回 · ') +
					this.theme.fg('accent', 'Enter 发送 · 命令 /btw') +
					scrollHint,
				innerWidth,
			),
		);
		lines.push(this.borderLine(innerWidth, 'bottom'));

		return lines.slice(-terminalRows).map((line) => truncateToWidth(line, width, ''));
	}
}

export default function (pi: ExtensionAPI) {
	let thread: BtwDetails[] = [];
	let pendingQuestion: string | null = null;
	let pendingAnswer = '';
	let pendingError: string | null = null;
	let pendingToolCalls: ToolCallInfo[] = [];
	let sideBusy = false;
	let overlayStatus = '就绪';
	let overlayDraft = '';
	let overlayRuntime: OverlayRuntime | null = null;
	let activeSideSession: SideSessionRuntime | null = null;
	let overlayRefreshTimer: ReturnType<typeof setTimeout> | null = null;

	const mdTheme = getMarkdownTheme();

	function getModelKey(ctx: ExtensionContext): string {
		const model = ctx.model;
		return model ? `${model.provider}/${model.id}` : 'none';
	}

	/** btw 会话重建判据：模型变了、或主会话换成另一条（/new、/fork、resume、落盘时机、改名）。 */
	function getTargetKey(ctx: ExtensionContext): string {
		return buildTargetKey(readTargetInfo(ctx), getModelKey(ctx));
	}

	function renderMarkdownLines(text: string, width: number): readonly string[] {
		if (!text) return [];
		try {
			const md = new Markdown(text, 0, 0, mdTheme);
			return md.render(width);
		} catch {
			// Fall back to plain text wrapping if Markdown rendering fails
			return text.split('\n').flatMap((line) => {
				if (!line) return [''];
				const wrapped: string[] = [];
				for (let i = 0; i < line.length; i += width) {
					wrapped.push(line.slice(i, i + width));
				}
				return wrapped.length > 0 ? wrapped : [''];
			});
		}
	}

	function formatToolArgs(toolName: string, args: unknown): string {
		if (!args || typeof args !== 'object') return '';
		const a = args as Record<string, unknown>;
		switch (toolName) {
			case 'bash':
				return typeof a.command === 'string'
					? truncateToWidth(a.command.split('\n')[0], 50, '…')
					: '';
			case 'read':
			case 'write':
			case 'edit':
				return typeof a.path === 'string' ? a.path : '';
			default: {
				const first = Object.values(a)[0];
				return typeof first === 'string'
					? truncateToWidth(first.split('\n')[0], 40, '…')
					: '';
			}
		}
	}

	function renderToolCallLines(
		toolCalls: ToolCallInfo[],
		theme: ExtensionContext['ui']['theme'],
		width: number,
	): string[] {
		const lines: string[] = [];
		for (const tc of toolCalls) {
			const icon = tc.status === 'running' ? '..' : tc.status === 'error' ? '失败' : '成功';
			const color =
				tc.status === 'error' ? 'error' : tc.status === 'done' ? 'success' : 'dim';
			const label = theme.fg(color, `${icon} `) + theme.fg('toolTitle', tc.toolName);
			const argsText = tc.args ? theme.fg('dim', ` ${tc.args}`) : '';
			lines.push(truncateToWidth(`  ${label}${argsText}`, width, ''));
		}
		return lines;
	}

	function getTranscriptLines(width: number, theme: ExtensionContext['ui']['theme']): string[] {
		try {
			return getTranscriptLinesInner(width, theme);
		} catch (error) {
			return [
				theme.fg(
					'error',
					`Render error: ${error instanceof Error ? error.message : String(error)}`,
				),
			];
		}
	}

	function getTranscriptLinesInner(
		width: number,
		theme: ExtensionContext['ui']['theme'],
	): string[] {
		if (thread.length === 0 && !pendingQuestion && !pendingAnswer && !pendingError) {
			return [theme.fg('dim', '还没有 BTW 消息。请在下方输入问题。')];
		}

		const lines: string[] = [];
		for (const item of thread.slice(-6)) {
			// User message
			const userText = item.question.trim().split('\n')[0];
			lines.push(
				theme.fg('accent', theme.bold('You: ')) + truncateToWidth(userText, width - 5, '…'),
			);
			lines.push('');

			// Assistant message rendered as markdown
			const mdLines = renderMarkdownLines(item.answer, width);
			lines.push(...mdLines);
			lines.push('');
		}

		if (pendingQuestion) {
			const userText = pendingQuestion.trim().split('\n')[0];
			lines.push(
				theme.fg('accent', theme.bold('You: ')) + truncateToWidth(userText, width - 5, '…'),
			);

			// Show tool calls inline
			if (pendingToolCalls.length > 0) {
				lines.push(...renderToolCallLines(pendingToolCalls, theme, width));
			}

			if (pendingError) {
				lines.push(theme.fg('error', `[ERROR] ${pendingError}`));
			} else if (pendingAnswer) {
				lines.push('');
				const mdLines = renderMarkdownLines(pendingAnswer, width);
				lines.push(...mdLines);
			} else if (pendingToolCalls.length === 0) {
				lines.push(theme.fg('dim', '…'));
			}
		}

		// Trim trailing empty line
		while (lines.length > 0 && lines[lines.length - 1] === '') {
			lines.pop();
		}
		return lines;
	}

	function syncOverlay(): void {
		overlayRuntime?.refresh?.();
	}

	function scheduleOverlayRefresh(): void {
		if (overlayRefreshTimer) {
			return;
		}

		overlayRefreshTimer = setTimeout(() => {
			overlayRefreshTimer = null;
			syncOverlay();
		}, 16);
	}

	function setOverlayStatus(status: string, throttled = false): void {
		overlayStatus = status;
		if (throttled) {
			scheduleOverlayRefresh();
		} else {
			syncOverlay();
		}
	}

	function dismissOverlay(): void {
		overlayRuntime?.close?.();
		overlayRuntime = null;
		if (overlayRefreshTimer) {
			clearTimeout(overlayRefreshTimer);
			overlayRefreshTimer = null;
		}
	}

	function setOverlayDraft(value: string): void {
		overlayDraft = value;
		overlayRuntime?.setDraft?.(value);
	}

	async function disposeSideSession(): Promise<void> {
		const current = activeSideSession;
		activeSideSession = null;
		if (!current) {
			return;
		}

		try {
			current.unsubscribe();
		} catch {
			// Ignore unsubscribe errors during cleanup.
		}

		try {
			await current.session.abort();
		} catch {
			// Ignore abort errors during cleanup.
		}
		current.session.dispose();

		if (overlayRefreshTimer) {
			clearTimeout(overlayRefreshTimer);
			overlayRefreshTimer = null;
		}
	}

	async function resetThread(
		_ctx: ExtensionContext | ExtensionCommandContext,
		persist = true,
	): Promise<void> {
		thread = [];
		pendingQuestion = null;
		pendingAnswer = '';
		pendingError = null;
		pendingToolCalls = [];
		sideBusy = false;
		setOverlayDraft('');
		setOverlayStatus('就绪');
		await disposeSideSession();
		if (persist) {
			const details: BtwResetDetails = { timestamp: Date.now() };
			pi.appendEntry(BTW_RESET_TYPE, details);
		}
		syncOverlay();
	}

	async function restoreThread(ctx: ExtensionContext): Promise<void> {
		await disposeSideSession();
		thread = [];
		pendingQuestion = null;
		pendingAnswer = '';
		pendingError = null;
		pendingToolCalls = [];
		sideBusy = false;
		overlayStatus = '就绪';
		overlayDraft = '';
		const branch = ctx.sessionManager.getBranch();
		let lastResetIndex = -1;
		for (let i = 0; i < branch.length; i++) {
			const entry = branch[i];
			if (entry.type === 'custom' && entry.customType === BTW_RESET_TYPE) {
				lastResetIndex = i;
			}
		}

		for (const entry of branch.slice(lastResetIndex + 1)) {
			if (entry.type !== 'custom' || entry.customType !== BTW_ENTRY_TYPE) {
				continue;
			}
			const details = entry.data as BtwDetails | undefined;
			if (!details?.question || !details.answer) {
				continue;
			}
			thread.push(details);
		}

		syncOverlay();
	}

	async function createSideSession(
		ctx: ExtensionCommandContext,
	): Promise<SideSessionRuntime | null> {
		if (!ctx.model) {
			return null;
		}

		// 身份**只读一次**：身份块与下面的 targetKey 必须来自同一份快照，否则
		// createAgentSession 期间身份变了（最现实的是主会话首次落盘），stored key 就会比
		// 身份块新一格 → 此后判定「没变」、身份块永久对着旧值陈述（ADR-0159 D2）。
		const target = readTargetInfo(ctx);
		const modelKey = getModelKey(ctx);
		const { sessionManager, stats } = createSeededSideSessionManager(ctx, target, thread);
		const { session } = await createAgentSession({
			// cwd 跟**会话头**而不是进程 cwd：主 agent 的 bash/read 用的是
			// sessionManager.getCwd()，resume 到别的目录或 worktree fork 后两者会分叉。
			sessionManager,
			cwd: target.cwd,
			model: ctx.model,
			thinkingLevel: pi.getThinkingLevel() as SessionThinkingLevel,
			tools: [...BTW_TOOLS],
			resourceLoader: createBtwResourceLoader(ctx, [
				BTW_SYSTEM_PROMPT,
				buildTargetPrompt(target),
			]),
		});
		installLeadingSystemMessageProjection(session);
		log.info(
			'创建 btw 会话：model=%s sessionId=%s cwd=%s seeded=%d (main=%d strippedSystem=%d threadTurns=%d compaction=%s) tools=%s',
			modelKey,
			target.sessionId,
			target.cwd,
			stats.seededMessages,
			stats.mainMessages,
			stats.strippedSystemMessages,
			stats.threadTurns,
			String(stats.hasCompactionSummary),
			(typeof session.getActiveToolNames === 'function'
				? session.getActiveToolNames()
				: [...BTW_TOOLS]
			).join(','),
		);

		const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
			if (!sideBusy || !pendingQuestion) {
				return;
			}

			switch (event.type) {
				case 'message_start':
				case 'message_update':
				case 'message_end': {
					const streamed = extractEventAssistantText(event.message);
					if (streamed) {
						pendingAnswer = streamed;
						pendingError = null;
					}
					setOverlayStatus(
						event.type === 'message_end' ? '正在完成回复...' : '正在生成回复...',
						true,
					);
					return;
				}
				case 'tool_execution_start': {
					const toolName = (event as { toolName?: string }).toolName ?? 'unknown';
					try {
						pendingToolCalls.push({
							toolCallId: (event as { toolCallId?: string }).toolCallId ?? '',
							toolName,
							args: formatToolArgs(toolName, (event as { args?: unknown }).args),
							status: 'running',
						});
					} catch {
						// Ignore tool tracking failures
					}
					setOverlayStatus(`运行工具：${toolName}...`, true);
					return;
				}
				case 'tool_execution_end': {
					const endToolName = (event as { toolName?: string }).toolName ?? 'unknown';
					const tc = pendingToolCalls.find(
						(t) => t.toolName === endToolName && t.status === 'running',
					);
					if (tc) {
						tc.status = (event as { isError?: boolean }).isError ? 'error' : 'done';
					}
					setOverlayStatus('正在生成回复...', true);
					return;
				}
				case 'turn_end': {
					setOverlayStatus('正在完成回复...', true);
					return;
				}
				default:
					return;
			}
		});

		return {
			session,
			targetKey: buildTargetKey(target, modelKey),
			unsubscribe,
		};
	}

	async function ensureSideSession(
		ctx: ExtensionCommandContext,
	): Promise<SideSessionRuntime | null> {
		if (!ctx.model) {
			return null;
		}

		const expectedTargetKey = getTargetKey(ctx);
		if (activeSideSession && activeSideSession.targetKey === expectedTargetKey) {
			return activeSideSession;
		}

		// 事实在重建**成功之后**才写：先写的话，createAgentSession 抛错（凭证失效等）
		// 会在 journal 里留下一条「已重建」而实际只完成了销毁——事实层不可重算，
		// 错记的那条会永久留在会话 JSONL 里（ADR-0107）。
		const previousTargetKey = activeSideSession?.targetKey;
		await disposeSideSession();
		activeSideSession = await createSideSession(ctx);
		if (activeSideSession && previousTargetKey !== undefined) {
			// btw 会话是 in-memory 的，重建会丢掉 seed 之外的内部状态。留一条事实，
			// 否则「上下文莫名变浅」在 journal 里查不到原因。
			const changed = changedTargetFields(previousTargetKey, activeSideSession.targetKey);
			log.info('重建 btw 会话：changed=%s', changed.join(','));
			appendFact(pi, buildRebuildFact(ctx, previousTargetKey, activeSideSession.targetKey));
		}
		return activeSideSession;
	}

	async function ensureOverlay(ctx: ExtensionCommandContext | ExtensionContext): Promise<void> {
		if (!ctx.hasUI) {
			return;
		}

		if (overlayRuntime?.handle) {
			overlayRuntime.handle.setHidden(false);
			overlayRuntime.handle.focus();
			overlayRuntime.refresh?.();
			return;
		}

		const runtime: OverlayRuntime = {};
		const closeRuntime = () => {
			if (runtime.closed) {
				return;
			}
			runtime.closed = true;
			runtime.handle?.hide();
			if (overlayRuntime === runtime) {
				overlayRuntime = null;
			}
			runtime.finish?.();
		};
		runtime.close = closeRuntime;
		overlayRuntime = runtime;

		void ctx.ui
			.custom<void>(
				async (tui, theme, keybindings, done) => {
					runtime.finish = () => done();

					const overlay = new BtwOverlay(
						tui,
						theme,
						keybindings,
						(width, t) => getTranscriptLines(width, t),
						() => overlayStatus,
						(value) => {
							void submitFromOverlay(ctx, value);
						},
						() => {
							void closeOverlayFlow(ctx);
						},
					);

					overlay.focused = true;
					overlay.setDraft(overlayDraft);
					runtime.setDraft = (value) => overlay.setDraft(value);
					runtime.refresh = () => {
						overlay.focused = runtime.handle?.isFocused() ?? false;
						tui.requestRender();
					};
					runtime.close = () => {
						overlayDraft = overlay.getDraft();
						closeRuntime();
					};

					if (runtime.closed) {
						done();
					}

					return withPluginHelp(overlay, {
						commands: [BTW_COMMAND],
						title: 'btw',
						input: true,
						inputHelpAvailable: !Object.values(keybindings.getResolvedBindings())
							.flat()
							.includes('f1'),
						rows: () => tui.terminal.rows,
						refresh: () => tui.requestRender(),
						accent: (s) => theme.fg('accent', s),
						hintStyle: (s) => theme.fg('dim', s),
						ui: ctx.ui,
						close: () => runtime.close?.(),
					});
				},
				{
					overlay: true,
					overlayOptions: BTW_OVERLAY_OPTIONS,
					onHandle: (handle) => {
						runtime.handle = handle;
						handle.focus();
						if (runtime.closed) {
							closeRuntime();
						}
					},
				},
			)
			.catch((error) => {
				if (overlayRuntime === runtime) {
					overlayRuntime = null;
				}
				notify(ctx, error instanceof Error ? error.message : String(error), 'error');
			});
	}

	async function summarizeThread(ctx: ExtensionContext, items: BtwDetails[]): Promise<string> {
		const model = ctx.model;
		if (!model) {
			throw new Error('未选择活跃模型。');
		}

		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (auth.ok === false) {
			throw new Error(auth.error);
		}

		const { session } = await createAgentSession({
			// 摘要会话也跟会话头的 cwd（与 createSideSession 同一条规则）：它虽无工具，
			// 但 pi 会把 cwd 渲染进 `<cwd>` 段，进程 cwd 与会话 cwd 分叉时会给出错误的坐标。
			sessionManager: SessionManager.inMemory(ctx.sessionManager.getCwd()),
			model,
			thinkingLevel: 'off',
			tools: [],
			resourceLoader: createBtwResourceLoader(ctx, [BTW_SUMMARY_PROMPT]),
		});

		try {
			await session.prompt(formatThread(items), { source: 'extension' });
			const response = getLastAssistantMessage(session);
			if (!response) {
				throw new Error('摘要请求结束但没有响应。');
			}
			if (response.stopReason === 'aborted') {
				throw new Error('摘要请求已中止。');
			}
			if (response.stopReason === 'error') {
				throw new Error(response.errorMessage || '摘要请求失败。');
			}

			return extractText(response.content) || '(No summary generated)';
		} finally {
			try {
				await session.abort();
			} catch {
				// Ignore abort errors during temporary session teardown.
			}
			session.dispose();
		}
	}

	async function injectSummaryIntoMain(
		ctx: ExtensionContext | ExtensionCommandContext,
	): Promise<void> {
		if (thread.length === 0) {
			notify(ctx, '没有可摘要的 BTW 线程。', 'warning');
			return;
		}

		setOverlayStatus('Summarizing BTW thread for injection...');
		try {
			const summary = await summarizeThread(ctx, thread);
			const message = `Summary of my BTW conversation:\n\n${summary}`;
			appendFact(
				pi,
				makeFact({
					kind: 'inject',
					writer: 'btw',
					channel: 'command',
					mode: ctx.mode,
					detail: { route: 'btw-summary' },
				}),
			);
			if (ctx.isIdle()) {
				pi.sendUserMessage(message);
			} else {
				pi.sendUserMessage(message, { deliverAs: 'followUp' });
			}

			await resetThread(ctx);
			notify(ctx, '已将 BTW 摘要注入主对话。', 'info');
		} catch (error) {
			notify(ctx, error instanceof Error ? error.message : String(error), 'error');
		}
	}

	async function closeOverlayFlow(
		ctx: ExtensionContext | ExtensionCommandContext,
	): Promise<void> {
		dismissOverlay();
		if (!ctx.hasUI) {
			return;
		}

		if (thread.length === 0) {
			return;
		}

		const choice = await selectPanel(ctx, 'btw · 关闭', ['保留 btw 线程', '将摘要注入主对话']);
		if (choice === '将摘要注入主对话') {
			await injectSummaryIntoMain(ctx);
		}
	}

	async function runBtwPrompt(ctx: ExtensionCommandContext, question: string): Promise<void> {
		const model = ctx.model;
		if (!model) {
			setOverlayStatus('未选择活跃模型。');
			notify(ctx, '未选择活跃模型。', 'error');
			return;
		}

		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (auth.ok === false) {
			const message = auth.error;
			setOverlayStatus(message);
			notify(ctx, message, 'error');
			return;
		}

		if (sideBusy) {
			notify(ctx, 'BTW 仍在处理上一条消息。', 'warning');
			return;
		}

		const side = await ensureSideSession(ctx);
		if (!side) {
			notify(ctx, '无法创建 BTW 会话。', 'error');
			return;
		}

		sideBusy = true;
		pendingQuestion = question;
		pendingAnswer = '';
		pendingError = null;
		pendingToolCalls = [];
		setOverlayStatus('正在生成回复...');
		syncOverlay();

		try {
			log.debug(
				'发起 btw 请求：model=%s/%s questionLen=%d',
				model.provider,
				model.id,
				question.length,
			);
			await side.session.prompt(question, { source: 'extension' });
			const response = getLastAssistantMessage(side.session);
			if (!response) {
				throw new Error('BTW 请求结束但没有响应。');
			}
			if (response.stopReason === 'aborted') {
				throw new Error('BTW 请求已中止。');
			}
			if (response.stopReason === 'error') {
				throw new Error(response.errorMessage || 'BTW 请求失败。');
			}

			const answer = extractText(response.content) || '(No text response)';
			log.info(
				'btw 请求完成：model=%s/%s stopReason=%s toolCalls=%d inputTokens=%d cacheRead=%d outputTokens=%d',
				model.provider,
				model.id,
				response.stopReason,
				pendingToolCalls.length,
				response.usage?.input ?? 0,
				response.usage?.cacheRead ?? 0,
				response.usage?.output ?? 0,
			);
			pendingAnswer = answer;
			const details: BtwDetails = {
				question,
				answer,
				timestamp: Date.now(),
				provider: model.provider,
				model: model.id,
				thinkingLevel: pi.getThinkingLevel() as SessionThinkingLevel,
				usage: response.usage,
			};
			thread.push(details);
			pi.appendEntry(BTW_ENTRY_TYPE, details);

			pendingQuestion = null;
			pendingAnswer = '';
			pendingToolCalls = [];
			setOverlayStatus('准备接收下一条问题。');
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			log.error('btw 请求失败：model=%s/%s error=%s', model.provider, model.id, message);
			pendingError = message;
			setOverlayStatus('BTW request failed.');
			notify(ctx, message, 'error');
		} finally {
			sideBusy = false;
			syncOverlay();
		}
	}

	async function submitFromOverlay(
		ctx: ExtensionContext | ExtensionCommandContext,
		rawValue: string,
	): Promise<void> {
		const question = rawValue.trim();
		if (!question) {
			setOverlayStatus('请先输入问题。');
			return;
		}

		setOverlayDraft('');
		if (!('waitForIdle' in ctx)) {
			setOverlayStatus('BTW submit requires command context. Re-open with /btw.');
			return;
		}

		await runBtwPrompt(ctx, question);
	}

	pi.registerCommand('btw', {
		description: BTW_COMMAND.description,
		handler: async (args, ctx) => {
			const question = args.trim();

			if (!question) {
				if (thread.length > 0 && ctx.hasUI) {
					const choice = await selectPanel(ctx, 'btw · 对话', [
						'继续之前的对话',
						'重新开始',
					]);
					if (choice === '继续之前的对话') {
						// Dispose session so it's recreated with fresh main context on next submit
						await disposeSideSession();
						setOverlayStatus('Continuing BTW thread.');
						await ensureOverlay(ctx);
					} else if (choice === '重新开始') {
						await resetThread(ctx, true);
						setOverlayStatus('就绪');
						await ensureOverlay(ctx);
					}
					// null = user cancelled (Esc), do nothing
				} else {
					await resetThread(ctx, true);
					setOverlayStatus('就绪');
					await ensureOverlay(ctx);
				}
				return;
			}

			await ensureOverlay(ctx);
			await runBtwPrompt(ctx, question);
		},
	});

	pi.on('session_start', async (_event, ctx) => {
		await restoreThread(ctx);
	});

	pi.on('session_tree', async (_event, ctx) => {
		await restoreThread(ctx);
	});

	pi.on('session_shutdown', async () => {
		await disposeSideSession();
		dismissOverlay();
	});
}
