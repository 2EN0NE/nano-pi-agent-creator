/**
 * Compactor module — handles the actual summarization logic.
 *
 * This module creates the handler for session_before_compact events.
 * It uses the active profile's model and prompt to generate summaries.
 *
 * ⚠️ Auth resolution:
 *   pi-ai's complete() internally uses getEnvApiKey() which ONLY checks env vars.
 *   But users configure their API key through Pi's model registry (auth storage,
 *   settings.json, models.json), NOT through env vars. So we MUST resolve auth
 *   explicitly via ctx.modelRegistry.getApiKeyAndHeaders() and pass apiKey/headers
 *   in the options. Without this, the model call will fail with an auth error.
 */

import { complete } from '@earendil-works/pi-ai/compat';
import {
	compact as nativeCompact,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
} from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import type { CompactionProfile } from './types.js';
import {
	buildSummaryPromptText,
	buildSummaryUserMessage,
	extractSummaryText,
	modelWithAuthOverrides,
	resolveSummaryMaxTokens,
	resolveSummaryModelOrNull,
	stringHeaders,
} from './summarize.js';
import { getAdapter, isMethodAvailable } from './mechanisms/index.js';
import { loadConfig } from './config.js';
import { decide, deriveLegacyView, loadPolicy, type Decision } from './policy.js';
import { buildSnapshot, complexityOf, isEventAccelerated } from './snapshot.js';
import { appendDecision, buildDecisionRecord, type DecisionInitiator } from './decisions.js';

const log = createLogger('custom-compaction:compactor');

// ── Pending supplement ──────────────────────────────────────────
// Stored before compact() is called, consumed in session_before_compact.
// Thread-safe because compactingInProgress prevents concurrent compactions.

let _pendingSupplement: string | undefined;

export function setPendingSupplement(s?: string): void {
	_pendingSupplement = s;
}

export function getAndClearPendingSupplement(): string | undefined {
	const s = _pendingSupplement;
	_pendingSupplement = undefined;
	return s;
}

// ── Pending profile ────────────────────────────────────────────
// doCompact 在触发 compaction 前写入「触发决策选中的 profile」，
// session_before_compact 读取它——保证拦截阶段与触发决策使用同一 profile
// （ADR-0036：启用集 → 触发集 → 路由规则择一）。

let _pendingProfile: CompactionProfile | undefined;
/**
 * 本次压缩的善后登记（ADR-0110 D6）：谁续跑、按哪个方法续跑。
 *
 * `selfInitiated` 决定谁来消费它：
 * - `true`（本插件经 `ctx.compact()` 发起）→ 由 `runPlan` 在 onComplete 之后执行。
 *   `session_compact` 阶段压缩控制器尚未清除，`sendUserMessage` 会确定性抛错，
 *   所以这条路径**必须**晚于 onComplete（见 AGENTS「compact 事件时序」）。
 * - `false`（宿主 pi 发起：threshold / overflow）→ 由 `session_compact` 执行；
 *   此时没有插件侧的 `ctx.compact()` 控制器，调用是安全的。
 */
let _aftermath: PendingAftermath | undefined;

export interface PendingAftermath {
	profile: CompactionProfile;
	initiator: DecisionInitiator;
	selfInitiated: boolean;
}

export function setPendingAftermath(
	profile: CompactionProfile,
	initiator: DecisionInitiator,
	selfInitiated: boolean,
): void {
	_aftermath = { profile, initiator, selfInitiated };
}

export function takePendingAftermath(): PendingAftermath | undefined {
	const pending = _aftermath;
	_aftermath = undefined;
	return pending;
}

export function setPendingProfile(p?: CompactionProfile): void {
	_pendingProfile = p;
}

export function getAndClearPendingProfile(): CompactionProfile | undefined {
	const p = _pendingProfile;
	_pendingProfile = undefined;
	return p;
}

// ── Pending compact result（过程指标：供 doCompact onComplete 上报实验） ──

