/**
 * 会话控制扩展
 *
 * 通过 Unix domain socket 实现 pi 会话间的通信。启用 `--session-control` 标志后，
 * 每个 pi 会话会在 `~/.pi/session-control/<session-id>.sock` 创建一个控制 socket，
 * 接受 JSON-RPC 命令。
 *
 * 功能：
 * - 向其他运行中的 pi 会话发送消息（steer 或 follow_up 模式）
 *   可通过 tool（`send_to_session`）或启动 CLI 标志（`--control-session`, `--send-session-message`）
 * - 获取某个会话的最后一条 assistant 消息
 * - 获取 AI 生成的会话活动摘要
 * - 清空/重置会话到初始状态
 * - 订阅 turn_end 事件以实现异步协作
 *
 * 加载后，扩展会注册一个 `send_to_session` tool，让 AI 可以编程式地与其他 pi 会话通信。
 *
 * 用法：
 *   pi --session-control
 *
 * 一次性启动发送：
 *   pi -p --session-control --control-session <session-name|session-id> --send-session-message <text>
 *     [--send-session-mode steer|follow_up] [--send-session-wait turn_end|message_processed]
 *     [--send-session-include-sender-info]
 *   （启动发送默认是单向的；使用 --send-session-wait turn_end 可在 stdout 上捕获响应）
 *
 * 环境变量：
 *   启用时设置 PI_SESSION_ID，子进程可通过它发现当前会话。
 *
 * RPC 协议：
 *   命令是以换行符分隔的 JSON 对象，包含 `type` 字段：
 *   - { type: "send", message: "...", mode?: "steer"|"follow_up" }
 *   - { type: "get_message" }
 *   - { type: "get_summary" }
 *   - { type: "clear", summarize?: boolean }
 *   - { type: "abort" }
 *   - { type: "subscribe", event: "turn_end" }
 *   - { type: "ping" }（连通性探活）
 *
 *   响应为 { type: "response", command, success, data?, error? }
 *   事件为 { type: "event", event, data?, subscriptionId? }
 */

import type {
	ExtensionAPI,
	ExtensionContext,
	TurnEndEvent,
	MessageRenderer,
	ModelRegistry,
} from '@earendil-works/pi-coding-agent';
import { getMarkdownTheme } from '@earendil-works/pi-coding-agent';
import {
	complete,
	type Model,
	type Api,
	type UserMessage,
	type TextContent,
} from '@earendil-works/pi-ai/compat';
import { Box, Container, Markdown, Spacer, Text } from '@earendil-works/pi-tui';
import { Type } from 'typebox';
import { promises as fs } from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { factDetails, makeFact } from '@zenone/pi-journal';
import { createLogger } from '@zenone/pi-logger';
import {
	CONTROL_ENABLE_REQUEST_CHANNEL,
	type ControlEnableRequest,
	type ControlOverride,
	CONTROL_SOCKET_CHANNEL,
	type ControlSocketEvent,
	parseControlToggle,
	resolveControlEnabled,
	socketOrigin,
} from './switch.js';
import { parseSenderInfo, senderLabel, stripSenderInfo } from './sender-info.js';
import { clampHistoryLimit, compactHistory } from './history.js';

const log = createLogger('control');

const CONTROL_FLAG = 'session-control';
const CONTROL_TARGET_FLAG = 'control-session';
const CONTROL_SEND_MESSAGE_FLAG = 'send-session-message';
const CONTROL_SEND_MODE_FLAG = 'send-session-mode';
const CONTROL_SEND_WAIT_FLAG = 'send-session-wait';
const CONTROL_SEND_INCLUDE_SENDER_FLAG = 'send-session-include-sender-info';
const CONTROL_DIR = path.join(os.homedir(), '.pi', 'session-control');
const SOCKET_SUFFIX = '.sock';
/**
 * socket 归属文件后缀（内容 = pid）。
 *
 * 为什么要它：socket 文件名里只有 sessionId，没有 pid。会话替换后若旧实例没把 socket 关掉，
 * 目录里就留下一个"能连上但 ctx 已 stale"的幽灵，而别的成员探活会把它算成在岗。
 * 有了 pid 才能在下一次 `session_start` 里确定性地判断"这个 socket 是我自己的、且不是当前会话的"。
 */
const OWNER_SUFFIX = '.owner';
/** 无人认领的死 socket 保留时长（ms）：跨重装/崩溃残留的清理阈值 */
const STALE_SOCKET_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_MESSAGE_TYPE = 'session-message';

// ============================================================================
// RPC Types
// ============================================================================

interface RpcResponse {
	type: 'response';
	command: string;
	success: boolean;
	error?: string;
	data?: unknown;
	id?: string;
}

interface RpcEvent {
	type: 'event';
	event: string;
	data?: unknown;
	subscriptionId?: string;
}

// Unified command structure
interface RpcSendCommand {
	type: 'send';
	message: string;
	mode?: 'steer' | 'follow_up';
	id?: string;
}

interface RpcGetMessageCommand {
	type: 'get_message';
	id?: string;
}

interface RpcGetSummaryCommand {
	type: 'get_summary';
	id?: string;
}

interface RpcGetHistoryCommand {
	type: 'get_history';
	/** 要几条（会被夹到 1..50；省略时用默认条数） */
	limit?: number;
	id?: string;
}

interface RpcClearCommand {
	type: 'clear';
	summarize?: boolean;
	id?: string;
}

interface RpcAbortCommand {
	type: 'abort';
	id?: string;
}

interface RpcSubscribeCommand {
	type: 'subscribe';
	event: 'turn_end';
	id?: string;
}

interface RpcPingCommand {
	type: 'ping';
	id?: string;
}

type RpcCommand =
	| RpcSendCommand
	| RpcPingCommand
	| RpcGetMessageCommand
	| RpcGetSummaryCommand
	| RpcGetHistoryCommand
	| RpcClearCommand
	| RpcAbortCommand
	| RpcSubscribeCommand;

// ============================================================================
// Subscription Management
// ============================================================================

interface TurnEndSubscription {
	socket: net.Socket;
	subscriptionId: string;
}

interface SocketState {
	server: net.Server | null;
	socketPath: string | null;
	context: ExtensionContext | null;
	alias: string | null;
	aliasTimer: ReturnType<typeof setInterval> | null;
	turnEndSubscriptions: TurnEndSubscription[];
}

// ============================================================================
// Summarization
// ============================================================================

const CODEX_MODEL_ID = 'gpt-5.1-codex-mini';
const HAIKU_MODEL_ID = 'claude-haiku-4-5';

const SUMMARIZATION_SYSTEM_PROMPT = `You are a conversation summarizer. Create concise, accurate summaries that preserve key information, decisions, and outcomes.`;

const TURN_SUMMARY_PROMPT = `Summarize what happened in this conversation since the last user prompt. Focus on:
- What was accomplished
- Any decisions made
- Files that were read, modified, or created
- Any errors or issues encountered
- Current state/next steps

Be concise but comprehensive. Preserve exact file paths, function names, and error messages.`;

async function selectSummarizationModel(
	currentModel: Model<Api> | undefined,
	modelRegistry: ModelRegistry,
): Promise<Model<Api> | undefined> {
	const codexModel = modelRegistry.find('openai-codex', CODEX_MODEL_ID);
	if (codexModel) {
		const auth = await modelRegistry.getApiKeyAndHeaders(codexModel);
		if (auth.ok) return codexModel;
	}

	const haikuModel = modelRegistry.find('anthropic', HAIKU_MODEL_ID);
	if (haikuModel) {
		const auth = await modelRegistry.getApiKeyAndHeaders(haikuModel);
		if (auth.ok) return haikuModel;
	}

	return currentModel;
}

// ============================================================================
// Utilities
// ============================================================================

const STATUS_KEY = 'session-control';

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
	return typeof error === 'object' && error !== null && 'code' in error;
}

function getSocketPath(sessionId: string): string {
	return path.join(CONTROL_DIR, `${sessionId}${SOCKET_SUFFIX}`);
}

function isSafeSessionId(sessionId: string): boolean {
	return (
		!sessionId.includes('/') &&
		!sessionId.includes('\\') &&
		!sessionId.includes('..') &&
		sessionId.length > 0
	);
}

function isSafeAlias(alias: string): boolean {
	return (
		!alias.includes('/') && !alias.includes('\\') && !alias.includes('..') && alias.length > 0
	);
}

function getAliasPath(alias: string): string {
	return path.join(CONTROL_DIR, `${alias}.alias`);
}

function getSessionAlias(ctx: ExtensionContext): string | null {
	const sessionName = ctx.sessionManager.getSessionName();
	const alias = sessionName ? sessionName.trim() : '';
	if (!alias || !isSafeAlias(alias)) return null;
	return alias;
}

