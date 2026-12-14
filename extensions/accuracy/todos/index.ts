/**
 * Todo extension -- file-based todo management with TUI panel, widget, and tool support.
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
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
import { createCompletionFlow } from './completion-flow.js';
import { createJudgeTokenReader, registerJudgeCapability } from './completion-judge.js';
import { registerTool } from './tool-registration.js';
import { TodoPanel } from './ui/panel.js';
import { readJudgeTakeover } from './ui/settings.js';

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

	// ── 完成判定流程（ADR-0162）───────────────────────
	// 判定与副作用都在 completion-flow.ts；这里只做事件转发、配置读取与总控接入。
	const readJudgeToken = createJudgeTokenReader(pi);

	// 登记到 /ui-decision（ADR-0140 D1/D2）：总控只管「允许不允许用模型」。
	// 判据只有一份（`readJudgeTakeover`，设置页的状态标签也用它），避免两处慢慢分叉。
	registerJudgeCapability(pi, (ctx) => readJudgeTakeover(ctx, readJudgeToken));

	const completionFlow = createCompletionFlow(pi, {
		refreshWidget: async (ctx) => updateWidget(ctx),
		readToken: readJudgeToken,
	});

	pi.on('session_start', () => completionFlow.reset());
	pi.on('agent_start', () => completionFlow.handleAgentStart());
	pi.on('session_shutdown', () => completionFlow.handleShutdown());
	pi.on('agent_end', (event, ctx) => completionFlow.handleAgentEnd(event, ctx));
	pi.on('agent_settled', (event, ctx) => completionFlow.handleSettled(event, ctx));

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
						readJudgeGate: readJudgeToken,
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
