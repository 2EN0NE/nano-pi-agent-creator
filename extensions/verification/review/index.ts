/**
 * Review Extension — 薄入口壳（工单 01：按需懒加载）
 *
 * 常驻职责只有四件（启动期零提示词/判定规则读取）：
 *   1. 注册循环报告的会话内条目渲染器；
 *   2. 会话恢复：活跃审查状态、设置与循环恢复点提示（只读轻量方案元数据）；
 *   3. 注册 `/review` 与 `/review-end` 两个命令；
 *   4. 首次真正执行命令时动态加载执行管线（`runtime.ts`）并缓存实例。
 *
 * 执行管线、选择器组件与各方案的 prompt.md / verdict.json 都在首次使用时才加载
 * （见 `profiles.ts` 的元数据与资源两级分离）。
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { attachCompactionTracker } from './compaction.js';
import { registerReportRenderer as registerDocReportRenderer } from './doc/report.js';
import { getActiveDocRun, isDocReviewRunning, restoreDocActive } from './doc/state.js';
import { registerLoopReportRenderer } from './report.js';
import {
	applyAllState,
	getReviewState,
	maybeHintRecoveryOnSessionStart,
	resetSessionRuntimeIfChanged,
	reviewState,
} from './state.js';
import type { ReviewRuntime } from './runtime.js';

export default function reviewExtension(pi: ExtensionAPI): void {
	// 循环报告作为会话内 custom entry 渲染（不参与 LLM 上下文，ADR-0146 D1）
	registerLoopReportRenderer(pi);
	// 压缩生命周期追踪（轻量，常驻；等待提示词前判断是否压缩中）
	attachCompactionTracker(pi);
	// 历史会话里的文稿评审报告卡（doc-review-report）也要能渲染
	registerDocReportRenderer(pi);

	let runtime: ReviewRuntime | undefined;
	const ensureRuntime = async (): Promise<ReviewRuntime> => {
		if (runtime) return runtime;
		const mod = await import('./runtime.js');
		runtime = mod.createReviewRuntime(pi);
		return runtime;
	};

	pi.on('session_start', async (event, ctx) => {
		resetSessionRuntimeIfChanged(ctx);
		applyAllState(ctx);
		restoreDocActive(ctx);
		return maybeHintRecoveryOnSessionStart(pi, ctx, event?.reason);
	});
	pi.on('session_tree', (_event, ctx) => {
		applyAllState(ctx);
		restoreDocActive(ctx);
	});

	pi.registerCommand('review', {
		description:
			'审查代码变更 / 分析测试覆盖 / 评审 ADR / 文稿评审（PR、未提交、分支、提交、某提交之后或文件夹）',
		handler: async (args, ctx) => {
			const rt = await ensureRuntime();
			await rt.handleReview(args, ctx);
		},
	});

	pi.registerCommand('review-end', {
		description: '完成评审并返回原位置（代码 / ADR / 测试 / 文稿统一收尾）',
		handler: async (args, ctx) => {
			// 兼容历史会话残留的旧 doc-review-session 活跃状态（工单 04）
			restoreDocActive(ctx);
			if (!ctx.hasUI) {
				ctx.ui.notify('/review-end 需要交互模式', 'error');
				return;
			}
			// 代码类评审（含循环）优先：活跃状态或循环运行中都交给 runtime 判定（运行中报「请等待完成」）
			if (
				reviewState.reviewLoopInProgress ||
				reviewState.reviewOriginId ||
				getReviewState(ctx)?.active
			) {
				const rt = await ensureRuntime();
				await rt.handleEndReview(args, ctx);
				return;
			}
			// 文稿评审分支（含运行中与兼容恢复的旧 doc-review-session）
			if (isDocReviewRunning() || getActiveDocRun()?.originId) {
				const { endDocReviewFlow } = await import('./doc/pipeline.js');
				await endDocReviewFlow(pi, ctx);
				return;
			}
			ctx.ui.notify('当前没有活跃的审查会话，无需执行 /review-end', 'info');
		},
	});
}