async function ensureControlDir(): Promise<void> {
	await fs.mkdir(CONTROL_DIR, { recursive: true });
}

/**
 * 扫掉"本进程自己名下但不是当前会话"的 socket，以及无人认领且超过阈值的死 socket。
 *
 * 三条硬约束：
 *  ① **绝不动当前 socket**（`keep`）；
 *  ② 活着的 socket 默认不碰（它不是本进程的，可能正被别的会话/进程使用；判活失败的瞬时
 *     状态叫"不知道"，不叫"可删"）；
 *  ③ 唯一例外是 **owner 文件写着本 pid** 的 socket：control 的寻址单位是会话，同一进程
 *     同一时刻只服务一个会话，故"本 pid 名下但活着的旧会话 socket"必然是本进程遗留的幽灵
 *     （ADR-0156 背景 3 描述的正是这种"能连上但 ctx 已 stale"的形态）——它必须被删，
 *     否则 `/new` 后旧 socket 会一直被别的成员算成在岗。
 *
 * 导出是为了单测能直接喂一个临时目录（生产调用见 `sweepSockets`）。
 */
export async function sweepStaleSockets(input: {
	dir: string;
	/** 当前会话的 socket（绝不删除）；null = 本实例还没有 socket */
	keep: string | null;
	/** 本进程 pid（owner 文件的内容） */
	pid: number;
	/** 现在时刻（测试注入） */
	now?: number;
}): Promise<string[]> {
	const now = input.now ?? Date.now();
	const removed: string[] = [];
	let names: string[];
	try {
		names = await fs.readdir(input.dir);
	} catch {
		return removed;
	}
	for (const name of names) {
		if (!name.endsWith(SOCKET_SUFFIX)) continue;
		const socketPath = path.join(input.dir, name);
		if (input.keep && path.resolve(socketPath) === path.resolve(input.keep)) continue;
		let ownedByMe = false;
		try {
			ownedByMe =
				(await fs.readFile(`${socketPath}${OWNER_SUFFIX}`, 'utf8')).trim() ===
				String(input.pid);
		} catch {
			ownedByMe = false;
		}
		// owner 检查**先于**判活：本 pid 名下的幽灵恰恰是"还能连上"的那一种（约束③）
		if (!ownedByMe) {
			if (await isSocketAlive(socketPath).catch(() => true)) continue;
			const st = await fs.stat(socketPath).catch(() => null);
			if (!st || now - st.mtimeMs < STALE_SOCKET_MS) continue;
		}
		try {
			await fs.unlink(`${socketPath}${OWNER_SUFFIX}`);
		} catch {
			// owner 文件可能不存在（旧版本 socket）
		}
		try {
			await fs.unlink(socketPath);
		} catch {
			continue;
		}
		removed.push(socketPath);
	}
	return removed;
}

/** 生产入口：扫本机的 `~/.pi/session-control/`（契约见 `sweepStaleSockets`） */
async function sweepSockets(keep: string | null): Promise<string[]> {
	return sweepStaleSockets({ dir: CONTROL_DIR, keep, pid: process.pid });
}

/** 写下 socket 的归属 pid（供下一次会话的 sweepSockets 判断"这是我自己的"） */
async function writeSocketOwner(socketPath: string): Promise<void> {
	try {
		await fs.writeFile(`${socketPath}${OWNER_SUFFIX}`, String(process.pid), 'utf8');
	} catch {
		// owner 文件只是清理用的辅助信息，写不进去不影响 socket 本身
	}
}

async function removeSocket(socketPath: string | null): Promise<void> {
	if (!socketPath) return;
	try {
		await fs.unlink(`${socketPath}${OWNER_SUFFIX}`);
	} catch {
		// owner 文件可能不存在（旧版本的 socket）
	}
	try {
		await fs.unlink(socketPath);
	} catch (error) {
		if (isErrnoException(error) && error.code !== 'ENOENT') {
			throw error;
		}
	}
}

// TODO: add GC for stale sockets/aliases older than 7 days.
async function removeAliasesForSocket(socketPath: string | null): Promise<void> {
	if (!socketPath) return;
	try {
		const entries = await fs.readdir(CONTROL_DIR, { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isSymbolicLink()) continue;
			const aliasPath = path.join(CONTROL_DIR, entry.name);
			let target: string;
			try {
				target = await fs.readlink(aliasPath);
			} catch {
				continue;
			}
			const resolvedTarget = path.resolve(CONTROL_DIR, target);
			if (resolvedTarget === socketPath) {
				await fs.unlink(aliasPath);
			}
		}
	} catch (error) {
		if (isErrnoException(error) && error.code === 'ENOENT') return;
		throw error;
	}
}

async function createAliasSymlink(sessionId: string, alias: string): Promise<void> {
	if (!alias || !isSafeAlias(alias)) return;
	const aliasPath = getAliasPath(alias);
	const target = `${sessionId}${SOCKET_SUFFIX}`;
	try {
		await fs.unlink(aliasPath);
	} catch (error) {
		if (isErrnoException(error) && error.code !== 'ENOENT') {
			throw error;
		}
	}
	try {
		await fs.symlink(target, aliasPath);
	} catch (error) {
		if (isErrnoException(error) && error.code !== 'EEXIST') {
			throw error;
		}
	}
}

async function resolveSessionIdFromAlias(alias: string): Promise<string | null> {
	if (!alias || !isSafeAlias(alias)) return null;
	const aliasPath = getAliasPath(alias);
	try {
		const target = await fs.readlink(aliasPath);
		const resolvedTarget = path.resolve(CONTROL_DIR, target);
		const base = path.basename(resolvedTarget);
		if (!base.endsWith(SOCKET_SUFFIX)) return null;
		const sessionId = base.slice(0, -SOCKET_SUFFIX.length);
		return isSafeSessionId(sessionId) ? sessionId : null;
	} catch (error) {
		if (isErrnoException(error) && error.code === 'ENOENT') return null;
		return null;
	}
}

async function getAliasMap(): Promise<Map<string, string[]>> {
	const aliasMap = new Map<string, string[]>();
	const entries = await fs.readdir(CONTROL_DIR, { withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isSymbolicLink()) continue;
		if (!entry.name.endsWith('.alias')) continue;
		const aliasPath = path.join(CONTROL_DIR, entry.name);
		let target: string;
		try {
			target = await fs.readlink(aliasPath);
		} catch {
			continue;
		}
		const resolvedTarget = path.resolve(CONTROL_DIR, target);
		const aliases = aliasMap.get(resolvedTarget);
		const aliasName = entry.name.slice(0, -'.alias'.length);
		if (aliases) {
			aliases.push(aliasName);
		} else {
			aliasMap.set(resolvedTarget, [aliasName]);
		}
	}
	return aliasMap;
}

async function isSocketAlive(socketPath: string): Promise<boolean> {
	return await new Promise((resolve) => {
		const socket = net.createConnection(socketPath);
		const timeout = setTimeout(() => {
			socket.destroy();
			resolve(false);
		}, 300);

		const cleanup = (alive: boolean) => {
			clearTimeout(timeout);
			socket.removeAllListeners();
			resolve(alive);
		};

		socket.once('connect', () => {
			socket.end();
			cleanup(true);
		});
		socket.once('error', () => {
			cleanup(false);
		});
	});
}

type LiveSessionInfo = {
	sessionId: string;
	name?: string;
	aliases: string[];
	socketPath: string;
};

async function getLiveSessions(): Promise<LiveSessionInfo[]> {
	await ensureControlDir();
	const entries = await fs.readdir(CONTROL_DIR, { withFileTypes: true });
	const aliasMap = await getAliasMap();
	const sessions: LiveSessionInfo[] = [];

	for (const entry of entries) {
		if (!entry.name.endsWith(SOCKET_SUFFIX)) continue;
		const socketPath = path.join(CONTROL_DIR, entry.name);
		const alive = await isSocketAlive(socketPath);
		if (!alive) continue;
		const sessionId = entry.name.slice(0, -SOCKET_SUFFIX.length);
		if (!isSafeSessionId(sessionId)) continue;
		const aliases = aliasMap.get(socketPath) ?? [];
		const name = aliases[0];
		sessions.push({ sessionId, name, aliases, socketPath });
	}

	sessions.sort((a, b) => (a.name ?? a.sessionId).localeCompare(b.name ?? b.sessionId));
	return sessions;
}

async function syncAlias(state: SocketState, ctx: ExtensionContext): Promise<void> {
	if (!state.server || !state.socketPath) return;
	const alias = getSessionAlias(ctx);
	if (alias && alias !== state.alias) {
		await removeAliasesForSocket(state.socketPath);
		await createAliasSymlink(ctx.sessionManager.getSessionId(), alias);
		state.alias = alias;
		return;
	}
	if (!alias && state.alias) {
		await removeAliasesForSocket(state.socketPath);
		state.alias = null;
	}
}

