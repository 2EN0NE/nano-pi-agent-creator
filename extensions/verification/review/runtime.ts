import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { BorderedLoader } from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import { appendFact, makeFact } from '@zenone/pi-journal';
import { selectPanel } from '@zenone/pi-tui-helpers';
import { randomUUID } from 'node:crypto';
import { renderReviewHelpText } from './command-help.js';
import {
	blockingBreakdown,
	loopPolicyPaths,
	readLoopPolicy,
	repoRootFor,
	setBlockingLevels,
	setMaxPasses,
	tallyBlocking,
	type BlockingLevel,
} from './config.js';
import { configSourceLabel, parseSettingArgs } from './settings.js';
import { appendLoopReport, type LoopOutcome, type LoopPassRecord } from './report.js';
import {
	REVIEW_LOOP_STATE_TYPE,
	type RecoveryFinishReason,
	type ReviewLoopRecoveryData,
} from './recovery.js';
import {
	REVIEW_ANCHOR_TYPE,
	REVIEW_STATE_TYPE,
	REVIEW_STATUS_KEY,
	LOOP_FIXING_MODE_LABELS,
	getLastCodeProfileId,
	setLastProfileId,
	getProfileSettings,
	isLoopModeExplicit,
	setReviewWidget,
	setLoopStatus,
	getReviewState,
	reviewState,
	persistReviewSettings,
	setProfileLoopFixingMode,
	setProfileCustomInstructions,
	abandonRecoveryPoint,
	captureAbandonCandidate,
	currentSessionId,
	evaluateCurrentRecovery,
	type LoopFixingMode,
} from './state.js';
import { analyzeBlocking, remainingLines } from './blocking.js';
import {
	DOC_REVIEW_OPTION_ID,
	getProfile,
	getDefaultProfile,
	getProfileMetas,
	hydrateProfile,
	type ReviewProfile,
} from './profiles.js';
import {
	degradeLoopTarget,
	buildFixHandoffMessage,
	SINGLE_COMMIT_LOOP_WHY,
	SINGLE_COMMIT_LOOP_HINT,
	isLoopCompatibleTarget,
	isTargetSupportedByProfile,
	buildReviewPrompt,
	composeFullPrompt,
	getUserFacingHint,
	loadProjectReviewGuidelines,
	type ReviewTarget,
} from './targets.js';
import {
	getCurrentBranch,
	getHeadSha,
	getPrInfo,
	checkoutPr,
	hasPendingChanges,
	parsePrReference,
} from './git.js';
import { isCompacting, waitForCompactionToSettle } from './compaction.js';
import {
	REVIEW_LANDING_BUSY_GRACE_MS,
	REVIEW_LANDING_IDLE_TIMEOUT_MS,
	REVIEW_PROMPT_SEND_ATTEMPTS,
	resolveErrorRetryDelaysMs,
} from './constants.js';
import {
	clipReason,
	collectTurnSnapshot,
	formatTurnSnapshot,
	getLastAssistantSnapshot,
	waitForLandedPromptNode,
	waitForLoopTurnToStart,
	waitForPromptLanded,
	waitForRetryCooldown,
	waitForSessionIdle,
	type AssistantSnapshot,
	type WaitForSessionIdleResult,
} from './turn.js';
import {
	findNewUserMessageId,
	labelReviewBranch,
	stripLegacyReviewLabels,
	type LabelReviewBranchOutcome,
} from './branch-label.js';
import {
	decideLoopLanding,
	returnedHint,
	summaryFailurePlan,
	type EndReviewAction,
	type NotReturnedReason,
} from './landing.js';
import { suppressRewindTreeRestore, navigateBackWithoutModel } from './rewind-bridge.js';
import { parseReviewPaths, showProfileSelector, showTargetSelector } from './selectors.js';

const log = createLogger('review');

/** 输出截断（`stopReason=length`）后的一次续写提示：要求基于已完成工作给精炼完整收尾，避免原样重跑。 */
const OUTPUT_TRUNCATED_CONTINUATION_PROMPTS: Record<'审查' | '修复', string> = {
	审查: '上一条回复因达到模型输出上限被截断（stopReason=length）。请基于已经完成的审查工作，直接输出精炼、完整的最终审查报告：保留所有阻塞级发现项与必要证据，不要重复已输出的长段内容，不要重新审查已完成的部分，严格遵循本次审查要求的输出格式并确保完整结束。',
	修复: '上一条回复因达到模型输出上限被截断（stopReason=length）。请基于已经完成的修复工作，用简短文字确认修复结果与剩余问题后结束回复；不要重复已输出的内容，不要再展开大段代码。',
};

/**
 * 同分支模型报错（`stopReason=error`）冷却后或 `/review resume` 回到原审查旁支后的续跑提示。
 *
 * Pi 在请求模型前会自动跳过 `stopReason=error` 的残缺 assistant 消息，但会完整保留
 * 之前所有工具调用与代码阅读结果；发一条短续跑提示即可原地继续，不必重新冷读 200K+ 上下文。
 */
const ERROR_RETRY_CONTINUATION_PROMPTS: Record<'审查' | '修复', string> = {
	审查: '上一轮模型调用因服务错误中断（之前已完成的工具调用与代码阅读上下文均已保留）。请直接基于已读取的内容继续完成本次审查，不要重复读取已经读过的文件；完成后按本次审查要求的格式输出完整审查报告。',
	修复: '上一轮模型调用因服务错误中断（之前已完成的工具调用与上下文均已保留）。请检查当前工作区改动进度，直接继续完成剩余阻塞问题的修复，不要重复已经完成的操作；完成后简述修复结果。',
};

/** 判断条目 id 是否适合作为 `navigateTree` 精准落点（user / custom_message 会回退到 parent 并回填编辑器）。 */
function isSafeDirectBranchLeaf(
	ctx: ExtensionContext,
	entryId: string | null | undefined,
): entryId is string {
	if (!entryId) return false;
	const entry = ctx.sessionManager.getEntry(entryId) as
		{ type?: string; message?: { role?: string } } | undefined;
	if (!entry) return false;
	if (entry.type === 'custom_message') return false;
	if (entry.type === 'message' && entry.message?.role === 'user') return false;
	return true;
}

export interface ReviewRuntime {
	handleReview(args: string | undefined, ctx: ExtensionCommandContext): Promise<void>;
	handleEndReview(args: string | undefined, ctx: ExtensionCommandContext): Promise<void>;
}