export interface CompactResult {
	/** 压缩前 token 数 */
	tokensBefore: number;
	/** 摘要长度（字符） */
	summaryLength: number;
	/** 估计节省的 token（tokensBefore - 摘要 tokens） */
	savedTokens: number;
}

/**
 * 估算压缩节省的 token：摘要字符数 / 4 ≈ token 数。
 * 作为实验 guardrail 指标（无 ground truth 可用，仅供相对比较）。
 */
export function estimateSavedTokens(tokensBefore: number, summaryLength: number): number {
	return Math.max(0, tokensBefore - Math.round(summaryLength / 4));
}

let _pendingCompactResult: CompactResult | null = null;

/** 记录本次压缩的过程指标（compactor 生成摘要后调用） */
export function setCompactResult(result: CompactResult): void {
	_pendingCompactResult = result;
}

/** doCompact onComplete 读取并清空（一次压缩只消费一次） */
export function getAndClearCompactResult(): CompactResult | null {
	const r = _pendingCompactResult;
	_pendingCompactResult = null;
	return r;
}

// ── Model resolution ────────────────────────────────────────────

/**
 * Resolve the model to use for compaction based on the active profile.
 *
 * Priority:
 * 1. profile.model is "current" → use ctx.model
 * 2. profile.model is "provider/modelId" → look up in registry
 * 3. Fallback: ctx.model (whatever Pi is currently using)
 *
 * 实现与 turn_end 边界路径共用（`summarize.ts`），仅降级形式不同：这里返回 null
 * 让调用方走「通知 + 交回 Pi 默认」，不抛错。
 */
function resolveModel(profile: CompactionProfile, ctx: ExtensionContext) {
	return resolveSummaryModelOrNull(profile, ctx);
}

// ── 宿主发起：就地决策（ADR-0110 D2）────────────────────────────

/** 宿主发起方的归类（ADR-0110 D7） */
function initiatorOf(event: SessionBeforeCompactEvent): DecisionInitiator {
	if (event.reason === 'manual') return 'manual';
	return event.reason === 'overflow' ? 'pi-overflow' : 'pi-threshold';
}

/**
 * 宿主（pi）发起的压缩：就地跑决定器选方法（ADR-0110 D2）。
 *
 * - overflow：绕过门与条件表，强制 passthrough（D5）——此刻目标是"立刻腾出空间"。
 * - threshold：按条件表选；未命中则退回 passthrough（宿主已经决定了要压）。
 *
 * 注：宿主发起路径**不**咨询判定模型——压缩已在进行中，再等一次模型往返只会放大延迟。
 */
