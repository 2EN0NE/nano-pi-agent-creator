/**
 * 完成判定流程（ADR-0162）
 *
 * 把「何时判定、判什么文本、冷却怎么算、动作是什么」从 index.ts 的事件闭包里分离出来，
 * 事件处理器只做转发。判定是纯函数（`planCompletionAction`），执行器负责副作用。
 *
 * 事件时序（勿改）：`agent_end` 只缓存文本（`agent_settled` 才是唯一保证真正 idle 的事件，
 * `agent_end` 可能在工具调用循环中间触发）；冷却在 `agent_end` 里消费 —— 上一轮已提醒则
 * 本轮既不缓存文本也不再提醒，至少隔一轮。
 *
 * 三种模式的差别只在「谁在筛」，写权归属见 ADR-0162 D3：
 *   off    → 什么都不做
 *   remind → 关键词门控 + 提醒主模型自决（既有行为）
 *   judge  → 关键词前置过滤 + 判定模型带证据判定，命中即写完成（非交互路径）
 *            未达阈值 → 静默；调用失败/总控停用 → 退回 remind（D5 的 fail-open 方向）
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { appendFact, makeFact } from '@zenone/pi-journal';
import { createLogger } from '@zenone/pi-logger';
import { isAttended } from '@zenone/pi-selector';
import {
	buildCompletionReminder,
	detectCompletionIntent,
	extractLastAssistantText,
	SCORE_THRESHOLD,
} from './completion-detector.js';
import {
	MAX_JUDGE_CANDIDATES,
	bodyExcerpt,
	judgeTodosWithModel,
	resolveClassifier,
	summarizeToolCalls,
	type JudgeCandidate,
	type JudgeRecord,
} from './completion-judge.js';
import { getJudgeConfig, type JudgeConfig } from './config.js';
import {
	isTodoResolved,
	listAllTodos,
	getTodosDir,
	getGlobalTodosDir,
	getTodoPath,
	readTodoFile,
	resolveTodoSilently,
} from './storage.js';
import type { CompletionJudgeMode, TodoFrontMatter } from './types.js';

const log = createLogger('todos:completion');

/** 一轮判定所需的易变状态（reload / session 切换时由 reset 复原） */
export interface CompletionTurnState {
	shuttingDown: boolean;
	lastAssistantText: string | null;
	/** 本轮消息（供工具调用摘要使用，agent_end 时缓存） */
	lastMessages: Array<{ role?: string; content?: unknown }>;
}

/**
 * 判定计划：**纯函数**，无副作用、不看时钟、不读文件。
 * `none` 的各种原因分开留痕，否则「为什么这一轮没有动作」只能靠猜。
 */
export type CompletionAction =
	| {
			type: 'none';
			reason: 'shutdown' | 'no-text' | 'mode-off' | 'no-open-todos' | 'below-threshold';
	  }
	| { type: 'remind'; todos: TodoFrontMatter[]; score: number }
	| { type: 'judge'; todos: TodoFrontMatter[]; score: number };

/** 待办是否属于本会话 */
export function belongsToSession(todo: TodoFrontMatter, sessionId: string | undefined): boolean {
	return Boolean(sessionId) && todo.assigned_to_session === sessionId;
}

/** 本会话归属、且未解决（done / close）的待办 */
export function selectOpenSessionTodos(
	todos: TodoFrontMatter[],
	sessionId: string | undefined,
): TodoFrontMatter[] {
	if (!sessionId) return [];
	return todos.filter((t) => belongsToSession(t, sessionId) && !isTodoResolved(t.status));
}

export function planCompletionAction(input: {
	state: CompletionTurnState;
	todos: TodoFrontMatter[];
	mode?: CompletionJudgeMode;
}): CompletionAction {
	const { state, todos } = input;
	const mode = input.mode ?? 'remind';

	if (state.shuttingDown) return { type: 'none', reason: 'shutdown' };
	if (mode === 'off') return { type: 'none', reason: 'mode-off' };
	const text = state.lastAssistantText;
	if (!text) return { type: 'none', reason: 'no-text' };
	if (todos.length === 0) return { type: 'none', reason: 'no-open-todos' };

	const score = detectCompletionIntent(text);
	// judge 模式把关键词分数当前置过滤（ADR-0162 D2）：没说话就不花模型
	if (score < SCORE_THRESHOLD) return { type: 'none', reason: 'below-threshold' };

	return mode === 'judge' ? { type: 'judge', todos, score } : { type: 'remind', todos, score };
}

