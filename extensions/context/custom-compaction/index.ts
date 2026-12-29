/**
 * Custom Compaction Extension
 *
 * 把 pi 的默认压缩换成**策略驱动**的压缩（ADR-0109 / 0110 / 0111）。
 *
 * 现行模型（本文件是唯一编排点）：
 * - 配置：`extensions-data/custom-compaction/config.json`，形状 `{ v, methods, policy }`
 *   （`policy.rows` 是有序条件表、`policy.candidates` 是候选集、`policy.gates` 是硬门）。
 *   旧形状 `{ profiles, enabledProfileIds, … }` 只在首次读取时迁移一次（留 `.bak-<ts>`）。
 * - 产物：`extensions-data/custom-compaction/decisions/<date>.jsonl`（14 天轮转），
 *   记录每次**进入联合评估**的决策：计划、命中行、门、`initiator`、`advisor` 痕迹。
 * - 决策链：`snapshot`（一次遍历出证据）→ `gates`（G1–G5）→ `policy.decide()`（首命中）
 *   → `advisor`（可选，只能在计划内重排/插入 wait）→ `runPlan`（有序推进、失败降级）。
 * - 发起点：`agent_end` / pi 发起（`session_before_compact`）。
 *   评估点（`message_end` / `tool_execution_end`）只刷新状态栏与 widget，不刷新证据、不发起
 *   （发起会 abort 当前 run；证据由 `agent_end` 的一次分支遍历产生）。
 * - 善后：统一在 `session_compact` / `onComplete` 按发起方分流，只入队不主动推进。
 *
 * Usage:
 *   pi --extension custom-compaction
 *   /custom-compaction-setting         (策略面板：决策表 / 方法库 / 设置)
 *   /custom-compact [method-id]        (手动触发，方法由用户指定)
 */

import type {
	CompactionEntryDraft,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionBoundaryDraft,
} from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import { showSelect } from '@zenone/pi-selector';
import { createSessionTreeWithPi } from '@zenone/pi-session-tree';
import { loadConfig, reloadConfig, setSessionId } from './config.js';
import {
	buildCompactionHandler,
	estimateSavedTokens,
	setPendingSupplement,
	setPendingProfile,
	takeMethodFailure,
	takePendingAftermath,
	takeCompactionCancelled,
	resetCompactionCancelled,
	branchLeafRelation,
	getAndClearCompactResult,
} from './compactor.js';
import {
	BUILTIN_METHOD_IDS,
	deleteMethod,
	editablePolicy,
	openPolicyPanel,
} from './settings-panel.js';
import { createDeleteMethodMenu, parseDeleteMethodArgs } from './delete-method-menu.js';
import { compactionCommands } from './commands.js';
import { openGroupedPanel } from './model-policy-ui.js';
import { openRulePromotion } from './rule-promotion-ui.js';
import {
	GrowthForecast,
	historyEvidence,
	loadNativeCompaction,
	methodAvailability,
	methodAvailable,
	observeComposition,
	prepareNativeCompaction,
	previewModelPolicy,
	type NativePreparation,
	type ReadSettings,
} from './model-policy-runtime.js';
import { summarizeWithProfile } from './summarize.js';
import { appendFact, factDetails, makeFact } from '@zenone/pi-journal';
import { resolveContinueDecision, INVISIBLE_CONTINUE_CUSTOM_TYPE } from './continue.js';
import {
	initExperiments,
	markCompactStart,
	markCompactEnd,
	reportProcessMetrics,
	reportRecompact,
	detectRollback,
	rememberModel,
	resetLabState,
	clearRecentCompact,
} from './lab.js';
import { type CompactionProfile, toModelSpec } from './types.js';
import { updateStatus } from './status.js';
import { isMethodAvailable } from './mechanisms/index.js';
import {
	decide,
	deriveLegacyView,
	loadPolicy,
	reloadPolicy,
	type DecideInput,
	type PolicyConfig,
} from './policy.js';
import type { CompactionConfig } from './types.js';
import {
	appendBaseline,
	appendDecision,
	buildDecisionRecord,
	type DecisionBoundary,
	type DecisionInitiator,
} from './decisions.js';
import { buildSnapshot, complexityOf, isEventAccelerated, type SnapshotEntry } from './snapshot.js';
import { evaluateGates, readGateState, recentDecisionRecords, type GateResult } from './gates.js';
import { consultAdvisor, type AdvisorRecord } from './advisor.js';

// Auto-register available compaction adapters
import './mechanisms/smart-compact.js';

const log = createLogger('custom-compaction');

/** 事件上下文的形状（事件处理器第二参） */
type CtxLike = Parameters<Parameters<ExtensionAPI['on']>[1]>[1];

/** 事件族不可用的告警只打一次（避免每轮评估刷屏） */
let warnedEventUnavailable = false;

/** 策略配置（首次读取触发一次性迁移，ADR-0109 D11） */
function policyOf(): PolicyConfig {
	return loadPolicy(loadConfig);
}

/**
 * 策略的 legacy 视图（`deriveLegacyView` 结果按配置对象缓存）。
 *
 * 状态栏在每次 message_end 都要刷新，`deriveLegacyView` 每次都重建一遍没必要；
 * 配置对象只在加载/保存时变化（`loadPolicy` / `savePolicy` 会换引用），所以按引用比即可。
 */
let viewCache: { key: PolicyConfig; view: CompactionConfig } | undefined;

function policyLegacyView(): CompactionConfig {
	const cfg = policyOf();
	if (viewCache?.key !== cfg) viewCache = { key: cfg, view: deriveLegacyView(cfg) };
	return viewCache.view;
}

/** Debounce flag: true while a compaction is in progress */
let compactingInProgress = false;

/** 本 run 已由 turn_end 边界处理过（agent_end 不再重复发起内置策略压缩） */
let turnEndHandledThisRun = false;

/** turn_end 判定需回退 agent_end 中断式执行的计划（外部适配器 / 切点不可用 / 计划剩余外部） */
let pendingAgentEnd: { planned: PlannedCompaction; boundary: DecisionBoundary } | undefined;

/**
 * turn_end 无中断边界草稿由 pi 在 handler 返回后才提交（`_commitBoundaryDrafts`）：
 * 此刻 getLeafId 仍是压缩前节点，压缩后 leafAfter 与状态栏刷新必须延后到下一个
 * 事件（草稿已落盘）再取，否则 lab 回退锚点退化为 leafBefore、状态栏显示旧读数。
 */
let pendingBoundaryCommitFlush = false;

/** 草稿提交后的第一个事件里补记 leafAfter 并刷新状态栏（仅 turn_end 成功路径需要） */
function flushBoundaryCommit(ctx: CtxLike): void {
	if (!pendingBoundaryCommitFlush) return;
	pendingBoundaryCommitFlush = false;
	markCompactEnd(ctx, getLeafId(ctx));
	safeStatusRefresh(ctx);
}

/** 会话切换 / 分支跳转 / 关闭时复位跨事件边界状态，避免污染新会话或错误分支 */
function resetBoundaryState(): void {
	turnEndHandledThisRun = false;
	pendingAgentEnd = undefined;
	pendingBoundaryCommitFlush = false;
}

/** Track the current model spec (provider/id) to detect model changes */

// ── Helpers ─────────────────────────────────────────────────────

/** 从 sessionManager 读取当前 leaf id（失败返回 null） */
function getLeafId(ctx: { sessionManager?: { getLeafId?: () => string | null } }): string | null {
	try {
		return ctx.sessionManager?.getLeafId?.() ?? null;
	} catch {
		return null;
	}
}

/**
 * pi 的"预检拒绝"：上下文还没到可切分的最小量（`prepareCompaction` 返回 null）。
 * 这不是失败——下次评估再试即可，**不得**因此进入失败冷却。
 */
function isNotApplicable(error: string): boolean {
	const notApplicable = /nothing to compact|already compacted|session too small/i.test(error);
	if (notApplicable) {
		// pi 的 onError 只给 message、没有错误码（客观受限）。分类结论必须可查，
		// 否则“为什么不记失败”无从复现；拿到稳定标识符后换成按码判定。
		log.info('classified as not-applicable by message: %s', error);
	}
	return notApplicable;
}

function recordHostResult(
	ctx: CtxLike,
	reason: 'threshold' | 'overflow',
	before: number,
	outcome: { error?: string; fromExtension?: boolean } = {},
) {
	const after = ctx.getContextUsage()?.tokens ?? undefined;
	appendDecision({
		...buildDecisionRecord({
			initiator: hostInitiator(reason),
			sessionId: safeSessionId(ctx),
			usage: { tokens: before, percent: null, window: ctx.model?.contextWindow },
			decision: { kind: 'compact', plan: [], reason: 'host:native', maskedRows: [] },
		}),
		hostResult: { before, after, error: outcome.error, fromExtension: outcome.fromExtension },
	});
	// 宿主事实与主动预览分开：状态栏这一帧只报"宿主干了什么"，不重新求值规则（ADR-0133 D6）。
	hostResultNote = outcome.error
		? 'Pi 保底压缩失败'
		: outcome.fromExtension
			? 'Pi 压缩完成 · 扩展提供摘要'
			: 'Pi 原生摘要完成';
}