function decideForHostInitiated(
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
): CompactionProfile | undefined {
	const initiator = initiatorOf(event);
	let policyCfg;
	try {
		policyCfg = loadPolicy(loadConfig);
	} catch (e) {
		log.warn(
			'policy load failed in host-initiated path:',
			e instanceof Error ? e.message : String(e),
		);
		return undefined;
	}
	const legacy = deriveLegacyView(policyCfg);
	const sessionId = safeSessionId(ctx);
	// 用量是决策记录的核心字段：两条路径都必须写真实值（写死 0 会让记录无法解释）
	const usage = ctx.getContextUsage();
	const usageSnapshot = {
		tokens: usage?.tokens ?? 0,
		percent: usage?.percent ?? null,
		window: ctx.model?.contextWindow,
	};
	const candidates = policyCfg.policy.candidates;

	if (initiator === 'pi-overflow') {
		const methodId = policyCfg.methods.passthrough ? 'passthrough' : undefined;
		appendDecision(
			buildDecisionRecord({
				initiator,
				decision: {
					kind: 'compact',
					plan: methodId ? [methodId] : [],
					reason: 'forced:passthrough (overflow)',
					maskedRows: [],
				},
				usage: usageSnapshot,
				sessionId,
				candidates,
			}),
		);
		return methodId ? legacy.profiles[methodId] : undefined;
	}

	const snapshot = buildSnapshot({
		branch: (event.branchEntries ?? []) as Parameters<typeof buildSnapshot>[0]['branch'],
		usage: usage ?? null,
		window: ctx.model?.contextWindow,
	});
	// 可用性必须过滤（ADR-0109 D1）：adapter 未注册时若把它选进 plan[0]，
	// `session_before_compact` 里拿不到 adapter → 交回 pi 默认，计划里的下一个方法不会被尝试。
	const available = Object.keys(policyCfg.methods).filter((id) =>
		isMethodAvailable(policyCfg.methods[id]),
	);
	const decision = decide(policyCfg.policy, policyCfg.methods, {
		usage: snapshot.usage,
		modelSpec: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
		complexity: complexityOf(snapshot),
		eventAccelerated: isEventAccelerated(snapshot),
		available,
	});

	// 宿主（pi）已经决定了要压（threshold / manual / overflow），所以 `wait` 在这里不能成立
	// （ADR-0110 D3：`wait` 只在宿主保底线之前有效）。若沿用 `decide()` 的 `wait`，就会一边写
	// `decision:"wait"` + 空计划、一边用 passthrough 真压——回检会把这次压缩算成"没压"。
	// 归一成单元素直通计划，并把改写原因写进记录（与 `dispatchPolicy` 的 reserve-line 同族）。
	const hostForced = decision.kind === 'wait';
	const plan = hostForced ? ['passthrough'] : decision.plan;
	const recorded: Decision = hostForced
		? { ...decision, kind: 'compact', plan, reason: 'forced:passthrough (host-compaction)' }
		: decision;

	appendDecision(
		buildDecisionRecord({
			initiator,
			decision: recorded,
			usage: snapshot.usage,
			sessionId,
			candidates,
		}),
	);

	const picked = plan[0];
	return picked ? legacy.profiles[picked] : undefined;
}

function safeSessionId(ctx: ExtensionContext): string | undefined {
	try {
		return ctx.sessionManager?.getSessionId?.();
	} catch {
		return undefined;
	}
}

// ── Compaction handler factory ──────────────────────────────────

/**
 * Build a handler for the session_before_compact event.
 *
 * This handler:
 * 1. Reads the active profile from config
 * 2. Resolves the model (current or specific)
 * 3. Summarizes ALL messages using the profile's prompt
 * 4. Returns custom compaction content
 */
let methodFailure: string | undefined;

export function takeMethodFailure(): string | undefined {
	const error = methodFailure;
	methodFailure = undefined;
	return error;
}

/**
 * 本扩展刚返回了 `{cancel:true}`（分支切换 / 用户中止）：供 index.ts 的 onError 按本扩展
 * 自己的稳定信号判定「取消」，而不是靠 pi 的错误文案/名称。读取即清空（一次取消只消费一次）。
 */
let cancelledByExtension = false;

export function takeCompactionCancelled(): boolean {
	const cancelled = cancelledByExtension;
	cancelledByExtension = false;
	return cancelled;
}

/**
 * 清空取消标记。由 index.ts 的 `compactOnce` 在发起新一轮压缩前调用——
 * 宿主发起压缩的取消没有 `takeCompactionCancelled()` 消费方，标记会残留到下一次
 * 本插件发起的压缩；若那次在预检阶段就失败（`session_before_compact` 未运行），
 * 残留的 true 会被误判成「取消」。
 */
export function resetCompactionCancelled(): void {
	cancelledByExtension = false;
}

/**
 * 当前分支的祖先链是否仍包含指定 leaf（用于判定分支是否被切走）。
 *
 * 不能比较 leafId 是否相等：pi 的 `_appendEntry` 会把 leafId 推进到任何新追加条目上
 * （其它扩展 appendEntry / setLabel 都会推进），那只是同分支长出新节点、不是分支切换。
 * 三态返回值区分「确实切走」（changed）与「无法确认」（unknown），由调用点决定取向：
 * 压缩守卫要 fail-closed（unknown 也取消），善后 auto-continue 门要 fail-open（unknown 不拦续跑）。
 */
export type BranchLeafRelation = 'contains' | 'changed' | 'unknown';

