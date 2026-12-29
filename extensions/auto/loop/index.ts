/**
 * Loop 扩展
 *
 * 提供 /loop 命令，启动一个带有跳出条件的持续跟进循环。
 * 该循环在每个 turn 结束时持续发送提示词，直到 agent 调用
 * signal_loop_success 工具。
 */

import { Type } from 'typebox';
import { complete, type Api, type Model, type UserMessage } from '@earendil-works/pi-ai/compat';
import type {
	CustomMessageEntryDraft,
	ExtensionAPI,
	ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { type SelectItem } from '@earendil-works/pi-tui';
import { factDetails, hasSpinGuardStop, makeFact } from '@zenone/pi-journal';
import type { FactChannel } from '@zenone/pi-journal/types';
import { createLogger } from '@zenone/pi-logger';
import { isAttended } from '@zenone/pi-selector';
import { renderLoopHelpText } from './commands.js';
import { createLoopPresetPanel, withLoopPanelHelp } from './panel.js';

const log = createLogger('loop');

log.debug('Extension loaded');

type LoopMode = 'tests' | 'custom' | 'self';

type LoopStateData = {
	active: boolean;
	mode?: LoopMode;
	condition?: string;
	prompt?: string;
	summary?: string;
	loopCount?: number;
};

const LOOP_PRESETS = [
	{ value: 'tests', label: '直到测试通过', description: '' },
	{ value: 'custom', label: '直到满足自定义条件', description: '' },
	{ value: 'self', label: '自主驱动（由 agent 决定）', description: '' },
] as const;

const LOOP_STATE_ENTRY = 'loop-state';

const HAIKU_MODEL_ID = 'claude-haiku-4-5';

const SUMMARY_SYSTEM_PROMPT = `你为状态小部件总结循环的跳出条件。
返回一个简短的短语（最多 6 个字），说明循环应该在何时停止。
仅使用纯文本，不要引号、标点或前缀。

形式可以是"条件满足时跳出"、"当……时停止"、"直到……时结束"等类似表达。
选择最适合循环条件的表达方式。
`;

function buildPrompt(mode: LoopMode, condition?: string): string {
	switch (mode) {
		case 'tests':
			return (
				'运行所有测试。如果全部通过，则调用 signal_loop_success 工具。' +
				'否则继续直到测试全部通过。'
			);
		case 'custom': {
			const customCondition = condition?.trim() || '自定义条件已满足';
			return (
				`继续直到以下条件满足：${customCondition}。` +
				'条件满足时，调用 signal_loop_success 工具。'
			);
		}
		case 'self':
			return '继续直到你完成工作。完成后，调用 signal_loop_success 工具。';
	}
}

export function summarizeCondition(mode: LoopMode, condition?: string): string {
	switch (mode) {
		case 'tests':
			return '测试全部通过';
		case 'custom': {
			const summary = condition?.trim() || '自定义条件';
			return summary.length > 48 ? `${summary.slice(0, 45)}...` : summary;
		}
		case 'self':
			return '任务已完成';
	}
}

function getConditionText(mode: LoopMode, condition?: string): string {
	switch (mode) {
		case 'tests':
			return 'tests pass';
		case 'custom':
			return condition?.trim() || 'custom condition';
		case 'self':
			return 'you are done';
	}
}

async function selectSummaryModel(
	ctx: ExtensionContext,
): Promise<{ model: Model<Api>; apiKey?: string; headers?: Record<string, string> } | null> {
	if (!ctx.model) return null;

	if (ctx.model.provider === 'anthropic') {
		const haikuModel = ctx.modelRegistry.find('anthropic', HAIKU_MODEL_ID);
		if (haikuModel) {
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(haikuModel);
			if (auth.ok) {
				return {
					model: haikuModel,
					apiKey: auth.apiKey,
					headers: filterHeaders(auth.headers),
				};
			}
		}
	}

	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
	if (!auth.ok) return null;
	return { model: ctx.model, apiKey: auth.apiKey, headers: filterHeaders(auth.headers) };
}

/**
 * getApiKeyAndHeaders() returns ProviderHeaders whose values are
 * `string | null` (null marks header deletion). Complete/compact accept plain
 * `Record<string, string>`, so strip nulls before forwarding (pi >= 0.84).
 */
function filterHeaders(
	headers: Record<string, string | null> | undefined,
): Record<string, string> | undefined {
	if (!headers) return undefined;
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (value != null) out[key] = value;
	}
	return out;
}