/** SAFETY: agent_end 的 payload 含 messages（内部结构，未在公开类型中暴露），缺失时回退空数组 */
function messagesOf(event: unknown): Array<{ role?: string; content?: unknown }> {
	const messages = (event as { messages?: unknown } | null | undefined)?.messages;
	return Array.isArray(messages) ? (messages as Array<{ role?: string; content?: unknown }>) : [];
}

/** 候选顺序：最近创建的在前，最多 MAX_JUDGE_CANDIDATES 条（成本与回包可靠性） */
export function pickJudgeCandidates(todos: TodoFrontMatter[]): TodoFrontMatter[] {
	return [...todos]
		.sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
		.slice(0, MAX_JUDGE_CANDIDATES);
}

/** 写回目录：跟随这条待办自己的来源目录（候选来自 listAllTodos，项目与全局两处合并）。 */
function todosDirForTodo(cwd: string, todo: { project_id?: string }): string {
	const projectDir = getTodosDir(cwd);
	const globalDir = getGlobalTodosDir();
	return todo.project_id === 'global' && globalDir !== projectDir ? globalDir : projectDir;
}

export interface CompletionFlowDeps {
	/** 待办可能已变化（agent_end 时刷新 widget） */
	refreshWidget(ctx: ExtensionContext): void | Promise<void>;
	/** 读取全部待办（headless 测试注入点，默认走 listAllTodos） */
	loadTodos?(cwd: string): Promise<TodoFrontMatter[]>;
	/** 读取判定配置（默认 config.getJudgeConfig） */
	readJudge?(): JudgeConfig;
	/** 总控令牌（null = 停用/不可读；'no-controller' = 未加载总控） */
	readToken?(): string | null;
	/** 非交互写完成（默认 storage.resolveTodoSilently） */
	markResolved?(
		ctx: ExtensionContext,
		todo: { id: string; project_id?: string },
		note: string,
	): Promise<{ ok: boolean; reason?: string }>;
	now?(): Date;
}