export function branchLeafRelation(
	ctx: { sessionManager?: { getBranch?: () => Array<{ id?: string }> } },
	leafId: string,
): BranchLeafRelation {
	try {
		const branch = ctx.sessionManager?.getBranch?.();
		if (!Array.isArray(branch) || branch.length === 0) return 'unknown';
		return branch.some((entry) => entry?.id === leafId) ? 'contains' : 'changed';
	} catch (error) {
		log.warn(
			'Branch containment unknown: getBranch threw (%s)',
			error instanceof Error ? error.message : String(error),
		);
		return 'unknown';
	}
}

/** fail-closed 包装：分支无法确认视为已切换（用于压缩守卫的保守取消） */
export function branchContainsLeaf(
	ctx: { sessionManager?: { getBranch?: () => Array<{ id?: string }> } },
	leafId: string,
): boolean {
	return branchLeafRelation(ctx, leafId) === 'contains';
}

/** 跨扩展压缩态信号通道（review 的压缩追踪器订阅它；跨包不共享 import，通道名两边各写一份） */
export const COMPACTION_STATE_CHANNEL = 'custom-compaction:state';

export interface CompactionStateBroadcaster {
	events?: { emit?: (channel: string, data: unknown) => void };
}

export function buildCompactionHandler(pi?: CompactionStateBroadcaster) {
	log.info('Compaction state broadcaster registered: channel=%s', COMPACTION_STATE_CHANNEL);
	const handle = buildCompactionAttempt();
	return async (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
		// 摘要可能耗时数十秒，且 pi 按扩展加载顺序串行 await 各 session_before_compact handler：
		// 排在本扩展之后的扩展要等本 handler 返回才会被调用，观测不到摘要期间的状态。
		// 因此压缩态必须在阻塞前经事件总线广播，不能只靠其它扩展自己的 handler 追踪。
		pi?.events?.emit?.(COMPACTION_STATE_CHANNEL, { active: true, reason: event.reason });
		log.debug('Compaction state broadcast: active=true reason=%s', event.reason);
		// 只有本扩展真正接管了本次压缩（返回 compaction 或 cancel）才广播 active:false。
		// 提前返回（pass_through / 无可用方法 / 分组回落等）会把后续交给 Pi 默认摘要继续跑数十秒，
		// 此时发 false 会把 review 的压缩态误清成「未压缩」；这些回退路径由 pi 自己的
		// session_compact / session_compact_failed 收口。
		let tookOver = false;
		try {
			const strict =
				event.reason === 'manual' &&
				_pendingProfile !== undefined &&
				Boolean(loadPolicy(loadConfig).policy.modelGroups);
			try {
				const result = await handle(event, ctx);
				tookOver = Boolean(result && (result.compaction || result.cancel));
				return result;
			} catch (error) {
				if (!strict) throw error;
				methodFailure = error instanceof Error ? error.message : String(error);
				log.warn('Selected method failed; cancelling Pi fallback: %s', methodFailure);
				tookOver = true;
				return { cancel: true as const };
			}
		} finally {
			if (tookOver) {
				pi?.events?.emit?.(COMPACTION_STATE_CHANNEL, {
					active: false,
					reason: event.reason,
				});
			}
		}
	};
}