async function summarizeBreakoutCondition(
	ctx: ExtensionContext,
	mode: LoopMode,
	condition?: string,
): Promise<string> {
	const fallback = summarizeCondition(mode, condition);
	const selection = await selectSummaryModel(ctx);
	if (!selection) return fallback;

	const conditionText = getConditionText(mode, condition);
	const userMessage: UserMessage = {
		role: 'user',
		content: [{ type: 'text', text: conditionText }],
		timestamp: Date.now(),
	};

	const response = await complete(
		selection.model,
		{ systemPrompt: SUMMARY_SYSTEM_PROMPT, messages: [userMessage] },
		{ apiKey: selection.apiKey, headers: selection.headers },
	);

	if (response.stopReason === 'aborted' || response.stopReason === 'error') {
		return fallback;
	}

	const summary = response.content
		.filter((c): c is { type: 'text'; text: string } => c.type === 'text')
		.map((c) => c.text)
		.join(' ')
		.replace(/\s+/g, ' ')
		.trim();

	if (!summary) return fallback;
	return summary.length > 60 ? `${summary.slice(0, 57)}...` : summary;
}

function activeLoopSystemPrompt(state: LoopStateData): string {
	const mode = state.mode ?? 'custom';
	const conditionText = getConditionText(mode, state.condition);
	// 注意：本段只在 `before_agent_start`（新 prompt 启动 run）渲染一次；`agent_before_settle`
	// 的 `continue` 走 `agent.continue()` 不再触发该事件，所以这里**不能**写会逐轮递增的
	// 轮次（会整条续跑链停在 run 起始值）。轮次随每条续跑消息（`nextLoopMessage`）下发。
	return `当前有一个激活的 /loop 循环。\n跳出条件：${conditionText}。\n当跳出条件满足时，调用 signal_loop_success 工具停止循环；否则继续推进。`;
}

function updateStatus(ctx: ExtensionContext, state: LoopStateData): void {
	if (!ctx.hasUI) return;
	if (!state.active || !state.mode) {
		ctx.ui.setWidget('loop', undefined);
		return;
	}
	const loopCount = state.loopCount ?? 0;
	const turnText = `（第 ${loopCount} 轮）`;
	const summary = state.summary?.trim();
	const text = summary ? `循环运行中：${summary} ${turnText}` : `循环运行中 ${turnText}`;
	ctx.ui.setWidget('loop', [ctx.ui.theme.fg('accent', text)]);
}

async function loadState(ctx: ExtensionContext): Promise<LoopStateData> {
	const entries = ctx.sessionManager.getEntries();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i] as { type: string; customType?: string; data?: LoopStateData };
		if (entry.type === 'custom' && entry.customType === LOOP_STATE_ENTRY && entry.data) {
			return entry.data;
		}
	}
	return { active: false };
}