/**
 * 写失败**不是同步抛错**：对端已断开时 Node 会异步 emit `'error'`(EPIPE)。
 * 故除了这里判 destroyed/writable，创建连接时的 `socket.on('error')` 才是兜底（否则冒成 uncaughtException）。
 */
function writeResponse(socket: net.Socket, response: RpcResponse): void {
	if (socket.destroyed || !socket.writable) return;
	socket.write(`${JSON.stringify(response)}\n`, () => {});
}

function writeEvent(socket: net.Socket, event: RpcEvent): void {
	if (socket.destroyed || !socket.writable) return;
	socket.write(`${JSON.stringify(event)}\n`, () => {});
}

function parseCommand(line: string): { command?: RpcCommand; error?: string } {
	try {
		const parsed = JSON.parse(line) as RpcCommand;
		if (!parsed || typeof parsed !== 'object') {
			return { error: 'Invalid command' };
		}
		if (typeof parsed.type !== 'string') {
			return { error: 'Missing command type' };
		}
		return { command: parsed };
	} catch (error) {
		return {
			error: error instanceof Error ? error.message : 'Failed to parse command',
		};
	}
}

// ============================================================================
// Message Extraction
// ============================================================================

interface ExtractedMessage {
	role: 'user' | 'assistant';
	content: string;
	timestamp: number;
}

function getLastAssistantMessage(ctx: ExtensionContext): ExtractedMessage | undefined {
	const branch = ctx.sessionManager.getBranch();

	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === 'message') {
			const msg = entry.message;
			if ('role' in msg && msg.role === 'assistant') {
				const content = Array.isArray(msg.content)
					? msg.content
					: [{ type: 'text', text: msg.content }];
				const textParts = content
					.filter((c): c is { type: 'text'; text: string } => c.type === 'text')
					.map((c) => c.text);
				if (textParts.length > 0) {
					return {
						role: 'assistant',
						content: textParts.join('\n'),
						timestamp: msg.timestamp,
					};
				}
			}
		}
	}
	return undefined;
}

/** 会话分支里的消息序列（供历史压缩；只取 message 条目，跳过其余会话记录） */
function branchMessages(ctx: ExtensionContext): unknown[] {
	const messages: unknown[] = [];
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === 'message') messages.push(entry.message);
	}
	return messages;
}

function getMessagesSinceLastPrompt(ctx: ExtensionContext): ExtractedMessage[] {
	const branch = ctx.sessionManager.getBranch();
	const messages: ExtractedMessage[] = [];

	let lastUserIndex = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === 'message' && 'role' in entry.message && entry.message.role === 'user') {
			lastUserIndex = i;
			break;
		}
	}

	if (lastUserIndex === -1) return [];

	for (let i = lastUserIndex; i < branch.length; i++) {
		const entry = branch[i];
		if (entry.type === 'message') {
			const msg = entry.message;
			if ('role' in msg && (msg.role === 'user' || msg.role === 'assistant')) {
				const content = Array.isArray(msg.content)
					? msg.content
					: [{ type: 'text', text: msg.content }];
				const textParts = content
					.filter((c): c is { type: 'text'; text: string } => c.type === 'text')
					.map((c) => c.text);
				if (textParts.length > 0) {
					messages.push({
						role: msg.role,
						content: textParts.join('\n'),
						timestamp: msg.timestamp,
					});
				}
			}
		}
	}

	return messages;
}

function getFirstEntryId(ctx: ExtensionContext): string | undefined {
	const entries = ctx.sessionManager.getEntries();
	if (entries.length === 0) return undefined;
	const root = entries.find((e) => e.parentId === null);
	return root?.id ?? entries[0]?.id;
}

function extractTextContent(content: string | Array<TextContent | { type: string }>): string {
	if (typeof content === 'string') return content;
	return content
		.filter((c): c is TextContent => c.type === 'text')
		.map((c) => c.text)
		.join('\n');
}

const renderSessionMessage: MessageRenderer = (message, { expanded }, theme) => {
	const rawContent = extractTextContent(message.content);
	const senderInfo = parseSenderInfo(rawContent);
	let text = stripSenderInfo(rawContent);
	if (!text) text = '(no content)';

	if (!expanded) {
		const lines = text.split('\n');
		if (lines.length > 5) {
			text = `${lines.slice(0, 5).join('\n')}\n...`;
		}
	}

	const box = new Box(1, 1, (t) => theme.bg('customMessageBg', t));
	const labelBase = theme.bold(theme.fg('customMessageLabel', `[${message.customType}]`));
	// ADR-0044 D3：成员消息渲染成 `[成员名]:`；只有 session 信息时回落 `from <session>`
	const senderText = senderLabel(senderInfo);
	const label = senderText ? `${labelBase} ${theme.fg('dim', senderText)}` : labelBase;
	box.addChild(new Text(label, 0, 0));
	box.addChild(new Spacer(1));
	box.addChild(
		new Markdown(text, 0, 0, getMarkdownTheme(), {
			color: (value: string) => theme.fg('customMessageText', value),
		}),
	);
	return box;
};

// ============================================================================
// Command Handlers
// ============================================================================