export function createCompletionFlow(pi: ExtensionAPI, deps: CompletionFlowDeps) {
	const state: CompletionTurnState = {
		shuttingDown: false,
		lastAssistantText: null,
		lastMessages: [],
	};
	let cooldown = false;

	const readJudge = deps.readJudge ?? getJudgeConfig;
	const readToken = deps.readToken ?? (() => 'no-controller');
	const loadTodos = deps.loadTodos ?? listAllTodos;

	async function markResolved(
		ctx: ExtensionContext,
		todo: { id: string; project_id?: string },
		note: string,
	): Promise<{ ok: boolean; reason?: string }> {
		if (deps.markResolved) return deps.markResolved(ctx, todo, note);
		// 候选来自 listAllTodos（项目 + 全局合并），写回必须跟着**这条待办自己的目录**走，
		// 否则全局目录里被认领的待办会永久停在「未找到待办」并被每轮重复判定。
		const result = await resolveTodoSilently(todosDirForTodo(ctx.cwd, todo), todo.id, {
			note,
			bodyNote: note,
			at: (deps.now ?? (() => new Date()))().toISOString(),
		});
		return { ok: result.ok, reason: result.reason };
	}

	/** 判定 + 写完成；返回 true 表示「本轮已有结论，不再提醒」 */
	async function runJudge(
		ctx: ExtensionContext,
		todos: TodoFrontMatter[],
		judge: JudgeConfig,
	): Promise<boolean> {
		if (!isAttended(ctx)) {
			// D3 边界 4 只管**写权**：没人看着的时候不改状态（唯一的人类兜底是「看见并恢复」）。
			// 提醒是发给主模型的一条 followUp，与有没有人值守无关，因此退回提醒而不是静默。
			log.info('judge skipped: unattended session');
			return false;
		}

		const registry = ctx.modelRegistry;
		if (!registry) {
			log.warn('judge skipped: no model registry');
			return false;
		}
		const resolution = await resolveClassifier(registry, judge);
		if (!resolution.ok) {
			// 无模型/无凭证 → 退回提醒（fail-open）
			log.info('judge skipped: %s', resolution.reason);
			return false;
		}

		const candidates = pickJudgeCandidates(todos);
		// 候选被上限截断：没进候选的条目模型根本没看过，静默的前提（D5）不成立
		const truncated = todos.length > candidates.length;
		const judgeInput = {
			cwd: ctx.cwd,
			assistantText: state.lastAssistantText ?? '',
			// 只送正文摘录：证据面封闭（D2）
			todos: await Promise.all(
				candidates.map(async (todo): Promise<JudgeCandidate> => {
					let body = '';
					try {
						// 正文必须跟着这条待办自己的目录走（与下面的写回同一判据），
						// 否则全局目录里的待办永远读不到正文，只剩标题可判。
						body = (
							await readTodoFile(
								getTodoPath(todosDirForTodo(ctx.cwd, todo), todo.id),
								todo.id,
							)
						).body;
					} catch (err) {
						// 读不到正文不等于「没有正文」：证据面少一块要留痕，否则事后无法解释这次判定。
						// 已知取舍：这里仍把该候选送判（ADR-0162 D2 的「退出判定」变体未落地，
						// 见 2026-12-14 审查 P3）——改它需要同时定义「部分候选未判」的提醒口径。
						log.warn(
							'judge evidence incomplete for %s (body unreadable): %s',
							todo.id,
							err instanceof Error ? err.message : String(err),
						);
					}
					return {
						id: todo.id,
						title: todo.title,
						status: todo.status,
						// D2 的证据面是「正文前若干行」，不是全文（成本与日志体积都跟着正文走）
						bodyExcerpt: bodyExcerpt(body),
					};
				}),
			),
			recentTools: summarizeToolCalls(state.lastMessages),
		};

		// 请求前确认总控（D5）
		const token = readToken();
		const live = () => token !== null && readToken() === token;
		if (token === null) {
			log.info('judge skipped: ui-decision disabled or unreadable');
			return false;
		}

		const record: JudgeRecord = await judgeTodosWithModel({
			registry,
			model: resolution.model,
			input: judgeInput,
			threshold: judge.threshold,
			attended: true,
			signal: ctx.signal,
			canRequest: live,
		});

		// 采纳前复核总控（D5）：两次检查之间停用过就丢弃结果
		if (!live()) {
			log.info('judge result discarded: ui-decision state changed');
			return false;
		}

		// `error` 与 `stopReason` 都要判失败：缺答案分支**沿用** `stopReason: 'stop'`（ADR-0162 D2
		// 「没答 ≠ 否」），只看 stopReason 会把它当「低于阈值」而静默吞掉提醒（D5 禁止）。
		if (record.stopReason !== 'stop' || record.error !== undefined) {
			log.warn(
				'judge failed, falling back to reminder: %s',
				record.error ?? record.stopReason,
			);
			appendFact(
				pi,
				makeFact({
					kind: 'inject',
					writer: 'todos',
					channel: 'event:agent_settled',
					detail: {
						route: 'completion-judge',
						stage: 'fallback-remind',
						reason: record.error ?? record.stopReason,
					},
				}),
			);
			return false;
		}

		if (record.resolved.length === 0) {
			if (truncated) {
				// 超出候选上限的条目这一轮既没被判定、也不该被静默吞掉：
				// 退回提醒（D5 的 fail-open 方向），否则它们会永久卡在 open 上。
				log.info(
					'judge: %d todo(s) beyond candidate cap, falling back to reminder',
					todos.length - candidates.length,
				);
				return false;
			}
			// 判定成功但没有任何候选达到阈值 → 静默（D5：只有失败才退回提醒）
			log.info('judge: below threshold for all candidates');
			return true;
		}

		let written = 0;
		const byId = new Map(todos.map((t) => [t.id, t]));
		for (const id of record.resolved) {
			const probability = record.probabilities[id];
			const note = `${record.provider}/${record.id} p=${probability.toFixed(2)}`;
			const result = await markResolved(
				ctx,
				{ id, project_id: byId.get(id)?.project_id },
				note,
			);
			if (result.ok) {
				written += 1;
			} else {
				log.info('judge write skipped for %s: %s', id, result.reason ?? 'unknown');
			}
		}

		if (written === 0) {
			// 一条都没写成功（撞锁 / 已被改状态）：事实流**不**记「已自动完成」，
			// 否则按 `detail.resolved` 统计会高估，且与 `judge auto-resolved` 日志对不上。
			// 跳过原因已在上面逐条 `judge write skipped` 留痕。
			log.info(
				'judge hit %d todo(s) but none written: %s',
				record.resolved.length,
				record.resolved.join(','),
			);
			return true;
		}

		appendFact(
			pi,
			makeFact({
				kind: 'inject',
				writer: 'todos',
				channel: 'event:agent_settled',
				detail: {
					route: 'completion-judge',
					// 不用 `actor`：ADR-0107 D1 禁止写入点自带介入归类（由消费端派生）
					resolved_by: 'policy',
					model: `${record.provider}/${record.id}`,
					threshold: record.threshold,
					resolved: record.resolved,
					written,
					probabilities: record.probabilities,
				},
			}),
		);

		log.info('judge auto-resolved %d todo(s): %s', written, record.resolved.join(','));
		// 写入后立刻刷新 widget：否则它会继续显示「进行中」（分配已清空）
		await deps.refreshWidget(ctx);
		if (ctx.hasUI) {
			ctx.ui.notify(
				`判定模型已完成 ${written} 条待办：${record.resolved
					.map((id) => `TODO-${id}`)
					.join(', ')}`,
				'info',
			);
		}
		return true;
	}

	async function remind(todos: TodoFrontMatter[], score: number): Promise<void> {
		const reminder = buildCompletionReminder(state.lastAssistantText ?? '', todos);
		if (!reminder) return;

		cooldown = true; // 本轮已提醒 → 下一轮冷却
		log.info('completion hint sent (score=%d, todos=%d)', score, todos.length);
		appendFact(
			pi,
			makeFact({
				kind: 'inject',
				writer: 'todos',
				channel: 'event:agent_settled',
				detail: { route: 'completion-reminder', count: todos.length },
			}),
		);
		await pi.sendUserMessage(reminder, { deliverAs: 'followUp' });
	}

	return {
		/** session_start / reload 后复位（冷却与停机标记都不跨会话继承） */
		reset(): void {
			cooldown = false;
			state.shuttingDown = false;
			state.lastAssistantText = null;
			state.lastMessages = [];
		},
		handleAgentStart(): void {
			state.lastAssistantText = null;
			state.lastMessages = [];
		},
		handleShutdown(): void {
			state.shuttingDown = true;
		},
		async handleAgentEnd(event: unknown, ctx: ExtensionContext): Promise<void> {
			await deps.refreshWidget(ctx);
			if (state.shuttingDown) return;
			if (cooldown) {
				// 上一轮已提醒：本轮跳过检测（不缓存文本），并解除冷却 → 下一轮可再提醒
				cooldown = false;
				return;
			}
			const messages = messagesOf(event);
			const text = extractLastAssistantText(messages);
			if (text) {
				state.lastAssistantText = text;
				state.lastMessages = messages;
			}
		},
		async handleSettled(_event: unknown, ctx: ExtensionContext): Promise<void> {
			if (state.shuttingDown) return;
			const judge = readJudge();
			const sessionId = ctx.sessionManager.getSessionId();
			const todos = selectOpenSessionTodos(await loadTodos(ctx.cwd), sessionId);
			const action = planCompletionAction({ state, todos, mode: judge.mode });
			if (action.type === 'none') {
				// info 而非 debug：默认级别是 info，这行是「为什么这轮没动作」的唯一线索
				log.info('completion action skipped: %s', action.reason);
				return;
			}

			if (action.type === 'judge') {
				const settled = await runJudge(ctx, action.todos, judge);
				if (settled) return;
				// 未落定（模型不可用/总控停用/调用失败）→ 退回提醒
			}

			await remind(action.todos, action.score);
		},
	};
}