/** 宿主发起压缩的发起方归类（`session_compact_failed` 只有 reason，没有 initiator） */
function hostInitiator(reason: 'manual' | 'threshold' | 'overflow'): DecisionInitiator {
	if (reason === 'overflow') return 'pi-overflow';
	if (reason === 'manual') return 'manual';
	return 'pi-threshold';
}

/** 单次压缩尝试的结果 */
interface AttemptResult {
	ok: boolean;
	error?: string;
	/** 压缩被取消/中止（分支切换或用户 abort）：不是失败，不记失败记录、不发失败通知 */
	cancelled?: boolean;
	/** 成功时的过程指标（G5「连续无效」的判据来源） */
	metric?: { tokensBefore: number; savedTokens: number; summaryLength: number };
	/** `turn_end` 无中断边界成功时返回的压缩草稿 */
	draft?: CompactionEntryDraft;
	/** 用户取消（Esc）→ 记为中止而非失败，不进入 60s 冷却 */
	aborted?: boolean;
	/** 该方法不能在当前边界执行（外部适配器）→ 剩余计划交回 agent_end */
	defer?: boolean;
}

/** pi 侧稳定取消信号：`session_compact_failed.aborted`（该事件在 onError 之前发出） */
let lastCompactAborted = false;

/** 压缩取消/中止的判定：本扩展自己的取消信号 + pi 的 aborted 稳定字段（不依赖错误文案/名称） */
function isCompactionCancelledError(): boolean {
	if (takeCompactionCancelled()) {
		lastCompactAborted = false;
		return true;
	}
	const abortedByPi = lastCompactAborted;
	lastCompactAborted = false;
	return abortedByPi;
}

/**
 * pi 保底线预留的兜底值（`SETTINGS_DEFAULTS.compaction.reserveTokens`）。
 *
 * pi 在 `tokens > contextWindow - reserveTokens` 时**每次请求前**都会压，插件无法让它无限推迟，
 * 所以决定器在越过这条线时不能继续 `wait`（ADR-0110 D3）。
 */
const DEFAULT_PI_RESERVE_TOKENS = 16_384;

/**
 * pi 当前的保底线预留：跟随用户设置（`compaction.reserveTokens` 及其按模型的
 * `modelOverrides`），而不是写死默认值——写死会让 D3 在用户改过该值时失准
 * （调小 → 插件在真实保底线之前就白降级成直通；调大 → 不变量只剩宿主兜底）。
 */
function piReserveTokens(pi: ExtensionAPI, modelSpec?: string): number {
	try {
		const compaction = (
			pi.getSettings?.() as
				| {
						compaction?: {
							reserveTokens?: number;
							modelOverrides?: Record<string, { reserveTokens?: number }>;
						};
				  }
				| undefined
		)?.compaction;
		const override = modelSpec
			? compaction?.modelOverrides?.[modelSpec]?.reserveTokens
			: undefined;
		const value = override ?? compaction?.reserveTokens;
		if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
	} catch (e) {
		log.warn(
			'settings unavailable while resolving pi reserve tokens:',
			e instanceof Error ? e.message : String(e),
		);
	}
	return DEFAULT_PI_RESERVE_TOKENS;
}

/** 策略派生视图 + 门状态（状态栏共用；ADR-0109 D7/D11） */
let lastGateNote: string | undefined;
const growthForecast = new GrowthForecast();
let getSettings: ReadSettings = () => undefined;
let historyCache:
	| {
			leaf: string;
			config: PolicyConfig;
			model?: string;
			settings: string;
			evidence: ReturnType<typeof historyEvidence>;
	  }
	| undefined;
let advisorFailure: string | undefined;
let composition: ReturnType<typeof observeComposition> | undefined;

function groupedInput(ctx: CtxLike, cfg: PolicyConfig, usage: DecideInput['usage']): DecideInput {
	const modelSpec = toModelSpec(ctx.model);
	const leaf = getLeafId(ctx);
	const settings = JSON.stringify(getSettings()?.compaction ?? null);
	if (
		!historyCache ||
		historyCache.leaf !== leaf ||
		historyCache.config !== cfg ||
		historyCache.model !== modelSpec ||
		historyCache.settings !== settings
	) {
		historyCache = leaf
			? {
					leaf,
					config: cfg,
					model: modelSpec,
					settings,
					evidence: historyEvidence(cfg, ctx, getSettings),
				}
			: undefined;
	}
	return {
		usage,
		modelSpec,
		available: Object.keys(cfg.methods).filter((id) => methodAvailable(cfg, id, ctx)),
		compressibleTokens: historyCache?.evidence,
		complexity: complexityOf(
			buildSnapshot({
				branch: safeBranch(ctx),
				usage,
				window: usage.window,
				includeEvents: false,
			}),
		),
		projectedRemaining: growthForecast.remaining(modelSpec, usage.tokens, usage.window),
	};
}
/** 事件日志是否在记录（关闭时状态栏必须标注，ADR-0109 D9） */
let journalOff = false;
/** 最近一次宿主压缩的事实（状态栏用；不在预览里重算规则，ADR-0133 D6） */
let hostResultNote: string | undefined;

/** 压缩中安全刷新状态栏（ctx 可能已 stale：会话替换/重载） */
function safeStatusRefresh(ctx: CtxLike): void {
	try {
		const cfg = policyOf();
		if (!cfg.policy.modelGroups) {
			updateStatus(ctx, compactingInProgress, statusExtras());
			return;
		}
		if (!ctx.hasUI) return;
		const usage = ctx.getContextUsage();
		let text = '用量未知';
		if (hostResultNote) text = hostResultNote;
		else if (compactingInProgress) text = '压缩中';
		else if (!cfg.policy.gates.enabled) text = '主动压缩已关闭';
		else if (usage?.tokens != null) {
			const preview = previewModelPolicy(
				cfg,
				groupedInput(ctx, cfg, {
					tokens: usage.tokens,
					percent: usage.percent,
					window: ctx.model?.contextWindow,
				}),
				getSettings,
			);
			const method = preview.decision.plan[0];
			text = preview.waitingForPi
				? '等待 Pi 保底'
				: method
					? `预览：${cfg.methods[method]?.label ?? method}`
					: '预览：本轮不主动压缩';
			if (lastGateNote) text += ` · ${lastGateNote}`;
		}
		if (advisorFailure) text += ' · 判定失败，沿用原计划';
		ctx.ui.setStatus('custom-compact', `|compact:${text}`);
	} catch (e) {
		log.warn(
			'ctx unavailable while refreshing status (session replaced):',
			e instanceof Error ? e.message : String(e),
		);
	}
}

/**
 * 状态栏上下文：策略派生视图（与决策同源，不再读 legacy 配置）+ 门/事件日志状态。
 *
 * ADR-0109 D7：门必须可见（冷却中、间隔未到…）；D9：`PI_JOURNAL=off` 必须可见。
 */
function statusExtras(): Parameters<typeof updateStatus>[2] {
	let view: CompactionConfig | undefined;
	try {
		view = policyLegacyView();
	} catch (e) {
		log.warn('policy view unavailable for status:', e instanceof Error ? e.message : String(e));
	}
	return { view, gate: lastGateNote, journalOff };
}

/** 门状态 → 状态栏短标签（ADR-0109 D7：门必须可见） */
function gateNote(gate: GateResult): string | undefined {
	if (gate.verdict === 'ok') return undefined;
	if (policyOf().policy.modelGroups) return gate.detail ?? gate.verdict;
	if (gate.remainingMessages !== undefined && gate.remainingMessages > 0) {
		return `gate:${gate.verdict} 剩${gate.remainingMessages}条`;
	}
	return `gate:${gate.verdict}`;
}

/**
 * 单次压缩：**可 await**，供计划按序推进（ADR-0109 D8）。
 *
 * 善后（autoContinue）不在这里做——一次计划只允许一轮续跑，见 `runPlan`（ADR-0110 D6）。
 */