async function handleCommand(
	pi: ExtensionAPI,
	state: SocketState,
	command: RpcCommand,
	socket: net.Socket,
): Promise<void> {
	const id = 'id' in command && typeof command.id === 'string' ? command.id : undefined;
	const respond = (success: boolean, commandName: string, data?: unknown, error?: string) => {
		if (state.context) {
			void syncAlias(state, state.context);
		}
		writeResponse(socket, {
			type: 'response',
			command: commandName,
			success,
			data,
			error,
			id,
		});
	};

	// 连通性探活（org `isSocketAlive` 发这个）：不依赖会话上下文，socket 通即活着
	if (command.type === 'ping') {
		respond(true, 'ping');
		return;
	}

	const ctx = state.context;
	if (!ctx) {
		respond(false, command.type, undefined, 'Session not ready');
		return;
	}

	void syncAlias(state, ctx);

	// Abort
	if (command.type === 'abort') {
		ctx.abort();
		respond(true, 'abort');
		return;
	}

	// Subscribe to turn_end
	if (command.type === 'subscribe') {
		if (command.event === 'turn_end') {
			const subscriptionId =
				id ?? `sub_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
			state.turnEndSubscriptions.push({ socket, subscriptionId });

			const cleanup = () => {
				const idx = state.turnEndSubscriptions.findIndex(
					(s) => s.subscriptionId === subscriptionId,
				);
				if (idx !== -1) state.turnEndSubscriptions.splice(idx, 1);
			};
			socket.once('close', cleanup);
			socket.once('error', cleanup);

			respond(true, 'subscribe', { subscriptionId, event: 'turn_end' });
			return;
		}
		respond(false, 'subscribe', undefined, `Unknown event type: ${command.event}`);
		return;
	}

	// Get last message
	if (command.type === 'get_message') {
		const message = getLastAssistantMessage(ctx);
		if (!message) {
			respond(true, 'get_message', { message: null });
			return;
		}
		respond(true, 'get_message', { message });
		return;
	}

	// Get recent history（只读观测面：ADR-0052 D1/D5；绝不外传完整会话）
	if (command.type === 'get_history') {
		const entries = compactHistory(branchMessages(ctx), {
			maxEntries: clampHistoryLimit(command.limit),
		});
		respond(true, 'get_history', { entries });
		return;
	}

	// Get summary
	if (command.type === 'get_summary') {
		const messages = getMessagesSinceLastPrompt(ctx);
		if (messages.length === 0) {
			respond(false, 'get_summary', undefined, 'No messages to summarize');
			return;
		}

		const model = await selectSummarizationModel(ctx.model, ctx.modelRegistry);
		if (!model) {
			respond(false, 'get_summary', undefined, 'No model available for summarization');
			return;
		}

		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (auth.ok === false) {
			respond(false, 'get_summary', undefined, auth.error);
			return;
		}

		try {
			const conversationText = messages
				.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
				.join('\n\n');

			const userMessage: UserMessage = {
				role: 'user',
				content: [
					{
						type: 'text',
						text: `<conversation>\n${conversationText}\n</conversation>\n\n${TURN_SUMMARY_PROMPT}`,
					},
				],
				timestamp: Date.now(),
			};

			const response = await complete(
				model,
				{ systemPrompt: SUMMARIZATION_SYSTEM_PROMPT, messages: [userMessage] },
				{ apiKey: auth.apiKey, headers: auth.headers },
			);

			if (response.stopReason === 'aborted' || response.stopReason === 'error') {
				respond(false, 'get_summary', undefined, 'Summarization failed');
				return;
			}

			const summary = response.content
				.filter((c): c is { type: 'text'; text: string } => c.type === 'text')
				.map((c) => c.text)
				.join('\n');

			respond(true, 'get_summary', { summary, model: model.id });
		} catch (error) {
			respond(
				false,
				'get_summary',
				undefined,
				error instanceof Error ? error.message : 'Summarization failed',
			);
		}
		return;
	}

	// Clear session
	if (command.type === 'clear') {
		if (!ctx.isIdle()) {
			respond(false, 'clear', undefined, 'Session is busy - wait for turn to complete');
			return;
		}

		const firstEntryId = getFirstEntryId(ctx);
		if (!firstEntryId) {
			respond(false, 'clear', undefined, 'No entries in session');
			return;
		}

		const currentLeafId = ctx.sessionManager.getLeafId();
		if (currentLeafId === firstEntryId) {
			respond(true, 'clear', { cleared: true, alreadyAtRoot: true });
			return;
		}

		if (command.summarize) {
			// Summarization requires navigateTree which we don't have direct access to
			// Return an error for now - the caller should clear without summarize
			// or use a different approach
			respond(
				false,
				'clear',
				undefined,
				'Clear with summarization not supported via RPC - use summarize=false',
			);
			return;
		}

		try {
			// SAFETY: 访问内部 sessionManager 的 rewindTo（非 readonly 方法），
			// 该方法在 pi 运行时恒存在，仅用于将 session tree 回退到指定 entry。
			const sessionManager = ctx.sessionManager as unknown as {
				rewindTo(id: string): void;
			};
			sessionManager.rewindTo(firstEntryId);
			respond(true, 'clear', { cleared: true, targetId: firstEntryId });
		} catch (error) {
			respond(
				false,
				'clear',
				undefined,
				error instanceof Error ? error.message : 'Clear failed',
			);
		}
		return;
	}

	// Send message
	if (command.type === 'send') {
		const message = command.message;
		if (typeof message !== 'string' || message.trim().length === 0) {
			respond(false, 'send', undefined, 'Missing message');
			return;
		}

		const mode = command.mode ?? 'steer';
		const isIdle = ctx.isIdle();
		const customMessage = {
			customType: SESSION_MESSAGE_TYPE,
			content: message,
			display: true,
			// 消息来自另一个会话（人或其他 agent 驱动），源头不可判定 → injected
			details: factDetails(
				makeFact({
					kind: 'inject',
					writer: 'control',
					channel: 'injected',
					detail: { route: 'cross-session', deliverMode: isIdle ? 'direct' : mode },
				}),
			),
		};

		if (isIdle) {
			pi.sendMessage(customMessage, { triggerTurn: true });
		} else {
			pi.sendMessage(customMessage, {
				triggerTurn: true,
				deliverAs: mode === 'follow_up' ? 'followUp' : 'steer',
			});
		}

		respond(true, 'send', { delivered: true, mode: isIdle ? 'direct' : mode });
		return;
	}

	const unsupportedType = (command as { type: string }).type;
	respond(false, unsupportedType, undefined, `Unsupported command: ${unsupportedType}`);
}

// ============================================================================
// Server Management
// ============================================================================

async function createServer(
	pi: ExtensionAPI,
	state: SocketState,
	socketPath: string,
): Promise<net.Server> {
	const server = net.createServer((socket) => {
		// 必须挂：否则对端断开后的写 EPIPE 以异步 'error' 事件变成 uncaughtException，
		// 直接带走整个 pi 进程（org 探活超时会 destroy 客户端 socket）。
		socket.on('error', () => socket.destroy());
		socket.setEncoding('utf8');
		let buffer = '';
		socket.on('data', (chunk) => {
			buffer += chunk;
			let newlineIndex = buffer.indexOf('\n');
			while (newlineIndex !== -1) {
				const line = buffer.slice(0, newlineIndex).trim();
				buffer = buffer.slice(newlineIndex + 1);
				newlineIndex = buffer.indexOf('\n');
				if (!line) continue;

				const parsed = parseCommand(line);
				if (parsed.error) {
					if (state.context) {
						void syncAlias(state, state.context);
					}
					writeResponse(socket, {
						type: 'response',
						command: 'parse',
						success: false,
						error: `Failed to parse command: ${parsed.error}`,
					});
					continue;
				}

				handleCommand(pi, state, parsed.command!, socket);
			}
		});
	});

	// Wait for server to start listening, with error handling
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(socketPath, () => {
			server.removeListener('error', reject);
			resolve();
		});
	});

	return server;
}

interface RpcClientOptions {
	timeout?: number;
	waitForEvent?: 'turn_end';
}

async function sendRpcCommand(
	socketPath: string,
	command: RpcCommand,
	options: RpcClientOptions = {},
): Promise<{
	response: RpcResponse;
	event?: { message?: ExtractedMessage; turnIndex?: number };
}> {
	const { timeout = 5000, waitForEvent } = options;

	return new Promise((resolve, reject) => {
		const socket = net.createConnection(socketPath);
		socket.setEncoding('utf8');

		const timeoutHandle = setTimeout(() => {
			socket.destroy(new Error('timeout'));
		}, timeout);

		let buffer = '';
		let response: RpcResponse | null = null;

		const cleanup = () => {
			clearTimeout(timeoutHandle);
			socket.removeAllListeners();
		};

		socket.on('connect', () => {
			socket.write(`${JSON.stringify(command)}\n`);

			// If waiting for turn_end, also subscribe
			if (waitForEvent === 'turn_end') {
				const subscribeCmd: RpcSubscribeCommand = {
					type: 'subscribe',
					event: 'turn_end',
				};
				socket.write(`${JSON.stringify(subscribeCmd)}\n`);
			}
		});

		socket.on('data', (chunk) => {
			buffer += chunk;
			let newlineIndex = buffer.indexOf('\n');
			while (newlineIndex !== -1) {
				const line = buffer.slice(0, newlineIndex).trim();
				buffer = buffer.slice(newlineIndex + 1);
				newlineIndex = buffer.indexOf('\n');
				if (!line) continue;

				try {
					const msg = JSON.parse(line);

					// Handle response
					if (msg.type === 'response') {
						if (msg.command === command.type) {
							response = msg;
							// If not waiting for event, we're done
							if (!waitForEvent) {
								cleanup();
								socket.end();
								resolve({ response: response! });
								return;
							}
						}
						// Ignore subscribe response
						continue;
					}

					// Handle turn_end event
					if (
						msg.type === 'event' &&
						msg.event === 'turn_end' &&
						waitForEvent === 'turn_end'
					) {
						cleanup();
						socket.end();
						if (!response) {
							reject(new Error('Received event before response'));
							return;
						}
						resolve({ response, event: msg.data || {} });
						return;
					}
				} catch {
					// Ignore parse errors, keep waiting
				}
			}
		});

		socket.on('error', (error) => {
			cleanup();
			reject(error);
		});
	});
}

async function startControlServer(
	pi: ExtensionAPI,
	state: SocketState,
	ctx: ExtensionContext,
): Promise<void> {
	await ensureControlDir();
	const sessionId = ctx.sessionManager.getSessionId();
	const socketPath = getSocketPath(sessionId);

	if (state.socketPath === socketPath && state.server) {
		state.context = ctx;
		await syncAlias(state, ctx);
		return;
	}

	await stopControlServer(state);
	await removeSocket(socketPath);

	state.context = ctx;
	state.socketPath = socketPath;
	state.server = await createServer(pi, state, socketPath);
	await writeSocketOwner(socketPath);
	state.alias = null;
	await syncAlias(state, ctx);
}

async function stopControlServer(state: SocketState): Promise<void> {
	if (!state.server) {
		await removeAliasesForSocket(state.socketPath);
		await removeSocket(state.socketPath);
		state.socketPath = null;
		state.alias = null;
		return;
	}

	const socketPath = state.socketPath;
	state.socketPath = null;
	state.turnEndSubscriptions = [];
	await new Promise<void>((resolve) => state.server?.close(() => resolve()));
	state.server = null;
	await removeAliasesForSocket(socketPath);
	await removeSocket(socketPath);
	state.alias = null;
}

function updateStatus(ctx: ExtensionContext | null, enabled: boolean): void {
	if (!ctx?.hasUI) return;
	if (!enabled) {
		ctx.ui.setStatus(STATUS_KEY, undefined);
		return;
	}
	const sessionId = ctx.sessionManager.getSessionId();
	ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg('dim', `| 会话 ${sessionId}`));
}

function updateSessionEnv(ctx: ExtensionContext | null, enabled: boolean): void {
	if (!enabled) {
		delete process.env.PI_SESSION_ID;
		return;
	}
	if (!ctx) return;
	process.env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
}

// Extension factories run before extension flag values are hydrated into runtime.flagValues,
// so we inspect argv directly when deciding whether to register tools at load time.
function wasBooleanFlagPassed(flagName: string): boolean {
	const flag = `--${flagName}`;
	return process.argv.slice(2).includes(flag);
}

function shouldRegisterControlTools(pi: ExtensionAPI): boolean {
	return pi.getFlag(CONTROL_FLAG) === true || wasBooleanFlagPassed(CONTROL_FLAG);
}

// ============================================================================
// Extension Export
// ============================================================================

export default function (pi: ExtensionAPI) {
	pi.registerFlag(CONTROL_FLAG, {
		description: '启用 per-session 控制 socket，路径为 ~/.pi/session-control/<session-id>.sock',
		type: 'boolean',
	});
	pi.registerFlag(CONTROL_TARGET_FLAG, {
		description: '目标会话名称或会话 ID，用于启动时发送控制消息',
		type: 'string',
	});
	pi.registerFlag(CONTROL_SEND_MESSAGE_FLAG, {
		description: '启动时发送给 --control-session 的消息内容',
		type: 'string',
	});
	pi.registerFlag(CONTROL_SEND_MODE_FLAG, {
		description: '启动发送模式：steer（立刻处理）或 follow_up（当前任务完成后）',
		type: 'string',
		default: 'steer',
	});
	pi.registerFlag(CONTROL_SEND_WAIT_FLAG, {
		description: '启动发送等待模式：turn_end（等待 AI 回复）或 message_processed（仅确认送达）',
		type: 'string',
	});
	pi.registerFlag(CONTROL_SEND_INCLUDE_SENDER_FLAG, {
		description: '在启动发送消息中包含 <sender_info>（高级选项，默认关闭）',
		type: 'boolean',
	});

	let cliSendHandled = false;

	const state: SocketState = {
		server: null,
		socketPath: null,
		context: null,
		alias: null,
		aliasTimer: null,
		turnEndSubscriptions: [],
	};

	pi.registerMessageRenderer(SESSION_MESSAGE_TYPE, renderSessionMessage);

	if (shouldRegisterControlTools(pi)) {
		registerSessionTool(pi, state);
		registerListSessionsTool(pi);
	}
	// 运行时开关（ADR-0043 D1）：pi 没有 setFlag，只有 getFlag，故用进程内 override
	// 让已开着的 pi 能热切换 socket；优先级高于启动 flag。
	let runtimeOverride: ControlOverride = null;
	/**
	 * 最近一次 socket 启用的**请求来源**（ADR-0156 D4）。
	 *
	 * 只用于把 `origin` 报成 `'persisted'`，不改变是否建 socket 的判定
	 * ——那是 `resolveControlEnabled`（flag / 人工 override）的职责。
	 */
	let persistedRequestId: string | null = null;
	/**
	 * 会话就绪前到达的启用请求（ADR-0156 D4）。
	 *
	 * 为什么需要排队：`session_start` 的 handler 跨扩展是**按加载顺序**串行跑的，org 若排在
	 * control 之前（项目级 `.pi/extensions` 先于全局目录加载），它的请求会先到、此时本扩展
	 * 还没有 `ctx`。丢掉它＝让「按持久意愿取回 socket」在那种目录布局下永远静默失效
	 * （AGENTS.md「跨包交接别赌 handler 顺序」）。故缓存最后一次请求，`session_start` 里重放。
	 */
	let pendingEnableRequest: ControlEnableRequest | null = null;
	const isEnabled = (): boolean =>
		resolveControlEnabled({ flagValue: pi.getFlag(CONTROL_FLAG), override: runtimeOverride });

	registerControlSessionsCommand(pi, isEnabled);

	const refreshServer = async (ctx: ExtensionContext) => {
		const enabled = isEnabled();
		// 来源如实上报（ADR-0046 D4/B5）：null = 跟随启动 flag；否则为运行中人工切换。
		// `persistedRequestId` **取走即清空**：它只属于这一次答复。留着会让此后每一次
		// `refreshServer`（含人工 `/control off` → `/control on`）都自称 `persisted`，
		// 而 org 的判据是「persisted ∧ 意愿 on ⇒ 自动上岗」——人工切换就会被误当持久意愿
		// 而自动上岗，直接违反 ADR-0156 D4「runtime 来源一律不触发自动上岗」。
		const requestId = persistedRequestId;
		persistedRequestId = null;
		const origin = socketOrigin(runtimeOverride, requestId !== null);
		if (!enabled) {
			if (state.aliasTimer) {
				clearInterval(state.aliasTimer);
				state.aliasTimer = null;
			}
			await stopControlServer(state);
			updateStatus(ctx, false);
			updateSessionEnv(ctx, false);
			// 通知同进程的扩展（org）能力可收放（ADR-0043 D4 → ADR-0046 D1/D4：只报事实，不驱动）
			pi.events.emit(CONTROL_SOCKET_CHANNEL, {
				enabled: false,
				socketPath: null,
				origin,
				...(requestId ? { requestId } : {}),
			} satisfies ControlSocketEvent);
			return;
		}
		await startControlServer(pi, state, ctx);
		if (!state.aliasTimer) {
			state.aliasTimer = setInterval(() => {
				if (!state.context) return;
				void syncAlias(state, state.context);
			}, 1000);
		}
		updateStatus(ctx, true);
		updateSessionEnv(ctx, true);
		pi.events.emit(CONTROL_SOCKET_CHANNEL, {
			enabled: true,
			socketPath: state.socketPath,
			origin,
			// 成功分支同样回带 requestId：请求-答复要能配对（switch.ts `ControlEnableRequest`）
			...(requestId ? { requestId } : {}),
		} satisfies ControlSocketEvent);
	};

	pi.registerCommand('control', {
		description:
			'会话控制 socket 开关：热切换本进程是否建 socket（/control [on|off]）。注意：它只管 socket（「可上岗」的必要条件），是否作为 org 成员上岗由 /org on 决定（ADR-0046）',
		handler: async (args, ctx) => {
			const parsed = parseControlToggle(args ?? '');
			if (parsed.action === 'error') {
				if (ctx.hasUI) ctx.ui.notify(parsed.message, 'warning');
				return;
			}
			if (parsed.action !== 'status') {
				runtimeOverride = parsed.action;
				await refreshServer(ctx);
				// 措辞只讲 socket 真相，不提"上岗"——是否上岗由 org 自决（ADR-0046 D1）
				log.info(
					parsed.action === 'on'
						? '会话控制已启用（/control on）'
						: '会话控制已停用（/control off）',
				);
			}
			if (ctx.hasUI) {
				const on = isEnabled();
				const where = !on || !state.socketPath ? '' : `：${state.socketPath}`;
				ctx.ui.notify(on ? `会话控制已启用${where}` : '会话控制已停用', 'info');
			}
		},
	});

	/**
	 * 执行一次启用请求（校验目标会话后真的把 socket 建起来）。
	 *
	 * 建好后 `refreshServer` 会以 `origin: 'persisted'` + 原 `requestId` 广播作为答复；
	 * `persistedRequestId` 在那一处取走即清空，不复用到后续的人工切换。
	 */
	async function applyEnableRequest(
		req: ControlEnableRequest,
		ctx: ExtensionContext,
	): Promise<void> {
		// 目标不是本会话 → 不归我管（同一进程只服务自己的会话）
		const mySession = ctx.sessionManager.getSessionId();
		if (req.sessionId && req.sessionId !== mySession) return;
		persistedRequestId = req.requestId;
		runtimeOverride = 'on';
		log.info('收到控制 socket 请求（按持久意愿开）', {
			requester: req.requester,
			requestId: req.requestId,
		});
		await refreshServer(ctx);
	}

	/**
	 * 入站请求（ADR-0156 D4）：别的扩展按**自己的**持久意愿要求为本会话建 socket。
	 *
	 * control **不知道 org 是什么**：它只看到 `{ requestId, requester }`，建好后用现有的
	 * `control:socket` 事件回带 `origin: 'persisted'` 与 requestId。不维护消费者白名单
	 * ——白名单才是耦合。
	 */
	pi.events.on(CONTROL_ENABLE_REQUEST_CHANNEL, (data: unknown) => {
		const req = data as Partial<ControlEnableRequest> | undefined;
		if (!req || typeof req.requestId !== 'string' || typeof req.requester !== 'string') {
			log.warn('控制 socket 请求载荷非法，已忽略');
			return;
		}
		const ctx = state.context;
		if (!ctx) {
			// 会话尚未 start：排队，等本扩展的 session_start 就绪后重放（不丢请求）
			pendingEnableRequest = req as ControlEnableRequest;
			log.info('控制 socket 请求早于会话就绪，已排队待重放', { requester: req.requester });
			return;
		}
		void applyEnableRequest(req as ControlEnableRequest, ctx).catch((e: unknown) => {
			log.error('控制 socket 请求处理失败', {
				requester: req.requester,
				requestId: req.requestId,
				err: e instanceof Error ? e.message : String(e),
			});
		});
	});

	pi.on('session_start', async (_event, ctx) => {
		log.debug('event: session_start');
		// 会话替换后请求来源归零：新会话的 socket 该按当前意愿重新判定
		persistedRequestId = null;
		// **无条件**记下 ctx：`state.context` 原先只在「真的要建 socket」时才赋值，于是
		// disabled 分支（裸 `pi`，正是 ADR-0156 背景 3 的事故现场）里入站请求永远判成
		// 「会话未就绪」而丢弃——D4 的恢复路径在它唯一有意义的场景下 100% 失效。
		state.context = ctx;
		await refreshServer(ctx);
		// 早到的启用请求：此时已能确定目标会话，重放（org 可能排在 control 之前加载）
		const queued = pendingEnableRequest;
		pendingEnableRequest = null;
		if (queued) {
			const mySession = ctx.sessionManager.getSessionId();
			if (!queued.sessionId || queued.sessionId === mySession) {
				await applyEnableRequest(queued, ctx).catch((e: unknown) => {
					log.error('排队中的控制 socket 请求处理失败', {
						requester: queued.requester,
						err: e instanceof Error ? e.message : String(e),
					});
				});
			}
		}
		// 幽灵 socket 清理：会话替换后旧 socket 若没被关掉，别的成员探活会把它当在岗
		const swept = await sweepSockets(state.socketPath).catch(() => [] as string[]);
		if (swept.length > 0) log.info('清理残留控制 socket', { count: swept.length });
		if (!cliSendHandled) {
			cliSendHandled = true;
			await maybeHandleStartupControlSend(pi, ctx);
		}
	});

	pi.on('session_shutdown', async () => {
		log.debug('event: session_shutdown');
		if (state.aliasTimer) {
			clearInterval(state.aliasTimer);
			state.aliasTimer = null;
		}
		updateStatus(state.context, false);
		updateSessionEnv(state.context, false);
		await stopControlServer(state);
		// 旧 ctx 在 shutdown 后已失效：留着会让 shutdown 之后到达的请求拿到一个死 ctx
		state.context = null;
	});

	// Fire turn_end events to subscribers
	pi.on('turn_end', (event: TurnEndEvent, ctx: ExtensionContext) => {
		log.debug('event: turn_end');
		if (state.turnEndSubscriptions.length === 0) return;

		void syncAlias(state, ctx);
		const lastMessage = getLastAssistantMessage(ctx);
		const eventData = { message: lastMessage, turnIndex: event.turnIndex };

		// Fire to all subscribers (one-shot)
		const subscriptions = [...state.turnEndSubscriptions];
		state.turnEndSubscriptions = [];

		for (const sub of subscriptions) {
			writeEvent(sub.socket, {
				type: 'event',
				event: 'turn_end',
				data: eventData,
				subscriptionId: sub.subscriptionId,
			});
		}
	});
}

// ============================================================================
// Tool: send_to_session
// ============================================================================

function registerSessionTool(pi: ExtensionAPI, state: SocketState): void {
	log.debug('registerTool');
	pi.registerTool({
		name: 'send_to_session',
		label: '发送到会话',
		description: `通过控制 socket 与另一个运行中的 pi 会话交互。

操作（Actions）：
- send: 发送消息（默认）。需要 'message' 参数。
- get_message: 获取最近一条 assistant 消息。
- get_summary: 获取自上次用户输入以来的活动摘要（由 LLM 生成）。
- clear: 将会话回滚到初始状态。

目标选择：
- sessionId: 会话的 UUID。
- sessionName: 会话名称（由 /name 命令设置的别名）。

等待行为（仅适用于 action=send）：
- wait_until=turn_end: 等待 AI 回复完成后，返回最后一条 assistant 消息。
- wait_until=message_processed: 消息入队后立即返回，不等待 AI 处理。

CLI 桥接（用于 shell 脚本/后台任务）：
- 当前会话 ID 可通过环境变量 $PI_SESSION_ID 获取（启用 --session-control 后自动设置）。
- 需要当前会话 ID 时直接用 $PI_SESSION_ID，无需调用 list_sessions。
- 目标会话必须已启用 --session-control 运行。
- 一次性启动发送可通过以下扩展标志完成：
  --session-control
  --control-session <session-name|session-id>
  --send-session-message <text>
  --send-session-mode <steer|follow_up>（可选，默认: steer）
  --send-session-wait <turn_end|message_processed>（可选）
  --send-session-include-sender-info（可选，高级，默认关闭）
- 启动发送默认是单向的（不包含 sender_info），避免短生命周期 'pi -p' 发送者会话试图回复。
- 如果脚本需要响应，使用 --send-session-wait turn_end 并在 stdout 读取结果。
- 示例脚本（单向）：
  pi -p --session-control --control-session "$PI_SESSION_ID" --send-session-message "后台任务完成" --send-session-mode follow_up --send-session-wait message_processed
- 示例请求/响应：
  pi -p --session-control --control-session "$PI_SESSION_ID" --send-session-message "现在几点？" --send-session-wait turn_end

注意：如果要求目标会话通过 sender_info 回复，不要使用 wait_until；等待会导致重复响应。

消息会自动附带发送者信息以便回复。如果希望目标会话回复，指示目标会话通过 send_to_session 工具直接回复发送者（不要轮询 get_message）。`,
		parameters: Type.Object({
			sessionId: Type.Optional(Type.String({ description: '目标会话 ID (UUID)' })),
			sessionName: Type.Optional(Type.String({ description: '目标会话名称（别名）' })),
			// 下面三个枚举的 `{ type: 'string' }` 是必需的：pi 1.5.0 起 `StringEnum` 改为返回
			// pi-schema `Schema`，嵌进 TypeBox `Type.Object` 后 `Static<>` 退化为 `{}`（ADR-0075 决策 2 #1）。
			action: Type.Optional(
				Type.Enum(['send', 'get_message', 'get_summary', 'clear'] as const, {
					type: 'string',
					description: '执行的操作（默认: send）',
					default: 'send',
				}),
			),
			message: Type.Optional(
				Type.String({
					description: '要发送的消息（action=send 时必须）',
				}),
			),
			mode: Type.Optional(
				Type.Enum(['steer', 'follow_up'] as const, {
					type: 'string',
					description: '发送模式：steer（立即处理）或 follow_up（当前任务完成后）',
					default: 'steer',
				}),
			),
			wait_until: Type.Optional(
				Type.Enum(['turn_end', 'message_processed'] as const, {
					type: 'string',
					description: '发送操作的等待行为',
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const action = params.action ?? 'send';
			const sessionName = params.sessionName?.trim();
			const sessionId = params.sessionId?.trim();
			let targetSessionId: string | null = null;
			const displayTarget = sessionName || sessionId || '';

			if (sessionName) {
				targetSessionId = await resolveSessionIdFromAlias(sessionName);
				if (!targetSessionId) {
					return {
						content: [{ type: 'text', text: '未知的会话名称' }],
						isError: true,
						details: { error: '未知的会话名称' },
					};
				}
			}

			if (sessionId) {
				if (!isSafeSessionId(sessionId)) {
					return {
						content: [{ type: 'text', text: '无效的会话 ID' }],
						isError: true,
						details: { error: '无效的会话 ID' },
					};
				}
				if (targetSessionId && targetSessionId !== sessionId) {
					return {
						content: [{ type: 'text', text: '会话名称与会话 ID 不匹配' }],
						isError: true,
						details: { error: '会话名称与会话 ID 不匹配' },
					};
				}
				targetSessionId = sessionId;
			}

			if (!targetSessionId) {
				return {
					content: [{ type: 'text', text: '缺少会话 ID 或会话名称' }],
					isError: true,
					details: { error: '缺少会话 ID 或会话名称' },
				};
			}

			const socketPath = getSocketPath(targetSessionId);
			const senderSessionId = state.context?.sessionManager.getSessionId();

			try {
				// Handle each action
				if (action === 'get_message') {
					const result = await sendRpcCommand(socketPath, {
						type: 'get_message',
					});
					if (!result.response.success) {
						return {
							content: [
								{
									type: 'text',
									text: `操作失败：${result.response.error ?? '未知错误'}`,
								},
							],
							isError: true,
							details: result,
						};
					}
					const data = result.response.data as { message?: ExtractedMessage };
					if (!data?.message) {
						return {
							content: [{ type: 'text', text: '会话中未找到 assistant 消息' }],
							details: result,
						};
					}
					return {
						content: [{ type: 'text', text: data.message.content }],
						details: { message: data.message },
					};
				}

				if (action === 'get_summary') {
					const result = await sendRpcCommand(
						socketPath,
						{ type: 'get_summary' },
						{ timeout: 60000 },
					);
					if (!result.response.success) {
						return {
							content: [
								{
									type: 'text',
									text: `操作失败：${result.response.error ?? '未知错误'}`,
								},
							],
							isError: true,
							details: result,
						};
					}
					const data = result.response.data as {
						summary?: string;
						model?: string;
					};
					if (!data?.summary) {
						return {
							content: [{ type: 'text', text: '未生成摘要' }],
							details: result,
						};
					}
					return {
						content: [
							{
								type: 'text',
								text: `摘要（通过 ${data.model}）：\n\n${data.summary}`,
							},
						],
						details: { summary: data.summary, model: data.model },
					};
				}

				if (action === 'clear') {
					const result = await sendRpcCommand(
						socketPath,
						{ type: 'clear', summarize: false },
						{ timeout: 10000 },
					);
					if (!result.response.success) {
						return {
							content: [
								{
									type: 'text',
									text: `清除失败：${result.response.error ?? '未知错误'}`,
								},
							],
							isError: true,
							details: result,
						};
					}
					const data = result.response.data as {
						cleared?: boolean;
						alreadyAtRoot?: boolean;
					};
					const msg = data?.alreadyAtRoot ? '会话已在初始状态' : '会话已清除';
					return {
						content: [{ type: 'text', text: msg }],
						details: data,
					};
				}

				// action === "send"
				if (!params.message || params.message.trim().length === 0) {
					return {
						content: [{ type: 'text', text: '缺少要发送的消息' }],
						isError: true,
						details: { error: 'Missing message' },
					};
				}

				const senderSessionName = state.context?.sessionManager.getSessionName()?.trim();
				const senderInfo = senderSessionId
					? `\n\n<sender_info>${JSON.stringify({
							sessionId: senderSessionId,
							sessionName: senderSessionName || undefined,
						})}</sender_info>`
					: '';

				const sendCommand: RpcSendCommand = {
					type: 'send',
					message: params.message + senderInfo,
					mode: params.mode ?? 'steer',
				};

				// Determine wait behavior
				if (params.wait_until === 'message_processed') {
					// Just send and confirm delivery
					const result = await sendRpcCommand(socketPath, sendCommand);
					if (!result.response.success) {
						return {
							content: [
								{
									type: 'text',
									text: `操作失败：${result.response.error ?? '未知错误'}`,
								},
							],
							isError: true,
							details: result,
						};
					}
					return {
						content: [{ type: 'text', text: '消息已送达会话' }],
						details: result.response.data,
					};
				}

				if (params.wait_until === 'turn_end') {
					// Send and wait for turn to complete
					const result = await sendRpcCommand(socketPath, sendCommand, {
						timeout: 300000, // 5 minutes
						waitForEvent: 'turn_end',
					});

					if (!result.response.success) {
						return {
							content: [
								{
									type: 'text',
									text: `操作失败：${result.response.error ?? '未知错误'}`,
								},
							],
							isError: true,
							details: result,
						};
					}

					const lastMessage = result.event?.message;
					if (!lastMessage) {
						return {
							content: [
								{
									type: 'text',
									text: 'AI 回复完成但未找到 assistant 消息',
								},
							],
							details: { turnIndex: result.event?.turnIndex },
						};
					}

					return {
						content: [{ type: 'text', text: lastMessage.content }],
						details: {
							message: lastMessage,
							turnIndex: result.event?.turnIndex,
						},
					};
				}

				// No wait - just send
				const result = await sendRpcCommand(socketPath, sendCommand);
				if (!result.response.success) {
					return {
						content: [
							{
								type: 'text',
								text: `操作失败：${result.response.error ?? '未知错误'}`,
							},
						],
						isError: true,
						details: result,
					};
				}

				return {
					content: [
						{
							type: 'text',
							text: `消息已发送到会话 ${displayTarget || targetSessionId}`,
						},
					],
					details: result.response.data,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : '未知错误';
				return {
					content: [{ type: 'text', text: `操作失败：${message}` }],
					isError: true,
					details: { error: message },
				};
			}
		},

		renderCall(args, theme) {
			const action = args.action ?? 'send';
			const sessionRef = args.sessionName ?? args.sessionId ?? '...';
			const shortSessionRef =
				sessionRef.length > 12 ? sessionRef.slice(0, 8) + '...' : sessionRef;

			// Build the header line
			let header = theme.fg('toolTitle', theme.bold('→ 会话 '));
			header += theme.fg('accent', shortSessionRef);

			// Add action-specific info
			if (action === 'send') {
				const mode = args.mode ?? 'steer';
				const wait = args.wait_until;
				let info = theme.fg('muted', ` (${mode}`);
				if (wait) info += theme.fg('dim', `, 等待: ${wait}`);
				info += theme.fg('muted', ')');
				header += info;
			} else {
				header += theme.fg('muted', ` (${action})`);
			}

			// For send action, show the message
			if (action === 'send' && args.message) {
				const msg = args.message;
				const preview = msg.length > 80 ? msg.slice(0, 80) + '...' : msg;
				// Handle multi-line messages
				const firstLine = preview.split('\n')[0];
				const hasMore = preview.includes('\n') || msg.length > 80;
				return new Text(
					header + '\n  ' + theme.fg('dim', `"${firstLine}${hasMore ? '...' : ''}"`),
					0,
					0,
				);
			}

			return new Text(header, 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as Record<string, unknown> | undefined;
			const isError = (result as { isError?: boolean }).isError === true;

			// Error case
			if (isError || details?.error) {
				const errorMsg =
					(details?.error as string) || result.content[0]?.type === 'text'
						? (result.content[0] as { type: 'text'; text: string }).text
						: '未知错误';
				return new Text(theme.fg('error', '[FAIL] ') + theme.fg('error', errorMsg), 0, 0);
			}

			// Detect action from details structure
			const hasMessage = details && 'message' in details && details.message;
			const hasSummary = details && 'summary' in details;
			const hasCleared = details && 'cleared' in details;
			const hasTurnIndex = details && 'turnIndex' in details;

			// get_message or turn_end result with message
			if (hasMessage) {
				const message = details.message as ExtractedMessage;
				const icon = theme.fg('success', '[OK]');

				if (expanded) {
					const container = new Container();
					container.addChild(new Text(icon + theme.fg('muted', ' 消息已接收'), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Markdown(message.content, 0, 0, getMarkdownTheme()));
					if (hasTurnIndex) {
						container.addChild(new Spacer(1));
						container.addChild(
							new Text(theme.fg('dim', `轮次 #${details.turnIndex}`), 0, 0),
						);
					}
					return container;
				}

				// Collapsed view - show preview
				const preview =
					message.content.length > 200
						? message.content.slice(0, 200) + '...'
						: message.content;
				const lines = preview.split('\n').slice(0, 5);
				let text = icon + theme.fg('muted', ' 消息已接收');
				if (hasTurnIndex) text += theme.fg('dim', ` (turn #${details.turnIndex})`);
				text += '\n' + theme.fg('toolOutput', lines.join('\n'));
				if (message.content.split('\n').length > 5 || message.content.length > 200) {
					text += '\n' + theme.fg('dim', '（Ctrl+O 展开）');
				}
				return new Text(text, 0, 0);
			}

			// get_summary result
			if (hasSummary) {
				const summary = details.summary as string;
				const model = details.model as string | undefined;
				const icon = theme.fg('success', '[OK]');

				if (expanded) {
					const container = new Container();
					let header = icon + theme.fg('muted', ' 摘要');
					if (model) header += theme.fg('dim', ` via ${model}`);
					container.addChild(new Text(header, 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Markdown(summary, 0, 0, getMarkdownTheme()));
					return container;
				}

				const preview = summary.length > 200 ? summary.slice(0, 200) + '...' : summary;
				const lines = preview.split('\n').slice(0, 5);
				let text = icon + theme.fg('muted', ' 摘要');
				if (model) text += theme.fg('dim', ` via ${model}`);
				text += '\n' + theme.fg('toolOutput', lines.join('\n'));
				if (summary.split('\n').length > 5 || summary.length > 200) {
					text += '\n' + theme.fg('dim', '（Ctrl+O 展开）');
				}
				return new Text(text, 0, 0);
			}

			// clear result
			if (hasCleared) {
				const alreadyAtRoot = details.alreadyAtRoot as boolean | undefined;
				const icon = theme.fg('success', '[OK]');
				const msg = alreadyAtRoot ? '会话已在初始状态' : '会话已清除';
				return new Text(icon + ' ' + theme.fg('muted', msg), 0, 0);
			}

			// send result (no wait or message_processed)
			if (details && 'delivered' in details) {
				const mode = details.mode as string | undefined;
				const icon = theme.fg('success', '[OK]');
				let text = icon + theme.fg('muted', ' 消息已送达');
				if (mode) text += theme.fg('dim', ` (${mode})`);
				return new Text(text, 0, 0);
			}

			// Fallback - just show the text content
			const text = result.content[0];
			const content = text?.type === 'text' ? text.text : '（无输出）';
			return new Text(theme.fg('success', '[OK] ') + theme.fg('muted', content), 0, 0);
		},
	});
}