export function createReviewRuntime(pi: ExtensionAPI): ReviewRuntime {
	/**
	 * 一次审查启动的结果。三类必须分开：只有 `cancelled` 是用户意图（ADR-0147 D1「留人」），
	 * 抛异常 / 起点未定 / 状态残留都属基础设施故障，调用方要按 `infra-error` 处理
	 * （自动回主线并清状态），不能把它们记成用户中止。
	 */
	type ReviewStartResult = 'ok' | 'cancelled' | 'error';

	/** 打标任务序号：每次 executeReview 递增，旧的后台任务据此作废。 */
	let branchLabelTaskSeq = 0;

	/** 摘掉旧布局打在分叉点上的自身标签（ADR-0179 D2）；失败只告警不中断。 */
	function clearLegacyReviewLabel(
		ctx: ExtensionContext,
		entryId: string,
		profileId: string,
	): void {
		const existing = ctx.sessionManager.getLabel(entryId);
		const cleaned = stripLegacyReviewLabels(existing, profileId);
		if (cleaned === existing) return;
		try {
			pi.setLabel(entryId, cleaned);
			log.info(
				'Cleared legacy review label on fork point: label=%s kept=%s',
				String(existing),
				String(cleaned ?? '-'),
			);
		} catch (error) {
			log.warn('Clearing legacy review label failed: %s', String(error));
		}
	}

	/** 打标结果的日志口径（ADR-0179 D3：成功/超时/写入失败三种文案分开）。 */
	function logBranchLabelOutcome(outcome: LabelReviewBranchOutcome, label: string): void {
		if (outcome === 'labeled') log.info('Review branch labeled: label=%s', label);
		else if (outcome === 'timeout')
			log.warn('Review branch label skipped: branch did not grow in time (label=%s)', label);
		// 'set-label-failed' 的具体原因已由 labelReviewBranch 记录 warn，这里不重复。
	}

	/** 会话仍在 streaming 时的后台打标：不阻塞命令（ADR-0179 D1）。 */
	function scheduleBranchLabel(
		ctx: ExtensionContext,
		anchorId: string,
		profileId: string,
		label: string,
		getPromptNodeId: () => string | undefined,
	): void {
		const seq = branchLabelTaskSeq;
		log.info('Review branch label deferred: session busy (label=%s)', label);
		void (async () => {
			const outcome = await labelReviewBranch({
				label,
				// 作废判定必须放在取节点这一步：labelReviewBranch 一拿到 id 就立刻写标签，
				// 写在 await 之后的 seq 检查拦不住已经落盘的标签（旧标签会打到别的 user 消息上）。
				getPromptNodeId: () => (seq === branchLabelTaskSeq ? getPromptNodeId() : undefined),
				setLabel: (entryId, value) => pi.setLabel(entryId, value),
			});
			// 被新一轮 executeReview 取代则作废（陈旧任务此时已按超时返回，直接静默退出）。
			if (seq !== branchLabelTaskSeq) return;
			logBranchLabelOutcome(outcome, label);
			if (outcome === 'labeled') clearLegacyReviewLabel(ctx, anchorId, profileId);
		})();
	}

	/**
	 * 收尾落点的空闲等待：先给一小段宽限，仍忙且确认是旁支压缩（如 custom-compaction
	 * 在 agent_end 触发的主动压缩）则取消它再等一档；其他在途工作（用户刚提交的轮次 /
	 * 其他扩展的合法任务）不能中断，只能继续等。返回最后一次等待结果。
	 */
	async function waitLandingIdle(
		ctx: ExtensionContext,
		logLabel: string,
	): Promise<WaitForSessionIdleResult> {
		const grace = await waitSessionIdleWithStatus(
			ctx,
			'| review: 等待会话空闲以返回主分支…',
			logLabel,
			undefined,
			REVIEW_LANDING_BUSY_GRACE_MS,
		);
		if (!grace.timedOut) return grace;
		const compacting = isCompacting();
		if (compacting) {
			log.warn(
				'Loop landing: session still busy after %dms (compacting); aborting stray branch compaction before returning to origin',
				REVIEW_LANDING_BUSY_GRACE_MS,
			);
			ctx.abort();
		} else {
			log.info(
				'Loop landing: session still busy after %dms but not compacting; waiting up to %dms instead of aborting',
				REVIEW_LANDING_BUSY_GRACE_MS,
				REVIEW_LANDING_IDLE_TIMEOUT_MS,
			);
		}
		return waitSessionIdleWithStatus(
			ctx,
			'| review: 等待会话空闲以返回主分支…',
			compacting ? `${logLabel}:abort` : `${logLabel}:wait`,
			undefined,
			REVIEW_LANDING_IDLE_TIMEOUT_MS,
		);
	}

	/** 等待会话空闲并在等待期间驱动状态栏进度（供发提示词 / 收尾落点复用）。 */
	async function waitSessionIdleWithStatus(
		ctx: ExtensionContext,
		statusBase: string,
		logLabel: string,
		onWaitEnd?: () => void,
		timeoutMs?: number,
	): Promise<WaitForSessionIdleResult> {
		return waitForSessionIdle(ctx, {
			logLabel,
			timeoutMs,
			onWaitStart: () => {
				if (ctx.hasUI) ctx.ui.setStatus(REVIEW_STATUS_KEY, statusBase);
			},
			onWaitTick: (elapsedMs) => {
				if (ctx.hasUI) {
					ctx.ui.setStatus(
						REVIEW_STATUS_KEY,
						`${statusBase} ${Math.round(elapsedMs / 1000)}s`,
					);
				}
			},
			onWaitEnd: () => {
				if (!ctx.hasUI) return;
				if (onWaitEnd) onWaitEnd();
				else if (!reviewState.reviewLoopInProgress) {
					ctx.ui.setStatus(REVIEW_STATUS_KEY, undefined);
				}
			},
		});
	}

	/** 发送提示词前的快照（已见条目 id + 最近助手 id）；重试前就地重采样并回传外层 */
	interface PromptSnapshot {
		seenEntryIds: Set<string>;
		baselineAssistantId?: string;
	}

	/**
	 * 发送提示词并确认落盘（新 user 消息出现 / 进入 pending 队列）。
	 *
	 * `sendUserMessage` 在压缩中/会话忙时会静默丢弃（返回 void、无异常），只看调用返回
	 * 不足以证明送达；未落盘时等会话空闲后重试一次，仍失败则显式报错返回 'error'，
	 * 避免外层 `waitForLoopTurnToStart` 等到超时才报误导性的「轮次未在超时时间内启动」。
	 */
	async function sendPromptConfirmed(
		ctx: ExtensionContext,
		text: string,
		snapshot: PromptSnapshot,
		options: {
			logLabel: string;
			failureLabel: string;
			statusBase: string;
			onWaitEnd?: () => void;
			/** 重试前重采样了基线/条目集：通知外层更新「本轮启动」判据 */
			onSnapshotsReady?: (info: {
				baselineAssistantId?: string;
				seenEntryIds: ReadonlySet<string>;
			}) => void;
		},
	): Promise<'ok' | 'error'> {
		let sendError: string | undefined;
		const getPromptNodeId = () =>
			findNewUserMessageId(ctx.sessionManager.getEntries(), snapshot.seenEntryIds);
		for (let attempt = 1; attempt <= REVIEW_PROMPT_SEND_ATTEMPTS; attempt++) {
			if (attempt > 1) {
				log.warn(
					'%s not landed; retrying send (attempt %d/%d, label=%s)',
					options.failureLabel,
					attempt,
					REVIEW_PROMPT_SEND_ATTEMPTS,
					options.logLabel,
				);
				const retryIdle = await waitSessionIdleWithStatus(
					ctx,
					options.statusBase,
					`${options.logLabel}:retry`,
					options.onWaitEnd,
				);
				if (retryIdle.timedOut) break;
				// 首条提示词可能只是落盘晚于 landing 超时（输入钩子/鉴权较慢）：等空闲后先复查一次，
				// 但只认「内容匹配的新 user 节点」——等待期间用户/其他扩展产生的 user 消息或
				// pending 队列不能算本轮提示词已落盘（与 doc/pipeline 同口径）。
				if (await waitForLandedPromptNode(ctx, snapshot.seenEntryIds, text)) {
					log.info(
						'%s landed late; skipping retry send (attempt %d/%d, label=%s)',
						options.failureLabel,
						attempt,
						REVIEW_PROMPT_SEND_ATTEMPTS,
						options.logLabel,
					);
					return 'ok';
				}
				// 确认首条未送达、准备重发：等待期间可能有其他轮次推进，必须重采样基线/条目集，
				// 否则会把别人的 user/助手消息误判成本轮提示词已落盘或本轮响应。
				snapshot.baselineAssistantId = getLastAssistantSnapshot(ctx)?.id;
				snapshot.seenEntryIds = new Set(
					ctx.sessionManager.getEntries().map((entry) => entry.id),
				);
				options.onSnapshotsReady?.({
					baselineAssistantId: snapshot.baselineAssistantId,
					seenEntryIds: snapshot.seenEntryIds,
				});
			}
			try {
				await Promise.resolve(pi.sendUserMessage(text, { deliverAs: 'followUp' }));
			} catch (error) {
				sendError = error instanceof Error ? error.message : String(error);
				log.warn(
					'%s send failed (attempt %d/%d, label=%s): %s',
					options.failureLabel,
					attempt,
					REVIEW_PROMPT_SEND_ATTEMPTS,
					options.logLabel,
					sendError,
				);
				continue;
			}
			if (await waitForPromptLanded(ctx, getPromptNodeId)) return 'ok';
			log.warn(
				'%s did not land within timeout (attempt %d/%d, label=%s)',
				options.failureLabel,
				attempt,
				REVIEW_PROMPT_SEND_ATTEMPTS,
				options.logLabel,
			);
		}
		const detail = sendError
			? `${options.failureLabel}发送失败：${sendError}`
			: `${options.failureLabel}未能送达（会话忙或提示词被丢弃）`;
		log.error(
			'%s not landed after %d attempts (label=%s): %s',
			options.failureLabel,
			REVIEW_PROMPT_SEND_ATTEMPTS,
			options.logLabel,
			sendError ?? 'not landed',
		);
		ctx.ui.notify(detail, 'error');
		return 'error';
	}

	type TurnSettleResult =
		| { ok: true; snapshot: AssistantSnapshot }
		| { ok: false; outcome: 'output-truncated' | 'infra-error' | 'aborted'; detail: string };

	/**
	 * 在当前分支上发送一条续跑/续写提示并等待模型回合结束。
	 *
	 * 输出截断（`length`）一次性续写、模型报错（`error`）冷却后原地重试，以及 `/review resume`
	 * 跳回原审查旁支续跑三条路径共用同一原语（等压缩 → 等空闲 → 确认送达 → 等回合完成）。
	 */
	async function runSameBranchContinuationTurn(
		ctx: ExtensionCommandContext,
		opts: {
			prompt: string;
			logLabel: string;
			failureLabel: string;
			statusBase: string;
			previousAssistantId?: string;
			isSessionValid?: () => boolean;
			onSnapshotsReady?: (info: {
				baselineAssistantId?: string;
				seenEntryIds: ReadonlySet<string>;
			}) => void;
			onWaitEnd?: () => void;
		},
	): Promise<{ ok: true; snapshot: AssistantSnapshot } | { ok: false; detail: string }> {
		if (opts.isSessionValid?.() === false) {
			return { ok: false, detail: `${opts.failureLabel}前会话已切换` };
		}
		const compactionWait = await waitForCompactionToSettle({
			logLabel: opts.logLabel,
			onWaitStart: () => {
				if (ctx.hasUI)
					ctx.ui.setStatus(REVIEW_STATUS_KEY, `${opts.statusBase}（等待压缩…）`);
			},
			onWaitEnd: opts.onWaitEnd,
		});
		if (compactionWait.timedOut) {
			return { ok: false, detail: `${opts.failureLabel}等待上下文压缩超时` };
		}
		const idleWait = await waitSessionIdleWithStatus(
			ctx,
			opts.statusBase,
			opts.logLabel,
			opts.onWaitEnd,
		);
		if (idleWait.timedOut) {
			return { ok: false, detail: `${opts.failureLabel}等待会话空闲超时` };
		}
		if (opts.isSessionValid?.() === false) {
			return { ok: false, detail: `${opts.failureLabel}前会话已切换` };
		}
		let baselineAssistantId = opts.previousAssistantId ?? getLastAssistantSnapshot(ctx)?.id;
		let seenEntryIds = new Set(ctx.sessionManager.getEntries().map((entry) => entry.id));
		opts.onSnapshotsReady?.({ baselineAssistantId, seenEntryIds });
		const snapshot: PromptSnapshot = { seenEntryIds, baselineAssistantId };
		const sent = await sendPromptConfirmed(ctx, opts.prompt, snapshot, {
			logLabel: opts.logLabel,
			failureLabel: opts.failureLabel,
			statusBase: opts.statusBase,
			onWaitEnd: opts.onWaitEnd,
			onSnapshotsReady: (info) => {
				baselineAssistantId = info.baselineAssistantId ?? baselineAssistantId;
				seenEntryIds = new Set(info.seenEntryIds);
				opts.onSnapshotsReady?.({ baselineAssistantId, seenEntryIds });
			},
		});
		if (sent !== 'ok') {
			return { ok: false, detail: `${opts.failureLabel}未能送达` };
		}
		const started = await waitForLoopTurnToStart(ctx, baselineAssistantId, { seenEntryIds });
		if (!started) {
			return { ok: false, detail: `${opts.failureLabel}轮次未在超时时间内启动` };
		}
		await ctx.waitForIdle();
		const next = getLastAssistantSnapshot(ctx);
		if (!next || next.id === baselineAssistantId) {
			return { ok: false, detail: `读不到${opts.failureLabel}结果` };
		}
		return { ok: true, snapshot: next };
	}

	/**
	 * `/review resume` 在 `reviewing(N)` 且恢复点记录了 `branchLeafId` 时，尝试直接跳回原审查旁支
	 * 续跑（保住已读的 200K+ 代码上下文）。节点缺失或导航失败时返回 `'fallback'`，由调用方降级新起旁支。
	 */
	async function tryResumeReviewOnOriginalBranch(
		ctx: ExtensionCommandContext,
		opts: {
			profile: ReviewProfile;
			pass: number;
			maxPasses: number;
			blockingLevels: BlockingLevel[];
			resumeOriginId: string;
			branchLeafId: string;
			isSessionValid: () => boolean;
			writeCheckpoint: () => boolean;
			onBranchEntered?: () => void;
			onSnapshotsReady: (info: {
				baselineAssistantId?: string;
				seenEntryIds: ReadonlySet<string>;
			}) => void;
		},
	): Promise<
		| { kind: 'ok'; snapshot: AssistantSnapshot }
		| { kind: 'fallback' }
		| { kind: 'stop'; outcome: 'aborted' | 'infra-error'; detail: string }
	> {
		if (!isSafeDirectBranchLeaf(ctx, opts.branchLeafId)) {
			log.warn(
				'Resume branchLeafId=%s is missing or unsafe; falling back to fresh review branch',
				opts.branchLeafId,
			);
			ctx.ui.notify(`原审查旁支节点已不可达，将新起旁支重审第 ${opts.pass} 轮。`, 'warning');
			return { kind: 'fallback' };
		}
		const navToBranch = await navigateBackWithoutModel(ctx, opts.branchLeafId);
		if (!navToBranch.ok) {
			if (navToBranch.cancelled) {
				return { kind: 'stop', outcome: 'aborted', detail: '恢复原审查旁支的导航被取消' };
			}
			log.warn(
				'Resume branchLeafId=%s navigation failed (%s); falling back to fresh review branch',
				opts.branchLeafId,
				navToBranch.reason,
			);
			ctx.ui.notify(
				`无法回到原审查旁支（${navToBranch.reason}），将新起旁支重审第 ${opts.pass} 轮。`,
				'warning',
			);
			return { kind: 'fallback' };
		}
		if (!opts.isSessionValid()) {
			return { kind: 'stop', outcome: 'infra-error', detail: '恢复原审查旁支后会话已切换' };
		}
		reviewState.reviewOriginId = opts.resumeOriginId;
		reviewState.activeProfileId = opts.profile.id;
		setReviewWidget(ctx, true, opts.profile);
		pi.appendEntry(REVIEW_STATE_TYPE, {
			active: true,
			originId: opts.resumeOriginId,
			profileId: opts.profile.id,
			sessionId: currentSessionId(ctx),
		});
		if (!opts.writeCheckpoint()) {
			return {
				kind: 'stop',
				outcome: 'infra-error',
				detail: '恢复原审查旁支后无法写入恢复点',
			};
		}
		opts.onBranchEntered?.();
		log.info(
			'Loop review pass %d: resumed on original branch leaf=%s (origin=%s)',
			opts.pass,
			opts.branchLeafId,
			opts.resumeOriginId,
		);
		ctx.ui.notify(`已回到第 ${opts.pass} 轮审查旁支，保留已读上下文继续审查…`, 'info');
		const resumedTurn = await runSameBranchContinuationTurn(ctx, {
			prompt: ERROR_RETRY_CONTINUATION_PROMPTS.审查,
			logLabel: `loop-resume-branch:审查:p${opts.pass}`,
			failureLabel: '原旁支续跑提示词',
			statusBase: `| review:${opts.pass}/${opts.maxPasses} · 原旁支续跑审查中…`,
			isSessionValid: opts.isSessionValid,
			onSnapshotsReady: opts.onSnapshotsReady,
			onWaitEnd: () => {
				setLoopStatus(ctx, opts.profile, {
					pass: opts.pass,
					maxPasses: opts.maxPasses,
					stage: '审查',
					blockingLevels: opts.blockingLevels,
				});
			},
		});
		if (!resumedTurn.ok) {
			return { kind: 'stop', outcome: 'infra-error', detail: resumedTurn.detail };
		}
		return { kind: 'ok', snapshot: resumedTurn.snapshot };
	}

	/**
	 * 统一收口一轮审查/修复的模型响应：
	 * - `aborted`：立即按用户中止退出，不自动续跑；
	 * - `error`：留在当前旁支冷却退避（默认 30s → 60s，按 Esc 可中止）后发短续跑提示原地重试，
	 *   保留已读上下文与工具调用成果；耗尽仍报错再交外层按 `infra-error` 回主线；
	 * - `length`：同一分支尝试一次精炼收尾续写，仍截断则按 `output-truncated` 结束。
	 */
	async function settleLoopTurn(
		ctx: ExtensionCommandContext,
		opts: {
			phase: '审查' | '修复';
			pass: number;
			maxPasses: number;
			initial: AssistantSnapshot;
			isSessionValid: () => boolean;
			onSnapshotUpdate: (snapshot: AssistantSnapshot) => void;
			onSnapshotsReady?: (info: {
				baselineAssistantId?: string;
				seenEntryIds: ReadonlySet<string>;
			}) => void;
			onRestoreStatus: () => void;
		},
	): Promise<TurnSettleResult> {
		const retryDelays = resolveErrorRetryDelaysMs();
		let current = opts.initial;
		let errorAttempt = 0;
		let lengthContinued = false;
		let lastSource: 'initial' | 'error-retry' | 'length-continuation' = 'initial';

		for (;;) {
			if (current.stopReason === 'aborted') {
				const detail =
					lastSource === 'length-continuation'
						? `${opts.phase}续写被中止`
						: lastSource === 'error-retry'
							? `${opts.phase}原地重试被中止`
							: `${opts.phase}被中止`;
				return { ok: false, outcome: 'aborted', detail };
			}
			if (current.stopReason === 'error') {
				const reason = clipReason(current.errorMessage);
				if (errorAttempt >= retryDelays.length) {
					const retryNote =
						retryDelays.length > 0 ? `（已原地重试 ${retryDelays.length} 次）` : '';
					const prefix =
						lastSource === 'length-continuation'
							? `${opts.phase}续写时模型服务报错`
							: `${opts.phase}时模型服务报错${retryNote}`;
					return {
						ok: false,
						outcome: 'infra-error',
						detail: reason ? `${prefix}：${reason}` : prefix,
					};
				}
				const delayMs = retryDelays[errorAttempt]!;
				errorAttempt += 1;
				const totalRetries = retryDelays.length;
				const delaySec = Math.ceil(delayMs / 1000);
				log.warn(
					'Loop %s pass %d: model error (stopReason=error, attempt=%d/%d, cooldownMs=%d, reason=%s); staying on branch to retry',
					opts.phase,
					opts.pass,
					errorAttempt,
					totalRetries,
					delayMs,
					reason ?? '-',
				);
				ctx.ui.notify(
					`第 ${opts.pass} 轮${opts.phase}遇模型服务报错${reason ? `（${reason}）` : ''}，保留当前上下文，${delaySec}s 后原地重试（${errorAttempt}/${totalRetries}，按 Esc 可立即中止）。`,
					'warning',
				);
				const cooldown = await waitForRetryCooldown(ctx, delayMs, {
					logLabel: `loop-error-retry:${opts.phase}:p${opts.pass}:${errorAttempt}/${totalRetries}`,
					isSessionValid: opts.isSessionValid,
					onTick: (remainingMs) => {
						if (!ctx.hasUI) return;
						ctx.ui.setStatus(
							REVIEW_STATUS_KEY,
							`| review:${opts.pass}/${opts.maxPasses} · 模型报错，${Math.ceil(remainingMs / 1000)}s 后原地重试 (${errorAttempt}/${totalRetries}) [Esc中止]`,
						);
					},
				});
				if (cooldown.sessionChanged) {
					return { ok: false, outcome: 'infra-error', detail: '重试冷却期间会话已切换' };
				}
				if (cooldown.aborted) {
					return {
						ok: false,
						outcome: 'aborted',
						detail: `${opts.phase}报错退避重试被中止`,
					};
				}
				const statusBase = `| review:${opts.pass}/${opts.maxPasses} · ${opts.phase}原地重试中 (${errorAttempt}/${totalRetries})…`;
				if (ctx.hasUI) ctx.ui.setStatus(REVIEW_STATUS_KEY, statusBase);
				const retried = await runSameBranchContinuationTurn(ctx, {
					prompt: ERROR_RETRY_CONTINUATION_PROMPTS[opts.phase],
					logLabel: `loop-error-retry:${opts.phase}:p${opts.pass}:${errorAttempt}/${totalRetries}`,
					failureLabel: '原地重试提示词',
					statusBase,
					previousAssistantId: current.id,
					isSessionValid: opts.isSessionValid,
					onSnapshotsReady: opts.onSnapshotsReady,
					onWaitEnd: () => {
						if (ctx.hasUI) ctx.ui.setStatus(REVIEW_STATUS_KEY, statusBase);
					},
				});
				if (!retried.ok) {
					return { ok: false, outcome: 'infra-error', detail: retried.detail };
				}
				current = retried.snapshot;
				lastSource = 'error-retry';
				opts.onSnapshotUpdate(current);
				continue;
			}
			if (current.stopReason === 'length') {
				if (lengthContinued) {
					return {
						ok: false,
						outcome: 'output-truncated',
						detail: `${opts.phase}输出被截断（length，续写后仍超限）`,
					};
				}
				lengthContinued = true;
				log.warn(
					'Loop %s pass %d: output truncated (stopReason=length); attempting one-shot continuation',
					opts.phase,
					opts.pass,
				);
				const statusBase = `| review:${opts.pass}/${opts.maxPasses} · ${opts.phase}输出截断，续写中…`;
				const cont = await runSameBranchContinuationTurn(ctx, {
					prompt: OUTPUT_TRUNCATED_CONTINUATION_PROMPTS[opts.phase],
					logLabel: `loop-continuation:${opts.phase}`,
					failureLabel: '截断续写提示词',
					statusBase,
					previousAssistantId: current.id,
					isSessionValid: opts.isSessionValid,
					onSnapshotsReady: opts.onSnapshotsReady,
				});
				if (!cont.ok) {
					return { ok: false, outcome: 'infra-error', detail: cont.detail };
				}
				current = cont.snapshot;
				lastSource = 'length-continuation';
				opts.onSnapshotUpdate(current);
				continue;
			}
			if (lastSource === 'error-retry') {
				log.info(
					'Loop %s pass %d: same-branch error retry succeeded (attempt=%d/%d, stopReason=%s, chars=%d)',
					opts.phase,
					opts.pass,
					errorAttempt,
					retryDelays.length,
					current.stopReason ?? '-',
					current.text.length,
				);
			} else if (lastSource === 'length-continuation') {
				log.info(
					'Loop %s pass %d: continuation completed (stopReason=%s, chars=%d)',
					opts.phase,
					opts.pass,
					current.stopReason ?? '-',
					current.text.length,
				);
			}
			opts.onRestoreStatus();
			return { ok: true, snapshot: current };
		}
	}

	async function executeReview(
		ctx: ExtensionCommandContext,
		profile: ReviewProfile,
		target: ReviewTarget,
		useFreshSession: boolean,
		options?: {
			includeLocalChanges?: boolean;
			extraInstruction?: string;
			/**
			 * 显式指定「返回目标」（循环修复专供，ADR-0136 D3）。
			 *
			 * 缺省 = 取当前 leaf（`main` 模式：修复推进主线，返回目标跟着走）。
			 * `branch` 模式主线叶子在循环期间不动，必须传循环起点，否则返回目标会变成旁支末端。
			 */
			originOverride?: string;
			/**
			 * 审查分支在 /tree 里的标签；缺省用 profile id（循环传入带轮次的标签）。
			 *
			 * 落点是**审查旁支的第一个节点**，不是分叉点（ADR-0179 D1）。
			 */
			label?: string;
			/** 审查旁支已落位（导航后、发提示词前）；返回 false 中止启动 */
			onBranchReady?: (originId: string) => boolean | void;
			/** 会话身份守卫：返回 false 表示会话已切换，停止后续写入/发提示词 */
			isSessionValid?: () => boolean;
			/** 确认真正开始本次审查（全部可取消步骤已完成、即将发提示词）时回调 */
			onStart?: () => void;
			/** 压缩/空闲等待结束，发送提示词前回调：给出等待后的基线快照（外层循环据此判本轮启动） */
			onSnapshotsReady?: (info: {
				baselineAssistantId?: string;
				seenEntryIds: ReadonlySet<string>;
			}) => void;
			/** 压缩进行中等待时的状态栏文案（缺省为通用文案） */
			compactionWaitStatus?: string;
			/** 会话未空闲等待时的状态栏文案（缺省为通用文案） */
			idleWaitStatus?: string;
			/** 压缩/空闲等待结束（无论成败）后的回调：循环用它恢复轮次状态栏 */
			onCompactionWaitEnd?: () => void;
		},
	): Promise<ReviewStartResult> {
		profile = hydrateProfile(profile);
		// originOverride 存在 = 循环自己在管返回目标，此时残留的 reviewState.reviewOriginId 不是「另一轮审查」。
		if (reviewState.reviewOriginId && !options?.originOverride) {
			log.warn('executeReview blocked: review already in progress');
			ctx.ui.notify('已在审查中，请先使用 /review-end 结束', 'warning');
			return 'error';
		}
		const sessionValid = () => options?.isSessionValid?.() !== false;
		if (!sessionValid()) {
			log.warn('executeReview aborted: session changed');
			return 'error';
		}

		log.info(
			'Starting review: profile=%s, target=%s, freshSession=%s, options=%j',
			profile.id,
			target.type,
			useFreshSession,
			options,
		);
		log.debug('Review target details: %j', target);

		let reviewBranchAnchorId: string | undefined;
		if (useFreshSession) {
			let originId = options?.originOverride ?? ctx.sessionManager.getLeafId() ?? undefined;
			if (!originId) {
				pi.appendEntry(REVIEW_ANCHOR_TYPE, { createdAt: new Date().toISOString() });
				originId = ctx.sessionManager.getLeafId() ?? undefined;
			}
			if (!originId) {
				ctx.ui.notify('失败：无法确定审查起点', 'error');
				return 'error';
			}
			reviewState.reviewOriginId = originId;
			reviewState.activeProfileId = profile.id;

			const lockedOriginId = originId;

			const entries = ctx.sessionManager.getEntries();
			const firstUserMessage = entries.find(
				(e) => e.type === 'message' && e.message.role === 'user',
			);

			if (firstUserMessage) {
				const clearSuppress = suppressRewindTreeRestore(ctx);
				try {
					const result = await ctx.navigateTree(firstUserMessage.id, {
						summarize: false,
					});
					if (result.cancelled) {
						reviewState.reviewOriginId = undefined;
						return 'cancelled';
					}
					// 分叉点上可能留着旧布局（ADR-0179 之前）写的自身标签，摘除放到下方新标签落位
					// 之后（D2）；超时/写入失败时不摘，旧标签原样保留（ADR-0179 后果）。
					reviewBranchAnchorId = firstUserMessage.id;
				} catch (error) {
					reviewState.reviewOriginId = undefined;
					ctx.ui.notify(
						`启动评审失败：${error instanceof Error ? error.message : String(error)}`,
						'error',
					);
					return 'error';
				} finally {
					clearSuppress();
				}
				ctx.ui.setEditorText('');
			}

			reviewState.reviewOriginId = lockedOriginId;
			setReviewWidget(ctx, true, profile);
			if (!sessionValid()) {
				reviewState.reviewOriginId = undefined;
				log.warn('executeReview aborted before state write: session changed');
				return 'error';
			}
			pi.appendEntry(REVIEW_STATE_TYPE, {
				active: true,
				originId: lockedOriginId,
				profileId: profile.id,
				sessionId: currentSessionId(ctx),
			});
			if (options?.onBranchReady?.(lockedOriginId) === false) {
				log.warn('executeReview aborted after branch ready: hook declined');
				return 'error';
			}
		} else {
			reviewState.reviewOriginId = undefined;
			reviewState.activeProfileId = undefined;
		}

		const prompt = await buildReviewPrompt(pi, profile, target, {
			includeLocalChanges: options?.includeLocalChanges === true,
		});
		const hint = getUserFacingHint(profile, target);
		const projectGuidelines = profile.guidelinesFile
			? await loadProjectReviewGuidelines(ctx.cwd, profile.guidelinesFile)
			: null;

		let fullPrompt = composeFullPrompt(profile, prompt);

		const settings = getProfileSettings(profile.id);
		if (settings.customInstructions) {
			fullPrompt += `\n\nShared custom review instructions (applies to all reviews):\n\n${settings.customInstructions}`;
		}

		if (options?.extraInstruction?.trim()) {
			fullPrompt += `\n\nAdditional user-provided review instruction:\n\n${options.extraInstruction.trim()}`;
		}

		if (projectGuidelines) {
			fullPrompt += `\n\nThis project has additional instructions for code reviews:\n\n${projectGuidelines}`;
		}

		const modeHint = useFreshSession ? '（新分支）' : '';
		if (!sessionValid()) {
			log.warn('executeReview aborted before prompt send: session changed');
			return 'error';
		}
		options?.onStart?.();
		ctx.ui.notify(`开始${profile.verb}：${hint}${modeHint}`, 'info');

		// executeReview 里有多处 await（读 git diff / 项目规范文件）。若期间用户又发起了
		// 一轮对话，这里就处于 streaming；不带 deliverAs 会 throw（见 AGENTS.md #6）。
		// 空闲时 followUp 与不传等价，故恒带 followUp。
		// 提示词节点判据：只看**新增的 user 消息**（appendFact 的 custom 条目也会推进 leaf，
		// 但它在 /tree 默认视图里是隐藏的，不能当标签落点，ADR-0179 D1）。
		// 快照必须在压缩/空闲等待**之后**、发送之前取：等待期（最长 120s + 600s）里
		// 其它扩展的自动续跑或用户消息会产生新 user 消息，拿旧快照会把它们误判成
		// 「本轮提示词已落盘」并把分支标签打到错误节点（与 handoffFindingsToFixPass 同口径）。
		// 压缩进行中 `prompt()` 会抛错且被 pi 静默吞掉（sendUserMessage 返回 void）：
		// 发送提示词前必须等压缩收尾（工单 02 的竞态根因）。状态栏给出等待进度。
		const promptCompactionWait = await waitForCompactionToSettle({
			logLabel: `review-prompt:${profile.id}`,
			onWaitStart: () => {
				if (ctx.hasUI) {
					ctx.ui.setStatus(
						REVIEW_STATUS_KEY,
						options?.compactionWaitStatus ?? '| review: 等待上下文压缩完成…',
					);
				}
			},
			onWaitEnd: () => {
				if (!ctx.hasUI) return;
				if (options?.onCompactionWaitEnd) options.onCompactionWaitEnd();
				else if (!reviewState.reviewLoopInProgress) {
					ctx.ui.setStatus(REVIEW_STATUS_KEY, undefined);
				}
			},
		});
		if (promptCompactionWait.timedOut) {
			const detail = `等待上下文压缩超时（${promptCompactionWait.elapsedMs}ms）`;
			log.warn('Review prompt not sent: %s', detail);
			ctx.ui.notify(detail, 'error');
			return 'error';
		}
		// 会话空闲稳定窗口：agent_settled 派发期间 isIdle 会瞬时为真但 prompt() 被延后，
		// 其他扩展的自动续跑也会紧接着起新回合（线上事故：提示词被吞 → 15s 超时 infra-error）。
		const idleStatusBase = options?.idleWaitStatus ?? '| review: 等待会话空闲…';
		const promptIdleWait = await waitSessionIdleWithStatus(
			ctx,
			idleStatusBase,
			`review-prompt:${profile.id}`,
			options?.onCompactionWaitEnd,
		);
		if (promptIdleWait.timedOut) {
			const detail = `等待会话空闲超时（${promptIdleWait.elapsedMs}ms）`;
			log.warn('Review prompt not sent: %s', detail);
			ctx.ui.notify(detail, 'error');
			return 'error';
		}
		// 快照在等待之后、发送之前取（见上方注释）。
		const snapshot: PromptSnapshot = {
			seenEntryIds: new Set(ctx.sessionManager.getEntries().map((entry) => entry.id)),
			baselineAssistantId: getLastAssistantSnapshot(ctx)?.id,
		};
		options?.onSnapshotsReady?.({
			baselineAssistantId: snapshot.baselineAssistantId,
			seenEntryIds: snapshot.seenEntryIds,
		});
		const getPromptNodeId = () =>
			findNewUserMessageId(ctx.sessionManager.getEntries(), snapshot.seenEntryIds);
		const sent = await sendPromptConfirmed(ctx, fullPrompt, snapshot, {
			logLabel: `review-prompt:${profile.id}`,
			failureLabel: '评审提示词',
			statusBase: idleStatusBase,
			onWaitEnd: options?.onCompactionWaitEnd,
			onSnapshotsReady: options?.onSnapshotsReady,
		});
		if (sent !== 'ok') return 'error';
		// 发送成功后才记日志与 inject 事实：等待超时/未送达时提示词并未发出
		appendFact(
			pi,
			makeFact({
				kind: 'inject',
				writer: 'review',
				channel: 'command',
				mode: ctx.mode,
				// 只放锚点，不复制提示全文（ADR-0107：detail 不复制正文）
				detail: { route: 'review-prompt', target: target.type, profile: profile.id },
			}),
		);
		log.info(
			'Review prompt sent: profile=%s, hint=%s, prompt_len=%d, guidelines=%s',
			profile.id,
			hint,
			fullPrompt.length,
			projectGuidelines ? 'yes' : 'no',
		);
		if (reviewBranchAnchorId) {
			const label = options?.label ?? profile.id;
			branchLabelTaskSeq += 1;
			if (ctx.isIdle() || getPromptNodeId()) {
				// 提示词已落盘（或会话空闲）：同步打标，打完即返回。
				const outcome = await labelReviewBranch({
					label,
					getPromptNodeId,
					setLabel: (entryId, value) => pi.setLabel(entryId, value),
				});
				logBranchLabelOutcome(outcome, label);
				if (outcome === 'labeled') {
					// 新标签落位后才摘旧布局留在分叉点的自身标签（ADR-0179 D2）。
					clearLegacyReviewLabel(ctx, reviewBranchAnchorId, profile.id);
				}
			} else {
				// streaming 时 followUp 消息排队不落盘，不能阻塞命令（ADR-0179 D1）。
				scheduleBranchLabel(ctx, reviewBranchAnchorId, profile.id, label, getPromptNodeId);
			}
		}
		return 'ok';
	}

	type ParsedReviewArgs = {
		target: ReviewTarget | { type: 'pr'; ref: string } | null;
		extraInstruction?: string;
		fresh?: boolean;
		error?: string;
	};

	function tokenizeArgs(value: string): string[] {
		const tokens: string[] = [];
		let current = '';
		let quote: '"' | "'" | null = null;

		for (let i = 0; i < value.length; i++) {
			const char = value[i];
			if (quote) {
				if (char === '\\' && i + 1 < value.length) {
					current += value[i + 1];
					i += 1;
					continue;
				}
				if (char === quote) {
					quote = null;
					continue;
				}
				current += char;
				continue;
			}
			if (char === '"' || char === "'") {
				quote = char;
				continue;
			}
			if (/\s/.test(char)) {
				if (current.length > 0) {
					tokens.push(current);
					current = '';
				}
				continue;
			}
			current += char;
		}
		if (current.length > 0) tokens.push(current);
		return tokens;
	}

	function parseArgs(args: string | undefined): ParsedReviewArgs {
		if (!args?.trim()) return { target: null };

		const rawParts = tokenizeArgs(args.trim());
		const parts: string[] = [];
		let extraInstruction: string | undefined;
		let fresh = false;

		for (let i = 0; i < rawParts.length; i++) {
			const part = rawParts[i];
			if (part === '--fresh') {
				fresh = true;
				continue;
			}
			if (part === '--extra') {
				const next = rawParts[i + 1];
				if (!next) return { target: null, error: 'Missing value for --extra' };
				extraInstruction = next;
				i += 1;
				continue;
			}
			if (part.startsWith('--extra=')) {
				extraInstruction = part.slice('--extra='.length);
				continue;
			}
			parts.push(part);
		}

		if (parts.length === 0) return { target: null, extraInstruction, fresh };

		const subcommand = parts[0]?.toLowerCase();
		switch (subcommand) {
			case 'staged':
				return { target: { type: 'staged' }, extraInstruction, fresh };
			case 'uncommitted':
				return { target: { type: 'uncommitted' }, extraInstruction, fresh };
			case 'branch': {
				const branch = parts[1];
				if (!branch) return { target: null, extraInstruction, fresh };
				return { target: { type: 'baseBranch', branch }, extraInstruction, fresh };
			}
			case 'commit': {
				const sha = parts[1];
				if (!sha) return { target: null, extraInstruction, fresh };
				const title = parts.slice(2).join(' ') || undefined;
				return { target: { type: 'commit', sha, title }, extraInstruction, fresh };
			}
			case 'since': {
				const sha = parts[1];
				if (!sha) return { target: null, extraInstruction, fresh };
				const title = parts.slice(2).join(' ') || undefined;
				return { target: { type: 'sinceCommit', sha, title }, extraInstruction, fresh };
			}
			case 'folder': {
				const paths = parseReviewPaths(parts.slice(1).join(' '));
				if (paths.length === 0) return { target: null, extraInstruction, fresh };
				return { target: { type: 'folder', paths }, extraInstruction, fresh };
			}
			case 'pr': {
				const ref = parts[1];
				if (!ref) return { target: null, extraInstruction, fresh };
				return { target: { type: 'pr', ref }, extraInstruction, fresh };
			}
			default:
				return { target: null, extraInstruction, fresh };
		}
	}

	async function handlePrCheckout(
		ctx: ExtensionContext,
		ref: string,
	): Promise<ReviewTarget | null> {
		if (await hasPendingChanges(pi)) {
			ctx.ui.notify('无法检出 PR：你有未提交的变更，请先提交或暂存', 'error');
			return null;
		}
		const prNumber = parsePrReference(ref);
		if (!prNumber) {
			ctx.ui.notify('无效的 PR 引用，请输入编号或 GitHub PR URL', 'error');
			return null;
		}
		ctx.ui.notify(`正在获取 PR #${prNumber} 信息...`, 'info');
		const prInfo = await getPrInfo(pi, prNumber);
		if (!prInfo) {
			ctx.ui.notify(`未找到 PR #${prNumber}，请确认 gh 已认证且 PR 存在`, 'error');
			return null;
		}
		ctx.ui.notify(`正在检出 PR #${prNumber}...`, 'info');
		const checkoutResult = await checkoutPr(pi, prNumber);
		if (!checkoutResult.success) {
			ctx.ui.notify(`检出 PR 失败：${checkoutResult.error}`, 'error');
			return null;
		}
		ctx.ui.notify(`已检出 PR #${prNumber}（${prInfo.headBranch}）`, 'info');
		return {
			type: 'pullRequest',
			prNumber,
			baseBranch: prInfo.baseBranch,
			title: prInfo.title,
		};
	}

	async function runLoopFixingReview(
		ctx: ExtensionCommandContext,
		profile: ReviewProfile,
		target: ReviewTarget,
		mode: LoopFixingMode,
		extraInstruction?: string,
		options?: { recovery?: ReviewLoopRecoveryData; onStart?: () => void },
	): Promise<void> {
		profile = hydrateProfile(profile);
		if (reviewState.reviewLoopInProgress) {
			log.warn('runLoopFixingReview blocked: already running');
			ctx.ui.notify('循环修复正在进行中', 'warning');
			return;
		}
		if (mode === 'off') {
			log.warn('runLoopFixingReview called with mode=off; ignored');
			return;
		}

		const resumeRecovery = options?.recovery;

		// `branch` 模式的返回目标在循环开始时定死：修复全过程都关在旁支里，主线叶子一直没动，
		// 若每轮重新取 leaf（`main` 模式的做法）就会把「返回目标」记成旁支末端，`/review-end`
		// 会把人送回旁支而不是主线。恢复时沿用恢复点里的循环起点。
		const loopOriginId =
			mode === 'branch'
				? resumeRecovery
					? resumeRecovery.originId
					: (ctx.sessionManager.getLeafId() ?? undefined)
				: undefined;
		// 取不到起点就没法把返回目标钉死；不能让它静默退化成 `main` 语义（那会让「分支修复」
		// 这个标签与实际落点相反），故 fail fast（ADR-0136 D3）。
		if (mode === 'branch' && !loopOriginId) {
			log.error('Loop fixing (branch mode) cannot start: session leaf is unknown');
			ctx.ui.notify('分支修复无法开始：无法确定会话起点', 'error');
			return;
		}

		// 轮次上限是策略层配置（项目级 > 用户级 > 默认，ADR-0146 D4），不是常量。
		// 恢复时沿用恢复点里的策略快照，不随当前配置漂移（ADR-0189 D4）。
		const policy = readLoopPolicy();
		const maxPasses = resumeRecovery ? resumeRecovery.maxPasses : policy.maxPasses;
		const blockingLevels = resumeRecovery
			? [...resumeRecovery.blockingLevels]
			: [...policy.blockingLevels];
		log.info(
			'%s loop-fixing review: profile=%s, target=%s, mode=%s, max_iterations=%d (source=%s), blocking_levels=%s (source=%s)',
			resumeRecovery ? 'Resuming' : 'Starting',
			profile.id,
			target.type,
			mode,
			maxPasses,
			resumeRecovery ? 'snapshot' : policy.maxPassesSource,
			blockingLevels.join('/'),
			resumeRecovery ? 'snapshot' : policy.blockingLevelsSource,
		);
		if (extraInstruction) log.debug('Extra instruction: %s', extraInstruction);

		const loopSessionId = currentSessionId(ctx);
		const loopCwd = ctx.cwd;
		const loopRepoRoot = repoRootFor(ctx.cwd);
		const loopBranch = await getCurrentBranch(pi);
		const loopHeadSha = await getHeadSha(pi);
		const sessionMatches = () => currentSessionId(ctx) === loopSessionId;
		if (!sessionMatches()) {
			log.warn(
				'Loop fixing aborted locally before start: session changed (%s -> %s)',
				loopSessionId,
				currentSessionId(ctx),
			);
			return;
		}

		// 循环的事实全部在这里累积，报告只读这里（ADR-0146 D2：数字不采信模型自述）。
		const passes: LoopPassRecord[] = resumeRecovery
			? resumeRecovery.passes.map((record) => ({
					...record,
					counts: { ...record.counts },
					blockingLines: [...record.blockingLines],
				}))
			: [];
		const targetDegrades: string[] = resumeRecovery ? [...resumeRecovery.targetDegrades] : [];
		const branchLabels: string[] = resumeRecovery ? [...resumeRecovery.branchLabels] : [];
		let remaining: string[] = resumeRecovery ? [...resumeRecovery.remaining] : [];
		const runId = resumeRecovery ? resumeRecovery.runId : randomUUID();
		const resumedCount = resumeRecovery ? resumeRecovery.resumedCount + 1 : 0;
		let outcome: LoopOutcome | undefined;
		let failureDetail: string | undefined;
		let passNo = 0;
		let stage: '审查' | '修复' = '审查';
		const loopStartedAt = Date.now();
		let phaseStartedAt = Date.now();
		let phaseStage: '审查' | '修复' = '审查';
		let phaseBaselineAssistantId: string | undefined;
		let phaseGotAssistant: AssistantSnapshot | null = null;
		let latestRecovery: ReviewLoopRecoveryData | undefined = resumeRecovery
			? { ...resumeRecovery }
			: undefined;
		let sessionAborted = false;
		/** 当前轮次是否已真正发出过审查提示词（用于判定 `infra-error` 回主线前是否值得记录 `branchLeafId`） */
		let reviewPromptSentInPass = false;

		const buildPhaseRecovery = (
			status: 'reviewing' | 'fixing',
			recoveryPass: number,
			origin: string,
			snapshot?: {
				passes?: LoopPassRecord[];
				targetDegrades?: string[];
				branchLabels?: string[];
				remaining?: string[];
			},
		): ReviewLoopRecoveryData => ({
			v: 1,
			runId,
			status,
			pass: recoveryPass,
			profileId: profile.id,
			mode,
			target,
			...(extraInstruction !== undefined ? { extraInstruction } : {}),
			maxPasses,
			blockingLevels: [...blockingLevels],
			originId: origin,
			sessionId: loopSessionId,
			cwd: loopCwd,
			...(loopRepoRoot !== undefined ? { repoRoot: loopRepoRoot } : {}),
			branch: loopBranch,
			...(loopHeadSha !== undefined ? { headSha: loopHeadSha } : {}),
			passes: snapshot?.passes ?? [...passes],
			targetDegrades: snapshot?.targetDegrades ?? [...targetDegrades],
			branchLabels: snapshot?.branchLabels ?? [...branchLabels],
			remaining: snapshot?.remaining ?? [...remaining],
			resumedCount,
			savedAt: new Date().toISOString(),
		});

		const buildFinishedRecovery = (
			finishReason: RecoveryFinishReason,
			recoveryPass: number,
			originFallback: string | undefined,
			detail?: string,
		): ReviewLoopRecoveryData => ({
			v: 1,
			runId,
			status: 'finished',
			pass: recoveryPass,
			profileId: profile.id,
			mode,
			target,
			...(extraInstruction !== undefined ? { extraInstruction } : {}),
			maxPasses,
			blockingLevels: [...blockingLevels],
			originId:
				latestRecovery?.originId ?? originFallback ?? ctx.sessionManager.getLeafId() ?? '',
			sessionId: loopSessionId,
			cwd: loopCwd,
			...(loopRepoRoot !== undefined ? { repoRoot: loopRepoRoot } : {}),
			branch: loopBranch,
			...(loopHeadSha !== undefined ? { headSha: loopHeadSha } : {}),
			passes: [...passes],
			targetDegrades: [...targetDegrades],
			branchLabels: [...branchLabels],
			remaining: [...remaining],
			resumedCount,
			savedAt: new Date().toISOString(),
			finishReason,
			...(detail ? { failureDetail: detail } : {}),
		});

		const writeRecoveryPoint = (data: ReviewLoopRecoveryData, action: string): boolean => {
			if (!sessionMatches()) {
				sessionAborted = true;
				log.warn(
					'Skip recovery point write (%s): session changed (%s -> %s)',
					action,
					loopSessionId,
					currentSessionId(ctx),
				);
				return false;
			}
			if (!data.originId) {
				log.warn('Skip recovery point write (%s): originId is empty', action);
				return false;
			}
			pi.appendEntry(REVIEW_LOOP_STATE_TYPE, data);
			latestRecovery = data;
			log.info(
				'Recovery point %s: runId=%s status=%s pass=%d origin=%s branchLeaf=%s branch=%s resumedCount=%d finishReason=%s',
				action,
				data.runId,
				data.status,
				data.pass,
				data.originId,
				data.branchLeafId ?? '-',
				data.branch ?? '-',
				data.resumedCount,
				data.finishReason ?? '-',
			);
			return true;
		};

		const startPass = resumeRecovery
			? resumeRecovery.status === 'fixing'
				? resumeRecovery.pass >= maxPasses
					? undefined
					: resumeRecovery.pass + 1
				: resumeRecovery.pass
			: 1;
		if (resumeRecovery) {
			if (resumeRecovery.status === 'reviewing') {
				log.info(
					'Resume decision: %s review pass %d (runId=%s, origin=%s, branchLeaf=%s)',
					resumeRecovery.branchLeafId ? 'continue-on-branch' : 'redo',
					resumeRecovery.pass,
					runId,
					resumeRecovery.originId,
					resumeRecovery.branchLeafId ?? '-',
				);
			} else if (startPass === undefined) {
				log.info(
					'Resume decision: fixing pass %d reached maxPasses %d -> finalize not-converged (runId=%s)',
					resumeRecovery.pass,
					maxPasses,
					runId,
				);
			} else {
				log.info(
					'Resume decision: fixing interrupted at pass %d -> re-review workspace as pass %d (runId=%s)',
					resumeRecovery.pass,
					startPass,
					runId,
				);
			}
		}

		/** 记录停止原因：第一次调用决定结局，后续不再覆盖（工单 02：失败时同步落结构化现场日志） */
		const stop = (next: LoopOutcome, detail?: string): void => {
			if (outcome) return;
			outcome = next;
			failureDetail = detail;
			const elapsedMs = Date.now() - phaseStartedAt;
			if (next === 'infra-error' || next === 'aborted' || next === 'output-truncated') {
				const snapshot = collectTurnSnapshot(ctx, {
					baselineAssistantId: phaseBaselineAssistantId,
					gotAssistant: phaseGotAssistant,
				});
				log.error(
					'Loop stop [failure]: runId=%s pass=%d stage=%s outcome=%s failureDetail=%s elapsedMs=%d %s',
					runId,
					passNo,
					phaseStage,
					next,
					detail ?? '-',
					elapsedMs,
					formatTurnSnapshot(snapshot),
				);
			} else {
				log.info(
					'Loop stop: runId=%s pass=%d stage=%s outcome=%s elapsedMs=%d',
					runId,
					passNo,
					phaseStage,
					next,
					elapsedMs,
				);
			}
		};

		options?.onStart?.();
		reviewState.reviewLoopInProgress = true;
		setReviewWidget(ctx, Boolean(reviewState.reviewOriginId), profile);
		try {
			if (startPass === undefined) {
				passNo = resumeRecovery!.pass;
				stage = '修复';
				stop('not-converged');
				log.warn(
					'Loop fixing resume: budget exhausted at fixing pass %d/%d; finalizing not-converged',
					passNo,
					maxPasses,
				);
			} else {
				if (resumeRecovery) {
					ctx.ui.notify(
						`已恢复循环${profile.verb}（${LOOP_FIXING_MODE_LABELS[mode]}）：从第 ${startPass} 轮审查继续（生效等级 ${blockingLevels.join('/')}；上限 ${maxPasses} 轮）。`,
						'info',
					);
				} else {
					ctx.ui.notify(
						`循环${profile.verb}已启用（${LOOP_FIXING_MODE_LABELS[mode]}）：直至无阻塞发现项（生效等级 ${blockingLevels.join('/')}；上限 ${maxPasses} 轮）。`,
						'info',
					);
				}
			}

			if (startPass !== undefined) {
				for (let pass = startPass; pass <= maxPasses; pass++) {
					passNo = pass;
					stage = '审查';
					phaseStage = '审查';
					phaseStartedAt = Date.now();
					phaseGotAssistant = null;
					reviewPromptSentInPass = false;
					setLoopStatus(ctx, profile, { pass, maxPasses, stage, blockingLevels });
					let reviewBaselineAssistantId = getLastAssistantSnapshot(ctx)?.id;
					// 等待前的最后助手不算本轮基线：压缩/空闲等待期间可能有其他轮次推进，
					// 只有等待后 onSnapshotsReady 回传的基线可信；清零初值避免等待超时的
					// 失败现场日志误用旧基线，把别人的轮次算成本轮现场。
					phaseBaselineAssistantId = undefined;
					const completedPasses = passes.map((record) => ({
						...record,
						counts: { ...record.counts },
						blockingLines: [...record.blockingLines],
					}));
					const completedTargetDegrades = [...targetDegrades];
					const completedBranchLabels = [...branchLabels];
					const completedRemaining = [...remaining];
					// 有效目标可能因不可收敛而漂移（ADR-0106 D2/D4）：每轮都记一条，便于事后核对。
					const effectiveTarget = degradeLoopTarget(target, pass);
					if (effectiveTarget.type !== target.type) {
						targetDegrades.push(
							`pass ${pass}: ${target.type} → ${effectiveTarget.type}`,
						);
					}
					log.info(
						'Loop pass %d effective target: %s (original=%s)',
						pass,
						effectiveTarget.type,
						target.type,
					);
					const branchLabel = `${profile.id} p${pass}`;
					branchLabels.push(branchLabel);
					const passOriginOverride =
						mode === 'branch'
							? loopOriginId
							: resumeRecovery?.status === 'reviewing' && pass === resumeRecovery.pass
								? resumeRecovery.originId
								: undefined;
					let reviewSnapshot: AssistantSnapshot | null = null;
					const resumeBranchLeafId =
						resumeRecovery?.status === 'reviewing' && pass === resumeRecovery.pass
							? resumeRecovery.branchLeafId
							: undefined;
					let continuedOnOriginalBranch = false;
					if (resumeBranchLeafId) {
						const resumeOriginId =
							mode === 'branch' ? loopOriginId! : resumeRecovery!.originId;
						const resumed = await tryResumeReviewOnOriginalBranch(ctx, {
							profile,
							pass,
							maxPasses,
							blockingLevels,
							resumeOriginId,
							branchLeafId: resumeBranchLeafId,
							isSessionValid: sessionMatches,
							writeCheckpoint: () => {
								const checkpoint = buildPhaseRecovery(
									'reviewing',
									pass,
									resumeOriginId,
									{
										passes: completedPasses,
										targetDegrades: completedTargetDegrades,
										branchLabels: completedBranchLabels,
										remaining: completedRemaining,
									},
								);
								return writeRecoveryPoint(checkpoint, 'reviewing');
							},
							onBranchEntered: () => {
								reviewPromptSentInPass = true;
							},
							onSnapshotsReady: (info) => {
								reviewBaselineAssistantId = info.baselineAssistantId;
								phaseBaselineAssistantId = info.baselineAssistantId;
							},
						});
						if (resumed.kind === 'stop') {
							stop(resumed.outcome, resumed.detail);
							return;
						}
						if (resumed.kind === 'ok') {
							continuedOnOriginalBranch = true;
							reviewSnapshot = resumed.snapshot;
							phaseGotAssistant = reviewSnapshot;
						}
					}

					if (!continuedOnOriginalBranch) {
						let reviewSeenEntryIds = new Set(
							ctx.sessionManager.getEntries().map((entry) => entry.id),
						);
						const started = await executeReview(ctx, profile, effectiveTarget, true, {
							includeLocalChanges: true,
							extraInstruction,
							originOverride: passOriginOverride,
							label: branchLabel,
							isSessionValid: sessionMatches,
							compactionWaitStatus: `| review:${pass}/${maxPasses} · 等待上下文压缩完成…`,
							idleWaitStatus: `| review:${pass}/${maxPasses} · 等待会话空闲…`,
							onSnapshotsReady: (info) => {
								// 基线必须在压缩/空闲等待之后取：等待期间其他轮次的新助手/用户消息
								// 会被旧基线误判成「本轮已启动」或「本轮结果」
								reviewBaselineAssistantId = info.baselineAssistantId;
								phaseBaselineAssistantId = info.baselineAssistantId;
								reviewSeenEntryIds = new Set(info.seenEntryIds);
							},
							onCompactionWaitEnd: () => {
								setLoopStatus(ctx, profile, {
									pass,
									maxPasses,
									stage: '审查',
									blockingLevels,
								});
							},
							onBranchReady: (originId) => {
								const checkpoint = buildPhaseRecovery('reviewing', pass, originId, {
									passes: completedPasses,
									targetDegrades: completedTargetDegrades,
									branchLabels: completedBranchLabels,
									remaining: completedRemaining,
								});
								return writeRecoveryPoint(checkpoint, 'reviewing');
							},
						});
						if (started !== 'ok') {
							// 只有「导航被取消」是用户意图（ADR-0147 D1 留人）；其余（抛异常 / 起点未定 /
							// 状态残留）都是基础设施故障，必须回主线并清状态。
							if (started === 'cancelled')
								stop('aborted', '审查未能启动（导航已取消）');
							else stop('infra-error', '审查未能启动');
							return;
						}
						reviewPromptSentInPass = true;

						const reviewTurnStarted = await waitForLoopTurnToStart(
							ctx,
							reviewBaselineAssistantId,
							{ seenEntryIds: reviewSeenEntryIds },
						);
						if (!reviewTurnStarted) {
							stop('infra-error', '审查轮次未在超时时间内启动');
							return;
						}

						await ctx.waitForIdle();

						reviewSnapshot = getLastAssistantSnapshot(ctx);
						phaseGotAssistant = reviewSnapshot;
						if (!reviewSnapshot || reviewSnapshot.id === reviewBaselineAssistantId) {
							stop('infra-error', '读不到本轮审查结果');
							return;
						}
					}

					if (!reviewSnapshot) {
						stop('infra-error', '读不到本轮审查结果');
						return;
					}
					const settledReview = await settleLoopTurn(ctx, {
						phase: '审查',
						pass,
						maxPasses,
						initial: reviewSnapshot,
						isSessionValid: sessionMatches,
						onSnapshotUpdate: (next) => {
							phaseGotAssistant = next;
						},
						onSnapshotsReady: (info) => {
							phaseBaselineAssistantId = info.baselineAssistantId;
						},
						onRestoreStatus: () => {
							setLoopStatus(ctx, profile, {
								pass,
								maxPasses,
								stage: '审查',
								blockingLevels,
							});
						},
					});
					if (!settledReview.ok) {
						stop(settledReview.outcome, settledReview.detail);
						return;
					}
					reviewSnapshot = settledReview.snapshot;
					phaseGotAssistant = reviewSnapshot;

					const analysis = analyzeBlocking(reviewSnapshot.text, profile, {
						blockingLevels,
					});
					passes.push({
						pass,
						blocking: analysis.blocking,
						counts: analysis.counts,
						basis: analysis.basis,
						blockingLines: analysis.blockingLines,
					});
					// 「剩余条目」优先引用 P0/P1 原文；靠 verdict 词阻塞时退回 P2/P3 行原文，
					// 否则报告会一边说「未收敛」一边说「剩余 0 条」（见 remainingLines）。
					remaining = remainingLines(analysis);

					if (!analysis.blocking) {
						stop('converged');
						log.info(
							'Loop fixing complete: no blocking findings remain after %d passes (basis=%s)',
							pass,
							analysis.basis,
						);
						return;
					}

					log.info(
						'Loop fixing pass %d: blocking findings found (%s, basis=%s), fix iteration starting',
						pass,
						blockingBreakdown(analysis.counts, blockingLevels),
						analysis.basis,
					);
					// 靠 verdict 词阻塞的那一轮没有 `[Pn]` 标签行，计数为 0——报「共 0 条」会与
					// 「发现阻塞项」自相矛盾，故改说判定依据；「生效等级无可引用条目」而不是
					// 「无可引用条目」：等级调窄时报告里可能有 P2/P3 行，只是它们不拦收敛，
					// 说成「模型没打标签」会把排查引到错方向（D10）。
					const tally = tallyBlocking(analysis.counts, blockingLevels, analysis.basis);
					// 提示文案交给 handoff 在导航之后发：main 模式的 `navigateTree(originId)` 会清空
					// 聊天区（pi interactive-mode.js），在这里先 notify 会被立刻抹掉。
					const fixNotice = tally.verdictOnly
						? `第 ${pass} 轮审查判定为阻塞（依据 verdict，生效等级无可引用的 [Pn] 条目），开始修复…`
						: `第 ${pass} 轮审查发现阻塞项（共 ${tally.blocked} 条：${tally.breakdown}），开始修复…`;

					stage = '修复';
					phaseStage = '修复';
					phaseStartedAt = Date.now();
					phaseGotAssistant = null;
					setLoopStatus(ctx, profile, {
						pass,
						maxPasses,
						stage,
						counts: analysis.counts,
						blockingLevels,
						basis: analysis.basis,
					});
					let fixBaselineAssistantId = getLastAssistantSnapshot(ctx)?.id;
					// 同审查轮：等待前的最后助手可能是别人的轮次，基线只由
					// onSnapshotsReady 在压缩/空闲等待后回传；先清零避免超时日志误用旧基线。
					phaseBaselineAssistantId = undefined;
					const originId = getActiveReviewOrigin(ctx);
					if (!originId) {
						stop('infra-error', '审查起点丢失，无法返回修复');
						return;
					}
					let fixSeenEntryIds = new Set(
						ctx.sessionManager.getEntries().map((entry) => entry.id),
					);
					const handedOff = await handoffFindingsToFixPass(
						ctx,
						profile,
						originId,
						reviewSnapshot.text,
						mode,
						fixNotice,
						() => {
							const checkpoint = buildPhaseRecovery('fixing', pass, originId);
							return writeRecoveryPoint(checkpoint, 'fixing');
						},
						{
							statusText: `| review:${pass}/${maxPasses} · 等待上下文压缩完成…`,
							idleStatusText: `| review:${pass}/${maxPasses} · 等待会话空闲…`,
							onSnapshotsReady: (info) => {
								// 同审查轮：基线必须在压缩/空闲等待之后取
								fixBaselineAssistantId = info.baselineAssistantId;
								phaseBaselineAssistantId = info.baselineAssistantId;
								fixSeenEntryIds = new Set(info.seenEntryIds);
							},
							onEnd: () => {
								setLoopStatus(ctx, profile, {
									pass,
									maxPasses,
									stage: '修复',
									counts: analysis.counts,
									blockingLevels,
									basis: analysis.basis,
								});
							},
						},
					);
					if (handedOff === 'cancelled') {
						stop('aborted', '返回修复的导航被取消');
						return;
					}
					if (handedOff !== 'ok') {
						stop('infra-error', '返回修复失败');
						return;
					}

					const fixTurnStarted = await waitForLoopTurnToStart(
						ctx,
						fixBaselineAssistantId,
						{ seenEntryIds: fixSeenEntryIds },
					);
					if (!fixTurnStarted) {
						stop('infra-error', '修复轮次未在超时时间内启动');
						return;
					}

					await ctx.waitForIdle();

					let fixSnapshot = getLastAssistantSnapshot(ctx);
					phaseGotAssistant = fixSnapshot;
					if (!fixSnapshot || fixSnapshot.id === fixBaselineAssistantId) {
						stop('infra-error', '读不到本轮修复结果');
						return;
					}
					const settledFix = await settleLoopTurn(ctx, {
						phase: '修复',
						pass,
						maxPasses,
						initial: fixSnapshot,
						isSessionValid: sessionMatches,
						onSnapshotUpdate: (next) => {
							phaseGotAssistant = next;
						},
						onSnapshotsReady: (info) => {
							phaseBaselineAssistantId = info.baselineAssistantId;
						},
						onRestoreStatus: () => {
							setLoopStatus(ctx, profile, {
								pass,
								maxPasses,
								stage: '修复',
								counts: analysis.counts,
								blockingLevels,
								basis: analysis.basis,
							});
						},
					});
					if (!settledFix.ok) {
						stop(settledFix.outcome, settledFix.detail);
						return;
					}
					fixSnapshot = settledFix.snapshot;
					phaseGotAssistant = fixSnapshot;
				}

				// 跑到上限仍未收敛：第三态（ADR-0146 D7）。
				stop('not-converged');
				log.warn('Loop fixing hit safety limit: %d passes', maxPasses);
			}
		} catch (error) {
			// 未预期异常（`executeReview` / `navigateTree` 抛出）只能在这里归类：
			// 不能与「用户中止」共用 outcome，否则一次崩溃在审计里被写成用户意图。
			// 记完就重新抛出——本层不是能安全恢复的边界。
			const reason = clipReason(error instanceof Error ? error.message : String(error));
			log.error('Loop fixing crashed: %s', reason ?? String(error));
			stop('infra-error', reason ? `循环内部异常：${reason}` : '循环内部异常');
			throw error;
		} finally {
			// 所有 return 路径都已 `stop(...)`；此处仍可能为空（异常从 `stop` 之前的
			// 极早期抛出），按基础设施故障记，**不得**回落到 `aborted`。
			const finalOutcome: LoopOutcome = outcome ?? 'infra-error';
			if (!sessionMatches()) {
				sessionAborted = true;
				log.warn(
					'Loop fixing review ended after session change: runId=%s outcome=%s; skip navigation/report writes',
					runId,
					finalOutcome,
				);
			}
			log.info(
				'Loop fixing review ended: profile=%s, target=%s, mode=%s, outcome=%s, passes=%d, failureDetail=%s, elapsedMs=%d',
				profile.id,
				target.type,
				mode,
				finalOutcome,
				passes.length,
				failureDetail ?? '-',
				Date.now() - loopStartedAt,
			);

			let originId: string | undefined;
			let returned = false;
			let shouldReturn = false;
			let notReturnedBecause: NotReturnedReason | undefined;
			let resumable = false;
			/** 回主线前的旁支叶子 id：若审查轮已发出提示词后因基础设施故障回主线，记入恢复点供 `/review resume` 跳回原旁支 */
			let failedReviewBranchLeafId: string | undefined;

			if (!sessionAborted) {
				// 收敛与基础设施故障都把人送回主线（ADR-0147 D1）；中止与未收敛留人。
				// D2 的前置条件：**空闲且没有正在编辑的内容**才自动导航，否则降级为提示——
				// 用户正在输入时把他挪走会丢草稿，而 try 块内抛错时轮次也可能还没收尾。
				originId = getActiveReviewOrigin(ctx);
				if (
					finalOutcome === 'infra-error' &&
					reviewPromptSentInPass &&
					latestRecovery?.status === 'reviewing'
				) {
					const preLandingLeaf = ctx.sessionManager.getLeafId();
					if (
						isSafeDirectBranchLeaf(ctx, preLandingLeaf) &&
						preLandingLeaf !== latestRecovery.originId
					) {
						failedReviewBranchLeafId = preLandingLeaf;
					}
				}
				const landingInput = {
					outcome: finalOutcome,
					originId,
					hasDraft: () => ctx.hasUI && Boolean(ctx.ui.getEditorText().trim()),
					isIdle: () => ctx.isIdle(),
				};
				let landing = decideLoopLanding(landingInput);
				if (landing.shouldReturn && landing.notReturnedBecause === 'busy' && originId) {
					// 收尾瞬间可能撞上 agent_settled 派发窗口 / 其他扩展的自动续跑：等会话空闲
					// 后再判定，避免跳过返回主线、让报告落在旁支（线上事故：旧总结不可见）。
					await waitLandingIdle(ctx, 'loop-landing');
					landing = decideLoopLanding(landingInput);
				}
				shouldReturn = landing.shouldReturn;
				notReturnedBecause = landing.notReturnedBecause;

				if (shouldReturn && originId && !notReturnedBecause) {
					let nav = await navigateBackWithoutModel(ctx, originId);
					if (!nav.ok && !nav.cancelled && (isCompacting() || !ctx.isIdle())) {
						// 判定空闲与真正导航之间仍可能被并发启动的压缩插进来（pi 的 navigateTree
						// 会在入口拒绝并抛错）：等待空闲/取消旁支压缩后再重试一次，避免落点失败留旁支。
						log.warn(
							'Loop landing: navigation refused while session busy (compacting=%s); waiting before retry',
							isCompacting(),
						);
						await waitLandingIdle(ctx, 'loop-landing:nav-retry');
						// 等待可能持续数十秒，期间用户可能开始输入草稿：落点前置条件必须重判（ADR-0147 D2）。
						const recheck = decideLoopLanding(landingInput);
						if (recheck.notReturnedBecause)
							notReturnedBecause = recheck.notReturnedBecause;
						else if (recheck.shouldReturn)
							nav = await navigateBackWithoutModel(ctx, originId);
					}
					returned = nav.ok;
					if (!nav.ok && !notReturnedBecause)
						notReturnedBecause = nav.cancelled ? 'nav-cancelled' : 'nav-failed';
				}
				if (!sessionMatches()) {
					sessionAborted = true;
					log.warn(
						'Loop fixing review ended after session change during landing: runId=%s',
						runId,
					);
				}
			}

			if (!sessionAborted) {
				if (shouldReturn && returned) clearReviewState(ctx);

				if (finalOutcome === 'converged' || finalOutcome === 'not-converged') {
					writeRecoveryPoint(
						buildFinishedRecovery(finalOutcome, passNo, originId),
						'finished',
					);
				} else if (finalOutcome === 'output-truncated') {
					// 输出截断不原样可恢复：写 finished 终态，避免 `/review resume` 重跑同一轮再次撞上限。
					writeRecoveryPoint(
						buildFinishedRecovery('output-truncated', passNo, originId, failureDetail),
						'finished',
					);
				} else if (finalOutcome === 'infra-error' && returned && latestRecovery) {
					// 基础设施故障自动回主线后，原旁支的恢复点从主线读不到；
					// 在落点分支补写当前最新阶段恢复点（ADR-0189 D2），
					// 审查轮已发过提示词时同时记录原旁支叶子 `branchLeafId`，供 `/review resume` 跳回原旁支继续。
					const { branchLeafId: _ignoredOldLeaf, ...baseRecovery } = latestRecovery;
					writeRecoveryPoint(
						{
							...baseRecovery,
							...(failedReviewBranchLeafId
								? { branchLeafId: failedReviewBranchLeafId }
								: {}),
							savedAt: new Date().toISOString(),
						},
						'landing-copy',
					);
				}
				resumable =
					(finalOutcome === 'aborted' || finalOutcome === 'infra-error') &&
					Boolean(latestRecovery);

				if (!sessionAborted && !sessionMatches()) {
					sessionAborted = true;
					log.warn(
						'Loop fixing review ended after session change before report: runId=%s',
						runId,
					);
				}
				if (!sessionAborted) {
					// 报告在所有退出路径产出（ADR-0146 D7）。放在导航之后：分支模式下它必须落在主线上。
					appendLoopReport(pi, {
						profileId: profile.id,
						mode,
						outcome: finalOutcome,
						passesUsed: passes.length,
						maxPasses,
						passes,
						remaining,
						targetDegrades,
						branchLabels,
						blockingLevels: [...blockingLevels],
						failureDetail,
						runId,
						resumedCount,
						resumable,
					});
					log.info(
						'Loop report appended: runId=%s outcome=%s passes=%d resumable=%s resumedCount=%d',
						runId,
						finalOutcome,
						passes.length,
						resumable,
						resumedCount,
					);
				}
			}

			ctx.ui.setStatus(REVIEW_STATUS_KEY, undefined);
			reviewState.reviewLoopInProgress = false;
			if (sessionAborted) {
				reviewState.reviewOriginId = undefined;
				reviewState.activeProfileId = undefined;
				setReviewWidget(ctx, false, getDefaultProfile());
			} else {
				setReviewWidget(ctx, Boolean(reviewState.reviewOriginId), profile);

				// 出路提示必须覆盖「本该自动返回却没返回」的情况（有草稿 / 忙 / 导航失败），
				// 且要说出**真实原因**：把导航失败说成「检测到输入草稿」会把人引向错误的排查方向。
				// `onReviewBranch` 用导航前的 originId：它就是「审查状态当时还在不在」。
				const branchHint = returnedHint({
					returned,
					onReviewBranch: Boolean(originId),
					shouldReturn,
					notReturnedBecause,
				});
				const reportHint = '报告已记入会话（不进入上下文）。';
				const resumeHint = resumable ? '恢复点已保存：输入 /review resume 可继续。' : '';

				switch (finalOutcome) {
					case 'converged':
						ctx.ui.notify(
							`循环修复完成：无阻塞问题（${passes.length}/${maxPasses} 轮）。${branchHint}${reportHint}`,
							'info',
						);
						break;
					case 'not-converged': {
						// 靠 verdict 词阻塞的那一轮没有标签行可引用——不能说「仍有 0 条」，
						// 那会让「未收敛」读成「没问题」；反之也不能把 P2/P3 原文叫「阻塞项」
						// （它们按 D3/D10 的定义恰好不阻塞），故统一说「未修复条目」。
						const rest =
							remaining.length > 0
								? `仍有 ${remaining.length} 条未修复条目`
								: '结论仍为阻塞（最后一轮没给出可引用的 [Pn] 条目）';
						ctx.ui.notify(
							`循环修复未收敛：跑满 ${maxPasses} 轮后${rest}。${branchHint}${reportHint}重跑 /review 可再来一轮。`,
							'warning',
						);
						break;
					}
					case 'infra-error':
						ctx.ui.notify(
							`循环修复失败（第 ${passNo} 轮${stage}）：${failureDetail ?? '未知原因'}。工作区改动已保留。${branchHint}${reportHint}${resumeHint}`,
							'error',
						);
						break;
					case 'output-truncated':
						ctx.ui.notify(
							`循环修复因输出截断停止（第 ${passNo} 轮${stage}）：${failureDetail ?? '模型输出达到上限'}。建议换用输出上限更大的模型，或缩小审查范围后重新 /review（不会原样重跑同一轮）。${branchHint}${reportHint}`,
							'warning',
						);
						break;
					case 'aborted':
						ctx.ui.notify(
							`循环修复已中止（第 ${passNo} 轮${stage}）。${branchHint}${reportHint}${resumeHint}`,
							'warning',
						);
						break;
				}
			}
		}
	}

	/**
	 * 「仅返回」必须自己声明不需要模型：模型服务挂着时，另外两个选项都会失败一次，
	 * 而用户此刻最需要的是**确定能出去**的那一条（ADR-0147 D3）。
	 */
	const END_REVIEW_LABELS = {
		returnOnly: '仅返回（不需要模型）',
		fix: '返回并修复发现项',
		summarize: '返回并总结',
	} as const;
	const END_REVIEW_OPTIONS = [
		END_REVIEW_LABELS.returnOnly,
		END_REVIEW_LABELS.fix,
		END_REVIEW_LABELS.summarize,
	] as const;
	type EndReviewActionResult = 'ok' | 'cancelled' | 'error';
	type EndReviewActionOptions = {
		showSummaryLoader?: boolean;
		notifySuccess?: boolean;
	};

	function getActiveReviewOrigin(ctx: ExtensionContext): string | undefined {
		if (reviewState.reviewOriginId) return reviewState.reviewOriginId;

		const state = getReviewState(ctx);
		if (state?.active && state.originId) {
			reviewState.reviewOriginId = state.originId;
			if (state.profileId) reviewState.activeProfileId = state.profileId;
			return reviewState.reviewOriginId;
		}

		if (state?.active) {
			setReviewWidget(ctx, false, getDefaultProfile());
			pi.appendEntry(REVIEW_STATE_TYPE, { active: false });
			ctx.ui.notify(
				'Review state was missing origin info; cleared review status.',
				'warning',
			);
		}

		return undefined;
	}

	function clearReviewState(ctx: ExtensionContext) {
		// 循环进行中（main 交接）只清状态条目，widget 由循环下一轮/收尾接管，避免中途消失。
		if (!reviewState.reviewLoopInProgress) setReviewWidget(ctx, false, getDefaultProfile());
		reviewState.reviewOriginId = undefined;
		reviewState.activeProfileId = undefined;
		pi.appendEntry(REVIEW_STATE_TYPE, { active: false });
	}

	function currentProfile(): ReviewProfile {
		return hydrateProfile(getProfile(reviewState.activeProfileId ?? getLastCodeProfileId()));
	}

	async function navigateWithSummary(
		ctx: ExtensionCommandContext,
		profile: ReviewProfile,
		originId: string,
		showLoader: boolean,
	): Promise<{ cancelled: boolean; error?: string } | null> {
		if (showLoader && ctx.hasUI) {
			// dialog-source: human 命令入口：/review 面板导航，仅人类主动调用（ADR-0161 B 类）
			return ctx.ui.custom<{ cancelled: boolean; error?: string } | null>(
				(tui, theme, _kb, done) => {
					const loader = new BorderedLoader(
						tui,
						theme,
						`正在返回并总结 ${profile.label} 分支…`,
					);
					// Esc 必须真的中止在途的分支总结（与 pi 内置 /tree 同款：`abortBranchSummary()`）。
					// 只 done(null) 的话 loader 关了、`navigateTree` 仍在后台跑完并切回主线：
					// 期间重试 /review-end 会撞 pi 的「Wait for the current … tree navigation」
					// 守卫；跑完后广播的 session_tree 又会因 REVIEW_STATE 写在审查旁支上而把
					// reviewState.reviewOriginId 清掉 → `/review-end` 答「当前没有活跃的审查会话」，人回不去了。
					loader.onAbort = () => {
						ctx.abort();
						done(null);
					};

					// 总结导航同样会触发 pi-rewind 的 session_before_tree/session_tree：
					// 打开审查分支与返回原分支都不应触发 rewind 的文件回滚（与 ADR-0095
					// 一致，不依赖 rewind 端对 summarize 事件的内部豁免）。
					const clearSuppress = suppressRewindTreeRestore(ctx);
					ctx.navigateTree(originId, {
						summarize: true,
						customInstructions: profile.prompts.get('summary')!,
						replaceInstructions: true,
					})
						.then(done)
						.catch((err) =>
							done({
								cancelled: false,
								error: err instanceof Error ? err.message : String(err),
							}),
						)
						.finally(clearSuppress);

					return loader;
				},
			);
		}

		const clearSuppress = suppressRewindTreeRestore(ctx);
		try {
			return await ctx.navigateTree(originId, {
				summarize: true,
				customInstructions: profile.prompts.get('summary')!,
				replaceInstructions: true,
			});
		} catch (error) {
			return {
				cancelled: false,
				error: error instanceof Error ? error.message : String(error),
			};
		} finally {
			clearSuppress();
		}
	}

	/**
	 * 安排一轮修复：注入 fix 提示词（不需要模型总结）。
	 *
	 * `returnAndFix` 与它的降级路径共用：总结失败不代表用户要的「修复」也该作废，
	 * 而 fix 提示词本来就不依赖总结。
	 */
	function scheduleFixPass(
		ctx: ExtensionCommandContext,
		profile: ReviewProfile,
		action: EndReviewAction,
	): void {
		appendFact(
			pi,
			makeFact({
				kind: 'inject',
				writer: 'review',
				channel: 'command',
				mode: ctx.mode,
				detail: { route: 'review-fix-prompt', action, profile: profile.id },
			}),
		);
		pi.sendUserMessage(profile.prompts.get('fix')!, { deliverAs: 'followUp' });
	}

	async function executeEndReviewAction(
		ctx: ExtensionCommandContext,
		action: EndReviewAction,
		options: EndReviewActionOptions = {},
	): Promise<EndReviewActionResult> {
		const originId = getActiveReviewOrigin(ctx);
		if (!originId) {
			if (!getReviewState(ctx)?.active) {
				ctx.ui.notify('不在审查分支中（未使用新分支，或审查在当前会话中进行）', 'info');
			}
			return 'error';
		}

		const profile = currentProfile();
		const notifySuccess = options.notifySuccess ?? true;
		const recoveryToAbandon = captureAbandonCandidate(ctx);
		const abandonRecoveryAfterExit = () => {
			if (recoveryToAbandon) abandonRecoveryPoint(pi, ctx, recoveryToAbandon, '/review-end');
		};

		if (action === 'returnOnly') {
			const nav = await navigateBackWithoutModel(ctx, originId);
			if (!nav.ok) {
				ctx.ui.notify(
					nav.cancelled
						? '导航已取消，如需重试请再次输入 /review-end'
						: `返回失败：${nav.reason}`,
					nav.cancelled ? 'info' : 'error',
				);
				return nav.cancelled ? 'cancelled' : 'error';
			}

			clearReviewState(ctx);
			abandonRecoveryAfterExit();
			if (notifySuccess) {
				ctx.ui.notify(`${profile.verb}完成！已返回原位置。`, 'info');
			}
			return 'ok';
		}

		const summaryResult = await navigateWithSummary(
			ctx,
			profile,
			originId,
			options.showSummaryLoader ?? false,
		);
		if (summaryResult === null) {
			ctx.ui.notify('总结已取消，如需重试请再次输入 /review-end', 'info');
			return 'cancelled';
		}
		if (summaryResult.error) {
			// 总结失败不再把人留在分支上（ADR-0147 D3）：降级为免模型的「仅返回」，
			// 并说明发生了什么——故障本身已经够让人困惑了，不能再静默换个落点。
			log.warn(
				'/review-end summary failed, falling back to summarize:false: %s',
				summaryResult.error,
			);
			const nav = await navigateBackWithoutModel(ctx, originId);
			if (!nav.ok) {
				ctx.ui.notify(
					nav.cancelled
						? '总结失败且导航已取消，如需重试请再次输入 /review-end'
						: `总结失败且返回失败：${nav.reason}`,
					nav.cancelled ? 'info' : 'error',
				);
				return nav.cancelled ? 'cancelled' : 'error';
			}
			clearReviewState(ctx);
			abandonRecoveryAfterExit();
			const plan = summaryFailurePlan(action, summaryResult.error);
			// 修复任务不依赖总结：降级后仍要安排（计划由 `summaryFailurePlan()` 决定）。
			if (plan.scheduleFix) scheduleFixPass(ctx, profile, action);
			ctx.ui.notify(plan.notice, 'warning');
			return 'ok';
		}
		if (summaryResult.cancelled) {
			ctx.ui.notify('导航已取消，如需重试请再次输入 /review-end', 'info');
			return 'cancelled';
		}

		clearReviewState(ctx);
		abandonRecoveryAfterExit();

		if (action === 'returnAndSummarize') {
			if (!ctx.ui.getEditorText().trim()) {
				ctx.ui.setEditorText(`根据${profile.verb}发现项执行修复`);
			}
			if (notifySuccess) {
				ctx.ui.notify(`${profile.verb}完成！已返回并总结。`, 'info');
			}
			return 'ok';
		}

		scheduleFixPass(ctx, profile, action);
		if (notifySuccess) {
			ctx.ui.notify(`${profile.verb}完成！已返回并安排了后续修复任务。`, 'info');
		}
		return 'ok';
	}

	/**
	 * 循环修复的交接：把审查报告**原文**注入修复 pass，不走 pi 的分支总结。
	 *
	 * 为什么不用 `navigateTree(originId, { summarize: true })`（即 `executeEndReviewAction('returnAndFix')`）：
	 * pi 的分支总结是**单次 LLM 调用**，输出上限 = 模型 `maxTokens`，且与**会话思考级别共享**同一
	 * 预算（思考 token 与答案算在同一个 `max_tokens` 里）。本仓 profile 的 `## summary` 段又要求
	 * 「不要遗漏任何发现」，在长审查分支上必然撞满上限 → `stopReason: "length"` → pi 抛
	 * 「Branch summarization failed: generation hit the token cap and the summary is incomplete」
	 * → 整轮循环中止，白跑一整轮审查。
	 *
	 * 修复 pass 真正需要的只是**发现项**，而它已在审查 pass 的最后一条消息里。注入原文既保真
	 * （不经过有损复述），也不存在被输出上限截断的路径。
	 */
	async function handoffFindingsToFixPass(
		ctx: ExtensionCommandContext,
		profile: ReviewProfile,
		originId: string,
		reviewReport: string,
		mode: LoopFixingMode,
		notice?: string,
		onBeforePrompt?: () => boolean | void,
		afterCompactionWait?: {
			statusText?: string;
			idleStatusText?: string;
			onEnd?: () => void;
			/** 压缩/空闲等待结束、发送修复提示词前回调：给出等待后的基线快照 */
			onSnapshotsReady?: (info: {
				baselineAssistantId?: string;
				seenEntryIds: ReadonlySet<string>;
			}) => void;
		},
	): Promise<EndReviewActionResult> {
		// `main`：回到主分支再修（ADR-0136 D1）——主线是工作台账，每轮都留痕。
		// `branch`：不动，就地在本轮审查旁支里修——主线叶子全程不动，收尾才写一次总结（ADR-0136 D5）。
		if (mode === 'main') {
			const clearSuppress = suppressRewindTreeRestore(ctx);
			try {
				const result = await ctx.navigateTree(originId, { summarize: false });
				if (result.cancelled) {
					ctx.ui.notify('导航已取消，循环修复已停止', 'info');
					return 'cancelled';
				}
			} catch (error) {
				ctx.ui.notify(
					`返回失败：${error instanceof Error ? error.message : String(error)}`,
					'error',
				);
				return 'error';
			} finally {
				clearSuppress();
			}
			clearReviewState(ctx);
		}
		// `branch` 模式**不清**审查状态：停在中途时人在旁支上，状态清掉后 `/review-end` 会回答
		// 「没有活跃的审查会话」，用户就被留在旁支里无路可回（ADR-0136 D4）。

		// 必须放在 main 模式的导航之后：`navigateTree` 会清空聊天区，导航前的提示会被抹掉。
		if (onBeforePrompt && onBeforePrompt() === false) {
			log.warn('Fix handoff aborted before prompt: hook declined');
			return 'error';
		}
		if (notice) ctx.ui.notify(notice, 'info');

		const fixPrompt = profile.prompts.get('fix')!;
		const message = buildFixHandoffMessage(profile.verb, reviewReport, fixPrompt);

		const handoffCompactionWait = await waitForCompactionToSettle({
			logLabel: `review-fix-handoff:${profile.id}`,
			onWaitStart: () => {
				if (ctx.hasUI) {
					ctx.ui.setStatus(
						REVIEW_STATUS_KEY,
						afterCompactionWait?.statusText ?? '| review: 等待上下文压缩完成…',
					);
				}
			},
			onWaitEnd: () => {
				if (!ctx.hasUI) return;
				if (afterCompactionWait?.onEnd) afterCompactionWait.onEnd();
				else if (!reviewState.reviewLoopInProgress) {
					ctx.ui.setStatus(REVIEW_STATUS_KEY, undefined);
				}
			},
		});
		if (handoffCompactionWait.timedOut) {
			const detail = `等待上下文压缩超时（${handoffCompactionWait.elapsedMs}ms）`;
			log.warn('Fix handoff prompt not sent: %s', detail);
			ctx.ui.notify(`${detail}，未发送修复提示词`, 'error');
			return 'error';
		}
		const handoffStatusBase = afterCompactionWait?.idleStatusText ?? '| review: 等待会话空闲…';
		const handoffIdleWait = await waitSessionIdleWithStatus(
			ctx,
			handoffStatusBase,
			`review-fix-handoff:${profile.id}`,
			afterCompactionWait?.onEnd,
		);
		if (handoffIdleWait.timedOut) {
			const detail = `等待会话空闲超时（${handoffIdleWait.elapsedMs}ms）`;
			log.warn('Fix handoff prompt not sent: %s', detail);
			ctx.ui.notify(`${detail}，未发送修复提示词`, 'error');
			return 'error';
		}
		const handoffSnapshot: PromptSnapshot = {
			seenEntryIds: new Set(ctx.sessionManager.getEntries().map((entry) => entry.id)),
			baselineAssistantId: getLastAssistantSnapshot(ctx)?.id,
		};
		afterCompactionWait?.onSnapshotsReady?.({
			baselineAssistantId: handoffSnapshot.baselineAssistantId,
			seenEntryIds: handoffSnapshot.seenEntryIds,
		});
		const handoffSent = await sendPromptConfirmed(ctx, message, handoffSnapshot, {
			logLabel: `review-fix-handoff:${profile.id}`,
			failureLabel: '修复提示词',
			statusBase: handoffStatusBase,
			onWaitEnd: afterCompactionWait?.onEnd,
			onSnapshotsReady: afterCompactionWait?.onSnapshotsReady,
		});
		if (handoffSent !== 'ok') return 'error';

		appendFact(
			pi,
			makeFact({
				kind: 'inject',
				writer: 'review',
				channel: 'command',
				mode: ctx.mode,
				// 只放锚点与长度，不复制正文（ADR-0107）
				detail: {
					route: 'review-fix-handoff',
					profile: profile.id,
					loop_fixing_mode: mode,
					report_chars: reviewReport.length,
					message_chars: message.length,
				},
			}),
		);
		log.info(
			'Loop fix handoff: review report injected verbatim (mode=%s, report_chars=%d, message_chars=%d, summary_skipped=true)',
			mode,
			reviewReport.length,
			message.length,
		);
		return 'ok';
	}

	/**
	 * `/review setting …`：设置的命令化入口（ADR-0146 D5）。
	 *
	 * 与面板里的设置页**共用**同一条写入路径（`setMaxPasses` / `setProfileLoopFixingMode`），
	 * 所以「命令改了、面板还显示旧的」这种分叉在结构上不存在。
	 */
	async function runReviewSetting(ctx: ExtensionCommandContext, tokens: string[]): Promise<void> {
		const parsed = parseSettingArgs(tokens);
		if (!parsed.ok) {
			ctx.ui.notify(
				`${parsed.error}\n用法：/review setting [max-passes <1–50> [--scope user|project] | blocking-levels <P0,P1,…> [--scope user|project] | mode <off|branch|main> | instructions <文本|--clear>]`,
				'error',
			);
			return;
		}

		const action = parsed.action;
		if (action.kind === 'mode') {
			const profile = getProfile(getLastCodeProfileId());
			if (!profile.supportsLoopFixing) {
				ctx.ui.notify(`${profile.label}不提供循环修复，模式未更改`, 'error');
				return;
			}
			setProfileLoopFixingMode(pi, profile.id, action.mode);
			ctx.ui.notify(
				`${profile.label}的循环修复：${LOOP_FIXING_MODE_LABELS[action.mode]}（仅本会话）`,
				'info',
			);
			return;
		}

		if (action.kind === 'max-passes') {
			if (!setMaxPasses(action.value, action.scope)) {
				ctx.ui.notify(`轮次上限未更改：${action.value} 不合法或写入失败`, 'error');
				return;
			}
			const policy = readLoopPolicy();
			ctx.ui.notify(
				`轮次上限已设为 ${policy.maxPasses}（来源 ${configSourceLabel(policy.maxPassesSource)}）`,
				'info',
			);
			return;
		}

		if (action.kind === 'blocking-levels') {
			// 解析阶段已按 config 层的同一份校验规范化过，此处只落盘
			if (!setBlockingLevels(action.levels, action.scope)) {
				ctx.ui.notify('收敛判定等级未更改（写入失败）', 'error');
				return;
			}
			const policy = readLoopPolicy();
			ctx.ui.notify(
				`收敛判定等级已设为 ${policy.blockingLevels.join('/')}（来源 ${configSourceLabel(policy.blockingLevelsSource)}）`,
				'info',
			);
			return;
		}

		if (action.kind === 'instructions') {
			// 与面板的 Enter 走同一套读写：自定义审查指令按方案、仅本会话（不落盘）。
			const profile = getProfile(getLastCodeProfileId());
			setProfileCustomInstructions(pi, profile.id, action.text);
			ctx.ui.notify(
				action.text
					? `${profile.label}的自定义审查指令已设置（仅本会话）`
					: `${profile.label}的自定义审查指令已清除`,
				'info',
			);
			return;
		}

		// show
		const profile = getProfile(getLastCodeProfileId());
		const policy = readLoopPolicy();
		const paths = loopPolicyPaths();
		const custom = getProfileSettings(profile.id).customInstructions;
		ctx.ui.notify(
			[
				'[review] 循环策略',
				// 「默认值」与「显式设置」必须可区分：它决定「审查某个提交」是拦还是降级（ADR-0153 D4 修订）
				`  模式：${LOOP_FIXING_MODE_LABELS[getProfileSettings(profile.id).loopFixingMode]}（本会话，方案 ${profile.id}${isLoopModeExplicit(profile.id) ? '，已显式设置' : '，默认值'}）`,
				`  轮次上限：${policy.maxPasses}（来源 ${configSourceLabel(policy.maxPassesSource)}）`,
				`  收敛判定等级：${policy.blockingLevels.join('/')}（来源 ${configSourceLabel(policy.blockingLevelsSource)}）`,
				`  自定义审查指令：${custom ? `${custom.length} 字（本会话，方案 ${profile.id}）` : '未设置'}`,
				`  用户级：${paths.userFile}`,
				`  项目级：${paths.projectFile}`,
				'  改：/review setting max-passes <1–50> [--scope user|project] · /review setting blocking-levels <P0,P1,…> [--scope user|project] · /review setting mode <off|branch|main> · /review setting instructions <文本|--clear>',
			].join('\n'),
			'info',
		);
	}

	async function runReviewResume(ctx: ExtensionCommandContext, tokens: string[]): Promise<void> {
		if (tokens.length > 0) {
			ctx.ui.notify('用法：/review resume（不接受额外参数）', 'error');
			return;
		}
		if (reviewState.reviewLoopInProgress) {
			ctx.ui.notify('循环修复正在进行中', 'warning');
			return;
		}
		const result = await evaluateCurrentRecovery(pi, ctx);
		if (result.status === 'none') {
			log.info('Resume rejected: no recovery point on current branch');
			ctx.ui.notify('当前分支没有可恢复的审查循环', 'warning');
			return;
		}
		if (result.status === 'rejected') {
			log.warn('Resume rejected: code=%s reason=%s', result.code, result.message);
			ctx.ui.notify(result.message, 'warning');
			return;
		}
		const point = result.point;
		if (result.headDrift) {
			const shortSha = (value: string) => value.slice(0, 7);
			log.info(
				'Recovery point HEAD drift: runId=%s recorded=%s current=%s',
				point.runId,
				result.headDrift.recorded,
				result.headDrift.current,
			);
			ctx.ui.notify(
				`HEAD 已从 ${shortSha(result.headDrift.recorded)} 变为 ${shortSha(result.headDrift.current)}，将按当前工作区继续复审。`,
				'info',
			);
		}

		const profile = getProfileMetas().find((p) => p.id === point.profileId);
		if (!profile) {
			log.warn(
				'Resume rejected: code=profile-mismatch reason=unknown profile %s',
				point.profileId,
			);
			ctx.ui.notify(
				`恢复点引用的审查方案「${point.profileId}」不存在；请重新 /review`,
				'warning',
			);
			return;
		}
		if (reviewState.reviewOriginId || getReviewState(ctx)?.active) {
			// 中止留在旁支时残留的活跃审查状态由恢复入口接管，不要求用户先 /review-end。
			clearReviewState(ctx);
		}
		reviewState.activeProfileId = profile.id;
		setLastProfileId(profile.id);
		log.info(
			'Resume accepted: runId=%s status=%s pass=%d maxPasses=%d mode=%s profile=%s branch=%s',
			point.runId,
			point.status,
			point.pass,
			point.maxPasses,
			point.mode,
			point.profileId,
			point.branch ?? '-',
		);
		await runLoopFixingReview(ctx, profile, point.target, point.mode, point.extraInstruction, {
			recovery: point,
		});
	}

	async function runEndReview(ctx: ExtensionCommandContext): Promise<void> {
		if (!ctx.hasUI) {
			ctx.ui.notify('/review-end 需要交互模式', 'error');
			return;
		}
		if (reviewState.reviewLoopInProgress) {
			ctx.ui.notify('循环修复正在运行，请等待完成', 'info');
			return;
		}
		if (reviewState.endReviewInProgress) {
			ctx.ui.notify('/review-end 正在运行中', 'info');
			return;
		}
		if (!getActiveReviewOrigin(ctx)) {
			ctx.ui.notify('当前没有活跃的审查会话，无需执行 /review-end', 'info');
			return;
		}

		reviewState.endReviewInProgress = true;
		try {
			const choice = await selectPanel(ctx, 'review · 结束审查', [...END_REVIEW_OPTIONS]);

			if (choice === undefined) {
				ctx.ui.notify('已取消。如需重试请再次输入 /review-end', 'info');
				return;
			}

			const action: EndReviewAction =
				choice === END_REVIEW_LABELS.fix
					? 'returnAndFix'
					: choice === END_REVIEW_LABELS.summarize
						? 'returnAndSummarize'
						: 'returnOnly';

			await executeEndReviewAction(ctx, action, {
				showSummaryLoader: true,
				notifySuccess: true,
			});
		} finally {
			reviewState.endReviewInProgress = false;
		}
	}

	/**
	 * 单次审查启动失败后的回滚：`executeReview` 在写入活跃状态（`REVIEW_STATE_TYPE active` +
	 * widget）之后才做压缩/空闲等待与提示词发送，这些失败路径会返回 `'error'`。
	 * 循环路径由 `stop('infra-error')` + `finally` 收口；单次路径没有那层收尾，
	 * 不清理就会停在审查分支上、widget 仍显示「会话进行中」，下次 `/review` 被
	 * 「已在审查中」拦住。这里先导航回原位置再清状态，导航失败则保留状态并给出
	 * `/review-end` 出路（否则用户无路可回）。
	 */
	async function rollbackFailedReviewStart(ctx: ExtensionCommandContext): Promise<void> {
		const originId = reviewState.reviewOriginId;
		if (!originId) return;
		const nav = await navigateBackWithoutModel(ctx, originId);
		if (nav.ok) {
			clearReviewState(ctx);
			log.info('Failed review start rolled back: returned to origin %s', originId);
			return;
		}
		log.warn(
			'Failed review start rollback navigation failed (cancelled=%s): %s',
			nav.cancelled,
			nav.reason,
		);
		ctx.ui.notify(
			nav.cancelled
				? '启动失败且导航已取消；输入 /review-end 可返回原位置'
				: `启动失败且返回失败：${nav.reason}；输入 /review-end 可返回原位置`,
			nav.cancelled ? 'info' : 'error',
		);
	}

	async function handleReview(
		args: string | undefined,
		ctx: ExtensionCommandContext,
	): Promise<void> {
		if (!ctx.hasUI) {
			// 非 TUI 没有面板：原因 + 与 `?` 同源的文本帮助合成一条（ADR-0139 D6）
			ctx.ui.notify(`审查需要交互模式\n\n${renderReviewHelpText()}`, 'error');
			return;
		}
		if (reviewState.reviewLoopInProgress) {
			ctx.ui.notify('循环修复正在进行中', 'warning');
			return;
		}
		// resume 必须绕过「已有活跃审查状态」守卫：中止留在旁支时该状态正是待恢复状态。
		const rawTokens = tokenizeArgs(args?.trim() ?? '');
		if (rawTokens[0]?.toLowerCase() === 'resume') {
			await runReviewResume(ctx, rawTokens.slice(1));
			return;
		}
		if (reviewState.reviewOriginId) {
			ctx.ui.notify('已在审查中，请先使用 /review-end 结束', 'warning');
			return;
		}

		// 设置在 git 仓库之外也要能读（用户经常只是想确认当前上限）。
		if (rawTokens[0]?.toLowerCase() === 'setting') {
			await runReviewSetting(ctx, rawTokens.slice(1));
			return;
		}

		// `/review doc [...]`：文稿评审管线按需加载（不要求 git 仓库；工单 03）
		const docArgsMatch = /^\s*doc(?:\s+([\s\S]*))?$/i.exec(args?.trim() ?? '');
		if (docArgsMatch) {
			setLastProfileId(DOC_REVIEW_OPTION_ID);
			persistReviewSettings(pi);
			const { runDocReviewFlow } = await import('./doc/pipeline.js');
			await runDocReviewFlow(pi, ctx, docArgsMatch[1]?.trim());
			return;
		}

		let target: ReviewTarget | null = null;
		let fromSelector = false;
		let extraInstruction: string | undefined;
		const parsed = parseArgs(args);
		if (parsed.error) {
			ctx.ui.notify(parsed.error, 'error');
			return;
		}
		extraInstruction = parsed.extraInstruction?.trim() || undefined;

		// 普通 /review 只在存在「有效可恢复点」时拦路；--fresh 不在此刻作废，等真正开新审查时再写 finished。
		let freshAbandonCandidate: ReviewLoopRecoveryData | undefined;
		if (parsed.fresh) {
			const check = await evaluateCurrentRecovery(pi, ctx);
			if (check.status === 'ok') freshAbandonCandidate = check.point;
		} else {
			const check = await evaluateCurrentRecovery(pi, ctx);
			if (check.status === 'ok') {
				const point = check.point;
				const stageLabel = point.status === 'reviewing' ? '审查' : '修复';
				log.info(
					'Plain /review blocked by resumable recovery point: runId=%s status=%s pass=%d',
					point.runId,
					point.status,
					point.pass,
				);
				ctx.ui.notify(
					`当前存在可恢复的审查循环（第 ${point.pass} 轮 · ${stageLabel}）。输入 /review resume 继续，或 /review <target> --fresh 放弃并重开。`,
					'warning',
				);
				return;
			}
		}
		const abandonFreshIfNeeded = () => {
			if (!freshAbandonCandidate) return;
			const candidate = freshAbandonCandidate;
			freshAbandonCandidate = undefined;
			abandonRecoveryPoint(pi, ctx, candidate, '--fresh');
		};

		// git 前置校验下沉到代码类方案之后：非 git 目录也能进第一屏选「文稿评审」（工单 03）
		let profile: ReviewProfile;
		if (!parsed.target) {
			const chosen = await showProfileSelector(ctx);
			if (!chosen) {
				ctx.ui.notify('已取消审查', 'info');
				return;
			}
			if (chosen.kind === 'doc') {
				setLastProfileId(DOC_REVIEW_OPTION_ID);
				persistReviewSettings(pi);
				const { runDocReviewFlow } = await import('./doc/pipeline.js');
				await runDocReviewFlow(pi, ctx, undefined);
				return;
			}
			profile = hydrateProfile(chosen.profile);
			fromSelector = true;
		} else {
			// 直接带 git 目标（如 `/review staged`）：用最近一次代码类方案，绝不路由到文稿评审
			profile = hydrateProfile(getProfile(getLastCodeProfileId()));
		}

		const { code } = await pi.exec('git', ['rev-parse', '--git-dir']);
		if (code !== 0) {
			ctx.ui.notify('不是 git 仓库', 'error');
			return;
		}
		setLastProfileId(profile.id);
		persistReviewSettings(pi);

		if (parsed.target) {
			if (parsed.target.type === 'pr') {
				target = await handlePrCheckout(ctx, parsed.target.ref);
				if (!target) {
					ctx.ui.notify('PR 审查失败，返回审查菜单', 'warning');
					const chosen = await showProfileSelector(ctx);
					if (!chosen) {
						ctx.ui.notify('已取消审查', 'info');
						return;
					}
					if (chosen.kind === 'doc') {
						setLastProfileId(DOC_REVIEW_OPTION_ID);
						persistReviewSettings(pi);
						const { runDocReviewFlow } = await import('./doc/pipeline.js');
						await runDocReviewFlow(pi, ctx, undefined);
						return;
					}
					profile = hydrateProfile(chosen.profile);
					setLastProfileId(profile.id);
					persistReviewSettings(pi);
					fromSelector = true;
				}
			} else {
				target = parsed.target;
			}
		}

		while (true) {
			if (!target && fromSelector) {
				target = await showTargetSelector(pi, ctx, profile);
			}

			if (!target) {
				ctx.ui.notify(`已取消${profile.verb}`, 'info');
				return;
			}

			// 「某提交之后」只在提供循环修复的方案下有定义（ADR-0121 D6）：不循环的方案里
			// `## sinceCommit` 只是占位文案，放行等于把这段自述当审查指令发给模型。
			// 选择器里不出现在列表只是 UI 层，命令入口（`/review since`）必须在这里拦
			// ——它是唯一能绕开列表的路径。
			if (!isTargetSupportedByProfile(profile, target)) {
				log.info(
					'target %s 不适用于 profile=%s（supportsLoopFixing=false），已拒绝',
					target.type,
					profile.id,
				);
				ctx.ui.notify(
					`「某提交之后」不适用于${profile.label}，请换一个${profile.verb}目标`,
					'error',
				);
				if (fromSelector) {
					target = null;
					continue;
				}
				return;
			}

			const settings = getProfileSettings(profile.id);
			// 方案声明 supportsLoopFixing: false 时，会话里可能还残留循环模式
			// （旧版本写入，或该方案曾支持循环）。一律按无效处理，但必须留痕。
			if (settings.loopFixingMode !== 'off' && !profile.supportsLoopFixing) {
				log.info(
					'Ignoring stale loopFixingMode=%s for profile=%s (supportsLoopFixing=false)',
					settings.loopFixingMode,
					profile.id,
				);
			}
			let loopMode: LoopFixingMode = profile.supportsLoopFixing
				? settings.loopFixingMode
				: 'off';

			if (loopMode !== 'off' && !isLoopCompatibleTarget(target)) {
				// 单条提交审的是历史，修复落在工作区不改它 → 第二轮看到的内容与第一轮相同，循环无法收敛。
				if (isLoopModeExplicit(profile.id)) {
					ctx.ui.notify(`${SINGLE_COMMIT_LOOP_WHY}：${SINGLE_COMMIT_LOOP_HINT}`, 'error');
					if (fromSelector) {
						target = null;
						continue;
					}
					return;
				}
				// 默认值不是用户的选择：本次按不循环走，且**不改**设置（改选其他目标时它仍生效）
				log.info(
					'Loop mode %s degraded to off for target=%s（未显式设置，ADR-0153 D4 修订）',
					loopMode,
					target.type,
				);
				ctx.ui.notify(
					`${SINGLE_COMMIT_LOOP_WHY}，本次按不循环${profile.verb}；循环模式仍是「${LOOP_FIXING_MODE_LABELS[loopMode]}」，改选其他目标时继续生效`,
					'info',
				);
				loopMode = 'off';
			}

			if (loopMode !== 'off') {
				await runLoopFixingReview(ctx, profile, target, loopMode, extraInstruction, {
					onStart: abandonFreshIfNeeded,
				});
				return;
			}

			const entries = ctx.sessionManager.getEntries();
			const messageCount = entries.filter((e) => e.type === 'message').length;

			let useFreshSession = messageCount === 0;
			if (messageCount > 0) {
				const choice = await selectPanel(ctx, 'review · 审查落点', ['新分支', '当前会话']);
				if (choice === undefined) {
					if (fromSelector) {
						target = null;
						continue;
					}
					ctx.ui.notify(`已取消${profile.verb}`, 'info');
					return;
				}
				useFreshSession = choice === '新分支';
			}

			const started = await executeReview(ctx, profile, target, useFreshSession, {
				extraInstruction,
				onStart: abandonFreshIfNeeded,
			});
			if (started === 'error') await rollbackFailedReviewStart(ctx);
			return;
		}
	}

	async function handleEndReview(
		_args: string | undefined,
		ctx: ExtensionCommandContext,
	): Promise<void> {
		await runEndReview(ctx);
	}

	return { handleReview, handleEndReview };
}