export default function loopExtension(pi: ExtensionAPI): void {
	let loopState: LoopStateData = { active: false };
	let runStartLeaf: string | null = null;
	/** 用户中止后选「不中断」：记标记，等 agent_settled 触发一次恢复续跑 */
	let resumeAfterSettle = false;

	function persistState(state: LoopStateData): void {
		pi.appendEntry(LOOP_STATE_ENTRY, state);
	}

	function setLoopState(state: LoopStateData, ctx: ExtensionContext): void {
		loopState = state;
		persistState(state);
		updateStatus(ctx, state);
	}

	function clearLoopState(ctx: ExtensionContext): void {
		const cleared: LoopStateData = { active: false };
		loopState = cleared;
		resumeAfterSettle = false;
		persistState(cleared);
		updateStatus(ctx, cleared);
	}

	function breakLoop(ctx: ExtensionContext): void {
		clearLoopState(ctx);
		ctx.ui.notify('循环已结束', 'info');
	}

	function wasLastAssistantAborted(
		messages: Array<{ role?: string; stopReason?: string }>,
	): boolean {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message?.role === 'assistant') {
				return message.stopReason === 'aborted';
			}
		}
		return false;
	}

	function nextLoopMessage(
		ctx: ExtensionContext,
		channel: FactChannel,
	): {
		customType: string;
		content: string;
		display: boolean;
		details: Record<string, unknown>;
	} | null {
		if (!loopState.active || !loopState.mode || !loopState.prompt) return null;
		const loopCount = (loopState.loopCount ?? 0) + 1;
		loopState = { ...loopState, loopCount };
		persistState(loopState);
		updateStatus(ctx, loopState);

		const fact = makeFact({
			kind: 'resume',
			writer: 'loop',
			channel,
			mode: ctx.mode,
			detail: { loopCount, mode: loopState.mode },
		});
		return {
			customType: 'loop',
			// 轮次写进消息体（每条续跑消息都是新提交的条目）；system prompt 的 loop_state 段
			// 只在 run 起始渲染一次、不随续跑更新，放那会陈旧。
			content: `${loopState.prompt!}\n\n（/loop 第 ${loopCount} 轮）`,
			display: true,
			details: factDetails(fact),
		};
	}

	function triggerLoopPrompt(ctx: ExtensionContext, channel: FactChannel): void {
		if (!loopState.active || !loopState.mode || !loopState.prompt) return;
		if (ctx.hasPendingMessages()) return;
		const message = nextLoopMessage(ctx, channel);
		if (!message) return;
		pi.sendMessage(message, {
			deliverAs: 'followUp',
			triggerTurn: true,
		});
	}

	async function showLoopSelector(ctx: ExtensionContext): Promise<LoopStateData | null> {
		const items: SelectItem[] = LOOP_PRESETS.map((preset) => ({
			value: preset.value,
			label: preset.label,
			description: preset.description,
		}));

		const selection = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
			const panel = createLoopPresetPanel({
				items,
				theme,
				onSelect: (value) => done(value),
				onCancel: () => done(null),
				requestRender: () => tui.requestRender(),
			});
			return withLoopPanelHelp(panel, {
				tui,
				theme,
				ui: ctx.ui,
				onCancel: () => done(null),
			});
		});

		if (!selection) return null;

		switch (selection) {
			case 'tests':
				return { active: true, mode: 'tests', prompt: buildPrompt('tests') };
			case 'self':
				return { active: true, mode: 'self', prompt: buildPrompt('self') };
			case 'custom': {
				// dialog-source: human 命令入口：仅人类主动调用（ADR-0161 B 类）
				const condition = await ctx.ui.editor('输入跳出条件（满足后自动结束循环）：', '');
				if (!condition?.trim()) return null;
				return {
					active: true,
					mode: 'custom',
					condition: condition.trim(),
					prompt: buildPrompt('custom', condition.trim()),
				};
			}
			default:
				return null;
		}
	}

	function parseArgs(args: string | undefined): LoopStateData | null {
		if (!args?.trim()) return null;
		const parts = args.trim().split(/\s+/);
		const mode = parts[0]?.toLowerCase();

		switch (mode) {
			case 'tests':
				return { active: true, mode: 'tests', prompt: buildPrompt('tests') };
			case 'self':
				return { active: true, mode: 'self', prompt: buildPrompt('self') };
			case 'custom': {
				const condition = parts.slice(1).join(' ').trim();
				if (!condition) return null;
				return {
					active: true,
					mode: 'custom',
					condition,
					prompt: buildPrompt('custom', condition),
				};
			}
			default:
				return null;
		}
	}

	pi.registerTool({
		name: 'signal_loop_success',
		label: '标记循环成功',
		description:
			'当跳出条件满足时停止活动循环。仅当用户、工具或系统提示明确指示时，才调用此工具。',
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			if (!loopState.active) {
				return {
					content: [{ type: 'text', text: '没有正在运行的循环。' }],
					details: { active: false },
				};
			}

			clearLoopState(ctx);

			return {
				content: [{ type: 'text', text: '循环已结束。' }],
				details: { active: false },
			};
		},
	});

	log.debug('registerCommand: loop');
	pi.registerCommand('loop', {
		description: '启动一个后续循环，直到满足跳出条件',
		handler: async (args, ctx) => {
			let nextState = parseArgs(args);
			if (!nextState) {
				if (!ctx.hasUI) {
					// 非交互没有面板：回落到与面板同源的文本帮助（ADR-0139 D6）
					ctx.ui.notify(renderLoopHelpText(), 'info');
					return;
				}
				nextState = await showLoopSelector(ctx);
			}

			if (!nextState) {
				ctx.ui.notify('循环已取消', 'info');
				return;
			}

			if (loopState.active) {
				const confirm = ctx.hasUI
					? // dialog-source: human 命令入口：仅人类主动调用（ADR-0161 B 类）
						await ctx.ui.confirm('替换活动循环？', '已有一个活动循环。是否替换？')
					: true;
				if (!confirm) {
					ctx.ui.notify('循环未变更', 'info');
					return;
				}
			}

			const summarizedState: LoopStateData = {
				...nextState,
				summary: undefined,
				loopCount: 0,
			};
			setLoopState(summarizedState, ctx);
			ctx.ui.notify('循环运行中', 'info');
			triggerLoopPrompt(ctx, 'command');

			const mode = nextState.mode!;
			const condition = nextState.condition;
			void (async () => {
				const summary = await summarizeBreakoutCondition(ctx, mode, condition);
				if (
					!loopState.active ||
					loopState.mode !== mode ||
					loopState.condition !== condition
				)
					return;
				loopState = { ...loopState, summary };
				persistState(loopState);
				updateStatus(ctx, loopState);
			})();
		},
	});

	pi.on('agent_start', (_event, ctx) => {
		runStartLeaf = ctx.sessionManager.getLeafId();
		resumeAfterSettle = false;
	});

	/**
	 * 循环状态注入：不再在 `session_before_compact` 里自建压缩（会与 custom-compaction 双重摘要互盖）。
	 * 改为每轮通过 system prompt 透传当前循环状态与跳出条件——任意压缩方式后都不丢。
	 */
	pi.on('before_agent_start', async (event) => {
		log.debug('event: before_agent_start');
		if (!loopState.active || !loopState.mode) return;
		const loopPrompt = activeLoopSystemPrompt(loopState);
		// 就地写 section（不返回整段 systemPrompt → 不触发 forceSystemPrompt），
		// 保留 section diff：只有 loop_state 段随轮次变化，其余段命中缓存。
		event.systemPromptOptions.sections.loop_state = loopPrompt;
		// 兜底（ADR-0066）：若上游扩展（如 goal / preset prompt-editor）已设 forceSystemPrompt，
		// sections 会被整段覆盖而丢弃；同步追加到 forceSystemPrompt，避免循环状态与跳出条件静默丢失。
		if (event.systemPromptOptions.forceSystemPrompt !== undefined) {
			event.systemPromptOptions.forceSystemPrompt = `${event.systemPromptOptions.forceSystemPrompt}\n\n<loop_state>\n${loopPrompt}\n</loop_state>`;
		}
	});

	/**
	 * 正常完成后的自动续跑边界：固定运行在所有自动重试、压缩与待处理队列消费之后。
	 */
	pi.on('agent_before_settle', async (event, ctx) => {
		log.debug('event: agent_before_settle');
		if (event.outcome !== 'completed') return;
		if (!loopState.active || !loopState.mode || !loopState.prompt) return;
		if (event.continue) {
			log.info('agent_before_settle 礼让：已有扩展请求续跑');
			return;
		}
		if (event.context?.pendingMessages?.length) {
			log.info('agent_before_settle 礼让：存在未消费的待处理消息');
			return;
		}
		const message = nextLoopMessage(ctx, 'event:agent_before_settle');
		if (!message) return;
		const draft: CustomMessageEntryDraft = {
			type: 'custom_message',
			customType: message.customType,
			content: message.content,
			display: message.display,
			details: message.details,
		};
		return { entries: [...event.entries, draft], continue: true };
	});

	/**
	 * 用户中止后选「不中断」：aborted 的 run 会跳过 agent_before_settle，这里在 settle 后恢复一次。
	 */
	pi.on('agent_settled', async (event, ctx) => {
		log.debug('event: agent_settled');
		if (!resumeAfterSettle) return;
		resumeAfterSettle = false;
		if (!loopState.active || !loopState.mode || !loopState.prompt) return;
		log.info(
			'agent_settled 恢复循环续跑',
			`loopCount=${loopState.loopCount ?? 0}`,
			`aborted=${event.aborted}`,
		);
		triggerLoopPrompt(ctx, 'event:agent_settled');
	});

	pi.on('agent_end', async (event, ctx) => {
		log.debug('event: agent_end');
		if (!loopState.active) return;
		if (hasSpinGuardStop(ctx.sessionManager, runStartLeaf)) {
			clearLoopState(ctx);
			log.info('因 spin-guard hold 停止自动续跑');
			ctx.ui.notify('循环因空转检测停止', 'warning');
			return;
		}

		if (wasLastAssistantAborted(event.messages)) {
			if (!isAttended(ctx)) {
				// 非交互中止：与 /goal 一致，停止循环而不在 agent_settled 静默拉起下一轮
				// （否则外部 abort()/超时/SIGINT 都无法停止循环，形成自旋）。
				clearLoopState(ctx);
				log.info('非交互中止：已停止循环续跑');
				return;
			}
			const confirm = await ctx.ui.confirm(
				'中断当前循环？',
				'上一次操作被中止了。要跳出循环吗？',
			);
			if (confirm) {
				breakLoop(ctx);
				return;
			}
			// 用户选「不中断」：记待恢复标记，在 agent_settled 触发一次恢复续跑
			resumeAfterSettle = true;
			log.info('中止后用户选择继续：待 agent_settled 恢复续跑');
			return;
		}

		// 正常完成不在此处续跑：统一由 agent_before_settle 边界推进。
	});

	async function restoreLoopState(ctx: ExtensionContext): Promise<void> {
		loopState = await loadState(ctx);
		updateStatus(ctx, loopState);

		if (loopState.active && loopState.mode && !loopState.summary) {
			const mode = loopState.mode;
			const condition = loopState.condition;
			void (async () => {
				const summary = await summarizeBreakoutCondition(ctx, mode, condition);
				if (
					!loopState.active ||
					loopState.mode !== mode ||
					loopState.condition !== condition
				)
					return;
				loopState = { ...loopState, summary };
				persistState(loopState);
				updateStatus(ctx, loopState);
			})();
		}
	}

	pi.on('session_start', async (_event, ctx) => {
		log.debug('event: session_start');
		log.debug('event: session_start');
		await restoreLoopState(ctx);
	});
}