function compactOnce(
	ctx: CtxLike,
	profile: CompactionProfile,
	source: 'auto' | 'manual',
): Promise<AttemptResult> {
	const startTime = Date.now();
	getAndClearCompactResult();
	// 清掉上一次（尤其是宿主发起）压缩留下的取消标记：若本次在预检阶段就失败
	// （session_before_compact 未运行），残留 true 会被 onError 误判成取消。
	resetCompactionCancelled();
	lastCompactAborted = false;
	rememberModel(ctx.model);
	markCompactStart(ctx, profile.id, getLeafId(ctx), source);
	setPendingProfile(profile);

	return new Promise<AttemptResult>((resolve) => {
		let settled = false;
		const settle = (r: AttemptResult) => {
			if (settled) return;
			settled = true;
			resolve(r);
		};
		try {
			ctx.compact({
				onComplete: (completed) => {
					compactingInProgress = false;
					setPendingSupplement(undefined);
					setPendingProfile(undefined);
					markCompactEnd(ctx, getLeafId(ctx));
					// 两条来源：compactor 自己算的（自建摘要）与宿主回传的（原生模板/直通句柄）。
					// 缺后者时「连续无效」永远不推进（ADR-0109 D7 的 G5 会退化成不存在）。
					const measured = getAndClearCompactResult();
					const fromHost =
						completed?.estimatedTokensAfter !== undefined && completed.tokensBefore > 0
							? {
									tokensBefore: completed.tokensBefore,
									savedTokens:
										completed.tokensBefore - completed.estimatedTokensAfter,
									summaryLength: completed.summary.length,
								}
							: undefined;
					const result = measured ?? fromHost;
					if (result) {
						void reportProcessMetrics({
							latencyMs: Date.now() - startTime,
							savedTokens: result.savedTokens,
							summaryLength: result.summaryLength,
						});
					}
					safeStatusRefresh(ctx);
					settle({
						ok: true,
						metric: result
							? {
									tokensBefore: result.tokensBefore,
									savedTokens: result.savedTokens,
									summaryLength: result.summaryLength,
								}
							: undefined,
					});
				},
				onError: (err: Error) => {
					// strict 模式下「方法失败」也会返回 {cancel:true} 挡掉 Pi 默认摘要，pi 因此把
					// session_compact_failed.aborted 置 true；有 methodFailure 说明是真实失败，不能算取消。
					const methodFailure = takeMethodFailure();
					const message = methodFailure ?? err.message;
					const cancelled = !methodFailure && isCompactionCancelledError();
					compactingInProgress = false;
					setPendingSupplement(undefined);
					setPendingProfile(undefined);
					// 失败的这次不留善后待办：否则它会挂到下一次无关压缩上
					takePendingAftermath();
					clearRecentCompact();
					safeStatusRefresh(ctx);
					if (cancelled) {
						log.info('Compaction cancelled; suppressing failure notice:', message);
					} else {
						log.error('Compaction failed:', message);
						if (ctx.hasUI) ctx.ui.notify(`Compaction failed: ${message}`, 'error');
					}
					settle({ ok: false, error: message, cancelled });
				},
			});
		} catch (e) {
			settle({ ok: false, error: e instanceof Error ? e.message : String(e) });
		}
	});
}

/**
 * 善后：**唯一**继续来源，只入队不主动推进（ADR-0110 D6）。
 *
 * `pi-overflow` 例外：救火后立刻续跑极易再次触顶。
 */
function applyAftermath(
	pi: ExtensionAPI,
	ctx: CtxLike,
	profile: CompactionProfile,
	initiator: DecisionInitiator,
): void {
	if (initiator === 'pi-overflow') return;
	if (!profile.autoContinue) return;
	const decision = resolveContinueDecision(profile);
	if (decision.kind === 'message') {
		log.info('Auto-continue: sending visible message');
		appendFact(
			pi,
			makeFact({
				kind: 'inject',
				writer: 'custom-compaction',
				channel: 'event:session_compact',
				mode: ctx.mode,
				detail: { deliveredAs: 'followUp', visible: true, profile: profile.id },
			}),
		);
		pi.sendUserMessage(decision.text, { deliverAs: 'followUp' });
	} else if (decision.kind === 'invisible') {
		log.info('Auto-continue: sending invisible marker');
		const fact = makeFact({
			kind: 'resume',
			writer: 'custom-compaction',
			channel: 'event:session_compact',
			mode: ctx.mode,
			detail: { deliveredAs: 'followUp', visible: false, profile: profile.id },
		});
		void pi.sendMessage(
			{
				customType: INVISIBLE_CONTINUE_CUSTOM_TYPE,
				content: [],
				display: false,
				details: factDetails(fact),
			},
			{ triggerTurn: true, deliverAs: 'followUp' },
		);
	}
}

/**
 * 按计划推进（静态冻结，ADR-0109 D8）：失败按序换下一个方法，不重新决策。
 * 计划耗尽 → 记一条失败决策（其时间戳即冷却起点）。
 */
/** `runPlan` 的可选执行方式 */
interface RunPlanOptions {
	/** 发起边界（写进决策记录） */
	boundary?: DecisionBoundary;
	/** 边界无中断执行器；省略时用中断式 `compactOnce` */
	attempt?: (methodId: string, profile: CompactionProfile) => Promise<AttemptResult>;
	/** 计划剩余部分需交回 agent_end 中断式路径执行时调用 */
	onDeferred?: (remainingPlan: string[]) => void;
}