// ============================================================================
// Tool: list_sessions
// ============================================================================

function registerListSessionsTool(pi: ExtensionAPI): void {
	log.debug('registerTool');
	pi.registerTool({
		name: 'list_sessions',
		label: '列出会话',
		description:
			'列出暴露控制 socket 的活跃会话（可附带会话名称）。仅用于发现；在 shell/bash 中获取当前会话 ID 请使用 $PI_SESSION_ID。',
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
			const sessions = await getLiveSessions();

			if (sessions.length === 0) {
				return {
					content: [{ type: 'text', text: '未找到活跃的会话。' }],
					details: { sessions: [] },
				};
			}

			const lines = sessions.map((session) => {
				const name = session.name ? ` (${session.name})` : '';
				return `- ${session.sessionId}${name}`;
			});

			return {
				content: [{ type: 'text', text: `活跃的会话：\n${lines.join('\n')}` }],
				details: { sessions },
			};
		},
	});
}

type StartupControlSendOptions = {
	target: string;
	message: string;
	mode: 'steer' | 'follow_up';
	waitUntil?: 'turn_end' | 'message_processed';
	includeSenderInfo: boolean;
};

function normalizeMode(raw: string): 'steer' | 'follow_up' | null {
	const value = raw.trim().toLowerCase();
	if (value === 'steer') return 'steer';
	if (value === 'follow_up' || value === 'follow-up' || value === 'followup') return 'follow_up';
	return null;
}

