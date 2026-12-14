/**
 * Todo extension -- file-based todo management with TUI panel, widget, and tool support.
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { appendFact, makeFact } from '@zenone/pi-journal';
import { createLogger } from '@zenone/pi-logger';
import { withPluginHelp } from '@zenone/pi-tui-helpers';
import { todosCommands } from './commands.js';
import {
	getTodosDir,
	getGlobalTodosDir,
	listAllTodos,
	ensureTodosDir,
	garbageCollectTodos,
	readTodoSettings,
	formatTodoList,
} from './storage.js';
import { getConfig } from './config.js';
import { truncateToWidth } from '@earendil-works/pi-tui';
import type { TodoFrontMatter } from './types.js';
import { buildWidgetContent } from './widget.js';
import { buildCompletionReminder, extractLastAssistantText } from './completion-detector.js';
import { registerTool } from './tool-registration.js';
import { TodoPanel } from './ui/panel.js';

const log = createLogger('todos');

const TUI_PANEL_WIDGET_KEY = 'todos';

export default function todosExtension(pi: ExtensionAPI) {
	// ── Lifecycle ──────────────────────────────────────

	pi.on('session_start', async (_event, ctx) => {
		const cwd = ctx.cwd;
		const todosDir = getTodosDir(cwd);
		await ensureTodosDir(todosDir);
		const settings = await readTodoSettings(todosDir, cwd);
		await garbageCollectTodos(todosDir, settings);
		updateWidget(ctx);

		const globalDir = getGlobalTodosDir();
		if (globalDir && globalDir !== getTodosDir(cwd)) {
			await ensureTodosDir(globalDir);
		}
	});

	pi.on('session_tree', async (_event, ctx) => {
		updateWidget(ctx);
	});

	// ── Tool registration ─────────────────────────────

	registerTool(pi);

	// ── Widget update helper ──────────────────────────

	async function updateWidget(ctx: ExtensionContext) {
		if (!ctx.hasUI) return;
		const allTodos = await listAllTodos(ctx.cwd);
		renderWidget(ctx, allTodos);
	}

	function updateWidgetWithTodos(ctx: ExtensionContext, allTodos: TodoFrontMatter[]) {
		if (!ctx.hasUI) return;
		renderWidget(ctx, allTodos);
	}

	function renderWidget(ctx: ExtensionContext, allTodos: TodoFrontMatter[]) {
		const cfg = getConfig();
		if (!cfg.widgetShow) {
			ctx.ui.setWidget(TUI_PANEL_WIDGET_KEY, undefined);
			return;
		}
		const currentSessionId = ctx.sessionManager.getSessionId();

		// 当 scope 为 session 且没有分配给当前 session 的 todo 时，隐藏 widget
		if (cfg.widgetScope === 'session') {
			const sessionTodos = currentSessionId
				? allTodos.filter((t) => t.assigned_to_session === currentSessionId)
				: allTodos.filter((t) => t.assigned_to_session);
			if (sessionTodos.length === 0) {
				ctx.ui.setWidget(TUI_PANEL_WIDGET_KEY, undefined);
				return;
			}
		}

		ctx.ui.setWidget(TUI_PANEL_WIDGET_KEY, (_tui, theme) => {
			const lines = buildWidgetContent(allTodos, theme, currentSessionId);
			return {
				render: (width: number) => lines.map((l) => truncateToWidth(l, width)),
				invalidate: () => {},
			};
		});
	}

	// ── Agent-end completion detection (passive) ───────
	// Cache the last assistant text on agent_end, then check on agent_settled
	// (agent_settled is the only event that guarantees the agent is truly idle,
	//  unlike agent_end which may fire mid tool-calling loop).

	let reminderCooldown = false; // 上一轮已提醒 → 本轮冷却跳过（至少隔一轮）
	let sessionShuttingDown = false;
	let lastAssistantText: string | null = null;

	// 新 session 重置冷却
	pi.on('session_start', () => {
		reminderCooldown = false;
	});

	pi.on('agent_start', () => {
		lastAssistantText = null;
	});

	pi.on('session_shutdown', () => {
		sessionShuttingDown = true;
	});

	// Cache the last assistant response text from agent_end for use in agent_settled
	pi.on('agent_end', async (event, ctx) => {
		// Update widget with current todos
		const allTodos = await listAllTodos(ctx.cwd);
		updateWidgetWithTodos(ctx, allTodos);

		if (sessionShuttingDown) return;

		if (reminderCooldown) {
			// 上一轮已提醒：本轮跳过检测（不缓存文本），并解除冷却 → 下一轮可再问
			reminderCooldown = false;
			return;
		}

		// SAFETY: agent_end 事件的 payload 含 messages 数组（内部事件结构，未在公开类型中暴露）；
		// 此处仅读取 messages 用于提取最后一条 assistant 文本，缺失时回退空数组。
		const response = extractLastAssistantText(
			(event as unknown as { messages?: Array<{ role?: string; content?: unknown }> })
				.messages ?? [],
		);
		if (response) lastAssistantText = response;
	});

	// On agent_settled (truly idle), check if completion reminder should be sent
	pi.on('agent_settled', async (_event, ctx) => {
		if (sessionShuttingDown || !lastAssistantText) return;

		const allTodos = await listAllTodos(ctx.cwd);
		const sessionId = ctx.sessionManager.getSessionId();
		// Only consider todos assigned to the current session
		const sessionTodos = sessionId
			? allTodos.filter((t) => t.assigned_to_session === sessionId)
			: [];
		if (sessionTodos.length === 0) return;

		const reminder = buildCompletionReminder(
			lastAssistantText,
			sessionTodos.map((t: any) => ({ id: t.id, title: t.title, status: t.status })),
		);
		if (reminder) {
			reminderCooldown = true; // 本轮已提醒 → 下一轮冷却
			log.info('completion hint sent: %s', reminder.substring(0, 100));
			appendFact(
				pi,
				makeFact({
					kind: 'inject',
					writer: 'todos',
					channel: 'event:agent_settled',
					detail: { route: 'completion-reminder', count: sessionTodos.length },
				}),
			);
			await pi.sendUserMessage(reminder, { deliverAs: 'followUp' });
		}
	});

	// ── /todos command ────────────────────────────────

	pi.registerCommand('todos', {
		description: '管理待办 - 带会话/项目/全局/设置标签的交互式面板',
		handler: async (args, ctx) => {
			const cwd = ctx.cwd;
			const allTodos = await listAllTodos(cwd);
			const currentSessionId = ctx.sessionManager.getSessionId();
			const searchTerm = ((args as string) ?? '').trim();

			if (!ctx.hasUI) {
				log.info(formatTodoList(allTodos));
				return;
			}

			let nextPrompt: string | null = null;

			// dialog-source: human 命令入口：/todos 面板，仅人类主动调用（ADR-0161 B 类）
			await ctx.ui.custom<void>((tui, theme, _kb, done) => {
				const filteredTodos = searchTerm
					? allTodos.filter(
							(t) =>
								t.title.toLowerCase().includes(searchTerm.toLowerCase()) ||
								t.id.toLowerCase().includes(searchTerm.toLowerCase()),
						)
					: allTodos;

				const panel = new TodoPanel(
					theme,
					ctx,
					tui,
					{
						onWorkOnTodo: (todoId, title) => {
							nextPrompt = `处理待办 TODO-${todoId} "${title}"`;
							done();
						},
						onRefineTodo: async (todoId, title) => {
							const { buildRefinePrompt } = await import('./storage.js');
							nextPrompt = buildRefinePrompt(todoId, title);
							done();
						},
						onClose: () => done(),
						onConfigChanged: () => updateWidget(ctx),
						onDataChanged: () => updateWidget(ctx),
					},
					filteredTodos,
					currentSessionId,
					true,
				);
				return withPluginHelp(panel, {
					commands: todosCommands,
					title: 'todos',
					rows: () => tui.terminal.rows,
					refresh: () => tui.requestRender(),
					accent: (text) => theme.fg('accent', text),
					hintStyle: (text) => theme.fg('dim', text),
					canOpenWhen: () => panel.helpAvailable(),
					ui: ctx.ui,
					close: () => done(),
				});
			});

			if (nextPrompt) {
				ctx.ui.setEditorText(nextPrompt);
			}
		},
	});
}