async function runPlan(
	pi: ExtensionAPI,
	ctx: CtxLike,
	plan: string[],
	initiator: DecisionInitiator,
	usage: DecideInput['usage'],
	basePlan: string[],
	sessionId: string | undefined,
	candidates: string[],
	matched?: ReturnType<typeof decide>,
	options: RunPlanOptions = {},
): Promise<CompactionEntryDraft | undefined> {
	const legacy = policyLegacyView();
	const { boundary } = options;
	// lab 归因（`reportRecompact` 只在 source='auto' 时记不满信号）：手动压缩必须标 manual
	const source: 'auto' | 'manual' = initiator === 'manual' ? 'manual' : 'auto';
	const attemptFn = options.attempt ?? ((_, profile) => compactOnce(ctx, profile, source));
	compactingInProgress = true;
	safeStatusRefresh(ctx);
	const startLeafId = getLeafId(ctx);
	try {
		for (let attempt = 0; attempt < plan.length; attempt++) {
			const methodId = plan[attempt];
			const profile = legacy.profiles[methodId];
			if (!profile) {
				log.warn('plan references unknown method:', methodId);
				continue;
			}
			log.info(
				'Compaction attempt:',
				methodId,
				`(${attempt + 1}/${plan.length})`,
				'initiator:',
				initiator,
				...(boundary ? ['boundary:', boundary] : []),
			);
			const result = await attemptFn(methodId, profile);
			if (result.defer) {
				// 外部适配器只能在 agent_end 中断式协作路径执行：把剩余计划（含当前方法）
				// 交回 caller，由其写入 pendingAgentEnd 交出；不记失败（不是方法失败）。
				options.onDeferred?.(plan.slice(attempt));
				return undefined;
			}
			if (result.aborted) {
				// 用户取消：记为中止而非方法失败（不写 failure，避免 60s 冷却）
				appendDecision({
					...buildDecisionRecord({
						initiator,
						...(boundary ? { boundary } : {}),
						decision: {
							...(matched ?? {}),
							kind: 'wait',
							plan: [],
							reason: `aborted:${methodId}`,
							maskedRows: matched?.maskedRows ?? [],
						},
						usage,
						sessionId,
						candidates,
					}),
					basePlan,
					finalPlan: plan,
				});
				log.info(
					'Compaction aborted:',
					methodId,
					...(boundary ? ['boundary:', boundary] : []),
				);
				appendFact(
					pi,
					makeFact({
						kind: 'compact',
						writer: 'custom-compaction',
						channel: 'event:compact-plan',
						mode: ctx.mode,
						detail: {
							methodId,
							attempt: attempt + 1,
							aborted: true,
							...(boundary ? { boundary } : {}),
						},
					}),
				);
				return undefined;
			}
			if (result.cancelled) {
				log.info(
					'Compaction cancelled before completion; skipping failure record and aftermath',
				);
				// 取消不是失败（不写 failure/冷却），但决策 jsonl 必须有对应结局记录——
				// 否则只有开头的进入评估记录，回检无法解释这次压缩为什么没发生。
				appendDecision({
					...buildDecisionRecord({
						initiator,
						...(boundary ? { boundary } : {}),
						decision: {
							...(matched ?? {}),
							kind: 'wait',
							plan: [],
							reason: `cancelled:${methodId}`,
							maskedRows: matched?.maskedRows ?? [],
						},
						usage,
						sessionId,
						candidates,
					}),
					basePlan,
					finalPlan: plan,
					attemptedMethod: methodId,
				});
				appendFact(
					pi,
					makeFact({
						kind: 'compact',
						writer: 'custom-compaction',
						channel: 'event:compact-plan',
						mode: ctx.mode,
						detail: {
							methodId,
							attempt: attempt + 1,
							cancelled: true,
							reason: result.error ?? 'cancelled',
							plan,
						},
					}),
				);
				return undefined;
			}
			if (result.ok) {
				// 成功必留痕：adapter / pass-through 没有过程指标（`setCompactResult` 只在
				// summarize 成功分支调用），不写记录就等于"这次压缩在 jsonl 里不存在"。
				// `outcome`（G5「连续无效上限」的唯一依据，ADR-0109 D7）只在有指标时写——
				// 没有指标时有效性未知，不能凭猜写 effective。
				const metric = result.metric;
				const record = {
					...buildDecisionRecord({
						initiator,
						...(boundary ? { boundary } : {}),
						decision: {
							...matched,
							kind: 'compact',
							plan,
							reason: `done:${methodId}`,
							// 遮蔽是**静态事实**，与是否成功无关：写成 [] 会让同一次决策的两条记录
							// （进入评估 / 结果）在 jsonl 里互相矛盾。
							maskedRows: matched?.maskedRows ?? [],
						},
						usage,
						sessionId,
						candidates,
					}),
					basePlan,
					finalPlan: plan,
					attemptedMethod: methodId,
					tokensAfter: result.metric
						? result.metric.tokensBefore - result.metric.savedTokens
						: undefined,
				};
				if (metric) {
					record.outcome = {
						effective: metric.savedTokens > 0,
						savedRatio:
							Math.round(
								(metric.tokensBefore > 0
									? metric.savedTokens / metric.tokensBefore
									: 0) * 1000,
							) / 1000,
					};
				}
				appendDecision(record);
				// 边界无中断路径：返回草稿由 turn_end 提交，**不**触发善后续跑
				// （工具链中间自然继续，纯文本末尾正常结束，交由 /goal、/loop 接管）。
				if (result.draft) return result.draft;
				// 善后：必须在压缩**完全结束**后（onComplete 之后）执行——
				// `ctx.compact()` 的 `session_compact` 阶段压缩控制器尚未清除，
				// `sendUserMessage` 会确定性抛错（见 AGENTS「compact 事件时序」）。
				// 同时丢弃 compactor 为本次压缩登记的待办，保证只续跑一轮（ADR-0110 D6）。
				takePendingAftermath();
				// 压缩期间分支被切走（如 review 落点回主线）：摘要属于旧分支，不得再续跑。
				// 只有「确实切走」才拦截；分支无法确认（getBranch 缺失/为空/抛错）时 fail-open
				// 继续续跑，否则简化宿主/mock 上每次成功压缩都会静默丢掉 invisible-continue。
				if (startLeafId) {
					const relation = branchLeafRelation(ctx, startLeafId);
					if (relation === 'changed') {
						log.info(
							'Auto-continue skipped: session branch changed during compaction (start=%s now=%s)',
							startLeafId,
							getLeafId(ctx) ?? '-',
						);
						return;
					}
					if (relation === 'unknown') {
						log.warn(
							'Auto-continue proceeding: session branch unconfirmable after compaction (start=%s)',
							startLeafId,
						);
					}
				}
				applyAftermath(pi, ctx, profile, initiator);
				return undefined;
			}
			const error = result.error ?? 'unknown';
			if (isNotApplicable(error)) {
				// 预检拒绝：不记 failure（否则会触发 60s 冷却，把正常的下一轮评估挡住）
				appendDecision({
					...buildDecisionRecord({
						initiator,
						...(boundary ? { boundary } : {}),
						decision: {
							...(matched ?? {}),
							kind: 'wait',
							plan: [],
							reason: `not-applicable:${methodId}`,
							maskedRows: matched?.maskedRows ?? [],
						},
						usage,
						sessionId,
						candidates,
					}),
					basePlan,
					finalPlan: plan,
				});
				log.info('Compaction not applicable yet:', error);
				return undefined;
			}
			appendDecision({
				...buildDecisionRecord({
					initiator,
					...(boundary ? { boundary } : {}),
					decision: {
						// 失败记录也要带 `group`/`skipped`：否则历史页把同一次模型组决策的失败尝试
						// 记成「模型组：不适用」，与成功记录自相矛盾（ADR-0133 后果）。
						...(matched ?? {}),
						kind: 'wait',
						plan: [],
						reason: `failed:${methodId}`,
						maskedRows: matched?.maskedRows ?? [],
					},
					usage,
					sessionId,
					candidates,
				}),
				basePlan,
				finalPlan: plan,
				failure: { methodId, attempt: attempt + 1, error },
			});
			// 失败尝试必须写事实（ADR-0109 D8）：pi 只在成功时写 `compaction` 条目，
			// 失败在 journal 里没有任何痕迹——不上报就等于“插件偷偷换了方法又试一次”。
			appendFact(
				pi,
				makeFact({
					kind: 'compact',
					writer: 'custom-compaction',
					channel: 'event:compact-plan',
					mode: ctx.mode,
					detail: {
						methodId,
						attempt: attempt + 1,
						error,
						willRetry: attempt + 1 < plan.length,
						...(boundary ? { boundary } : {}),
					},
				}),
			);
		}
		// 计划耗尽
		appendDecision({
			...buildDecisionRecord({
				initiator,
				...(boundary ? { boundary } : {}),
				decision: {
					...(matched ?? {}),
					kind: 'wait',
					plan: [],
					reason: 'plan-exhausted',
					maskedRows: matched?.maskedRows ?? [],
				},
				usage,
				sessionId,
				candidates,
			}),
			basePlan,
			finalPlan: plan,
			failure: {
				methodId: plan[plan.length - 1] ?? '(none)',
				attempt: plan.length,
				error: 'plan-exhausted',
			},
		});
		// 计划耗尽 = 整套方法都没成功，且接下来 N 秒不会再试（冷却起点）。
		// 与失败尝试同源事实：journal 里必须能看到“为什么这轮没压”。
		appendFact(
			pi,
			makeFact({
				kind: 'compact',
				writer: 'custom-compaction',
				channel: 'event:compact-plan',
				mode: ctx.mode,
				detail: { plan, error: 'plan-exhausted', exhausted: true, attempts: plan.length },
			}),
		);
		return undefined;
	} finally {
		compactingInProgress = false;
		safeStatusRefresh(ctx);
	}
}

/** 一次方案评估产出的可执行计划（尚未写「进入评估」记录） */
interface PlannedCompaction {
	plan: string[];
	basePlan: string[];
	decision: ReturnType<typeof decide>;
	advisorRecord: AdvisorRecord;
	usage: DecideInput['usage'];
	sessionId: string | undefined;
	candidates: string[];
	policyCfg: PolicyConfig;
}

/** 写「进入联合评估」记录（可执行计划；按发起边界标注 boundary） */
function recordPlannedCompaction(
	planned: PlannedCompaction,
	initiator: DecisionInitiator,
	boundary: DecisionBoundary,
): void {
	appendDecision({
		...buildDecisionRecord({
			initiator,
			boundary,
			decision: planned.decision,
			gate: 'ok',
			usage: planned.usage,
			sessionId: planned.sessionId,
			candidates: planned.candidates,
		}),
		// 原计划来自 `decide()`，**不能用** `finalDecision`（判定模型建议等待时它已被清空）；
		// 否则历史里"原计划 A → 判定模型建议等待"只剩后半句（ADR-0134 D1/D4）。
		basePlan: planned.basePlan,
		finalPlan: planned.plan,
		advisor: planned.advisorRecord,
	});
}

/**
 * 决策链（ADR-0109 / ADR-0110 D4）：快照 → 门 → 决定器 → 判定模型 → 计划。
 *
 * 只在**发起点**调用（`turn_end` / `agent_end` / 宿主发起时）。
 * 返回可执行计划；无计划时已按既有约定写 wait 记录/刷新状态并返回 undefined。
 */
