/**
 * Whimsical — streaming 期间那行 working 提示，显示「Pi 此刻在干什么」。
 *
 * 选句判据是**当下相**（来自 pi 原生事件），不是历史统计异常。契约见
 * docs/adr/0114-whimsical-event-driven-phases.md。
 *
 * 刷新纪律（D3）：相变化立即换句；相不变不刷（一轮里连跑 5 个 read 不得闪 5 次）；
 * 同一相持续超过 ROTATE_MS 才在同族内慢换。`message_update` 每 token 触发，
 * 因此只在 `assistantMessageEvent.type` 变化时切相。
 *
 * 展示位边界（D4）：只用 `setWorkingMessage`。下列状态**没有展示位**，因此不编文案：
 * - compaction / 自动重试：pi 换成自己的 indicator，写入被静默忽略；
 * - abort：`agent_settled` 触发时 indicator 已被 `agent_end` 清掉；
 * - 工具内弹选择/确认框：fullscreen 下 working 行是**嵌在 editor 里**的（`setEditorWorkingStatusIndicator`），
 *   而 `showSelector` 会先 `editorContainer.clear()` —— 整行连边框一起消失。
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';

import { describeTool, isSamePhase, phaseForDelta } from './activity.js';
import type { Activity, PhaseKey } from './activity.js';
import { LABEL_STATUS_KEY, collectBranchLabels, planLabelStatus } from './labels.js';
import { pickMessage } from './messages.js';
import type { MessageArgs } from './messages.js';

const log = createLogger('whimsical');

/**
 * 从流式增量的 `partial` 里挖出正在生成的工具名。
 *
 * `AssistantMessageEvent` 是联合类型，`done` 那支没有 `partial`，所以不能用
 * `?.partial?.` 直接取——必须收窄。`toolcall_start` 时 `args` 还是 `{}`，
 * 拿不到参数，只能拿到 `name`；这够用了，真正的参数在 `tool_execution_start`。
 */
function pendingToolName(event: unknown): string | null {
	const content = (event as { partial?: { content?: unknown } } | undefined)?.partial?.content;
	if (!Array.isArray(content)) return null;
	for (let i = content.length - 1; i >= 0; i--) {
		const block = content[i] as { type?: string; name?: unknown } | undefined;
		if (block?.type === 'toolCall' && typeof block.name === 'string') return block.name;
	}
	return null;
}

/** 同一相内慢换的间隔。见 ADR-0114 D3。 */
const ROTATE_MS = 5_000;

/** 工具执行超过这个时长切「磨太久」相。见 ADR-0114 D7。 */
const SLOW_MS = 20_000;

/** 标签状态栏的重算触发点（ADR-0155 D2：只认这四个，别的事件不得读树）。 */
type LabelTrigger = 'session_start' | 'turn_start' | 'session_tree' | 'agent_end';

/**
 * 重算分支标签状态栏并写状态栏 key `whimsical`。
 *
 * 两处顺序是有意的：
 * - **先日志再 UI**：`-p` 下 `hasUI` 为假、`setStatus` 不会发生，但 e2e 断言的是
 *   日志里的 `label-refresh`，所以日志必须在 UI 守卫之前。
 * - **异常只 warn 不抛**：读树失败不该中断事件派发（working 行动画还在用同一次派发）。
 */
function refreshLabelStatus(context: ExtensionContext, trigger: LabelTrigger): void {
	let plan: ReturnType<typeof planLabelStatus>;
	try {
		const branch = context.sessionManager.getBranch();
		const labels = collectBranchLabels(
			branch.map((entry) => entry.id),
			(id) => context.sessionManager.getLabel(id),
		);
		plan = planLabelStatus(labels);
	} catch (error) {
		log.warn('whimsical:label-refresh failed trigger=%s: %s', trigger, String(error));
		return;
	}

	log.info(
		'whimsical:label-refresh trigger=%s labels=%d shown=%d',
		trigger,
		plan.total,
		plan.shown,
	);

	if (!context.hasUI) return;
	// undefined 才是删除条目；空串会留一条永久空状态行
	context.ui.setStatus(LABEL_STATUS_KEY, plan.text);
}

