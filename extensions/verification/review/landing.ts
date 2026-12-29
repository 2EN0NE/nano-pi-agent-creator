import type { LoopOutcome } from './report.js';

export type NotReturnedReason = 'draft' | 'busy' | 'no-origin' | 'nav-cancelled' | 'nav-failed';

/** `decideLoopLanding()` 的输入：两个探针只在需要导航时才会被调用 */
export interface LoopLandingInput {
	outcome: LoopOutcome;
	originId: string | undefined;
	/** 编辑器里是否有未提交的草稿（`ctx.hasUI && ctx.ui.getEditorText().trim()`） */
	hasDraft: () => boolean;
	/** 会话是否空闲（`ctx.isIdle()`） */
	isIdle: () => boolean;
}

export interface LoopLandingDecision {
	/** 是否应该自动返回主线（收敛与基础设施故障为真，ADR-0147 D1） */
	shouldReturn: boolean;
	/** 本该返回却不能返回的真实原因；为空 = 可以直接导航 */
	notReturnedBecause?: NotReturnedReason;
}

/**
 * 循环收尾的落点决策（ADR-0147 D1/D2）。
 *
 * 抽成纯函数的理由：这是「要不要把用户从旁支挪到主线」的唯一门，其中「有草稿」一条
 * 关乎丢掉用户正在写的内容——只有纯函数形式才能不启动真实会话就把它钉住。
 *
 * 探针是函数而不是布尔值：结局为「留人」的路径（中止 / 未收敛）确实不需要读编辑器，
 * 而读编辑器是有时序要求的（轮次未收尾时读到的东西没有意义）。
 */
export function decideLoopLanding(input: LoopLandingInput): LoopLandingDecision {
	const shouldReturn =
		input.outcome === 'converged' ||
		input.outcome === 'infra-error' ||
		input.outcome === 'output-truncated';
	if (!shouldReturn) return { shouldReturn: false };
	if (!input.originId) return { shouldReturn: true, notReturnedBecause: 'no-origin' };
	if (input.hasDraft()) return { shouldReturn: true, notReturnedBecause: 'draft' };
	if (!input.isIdle()) return { shouldReturn: true, notReturnedBecause: 'busy' };
	return { shouldReturn: true };
}

/**
 * 循环收尾的「人在哪」提示：原因必须是真的那个（草稿 / 忙 / 缺起点 / 导航取消 / 导航失败）。
 *
 * 判据是**审查状态是否还在**（`onReviewBranch`），不是修复模式：每轮审查都另起旁支
 * （`executeReview` 的 `navigateTree(firstUserMessage)`），所以 `main` 模式中止时人也在旁支上；
 * 反之 `main` 模式的修复轮失败时状态已被交接清掉，`/review-end` 只会答「当前没有活跃的
 * 审查会话」——给这条命令等于给一条空转路径（ADR-0147 D1）。
 */
export interface ReturnedHintInput {
	returned: boolean;
	/** 审查状态是否仍在（有 active origin = 人在旁支且 `/review-end` 真的可用） */
	onReviewBranch: boolean;
	shouldReturn: boolean;
	notReturnedBecause?: NotReturnedReason;
}

export function returnedHint(input: ReturnedHintInput): string {
	if (input.returned) return '已返回主分支。';
	if (input.notReturnedBecause === 'no-origin') {
		// 不能说「未自动返回」：`main` 模式的交接已经把导航做完了，人就在主线，
		// 只是起点已随状态清空、无从再导（ADR-0147 D1 修订注记第 2 条）。
		return '审查状态已清空，未做导航；要回到某条旧的会话分支时用 /tree。';
	}
	if (!input.shouldReturn) {
		// 未要求返回（中止 / 未收敛）：只有在状态仍 active 时旁支里才有可用出路。
		return input.onReviewBranch
			? '你仍在分支上，输入 /review-end（选「仅返回」）可返回主分支。'
			: '';
	}
	const why = {
		draft: '检测到输入草稿',
		busy: '会话仍在收尾（未空闲）',
		'nav-cancelled': '导航被取消',
		'nav-failed': '导航失败，详见日志',
	}[input.notReturnedBecause ?? 'nav-failed'];
	return `未自动返回（${why}）；输入 /review-end 选「仅返回」可回主分支。`;
}

/** `/review-end` 的三个选项（`END_REVIEW_OPTIONS` 的机器名） */
export type EndReviewAction = 'returnOnly' | 'returnAndFix' | 'returnAndSummarize';

export interface SummaryFailurePlan {
	/** 是否还要安排那一轮修复（`returnAndFix` 为真） */
	scheduleFix: boolean;
	/** 给用户的降级说明：必须点明发生了什么，不能静默换个落点 */
	notice: string;
}

/**
 * 总结失败后的降级计划（ADR-0147 D3 修订）。
 *
 * 降级只约束**落点**（导航不走总结），不丢该选项的第二个动作：`returnAndFix` 的修复任务
 * 不依赖总结，仍要安排——否则「返回并修复」被静默降成「仅返回」，用户点的那个动作没发生
 * 却没人告诉他。`returnAndSummarize` 反过来：总结已经失败，再排一轮总结没有意义。
 *
 * 抽成纯函数以便钉住这一条：这条分支的真实失败模式是「动作被静默丢掉」，
 * 只有断言「有第二个动作 + 通知里说清未生成总结」才能拦住。
 */
export function summaryFailurePlan(action: EndReviewAction, error: string): SummaryFailurePlan {
	if (action === 'returnAndFix') {
		return {
			scheduleFix: true,
			notice: `总结失败（${error}），已返回主分支并安排了后续修复任务（未生成总结）`,
		};
	}
	return { scheduleFix: false, notice: `总结失败（${error}），已返回主分支但未生成总结` };
}

/** 自定义审查指令的编辑器结果该落成什么（三态，见 `planInstructionsEdit()`） */
export type InstructionsEditPlan =
	{ kind: 'save'; text: string } | { kind: 'remove' } | { kind: 'noop' };

/**
 * `Enter` 打开的编辑器返回后要做什么。
 *
 * 三态必须分开，混成 `text?.trim()` 就会让「清空后确认」静默保留旧值：
 * `undefined` = 取消（不改）；空串 = 用户清空了内容（**移除**，与 `Space` 同一动作）；
 * 非空 = 保存。抽成纯函数以便不启动真实编辑器就把「清空 = 移除」钉住。
 */
export function planInstructionsEdit(
	before: string | undefined,
	text: string | undefined,
): InstructionsEditPlan {
	if (text === undefined) return { kind: 'noop' };
	if (text.trim()) return { kind: 'save', text };
	return before ? { kind: 'remove' } : { kind: 'noop' };
}