function normalizeWaitUntil(raw: string): 'turn_end' | 'message_processed' | null {
	const value = raw.trim().toLowerCase();
	if (value === 'turn_end' || value === 'turn-end') return 'turn_end';
	if (value === 'message_processed' || value === 'message-processed') return 'message_processed';
	return null;
}

function getStringFlag(pi: ExtensionAPI, name: string): string | undefined {
	const value = pi.getFlag(name);
	if (typeof value !== 'string') return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function parseStartupControlSendOptions(pi: ExtensionAPI): {
	options?: StartupControlSendOptions;
	error?: string;
} {
	const target = getStringFlag(pi, CONTROL_TARGET_FLAG);
	const message = getStringFlag(pi, CONTROL_SEND_MESSAGE_FLAG);

	if (!target && !message) {
		return {};
	}
	if (target && !message) {
		return {
			error: `缺少 --${CONTROL_SEND_MESSAGE_FLAG}（与 --${CONTROL_TARGET_FLAG} 同时使用）`,
		};
	}
	if (!target && message) {
		return {
			error: `缺少 --${CONTROL_TARGET_FLAG}（与 --${CONTROL_SEND_MESSAGE_FLAG} 同时使用）`,
		};
	}

	const rawMode = getStringFlag(pi, CONTROL_SEND_MODE_FLAG) ?? 'steer';
	const mode = normalizeMode(rawMode);
	if (!mode) {
		return {
			error: `无效的 --${CONTROL_SEND_MODE_FLAG}: ${rawMode}。请使用 steer|follow_up。`,
		};
	}

	const rawWait = getStringFlag(pi, CONTROL_SEND_WAIT_FLAG);
	let waitUntil: 'turn_end' | 'message_processed' | undefined;
	if (rawWait) {
		const normalized = normalizeWaitUntil(rawWait);
		if (!normalized) {
			return {
				error: `无效的 --${CONTROL_SEND_WAIT_FLAG}: ${rawWait}。请使用 turn_end|message_processed。`,
			};
		}
		waitUntil = normalized;
	}

	const includeSenderInfo = pi.getFlag(CONTROL_SEND_INCLUDE_SENDER_FLAG) === true;

	return {
		options: {
			target: target!,
			message: message!,
			mode,
			waitUntil,
			includeSenderInfo,
		},
	};
}

function reportStartupControlSend(
	ctx: ExtensionContext,
	message: string,
	level: 'info' | 'warning' | 'error' = 'info',
): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, level);
		return;
	}
	if (level === 'error') {
		log.error(message);
		return;
	}
	log.info(message);
}