async function planCompaction(
	pi: ExtensionAPI,
	ctx: CtxLike,
	initiator: DecisionInitiator,
	boundary: DecisionBoundary,
): Promise<PlannedCompaction | undefined> {
	const contextUsage = ctx.getContextUsage();
	if (!contextUsage || contextUsage.tokens === null) return;

	const policyCfg = policyOf();
	const policy = policyCfg.policy;
	const usage = {
		tokens: contextUsage.tokens,
		percent: contextUsage.percent,
		window: ctx.model?.contextWindow,
	};
	const sessionId = safeSessionId(ctx);
	// 主动评估开始：上一轮宿主压缩的事实不再代表当前状态；判定模型的失败标记同样属于
	// “最近一次评估”，否则一次瞬时失败会永久挂在状态栏上冒充当前状态。
	hostResultNote = undefined;
	advisorFailure = undefined;

	const branch = safeBranch(ctx);
	const snapshot = buildSnapshot({
		branch,
		usage,
		window: ctx.model?.contextWindow,
		includeEvents: !policy.modelGroups,
	});
	// 事件族 fail-loud（ADR-0109 D9）：关掉事实写入时，依赖事件的加速条件会永不成立，
	// 静默的话行为会随环境漂移（测试沙箱默认 PI_JOURNAL=off）。
	// 日志 + 状态栏标注（状态栏由 journalOff 带到 updateStatus）。
	journalOff = !policy.modelGroups && !snapshot.eventRecording;
	if (journalOff && !warnedEventUnavailable) {
		warnedEventUnavailable = true;
		log.warn('event log disabled (PI_JOURNAL=off): event-based acceleration never fires');
	}
	const state = readGateState(
		recentDecisionRecords(200, {}, sessionId),
		policy.gates.cooldownMs,
		sessionId,
	);
	const gate = evaluateGates({
		gates: policy.gates,
		snapshot,
		state,
		reentrant: compactingInProgress,
		modelResolved: ctx.model !== undefined,
	});
	// 门必须可见（ADR-0109 D7）：状态栏带短标签，面板/日志用完整 detail。
	lastGateNote = gateNote(gate);

	// 保留历史日志串（e2e 与排查清单按它定位），策略字段追加在后
	log.info(
		'Proactive trigger check:',
		`${usage.tokens.toLocaleString()} tokens`,
		usage.percent !== null ? `(${usage.percent.toFixed(1)}%)` : '',
		'candidates:',
		policy.candidates,
		'gate:',
		gate.verdict,
		gate.detail ? `(${gate.detail})` : '',
		'initiator:',
		initiator,
	);

	if (gate.verdict !== 'ok') {
		appendDecision({
			...buildDecisionRecord({
				initiator,
				boundary,
				decision: {
					kind: 'wait',
					plan: [],
					reason: `gate:${gate.verdict}`,
					maskedRows: [],
				},
				gate: gate.verdict,
				usage,
				sessionId,
				candidates: policy.candidates,
			}),
			gate: gate.verdict,
		});
		safeStatusRefresh(ctx);
		return undefined;
	}

	const available = Object.keys(policyCfg.methods).filter((id) =>
		isMethodAvailable(policyCfg.methods[id]),
	);
	let decision = decide(policy, policyCfg.methods, {
		...(policy.modelGroups
			? groupedInput(ctx, policyCfg, usage)
			: {
					usage,
					modelSpec: toModelSpec(ctx.model),
					eventAccelerated: isEventAccelerated(snapshot),
					available,
				}),
		complexity: complexityOf(snapshot),
	});

	// D3：`wait` 不越过 pi 的保底线——越过 `contextWindow - reserveTokens` 时强制 passthrough。
	// 不变量只约束"等着不压"，不覆盖已有计划：有更好的方法就照常用它。
	const reserveLine =
		!policy.modelGroups && usage.window !== undefined
			? usage.window - piReserveTokens(pi, toModelSpec(ctx.model))
			: undefined;
	if (reserveLine !== undefined && usage.tokens > reserveLine && decision.kind === 'wait') {
		log.info(
			'over pi reserve line (%d > window-reserve %d) — forcing passthrough instead of wait',
			usage.tokens,
			reserveLine,
		);
		decision = {
			kind: 'compact',
			plan: ['passthrough'],
			reason: 'reserve-line:passthrough',
			maskedRows: [],
		};
	}

	// 判定模型（ADR-0111）：只能在 base plan 内重排 / 插入 wait
	let plan = decision.plan;
	let advisorRecord: AdvisorRecord = { used: false };
	if (policy.advisor.enabled && decision.kind === 'compact' && decision.plan.length > 0) {
		const outcome = await consultAdvisor({
			registry: ctx.modelRegistry,
			advisor: policy.advisor,
			methods: policyCfg.methods,
			plan: decision.plan,
			snapshot,
		});
		advisorRecord = outcome.record;
		advisorFailure = outcome.record.error;
		plan = outcome.plan;
	}

	// D3 保底线必须压过判定模型（ADR-0110 D3）：`wait` 不得越过 `window - reserveTokens`。
	// 判定模型可以插入 `wait`，所以这里在它**之后**再判一次；否则不变量只是被推迟
	// （模型往返 8s 后才违反），且已付一次调用成本。
	if (plan.length === 0 && reserveLine !== undefined && usage.tokens > reserveLine) {
		log.warn(
			'advisor/decider produced wait above pi reserve line (%d > %d) — forcing passthrough',
			usage.tokens,
			reserveLine,
		);
		plan = ['passthrough'];
		// 归因必须是 reserve-line：判定模型给的是**计划内合法**的 wait，被保底线否决的
		// 不是"计划外方法"，写成 out-of-plan 会让 ADR-0111 D5 的事后复现指错方向。
		if (advisorRecord.used) advisorRecord = { ...advisorRecord, rejected: 'reserve-line' };
	}

	// 记录必须与**最终计划**一致：判定模型插入 `wait` 时，`decide()` 给出的 kind 仍是
	// `compact`，直接写下去会出现 `decision:'compact'` + `finalPlan:[]` 的自相矛盾，
	// 回检技能会把"没压"误计为压缩（ADR-0111 D5）。
	// 只保留一个改写方向（compact → wait）：`wait → compact` 不可能发生——
	// 保底线的改写分支已把 decision 置为 compact，而 advisor 只在 compact 时运行。
	const finalDecision =
		plan.length === 0 && decision.kind === 'compact'
			? { ...decision, kind: 'wait' as const, plan: [], reason: 'advisor:wait' }
			: decision;

	// ADR-0109 D10：只记**进入联合评估**的决策。条件行同时承担"叫进评估"的职责，
	// 所以「无行命中 + 兜底 wait + 未触发保底线」= 这次根本没进入评估，不落记录——
	// 否则每轮 `agent_end` 都会写一条 `fallback:wait`，把 jsonl 与回检统计稀释成噪声
	// （面板的「本次会话尚未进入评估」也会因此永远不可达）。
	if (
		plan.length === 0 &&
		decision.kind === 'wait' &&
		decision.rowIndex === undefined &&
		decision.reason === 'fallback:wait'
	) {
		safeStatusRefresh(ctx);
		return undefined;
	}

	if (plan.length === 0) {
		appendDecision({
			...buildDecisionRecord({
				initiator,
				boundary,
				decision: finalDecision,
				gate: 'ok',
				usage,
				sessionId,
				candidates: policy.candidates,
			}),
			basePlan: decision.plan,
			finalPlan: plan,
			advisor: advisorRecord,
		});
		safeStatusRefresh(ctx);
		return undefined;
	}

	return {
		plan,
		basePlan: decision.plan,
		decision: finalDecision,
		advisorRecord,
		usage,
		sessionId,
		candidates: policy.candidates,
		policyCfg,
	};
}

/**
 * 策略评估 + 中断式执行（`agent_end` 回退路径 / 手动 `evaluateProactiveTrigger`）。
 */
async function dispatchPolicy(
	pi: ExtensionAPI,
	ctx: CtxLike,
	initiator: DecisionInitiator = 'policy',
): Promise<void> {
	const planned = await planCompaction(pi, ctx, initiator, 'agent_end');
	if (!planned) return;
	recordPlannedCompaction(planned, initiator, 'agent_end');
	// 发起即返回：runPlan 在后台按序推进（完成/失败经 compact 回调推进）。
	// `void` 不代表可以不处理异常：fire-and-forget 的 rejection 会变成 unhandled rejection。
	runPlan(
		pi,
		ctx,
		planned.plan,
		initiator,
		planned.usage,
		planned.basePlan,
		planned.sessionId,
		planned.candidates,
		planned.decision,
		{ boundary: 'agent_end' },
	).catch((e) => log.error('runPlan failed:', e instanceof Error ? e.message : String(e)));
}

/**
 * 手动压缩（`/custom-compact`）：走同一套执行器，但方法由用户指定（不经条件表）。
 */
export async function doCompact(
	pi: ExtensionAPI,
	ctx: CtxLike,
	profile: CompactionProfile,
	source: 'auto' | 'manual' = 'auto',
): Promise<void> {
	if (compactingInProgress) {
		log.debug('Compaction already in progress, skipping');
		return;
	}
	const usage = {
		tokens: ctx.getContextUsage()?.tokens ?? 0,
		percent: ctx.getContextUsage()?.percent ?? null,
		window: ctx.model?.contextWindow,
	};
	// 不阻塞调用方：压缩是"发起即返回"的动作（完成/失败经 compact 回调推进）
	runPlan(
		pi,
		ctx,
		[profile.id],
		source === 'manual' ? 'manual' : 'policy',
		usage,
		[profile.id],
		safeSessionId(ctx),
		policyOf().policy.candidates,
	).catch((e) => log.error('runPlan failed:', e instanceof Error ? e.message : String(e)));
}

/** 触发评估入口（保留旧名，语义 = 策略发起的决策链） */
export async function evaluateProactiveTrigger(pi: ExtensionAPI, ctx: CtxLike): Promise<void> {
	await dispatchPolicy(pi, ctx, 'policy');
}

// ── turn_end 无中断边界压缩 ─────────────────────────────────────