export default function whimsicalExtension(pi: ExtensionAPI) {
	let ctx: ExtensionContext | null = null;
	let activity: Activity | null = null;
	let lastRendered: string | null = null;
	let lastDeltaType = '';
	let turn = 1;
	let toolStartedAt = 0;
	let lastToolPhase: PhaseKey | null = null;
	let rotateTimer: ReturnType<typeof setInterval> | null = null;

	function stopRotate() {
		if (rotateTimer !== null) {
			clearInterval(rotateTimer);
			rotateTimer = null;
		}
	}

	function startRotate() {
		if (rotateTimer !== null) return;
		rotateTimer = setInterval(onRotate, ROTATE_MS);
		// 不要让这个定时器把进程钉住（pi 退出时不该等它）
		rotateTimer.unref?.();
	}

	function buildArgs(): MessageArgs {
		const elapsed = toolStartedAt > 0 ? Date.now() - toolStartedAt : 0;
		return {
			object: activity?.object ?? null,
			turn,
			seconds: Math.max(0, Math.round(elapsed / 1000)),
		};
	}

	function render(): void {
		if (!ctx || !activity) return;

		const message = pickMessage(activity.phase, buildArgs(), lastRendered);
		lastRendered = message;

		try {
			ctx.ui.setWorkingMessage(message);
		} catch (error) {
			// UI 已经收摊（例如 turn_end 之后残留的定时器）——丢弃这一帧即可
			log.debug('whimsical:render skipped: %s', String(error));
			return;
		}

		log.debug(
			'whimsical:refresh phase=%s obj=%s rendered=%s turn=%d',
			activity.phase,
			activity.object ?? '-',
			message,
			turn,
		);
	}

	/**
	 * 切换当下相。相同相**不刷新**——只有相变化才急换，同相内交给 `onRotate` 慢换。
	 */
	function applyActivity(next: Activity): void {
		const changed = !isSamePhase(activity, next);
		activity = next;
		if (!changed) return;

		render();
		log.info(
			'whimsical:phase phase=%s obj=%s rendered=%s turn=%d',
			next.phase,
			next.object ?? '-',
			lastRendered ?? '-',
			turn,
		);
	}

	/** 慢换 / 慢相秒数递增。 */
	function onRotate(): void {
		if (!ctx || !activity) return;

		const elapsed = toolStartedAt > 0 ? Date.now() - toolStartedAt : 0;

		// 已经在慢相：每次 tick 用真实耗时刷新秒数（D7：不是结束时的 durationMs）
		if (activity.phase === 'slow') {
			activity = { phase: 'slow', object: `${Math.round(elapsed / 1000)}s` };
			render();
			return;
		}

		// 执行期超阈值：切慢相。只对「动手」相生效——派活本来就可能跑几分钟，
		// 报「磨了 20 秒」既无信息量，也把「我在等子 agent」这条更重要的信息盖掉了（D7/D8）。
		if (activity.phase.startsWith('tool.') && elapsed >= SLOW_MS) {
			activity = { phase: 'slow', object: `${Math.round(elapsed / 1000)}s` };
			render();
			log.info(
				'whimsical:phase phase=slow obj=%s rendered=%s turn=%d',
				activity.object,
				lastRendered ?? '-',
				turn,
			);
			return;
		}

		render();
	}

	function enterTurn(context: ExtensionContext, turnIndex: number): void {
		ctx = context;
		turn = turnIndex + 1;
		lastRendered = null;
		lastDeltaType = '';
		toolStartedAt = 0;
		lastToolPhase = null;
		applyActivity({ phase: 'digest', object: null });
		startRotate();
		refreshLabelStatus(context, 'turn_start');
	}

	function leaveTurn(context: ExtensionContext | null): void {
		stopRotate();
		toolStartedAt = 0;
		lastToolPhase = null;
		activity = null;
		lastRendered = null;
		lastDeltaType = '';
		ctx = null;
		context?.ui.setWorkingMessage(); // 交还默认文案
	}

	// ── 生命周期 ────────────────────────────────────────────────────────────
	pi.on('turn_start', (event, context) => {
		enterTurn(context, event.turnIndex);
	});

	pi.on('turn_end', (_event, context) => {
		leaveTurn(context);
	});

	pi.on('agent_end', (_event, context) => {
		// 兜底：turn_end 漏掉时不让定时器活过 agent 运行
		stopRotate();
		toolStartedAt = 0;
		refreshLabelStatus(context, 'agent_end');
	});

	// ── 分支标签状态栏的重算点（ADR-0155 D2） ──────────────────────────────
	// pi 没有 label 变更事件，所以只在四个事件上重算：`/label` 打标最迟下一轮可见。
	pi.on('session_start', (_event, context) => {
		refreshLabelStatus(context, 'session_start');
	});

	pi.on('session_tree', (_event, context) => {
		refreshLabelStatus(context, 'session_tree');
	});

	pi.on('session_shutdown', (_event, context) => {
		leaveTurn(context);
	});

	// ── 相来源 ──────────────────────────────────────────────────────────────
	pi.on('input', (event) => {
		// 只在真人输入时切相（pi 自己注入的消息不算「你在问」）
		if (event.source !== 'interactive') return;
		if (!ctx) return;
		applyActivity({ phase: 'digest', object: null });
	});

	pi.on('message_update', (event) => {
		// 每 token 触发——只在 type 变化时切相，绝不逐帧
		const type = event.assistantMessageEvent?.type;
		if (!type || type === lastDeltaType) return;
		// 一轮之外没有展示位，别为它记一条 rendered=- 的假相变日志
		if (!ctx) return;
		lastDeltaType = type;

		const phase = phaseForDelta(type);
		if (!phase) return;

		applyActivity({
			phase,
			object: phase === 'ready' ? pendingToolName(event.assistantMessageEvent) : null,
		});
	});

	pi.on('tool_execution_start', (event) => {
		if (!ctx) return;
		const next = describeTool(event.toolName, event.args);
		toolStartedAt = Date.now();
		lastToolPhase = next.phase === 'slow' ? null : next.phase;
		applyActivity(next);
	});

	pi.on('tool_execution_end', (event) => {
		toolStartedAt = 0;
		const finishedPhase = lastToolPhase;
		lastToolPhase = null;
		if (!ctx) return;

		if (event.isError) {
			applyActivity({ phase: 'failed', object: event.toolName });
			return;
		}

		// 成功结束时**不切相**：同一族连着跑多个工具不该逐次闪（D3 的 key 不变不刷）。
		// 唯一必须离开的是慢相——工具已经结束了还挂着「磨了 42 秒」就是撒谎（D7）。
		if (activity?.phase === 'slow') {
			applyActivity({ phase: finishedPhase ?? 'think', object: null });
		}
	});
}

/** 仅供单测引用，避免未使用告警。 */
export type { PhaseKey };