async function maybeHandleStartupControlSend(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): Promise<void> {
	const parsed = parseStartupControlSendOptions(pi);
	if (!parsed.options) {
		if (parsed.error) {
			reportStartupControlSend(ctx, parsed.error, 'error');
		}
		return;
	}

	const { target, message, mode, waitUntil, includeSenderInfo } = parsed.options;
	let targetSessionId = await resolveSessionIdFromAlias(target);
	if (!targetSessionId && isSafeSessionId(target)) {
		targetSessionId = target;
	}

	if (!targetSessionId) {
		reportStartupControlSend(ctx, `未知的目标会话：${target}`, 'error');
		return;
	}

	const socketPath = getSocketPath(targetSessionId);
	const alive = await isSocketAlive(socketPath);
	if (!alive) {
		reportStartupControlSend(ctx, `目标会话不可达：${target}`, 'error');
		return;
	}

	const senderInfo = includeSenderInfo
		? (() => {
				const senderSessionId = ctx.sessionManager.getSessionId();
				const senderSessionName = ctx.sessionManager.getSessionName()?.trim();
				return senderSessionId
					? `\n\n<sender_info>${JSON.stringify({
							sessionId: senderSessionId,
							sessionName: senderSessionName || undefined,
						})}</sender_info>`
					: '';
			})()
		: '';

	const sendCommand: RpcSendCommand = {
		type: 'send',
		message: message + senderInfo,
		mode,
	};

	try {
		if (waitUntil === 'turn_end') {
			const result = await sendRpcCommand(socketPath, sendCommand, {
				timeout: 300000,
				waitForEvent: 'turn_end',
			});
			if (!result.response.success) {
				reportStartupControlSend(
					ctx,
					`发送失败：${result.response.error ?? '未知错误'}`,
					'error',
				);
				return;
			}
			const lastMessage = result.event?.message;
			if (!lastMessage?.content) {
				reportStartupControlSend(ctx, `消息已送达 ${target}；AI 回复完成但无输出。`);
				return;
			}
			if (ctx.hasUI) {
				pi.sendMessage(
					{
						customType: 'control-send',
						content: `来自 ${target} 的启动响应：\n\n${lastMessage.content}`,
						display: true,
						details: factDetails(
							makeFact({
								kind: 'inject',
								writer: 'control',
								channel: 'injected',
								detail: { route: 'startup-response', target },
							}),
						),
					},
					{ triggerTurn: false },
				);
			} else {
				log.info(lastMessage.content);
			}
			return;
		}

		const result = await sendRpcCommand(socketPath, sendCommand, {
			timeout: 30000,
		});
		if (!result.response.success) {
			reportStartupControlSend(
				ctx,
				`发送失败：${result.response.error ?? '未知错误'}`,
				'error',
			);
			return;
		}

		const waitLabel = waitUntil === 'message_processed' ? ' (消息已处理)' : '';
		reportStartupControlSend(ctx, `消息已发送到 ${target}${waitLabel}`);
	} catch (error) {
		const msg = error instanceof Error ? error.message : '未知错误';
		reportStartupControlSend(ctx, `发送到 ${target} 失败：${msg}`, 'error');
	}
}