/** 边界无中断执行的单方法尝试器（自建摘要 / Pi 原生模板 / passthrough） */
function boundaryAttempt(
	ctx: CtxLike,
	preparation: NativePreparation,
	policyCfg: PolicyConfig,
): (methodId: string, profile: CompactionProfile) => Promise<AttemptResult> {
	return async (methodId, profile) => {
		const method = policyCfg.methods[methodId];
		if (method?.executor.kind === 'external') {
			// 外部适配器只能在 agent_end 中断式路径执行 → 交回剩余计划
			return { ok: false, defer: true };
		}
		const signal = (ctx as { signal?: AbortSignal }).signal;
		const startTime = Date.now();
		const ui = ctx.hasUI ? ctx.ui : undefined;
		// turn_end 是常规自动压缩路径：与中断式 compactOnce 一样登记留痕，否则 lab 的
		// reportProcessMetrics / detectRollback / reportRecompact 归因全部落空。
		rememberModel(ctx.model);
		markCompactStart(ctx, profile.id, getLeafId(ctx), 'auto');
		if (ui && typeof ui.setWorkingMessage === 'function') {
			ui.setWorkingMessage(
				`上下文压缩中：${profile.name}（${preparation.tokensBefore.toLocaleString()} tokens）`,
			);
		}
		try {
			// SAFETY: 事件处理器 ctx 与 ExtensionContext 同一对象；只用到共享字段（modelRegistry/model），
			// 类型层面仅事件泛型不同，无法直接赋值。
			const result = await summarizeWithProfile({
				ctx: ctx as unknown as ExtensionContext,
				profile,
				preparation,
				signal,
			});
			const tokensBefore = preparation.tokensBefore;
			const summaryLength = result.summary.length;
			const savedTokens = estimateSavedTokens(tokensBefore, summaryLength);
			const metric = { tokensBefore, savedTokens, summaryLength };
			const details: Record<string, unknown> = {
				...(result.details ?? {}),
				methodId: profile.id,
				executor: profile.mechanism.type,
				...(profile.mechanism.adapterId ? { adapterId: profile.mechanism.adapterId } : {}),
			};
			const draft: CompactionEntryDraft = {
				type: 'compaction',
				summary: result.summary,
				firstKeptEntryId: preparation.firstKeptEntryId,
				details,
				usage: result.usage,
			};
			const after = Math.max(0, tokensBefore - savedTokens);
			// leafAfter 由 handleTurnEndBoundary 在草稿提交后的第一个事件里补记
			// （此刻 pi 还没 append compaction 条目，getLeafId 仍是压缩前节点）。
			log.info(
				'turn_end compaction completed:',
				methodId,
				`tokens=${tokensBefore.toLocaleString()}`,
				`-> ~${after.toLocaleString()}`,
				`latency=${Date.now() - startTime}ms`,
			);
			void reportProcessMetrics({
				latencyMs: Date.now() - startTime,
				savedTokens,
				summaryLength,
			});
			if (ui) {
				ui.notify(
					`压缩完成（${profile.name}）：约 ${tokensBefore.toLocaleString()} → ${after.toLocaleString()} tokens`,
					'info',
				);
			}
			return { ok: true, metric, draft };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (signal?.aborted) {
				// 用户取消不是压缩完成：清掉留痕，避免 detectRollback 把未推进的 leaf 误判为回退。
				clearRecentCompact();
				log.info('turn_end compaction aborted by user:', methodId);
				return { ok: false, aborted: true, error: message };
			}
			clearRecentCompact();
			log.error(
				'turn_end compaction failed:',
				methodId,
				`latency=${Date.now() - startTime}ms`,
				message,
			);
			return { ok: false, error: message };
		} finally {
			if (ui && typeof ui.setWorkingMessage === 'function') {
				try {
					ui.setWorkingMessage();
				} catch (e) {
					log.warn(
						'setWorkingMessage restore failed:',
						e instanceof Error ? e.message : String(e),
					);
				}
			}
		}
	};
}

/**
 * `turn_end` 无中断边界压缩入口。
 *
 * - 每轮正常完成（completed）时执行统一策略评估链；
 * - 命中内置执行体（自建摘要 / Pi 原生模板 / passthrough）且切点准备可用 →
 *   直接生成摘要并返回 `CompactionEntryDraft`，不 abort 当前 run；
 * - 外部适配器或切点准备不可用 → 交回 `agent_end` 沿用中断式协作路径；
 * - 无中断路径**不**触发 `aftermath.autoContinue`。
 */
async function handleTurnEndBoundary(
	pi: ExtensionAPI,
	ctx: CtxLike,
	event: { outcome?: string; entries?: SessionBoundaryDraft[] },
): Promise<SessionBoundaryDraft[] | undefined> {
	// 只要本 run 走过 turn_end（含 aborted / error），就标记已由 turn_end 处理：
	// 避免非 completed 轮次在随后的 agent_end 误走旧回退路径发起 ctx.compact()
	// （ctx.compact 首句 abort() 会直接掐断宿主的自动重试与溢出恢复）。
	turnEndHandledThisRun = true;
	if (event.outcome !== 'completed') {
		// 非正常结束的轮次可能紧跟在已缓存 pendingAgentEnd 的长工具链轮次之后：
		// 必须作废该延迟计划，避免随后的 agent_end 发起 ctx.compact() 掐断宿主重试/溢出恢复。
		pendingAgentEnd = undefined;
		return undefined;
	}
	if (compactingInProgress) return undefined;
	if (pendingAgentEnd) return undefined; // 已有交回 agent_end 的待执行计划

	// v2 modelGroups：轮末采样净增量，让长工具链中途即可预测 projectedRemainingAtMost
	if (policyOf().policy.modelGroups) {
		const usage = ctx.getContextUsage();
		growthForecast.observe(toModelSpec(ctx.model), usage?.tokens, ctx.model?.contextWindow);
	}

	const planned = await planCompaction(pi, ctx, 'policy', 'turn_end');
	if (!planned) return undefined;

	const firstMethod = planned.policyCfg.methods[planned.plan[0]];
	if (firstMethod?.executor.kind === 'external') {
		log.info('turn_end boundary: external adapter selected — deferring to agent_end');
		recordPlannedCompaction(planned, 'policy', 'agent_end');
		pendingAgentEnd = { planned, boundary: 'agent_end' };
		return undefined;
	}

	// SAFETY: 事件处理器 ctx 与 ExtensionContext 同一对象；prepareNativeCompaction 只读
	// sessionManager.getBranch 与 model，不依赖事件泛型。
	const prepared = prepareNativeCompaction(ctx as unknown as ExtensionContext, getSettings);
	if (!prepared.available) {
		log.info('turn_end boundary: host cut-point unavailable — deferring to agent_end');
		recordPlannedCompaction(planned, 'policy', 'agent_end');
		pendingAgentEnd = { planned, boundary: 'agent_end' };
		return undefined;
	}

	recordPlannedCompaction(planned, 'policy', 'turn_end');

	if (!prepared.preparation) {
		// 切点为空：not-applicable（session 过短 / 无可压历史）→ 不记 failure、不触发冷却
		appendDecision({
			...buildDecisionRecord({
				initiator: 'policy',
				boundary: 'turn_end',
				decision: {
					...planned.decision,
					kind: 'wait',
					plan: [],
					reason: `not-applicable:${planned.plan[0]}`,
					maskedRows: planned.decision.maskedRows ?? [],
				},
				usage: planned.usage,
				sessionId: planned.sessionId,
				candidates: planned.candidates,
			}),
			basePlan: planned.basePlan,
			finalPlan: planned.plan,
		});
		log.info('turn_end compaction not applicable (empty cut point):', planned.plan[0]);
		safeStatusRefresh(ctx);
		return undefined;
	}

	const draft = await runPlan(
		pi,
		ctx,
		planned.plan,
		'policy',
		planned.usage,
		planned.basePlan,
		planned.sessionId,
		planned.candidates,
		planned.decision,
		{
			boundary: 'turn_end',
			attempt: boundaryAttempt(ctx, prepared.preparation, planned.policyCfg),
			onDeferred: (remainingPlan) => {
				// 该决策的「发起边界」是 turn_end（「进入评估」与已试记录均已按它写成）：
				// 剩余计划虽在 agent_end 执行，仍沿用同一 boundary，避免一次决策被拆成两个边界。
				pendingAgentEnd = {
					planned: { ...planned, plan: remainingPlan },
					boundary: 'turn_end',
				};
			},
		},
	);

	if (draft) {
		// 无中断边界提交后不会派发 session_compact：在这里自行刷新派生缓存；
		// leafAfter 补记与状态栏刷新延后到草稿提交后的第一个事件（flushBoundaryCommit）。
		composition = undefined;
		growthForecast.reset();
		historyCache = undefined;
		hostResultNote = undefined;
		pendingBoundaryCommitFlush = true;
		return [...(event.entries ?? []), draft];
	}
	safeStatusRefresh(ctx);
	return undefined;
}

// 方法可用性判据统一在 mechanisms/index.ts（两条发起路径共用同一实现）

function safeSessionId(ctx: CtxLike): string | undefined {
	try {
		return ctx.sessionManager?.getSessionId?.();
	} catch {
		return undefined;
	}
}

function safeBranch(ctx: CtxLike): SnapshotEntry[] {
	try {
		const branch = ctx.sessionManager?.getBranch?.();
		return (branch ?? []) as SnapshotEntry[];
	} catch {
		return [];
	}
}