function buildCompactionAttempt() {
	return async (
		event: SessionBeforeCompactEvent,
		ctx: ExtensionContext,
	): Promise<{
		compaction?: {
			summary: string;
			firstKeptEntryId: string;
			tokensBefore: number;
			/** 方法身份（供回检按方法归因；pi 会把它持久化进 compaction 条目） */
			details?: Record<string, unknown>;
		};
		/** 摘要生成期间会话分支被切换（如 review 落点回主线）：取消本次压缩，不落主干 */
		cancel?: true;
	} | void> => {
		log.debug('session_before_compact fired');
		// 每次进入新的压缩尝试先清掉上一次的取消标记，避免陈旧标记把后续真实失败误判成取消
		cancelledByExtension = false;

		// 记录摘要开始时的 leaf：摘要生成可能耗时数十秒，期间用户/扩展可能 navigateTree 切走分支。
		// 若把旧分支的摘要写到新分支，会污染新分支上下文并被 auto-continue 把旧任务拉起来。
		// 基线必须取自 preparation 快照 `event.branchEntries`：pi 在 await 各 handler 之前就捕获
		// 了该分支，而 handler 入口时的 live leaf 可能已被并发的 navigateTree 切到主干（review
		// 落点与压缩同刻触发），拿 live leaf 会把主干误当基线、放行旁支摘要写到主干。
		const startLeafId = (() => {
			const branch = (event as { branchEntries?: Array<{ id?: string }> }).branchEntries;
			const last = Array.isArray(branch) ? branch[branch.length - 1]?.id : undefined;
			if (typeof last === 'string' && last) return last;
			try {
				const id = ctx.sessionManager?.getLeafId?.();
				if (typeof id === 'string' && id) return id;
			} catch {
				// fall through to null
			}
			return null;
		})();
		const cancelIfBranchChanged = (): { cancel: true } | undefined => {
			if (!startLeafId) return undefined;
			// 用祖先链包含判断分支是否切换：同分支追加条目只会推进 leafId，不是切换
			const relation = branchLeafRelation(ctx, startLeafId);
			if (relation === 'contains') return undefined;
			if (relation === 'changed') {
				log.warn(
					'Compaction cancelled: session branch changed during summarization (start=%s)',
					startLeafId,
				);
			} else {
				log.warn(
					'Compaction cancelled: session branch unconfirmable during summarization (start=%s)',
					startLeafId,
				);
			}
			cancelledByExtension = true;
			return { cancel: true };
		};

		// 使用策略发起的 profile；为空 = 宿主（pi）发起 → 就地跑决定器（ADR-0110 D2）
		const grouped = Boolean(loadPolicy(loadConfig).policy.modelGroups);
		if (grouped && event.reason !== 'manual') return;
		const pendingProfile = getAndClearPendingProfile();
		if (grouped && !pendingProfile) return;
		const strictMethod = grouped;
		const profile = pendingProfile ?? decideForHostInitiated(event, ctx);
		if (!profile) {
			log.warn('Host-initiated compaction: no usable method — falling back to pi default');
			return; // let Pi default handle it
		}
		// 善后登记（单一继续来源，ADR-0110 D6）：消费方由「谁发起」决定——
		// 本插件发起的压缩必须等 onComplete（此时压缩控制器才清除），宿主发起的由 session_compact 执行。
		//
		// 例外：`manual`（用户敲 /compact）**不续跑**。pi 的 `compact()` 在 `_emitSessionCompact`
		// 之后才 `_clearManualCompactionState()`，而 `prompt()` 有硬守卫
		// `_compactionAbortController !== undefined → throw`，于是可见续跑必然抛错弹框、
		// 隐形续跑则在控制器未清时进 run（未验证路径）。要续跑请显式 `/continue`。
		const initiator = initiatorOf(event);
		const suppressAftermath = initiator === 'manual';
		if (suppressAftermath) {
			log.info('Manual compaction: aftermath suppressed（用户可显式 /continue 续跑）');
		}
		setPendingAftermath(profile, initiator, pendingProfile !== undefined || suppressAftermath);

		// ── Dispatch by compaction mechanism ──────────
		switch (profile.mechanism.type) {
			case 'pass_through':
				// Don't intercept — let Pi default or other extensions handle it.
				log.debug('Mechanism is "pass_through" — skipping custom-compaction handler');
				return;

			case 'adapter': {
				const adapterId = profile.mechanism.adapterId;
				if (!adapterId) {
					if (strictMethod) throw new Error('Adapter ID is missing');
					log.warn(
						'Mechanism is "adapter" but no adapterId set — passing through to default',
					);
					return; // let Pi default / other session_before_compact handlers take over
				}
				const adp = getAdapter(adapterId);
				if (!adp?.beforeCompact) {
					if (strictMethod) throw new Error(`Adapter ${adapterId} is unavailable`);
					log.warn(
						`Adapter "${adapterId}" not found or has no beforeCompact — passing through to default`,
					);
					return; // let Pi default / other session_before_compact handlers take over
				}
				const handled = await adp.beforeCompact(ctx, profile);
				if (handled) {
					log.info(`Adapter "${adapterId}" handled compaction`);
					return;
				}
				// 计划里点名的方法**没有**真的压缩：这是失败，不是成功。
				// 旧的 pass-through 语义（交给其它 handler）只在宿主/手动路径保留——
				// 否则决策记录会把「Pi 原生摘要」记成该方法成功（ADR-0133 D5）。
				if (strictMethod) throw new Error(`Adapter ${adapterId} declined compaction`);
				// Adapter did not handle → return without intercepting.
				// This lets other session_before_compact handlers (e.g. pi-smart-compact's)
				// or Pi's default compression take over.
				log.debug(
					`Adapter "${adapterId}" did not handle — passing through to next handler`,
				);
				return;
			}

			case 'summarize':
				// Proceed with LLM summarization below
				break;
		}

		const modelInfo =
			strictMethod && profile.model !== 'current'
				? ctx.modelRegistry.find(
						profile.model.split('/')[0],
						profile.model.slice(profile.model.indexOf('/') + 1),
					)
				: resolveModel(profile, ctx);
		if (!modelInfo && strictMethod)
			throw new Error(`Summary model ${profile.model} is unavailable`);

		// Distinguish compaction flows (pi >= 0.79.10): manual /compact, context
		// threshold auto-compaction, and overflow recovery (aborted turn retried).
		log.debug('session_before_compact reason=%s willRetry=%s', event.reason, event.willRetry);

		if (!modelInfo) {
			ctx.ui.notify(
				'Custom compaction: no model available, using default compaction',
				'warning',
			);
			return; // fall back to default
		}

		// If modelInfo differs from ctx.model, notify the user
		if (
			ctx.model &&
			(ctx.model.provider !== modelInfo.provider || ctx.model.id !== modelInfo.id)
		) {
			ctx.ui.notify(`Compaction using ${modelInfo.provider}/${modelInfo.id}`, 'info');
		} else {
			ctx.ui.notify(
				`Compaction using current model (${modelInfo.provider}/${modelInfo.id})`,
				'info',
			);
		}

		const { preparation, signal } = event;
		const {
			messagesToSummarize,
			turnPrefixMessages,
			tokensBefore,
			firstKeptEntryId,
			previousSummary,
		} = preparation;

		if (profile.nativePrompt) {
			// 与自建摘要路径同一条失败约定：strict（计划点名的方法）抛给上层取消 Pi 保底，
			// 否则通知 + 交回 Pi 默认摘要。放在 try 外会让认证/请求失败绕过这条约定，
			// 只在 runner 的 emitError 里留一行、用户选的摘要模型被静默忽略。
			try {
				const auth = await ctx.modelRegistry.getApiKeyAndHeaders(modelInfo);
				const supplement = getAndClearPendingSupplement();
				if (!auth.ok) throw new Error(auth.error);
				const headers =
					auth.headers &&
					Object.fromEntries(
						Object.entries(auth.headers).filter(
							(entry): entry is [string, string] => typeof entry[1] === 'string',
						),
					);
				// 复用 Pi 原生模板，但**请求参数必须与宿主一致**：认证解析可能给出 baseUrl
				// （请求级端点覆盖）与 env（自定义 provider），只传 apiKey/headers 会让这类
				// 模型在普通会话正常、摘要却打到默认端点或直接失败。
				const requestModel = auth.baseUrl
					? { ...modelInfo, baseUrl: auth.baseUrl }
					: modelInfo;
				const result = await nativeCompact(
					preparation,
					requestModel,
					auth.apiKey,
					headers,
					supplement ?? event.customInstructions,
					signal,
					undefined,
					undefined,
					auth.env,
				);
				// 过程指标由 `onComplete` 的 `estimatedTokensAfter` 补齐（本层返回值没有它，
				// 见 pi 1.6 的 `compact()`）；这里只在宿主顺手给了时先记。
				if ('estimatedTokensAfter' in result && result.estimatedTokensAfter !== undefined) {
					setCompactResult({
						tokensBefore: result.tokensBefore,
						savedTokens: result.tokensBefore - result.estimatedTokensAfter,
						summaryLength: result.summary.length,
					});
				}
				const details =
					result.details && typeof result.details === 'object' ? result.details : {};
				const branchChanged = cancelIfBranchChanged();
				if (branchChanged) return branchChanged;
				if (signal.aborted) {
					log.info('Native-prompt compaction aborted during summarization');
					cancelledByExtension = true;
					return { cancel: true };
				}
				return { compaction: { ...result, details: { ...details, methodId: profile.id } } };
			} catch (error) {
				if (signal.aborted) {
					log.info('Native-prompt compaction aborted during summarization');
					// 已中止：返回 cancel 明确取消，不能让 pi 默认摘要接管（已 abort 的 signal 仍会尝试默认摘要并报错）
					cancelledByExtension = true;
					return { cancel: true };
				}
				// 分支已切换：不让 Pi 默认摘要把旧分支 preparation 落到新分支
				const branchChangedOnError = cancelIfBranchChanged();
				if (branchChangedOnError) return branchChangedOnError;
				if (strictMethod) throw error;
				const message = error instanceof Error ? error.message : String(error);
				log.error('Native-prompt compaction failed:', message);
				ctx.ui.notify(`Compaction failed: ${message}`, 'error');
				// Fall back to default compaction
				return;
			}
		}

		// Combine all messages for full summary
		const allMessages = [...messagesToSummarize, ...turnPrefixMessages];

		ctx.ui.notify(
			`Custom compaction: summarizing ${allMessages.length} messages (${tokensBefore.toLocaleString()} tokens)...`,
			'info',
		);

		// Build the summarization prompt（拼装与 turn_end 边界路径共用 `summarize.ts`）
		const supplement = getAndClearPendingSupplement();
		const summaryMessages = [
			buildSummaryUserMessage(
				buildSummaryPromptText(profile, supplement),
				previousSummary,
				allMessages,
			),
		];

		try {
			// Resolve auth via Pi's model registry (NOT via pi-ai's getEnvApiKey).
			// pi-ai's complete() internally uses getEnvApiKey() which only checks env vars,
			// but users configure their API keys through Pi's model registry (auth storage,
			// settings.json, models.json). Without explicit resolution, the call fails
			// with an auth error.
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(modelInfo);
			// Overflow recovery retries an aborted turn right after compacting:
			// the model context is already near capacity, so a shorter summary
			// gets the retry going sooner with less risk of a second overflow.
			const overflowRecovery = event.reason === 'overflow' || event.willRetry;
			// 非溢出恢复：取当前模型的上限；溢出恢复用 2048（细节与告警见 `resolveSummaryMaxTokens`）。
			const summaryMaxTokens = resolveSummaryMaxTokens(modelInfo, overflowRecovery);
			log.info(
				`Summary request | model=%s/%s maxTokens=%s overflowRecovery=%s`,
				modelInfo.provider,
				modelInfo.id,
				summaryMaxTokens,
				overflowRecovery,
			);
			if (!auth.ok) {
				if (strictMethod) throw new Error(auth.error);
				log.error('Auth resolution failed:', auth.error);
				ctx.ui.notify(`Compaction auth failed: ${auth.error}`, 'error');
				return; // fall back to default compaction
			}
			// 请求参数必须与宿主一致：认证解析可能给出 baseUrl（请求级端点覆盖）与 env
			// （自定义 provider）——与 turn_end 路径共用同一份覆盖（见 summarize.ts）。
			const headers = stringHeaders(
				auth.headers as Record<string, string | null> | undefined,
			);
			const requestModel = modelWithAuthOverrides(modelInfo, auth);
			const completeOptions: Record<string, unknown> = {
				maxTokens: summaryMaxTokens,
				signal,
			};
			if (auth.apiKey) completeOptions.apiKey = auth.apiKey;
			if (headers) completeOptions.headers = headers;
			if (auth.env) completeOptions.env = auth.env;

			const response = await complete(
				requestModel,
				{ messages: summaryMessages },
				completeOptions as any,
			);

			if (
				strictMethod &&
				(response.stopReason === 'error' || response.stopReason === 'aborted')
			)
				throw new Error(response.errorMessage ?? `Summary ${response.stopReason}`);

			// Extract summary: prefer text content, fall back to thinking blocks,
			// then fall back to raw serialization of all content.
			const summary = extractSummaryText(response.content as ReadonlyArray<unknown>);

			if (!summary.trim()) {
				if (signal.aborted) {
					log.info('Compaction aborted during summarization (empty summary)');
					cancelledByExtension = true;
					return { cancel: true };
				}
				const branchChangedOnEmpty = cancelIfBranchChanged();
				if (branchChangedOnEmpty) return branchChangedOnEmpty;
				if (strictMethod) throw new Error('Summary returned no content');
				const errorDetail = response.errorMessage ? `: ${response.errorMessage}` : '';
				log.error('Empty compaction response', {
					stopReason: response.stopReason,
					errorMessage: response.errorMessage,
				});
				ctx.ui.notify(
					`Compaction response had no content (stopReason: ${response.stopReason}${errorDetail}), using default`,
					'warning',
				);
				return;
			}

			// 中止优先于一切回退：已 abort 的 signal 交给 pi 只能再跑一次必败的默认摘要
			if (signal.aborted) {
				log.info('Compaction aborted during summarization');
				cancelledByExtension = true;
				return { cancel: true };
			}

			// stopReason === 'error' 时，即便 summary 非空（流式输出中断的残缺内容），
			// 也应回退默认压缩而非沿用不可靠的摘要。
			if (response.stopReason === 'error') {
				const branchChangedOnError = cancelIfBranchChanged();
				if (branchChangedOnError) return branchChangedOnError;
				const errorDetail = response.errorMessage ? `: ${response.errorMessage}` : '';
				log.error('Compaction model call errored', {
					stopReason: response.stopReason,
					errorMessage: response.errorMessage,
				});
				ctx.ui.notify(
					`Compaction model call failed${errorDetail}, using default`,
					'warning',
				);
				return;
			}

			log.info('Compaction summary generated', {
				length: summary.length,
				tokensBefore,
			});

			// 摘要生成期间分支已切换：丢弃本次摘要（落主干会污染新分支并 auto-continue 续跑旧任务）
			const branchChanged = cancelIfBranchChanged();
			if (branchChanged) return branchChanged;

			// 记录过程指标（供 doCompact onComplete 上报实验）
			setCompactResult({
				tokensBefore,
				summaryLength: summary.length,
				savedTokens: estimateSavedTokens(tokensBefore, summary.length),
			});

			return {
				compaction: {
					summary,
					firstKeptEntryId,
					tokensBefore,
					// 方法身份写进会话条目：回检技能按方法归因的唯一依据（ADR-0109 D6 / D11）
					details: {
						methodId: profile.id,
						executor: profile.mechanism.type,
						...(profile.mechanism.adapterId
							? { adapterId: profile.mechanism.adapterId }
							: {}),
					},
				},
			};
		} catch (error) {
			if (signal.aborted) {
				log.info('Compaction aborted during summarization');
				// 已中止：返回 cancel 明确取消，不能让 pi 默认摘要接管（已 abort 的 signal 仍会尝试默认摘要并报错）
				cancelledByExtension = true;
				return { cancel: true };
			}
			const branchChangedOnCatch = cancelIfBranchChanged();
			if (branchChangedOnCatch) return branchChangedOnCatch;
			if (strictMethod) throw error;
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`Compaction failed: ${message}`, 'error');
			// Fall back to default compaction
			return;
		}
	};
}