function registerControlSessionsCommand(pi: ExtensionAPI, isEnabled: () => boolean): void {
	pi.registerCommand('control-sessions', {
		description: '列出可控制的会话（通过 session-control socket）',
		handler: async (_args, ctx) => {
			if (!isEnabled()) {
				if (ctx.hasUI) {
					ctx.ui.notify(
						'会话控制未启用（启动时加 --session-control，或在本会话执行 /control on）',
						'warning',
					);
				}
				return;
			}

			const sessions = await getLiveSessions();
			const currentSessionId = ctx.sessionManager.getSessionId();
			const lines = sessions.map((session) => {
				const name = session.name ? ` (${session.name})` : '';
				const current = session.sessionId === currentSessionId ? '（当前）' : '';
				return `- ${session.sessionId}${name}${current}`;
			});
			const content =
				sessions.length === 0
					? '未找到活跃的会话。'
					: `可控制的会话：\n${lines.join('\n')}`;

			pi.sendMessage(
				{
					customType: 'control-sessions',
					content,
					display: true,
					details: factDetails(
						makeFact({
							kind: 'notify',
							writer: 'control',
							channel: 'command',
							mode: ctx.mode,
							detail: { route: 'sessions-list' },
						}),
					),
				},
				{ triggerTurn: false },
			);
		},
	});
}