// ── Extension entry ─────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	log.info('Extension loaded');
	getSettings = () => pi.getSettings?.();
	pi.on('context_with_system', (event) => {
		if (policyOf().policy.modelGroups) {
			composition = observeComposition(event.messages);
			log.info(
				'Context composition (observed request chars and counts): %s',
				JSON.stringify(composition),
			);
		}
	});

	// Load config on startup
	loadConfig();

	// 隐形 continue 的过滤已集中到 @zenone/pi-journal（ADR-0108）：全仓唯一的
	// context 过滤实现。本插件只负责发出结构合规的 marker（content:[] + display:false）。

	// ── On session start/reload: set session ID, track model, load session-specific config ──
	pi.on('session_start', async (_event, ctx) => {
		resetBoundaryState();
		growthForecast.reset();
		historyCache = undefined;
		lastGateNote = undefined;
		advisorFailure = undefined;
		composition = undefined;
		hostResultNote = undefined;
		await loadNativeCompaction();
		const sid = ctx.sessionManager.getSessionId();
		if (sid) {
			setSessionId(sid);
		} else {
			reloadConfig();
		}
		// 评估基线（ADR-0109 D10）：使「没有任何决策记录」可被解释为「从未进入评估」
		appendBaseline({
			phase: 'start',
			sessionId: sid,
			policyId: policyOf().policy.id,
			candidates: policyOf().policy.candidates,
			methods: Object.keys(policyOf().methods),
			gateEnabled: policyOf().policy.gates.enabled,
			rows: policyOf().policy.rows.length,
		});
		// 记录当前模型 + 候选集（日志用；候选集来自策略，不再读 legacy 启用集）
		const modelSpec = toModelSpec(ctx.model);
		log.info(
			'Session start — model:',
			modelSpec ?? 'unknown',
			'candidates:',
			policyOf().policy.candidates,
		);
		// 注册 pi-lab 实验（弱依赖，不可用时降级）；臂 = 策略派生视图里的方法
		// （不再读 legacy 配置：迁移后 legacy 层已被策略结构取代）
		initExperiments(ctx, Object.values(policyLegacyView().profiles));
		safeStatusRefresh(ctx);
	});

	// ── Register /custom-compaction-setting command ───────────
	const deleteMenu = createDeleteMethodMenu();
	pi.on('session_shutdown', () => deleteMenu.clear());
	pi.registerCommand('custom-compaction-setting', {
		description: compactionCommands[0].description,
		handler: async (args, ctx) => {
			const [sub = '', rest = ''] = args.trim().split(/\s+([\s\S]+)/, 2);
			if (sub === 'resolve-option') {
				const params = rest.split(/\s+/);
				const command =
					params.length === 2 &&
					deleteMenu.resolve(ctx.sessionManager.getSessionId(), params[0], params[1]);
				ctx.ui.notify(
					command || '编号无效、已过期或不属于本会话',
					command ? 'info' : 'warning',
				);
				return;
			}
			if (sub === 'delete-method' || sub === 'delete-menu') {
				const target = parseDeleteMethodArgs(rest);
				if (!target) {
					ctx.ui.notify(`用法：${sub} --scope user|project --id <方法>`, 'warning');
					return;
				}
				if (sub === 'delete-method') {
					await deleteMethod(ctx, target.methodId, target.scope);
					safeStatusRefresh(ctx);
				} else {
					const methods = editablePolicy(ctx, target.scope)?.config.methods;
					const method =
						methods &&
						Object.hasOwn(methods, target.methodId) &&
						!BUILTIN_METHOD_IDS.includes(target.methodId)
							? methods[target.methodId]
							: undefined;
					const text =
						method &&
						deleteMenu.show(
							ctx.sessionManager.getSessionId(),
							target.scope,
							target.methodId,
							method.label,
						);
					ctx.ui.notify(text || '目标层没有可展示的方法', text ? 'info' : 'warning');
				}
				return;
			}
			if (sub) {
				ctx.ui.notify('未知压缩设置子命令', 'warning');
				return;
			}
			reloadConfig();
			// 策略缓存也必须失效：`loadPolicy` 的缓存不带 mtime 检查，外部（另一会话/手改
			// config.json）改过策略时，只刷 legacy store 会让面板展示旧策略，
			// 而面板任一次保存都会把整份陈旧对象写回、覆盖外部改动。
			reloadPolicy();
			// 技能可见性检测（ADR-0112 D8）：面板据此给出"技能已装/未装"两态文案
			const skillNames = new Set(
				pi
					.getCommands()
					.filter((c) => c.source === 'skill')
					.map((c) => c.name),
			);
			if (!policyOf().policy.modelGroups) {
				await openPolicyPanel(ctx, skillNames);
			} else {
				await loadNativeCompaction();
				await openGroupedPanel(ctx, {
					getSettings,
					input: (cfg, usage) => groupedInput(ctx, cfg, usage),
					skillNames,
					composition: () => composition,
					gate: () => lastGateNote,
				});
			}
			safeStatusRefresh(ctx);
		},
	});

	pi.registerCommand('custom-compaction-rule', {
		description: '为最近命中的自动规则提交明确方法反馈，或查看/采纳/撤销规则提升候选。',
		handler: async (_args, ctx) => {
			await openRulePromotion(ctx);
			safeStatusRefresh(ctx);
		},
	});

	// ── Register /custom-compact command ──────────────────────
	// Usage:
	//   /custom-compact                        — pick profile via selector (Tab to supplement)
	//   /custom-compact <profile-name>         — compact with the named profile
	const triggerHandler = async (_args: string, ctx: ExtensionCommandContext) => {
		// 方法清单以**策略**为准（legacy 配置层在迁移后已不含 profiles，
		// 继续读它会让手动压缩静默退化到内置默认）
		const profiles = policyLegacyView().profiles;
		const entries = Object.entries(profiles);
		if (entries.length === 0) {
			if (ctx.hasUI) ctx.ui.notify('没有可用的压缩方法', 'error');
			return;
		}

		let chosenProfile: CompactionProfile | undefined;
		let supplement: string | undefined;
		const trimmedName = _args.trim();

		if (trimmedName) {
			// Arg given → try to match as profile id or name (case-insensitive)
			const match = entries.find(
				([id, p]) =>
					id.toLowerCase() === trimmedName.toLowerCase() ||
					p.name.toLowerCase() === trimmedName.toLowerCase(),
			);
			if (match) {
				chosenProfile = match[1];
			} else if (ctx.hasUI) {
				ctx.ui.notify(
					`未找到方法 "${trimmedName}"（可用：${entries.map(([id]) => id).join(', ')}）`,
					'warning',
				);
			}
		}

		if (!chosenProfile) {
			// Resolve which profile to use
			if (entries.length === 1) {
				chosenProfile = entries[0][1];
				// Supplement can still be provided via the selector prompt
			} else if (ctx.hasUI) {
				// 手动入口复用方法库：不可用的方法**照列出来并写明原因**（ADR-0134 D4），
				// 直接过滤掉会让人以为是列表漏了某个方法。
				const cfg = policyOf();
				const selectOptions = entries.map(([id, p]) => {
					const availability = methodAvailability(cfg, id, ctx);
					const mechanism =
						p.mechanism.type === 'adapter'
							? `外部适配器：${p.mechanism.adapterId}`
							: p.mechanism.type === 'pass_through'
								? 'Pi 原生'
								: p.model;
					return {
						value: id,
						label: availability.available ? p.name : `${p.name}  [不可用]`,
						description: availability.available
							? mechanism
							: `不可用：${availability.reason}`,
					};
				});
				// dialog-source: human 设置面板入口：仅人类主动打开（ADR-0161 B 类）
				const result = await showSelect(
					ctx,
					'选择压缩方法  (Tab 可补充说明)',
					selectOptions,
				);
				if (!result) return;
				chosenProfile = profiles[result.value];
				supplement = result.supplement;
			} else {
				return;
			}
		}

		if (!chosenProfile) {
			ctx.ui.notify('没有选中压缩方法', 'warning');
			return;
		}
		const availability = methodAvailability(policyOf(), chosenProfile.id, ctx);
		if (!availability.available) {
			ctx.ui.notify(`所选压缩方法不可用：${availability.reason}`, 'warning');
			return;
		}
		// Store supplement for the compactor to pick up
		if (supplement) setPendingSupplement(supplement);
		// 重压信号（自动压缩后 30min 内手动重压 = 对上次不满）
		await reportRecompact();
		await doCompact(pi, ctx, chosenProfile, 'manual');
	};

	pi.registerCommand('custom-compact', {
		description: compactionCommands[4].description,
		handler: triggerHandler,
	});

	// ── /tree 分支切换后刷新状态栏 ───────────────────────
	// navigateTree 切换分支会立即替换 agent context（buildSessionContext），
	// 但不触发 agent_end，widget 若不刷新会停留在旧分支的 percent/tokens。
	// session_tree 在切换完成后 emit（带 newLeafId/oldLeafId），此处取实时 usage 刷新。
	pi.on('session_tree', async (_event, ctx) => {
		resetBoundaryState();
		composition = undefined;
		growthForecast.reset();
		historyCache = undefined;
		hostResultNote = undefined;
		safeStatusRefresh(ctx);
	});

	pi.on('model_select', (_event, ctx) => {
		composition = undefined;
		growthForecast.reset();
		historyCache = undefined;
		hostResultNote = undefined;
		safeStatusRefresh(ctx);
	});

	// ── turn_end 无中断边界压缩（唯一常规主动发起点）──
	pi.on('agent_start', async () => {
		turnEndHandledThisRun = false;
		pendingAgentEnd = undefined;
	});

	pi.on('turn_end', async (event, ctx) => {
		// 上一轮草稿提交后的第一个事件也可能是本轮的 turn_end
		flushBoundaryCommit(ctx);
		const entries = await handleTurnEndBoundary(pi, ctx, event);
		return entries ? { entries } : undefined;
	});

	// 草稿提交后最早到达的事件（同一 run 继续下一轮时）；仅在有 pending 草稿时工作
	pi.on('turn_start', async (_event, ctx) => {
		flushBoundaryCommit(ctx);
	});

	// ── Proactive trigger: agent_end 仅作中断式回退（外部适配器 / 切点不可用）──
	// agent_end fires when the agent has completed its processing loop.
	// We do NOT check isIdle() here because pi's internal isStreaming
	// flag is still true when agent_end fires (even though processing is done).
	// The compactingInProgress flag prevents re-entry.
	pi.on('agent_end', async (_event, ctx) => {
		// turn_end 草稿已提交：先补记 leafAfter（在回退检测与刷新之前）
		flushBoundaryCommit(ctx);
		safeStatusRefresh(ctx);

		// 回退信号检测：用户是否回到压缩之前的位置（对最近一次压缩不满）。
		// 树判断委托 pi-session-tree 的 detectDiverge 基础原语（ADR 0023）。
		const tree = createSessionTreeWithPi(
			ctx.sessionManager as Parameters<typeof createSessionTreeWithPi>[0],
		);
		if (detectRollback(ctx, tree)) {
			log.info('Rollback signal reported');
		}

		if (compactingInProgress) return;

		const deferred = pendingAgentEnd;
		pendingAgentEnd = undefined;
		const handledAtTurnEnd = turnEndHandledThisRun;
		turnEndHandledThisRun = false;

		if (!handledAtTurnEnd && policyOf().policy.modelGroups) {
			const usage = ctx.getContextUsage();
			growthForecast.observe(toModelSpec(ctx.model), usage?.tokens, ctx.model?.contextWindow);
		}

		if (deferred) {
			// turn_end 已评估并写了「进入评估」记录，这里只执行剩余计划（中断式）
			const { planned, boundary } = deferred;
			log.info('agent_end: executing deferred compaction plan', planned.plan.join(','));
			runPlan(
				pi,
				ctx,
				planned.plan,
				'policy',
				planned.usage,
				planned.basePlan,
				planned.sessionId,
				planned.candidates,
				planned.decision,
				{ boundary },
			).catch((e) =>
				log.error('runPlan failed:', e instanceof Error ? e.message : String(e)),
			);
			return;
		}
		// turn_end 已处理（含非 completed 轮次 / 内置策略已执行 / 判定等待 / 无计划）→ 不重复发起
		if (handledAtTurnEnd) return;
		// 无 turn_end 事件可用的路径（如单测直调 agent_end）保留旧中断式入口
		await evaluateProactiveTrigger(pi, ctx);
	});

	// ── 评估点（便宜）：只刷新状态栏与 widget，不发起压缩，也不产证据（ADR-0110 D4）──
	// tick 不派发：`ctx.compact()` 首句是 abort()，在评估点发起等于打断当前 run。
	pi.on('message_end', async (_event, ctx) => {
		if (pendingBoundaryCommitFlush) {
			flushBoundaryCommit(ctx);
			return;
		}
		safeStatusRefresh(ctx);
	});

	// ── 评估点：只刷新状态栏与 widget，不发起（ADR-0110 D4）──
	// 评估频率（evaluationFrequency）不再决定发起点：策略决策固定发生在 agent_end
	// （唯一安全的"run 已结束"点），见 ADR-0110 D4。
	pi.on('tool_execution_end', async (_event, ctx) => {
		if (pendingBoundaryCommitFlush) {
			flushBoundaryCommit(ctx);
			return;
		}
		safeStatusRefresh(ctx);
	});

	// ── Intercept compaction: custom summarization ────────────
	pi.on('session_before_compact', buildCompactionHandler(pi));

	// ── Cleanup after compaction (belt-and-suspenders) ────────
	pi.on('session_compact', async (event, ctx) => {
		// 宿主/手动压缩已发生：本 run 早先缓存的延迟计划与未冲刷边界标记作废，防重复压缩
		pendingAgentEnd = undefined;
		pendingBoundaryCommitFlush = false;
		composition = undefined;
		growthForecast.reset();
		historyCache = undefined;
		if (policyOf().policy.modelGroups && event.reason !== 'manual') {
			recordHostResult(ctx, event.reason, event.compactionEntry.tokensBefore, {
				fromExtension: event.fromExtension,
			});
			safeStatusRefresh(ctx);
		}
		compactingInProgress = false;
		// 善后：唯一继续来源（ADR-0110 D6）。只有**宿主发起**的压缩在这里续跑；
		// 本插件经 `ctx.compact()` 发起的那次，此处压缩控制器尚未清除
		// （`sendUserMessage` 会确定性抛错），改由 runPlan 在 onComplete 之后执行。
		const pending = takePendingAftermath();
		if (pending && !pending.selfInitiated) {
			applyAftermath(pi, ctx, pending.profile, pending.initiator);
		}
	});

	// ── 宿主发起压缩失败：必须留痕（ADR-0109 D8 / ADR-0110 D7）──
	// pi 只在成功时写 `compaction` 条目，失败走本事件。本插件经 `ctx.compact()` 发起的那次
	// 由 `runPlan` 记录（含 not-applicable 分类），这里只补**宿主发起**的那条——
	// 否则宿主路径的失败在 jsonl 里没有任何痕迹，G5 冷却与回检的失败统计永远是 0。
	pi.on('session_compact_failed', (event, ctx) => {
		// 稳定取消信号：该字段在 onError 之前由 pi 发出，供 compactOnce.onError 判取消（不依赖错误文案）
		lastCompactAborted = Boolean(event.aborted);
		const pending = takePendingAftermath();
		if (pending?.selfInitiated) return;
		// 本插件自己的计划还在推进时，失败由 `runPlan` 记（避免两个写入方各记一条）；
		// 宿主发起路径不会置这个 flag。
		if (compactingInProgress) return;
		// 主动取消（aborted）无归因价值；预检拒绝（Nothing to compact）不是方法失败，
		// 记成 failure 会让下一次正常评估被 60s 冷却挡住（与 runPlan 同判据）。
		if (event.aborted) return;
		const error = event.errorMessage ?? 'unknown';
		if (isNotApplicable(error)) return;
		if (policyOf().policy.modelGroups && event.reason !== 'manual') {
			recordHostResult(ctx, event.reason, ctx.getContextUsage()?.tokens ?? 0, {
				error,
				fromExtension: event.fromExtension,
			});
			return;
		}

		const usage = ctx.getContextUsage();
		const usageSnapshot = {
			tokens: usage?.tokens ?? 0,
			percent: usage?.percent ?? null,
			window: ctx.model?.contextWindow,
		};
		const methodId = pending?.profile.id;
		appendDecision({
			...buildDecisionRecord({
				initiator: hostInitiator(event.reason),
				decision: {
					kind: 'wait',
					plan: [],
					reason: 'failed:host-compaction',
					maskedRows: [],
				},
				usage: usageSnapshot,
				sessionId: safeSessionId(ctx),
				candidates: policyOf().policy.candidates,
			}),
			basePlan: methodId ? [methodId] : [],
			failure: { methodId: methodId ?? '(unknown)', attempt: 1, error },
		});
		appendFact(
			pi,
			makeFact({
				kind: 'compact',
				writer: 'custom-compaction',
				channel: 'event:session_compact_failed',
				mode: ctx.mode,
				detail: { methodId, error, reason: event.reason },
			}),
		);
	});

	// ── Cleanup on session shutdown ───────────────────────────
	pi.on('session_shutdown', async () => {
		appendBaseline({
			phase: 'end',
			policyId: policyOf().policy.id,
			candidates: policyOf().policy.candidates,
			methods: Object.keys(policyOf().methods),
			gateEnabled: policyOf().policy.gates.enabled,
			rows: policyOf().policy.rows.length,
		});
		compactingInProgress = false;
		resetBoundaryState();
		setPendingSupplement(undefined);
		setPendingProfile(undefined);
		resetLabState();
	});
}
