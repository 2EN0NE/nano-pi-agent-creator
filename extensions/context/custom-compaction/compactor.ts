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

import { type Api, type Model, complete } from '@earendil-works/pi-ai/compat';
import {
	convertToLlm,
	compact as nativeCompact,
	serializeConversation,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
} from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import type { CompactionProfile } from './types.js';
import { DEFAULT_COMPACTION_PROMPT } from './types.js';
import { getAdapter, isMethodAvailable } from './mechanisms/index.js';
import { loadConfig } from './config.js';
import { decide, deriveLegacyView, loadPolicy, type Decision } from './policy.js';
import { buildSnapshot, complexityOf, isEventAccelerated } from './snapshot.js';
import { appendDecision, buildDecisionRecord, type DecisionInitiator } from './decisions.js';

const log = createLogger('custom-compaction:compactor');

/** 溢出恢复时的摘要预算：上下文已近满，用小预算尽快拿到可用摘要。 */
const OVERFLOW_SUMMARY_MAX_TOKENS = 2048;
/** 模型未暴露可用输出上限时的保守回退值。 */
const FALLBACK_SUMMARY_MAX_TOKENS = 8192;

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
 * Returns the full Model object (needed by complete() for api resolution).
 */
function resolveModel(profile: CompactionProfile, ctx: ExtensionContext): Model<Api> | null {
	if (profile.model === 'current') {
		if (ctx.model) {
			return ctx.model;
		}
		log.warn("profile.model is 'current' but ctx.model is undefined");
		return null;
	}

	// profile.model is "provider/modelId"
	const slashIdx = profile.model.indexOf('/');
	if (slashIdx <= 0 || slashIdx >= profile.model.length - 1) {
		log.warn('invalid model spec in profile:', profile.model);
		return ctx.model ?? null;
	}

	const provider = profile.model.slice(0, slashIdx);
	const modelId = profile.model.slice(slashIdx + 1);

	const found = ctx.modelRegistry.find(provider, modelId);
	if (found) {
		return found;
	}

	log.warn('configured model not found in registry:', profile.model);
	return ctx.model ?? null;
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

export function buildCompactionHandler() {
	const handle = buildCompactionAttempt();
	return async (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
		const strict =
			event.reason === 'manual' &&
			_pendingProfile !== undefined &&
			Boolean(loadPolicy(loadConfig).policy.modelGroups);
		try {
			return await handle(event, ctx);
		} catch (error) {
			if (!strict) throw error;
			methodFailure = error instanceof Error ? error.message : String(error);
			log.warn('Selected method failed; cancelling Pi fallback: %s', methodFailure);
			return { cancel: true as const };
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
	} | void> => {
		log.debug('session_before_compact fired');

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
				return { compaction: { ...result, details: { ...details, methodId: profile.id } } };
			} catch (error) {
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

		// Build the summarization prompt
		const conversationText = serializeConversation(convertToLlm(allMessages));
		const previousContext = previousSummary
			? `\n\nPrevious session summary for context:\n${previousSummary}`
			: '';

		// Use the profile's custom prompt, or the default
		const basePrompt = profile.prompt.trim() || DEFAULT_COMPACTION_PROMPT;

		// Prepend any supplement from the manual trigger's Tab input
		const supplement = getAndClearPendingSupplement();
		const promptText = supplement ? `${supplement}\n\n---\n\n${basePrompt}` : basePrompt;

		const summaryMessages = [
			{
				role: 'user' as const,
				content: [
					{
						type: 'text' as const,
						text: `${promptText}${previousContext}

<conversation>
${conversationText}
</conversation>`,
					},
				],
				timestamp: Date.now(),
			},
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
			// 非溢出恢复：取当前模型的上限（与 1.4.0 内置摘要口径一致——内置不再传固定值，
			// 由模型输出上限决定；这里显式传同一个值，便于日志留痕）。
			// 溢出恢复仍用 2048：上下文已近满，用小预算尽快拿到可用摘要，与上限无关。
			const modelCeiling = modelInfo.maxTokens;
			const ceilingUsable = Number.isFinite(modelCeiling) && modelCeiling > 0;
			const summaryMaxTokens = overflowRecovery
				? OVERFLOW_SUMMARY_MAX_TOKENS
				: ceilingUsable
					? modelCeiling
					: FALLBACK_SUMMARY_MAX_TOKENS;
			if (!ceilingUsable && !overflowRecovery) {
				log.warn(
					`Model reports no usable output limit (${String(modelCeiling)}); falling back to ${summaryMaxTokens} for summary`,
				);
			}
			log.info(
				`Summary request | model=%s/%s maxTokens=%s overflowRecovery=%s`,
				modelInfo.provider,
				modelInfo.id,
				summaryMaxTokens,
				overflowRecovery,
			);
			const completeOptions: Record<string, unknown> = {
				maxTokens: summaryMaxTokens,
				signal,
			};
			if (auth.ok) {
				if (auth.apiKey) completeOptions.apiKey = auth.apiKey;
				if (auth.headers) completeOptions.headers = auth.headers;
			} else {
				if (strictMethod) throw new Error(auth.error);
				log.error('Auth resolution failed:', auth.error);
				ctx.ui.notify(`Compaction auth failed: ${auth.error}`, 'error');
				return; // fall back to default compaction
			}

			const response = await complete(
				modelInfo,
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
			let summary = response.content
				.filter((c): c is { type: 'text'; text: string } => c.type === 'text')
				.map((c) => c.text)
				.join('\n');

			if (!summary.trim()) {
				// Try thinking blocks (some reasoning models return thinking-only)
				summary = response.content
					.filter(
						(c): c is { type: 'thinking'; thinking: string } => c.type === 'thinking',
					)
					.map((c) => c.thinking)
					.join('\n');
			}

			if (!summary.trim()) {
				// Last resort: serialize all content blocks as JSON
				summary = response.content
					.map((c) => {
						if ('text' in c && typeof c.text === 'string') return c.text;
						if ('thinking' in c && typeof c.thinking === 'string') return c.thinking;
						try {
							return JSON.stringify(c);
						} catch {
							return '';
						}
					})
					.filter(Boolean)
					.join('\n');
			}

			if (!summary.trim()) {
				if (strictMethod) throw new Error('Summary returned no content');
				if (!signal.aborted) {
					const errorDetail = response.errorMessage ? `: ${response.errorMessage}` : '';
					log.error('Empty compaction response', {
						stopReason: response.stopReason,
						errorMessage: response.errorMessage,
					});
					ctx.ui.notify(
						`Compaction response had no content (stopReason: ${response.stopReason}${errorDetail}), using default`,
						'warning',
					);
				}
				return;
			}

			// stopReason === 'error' 时，即便 summary 非空（流式输出中断的残缺内容），
			// 也应回退默认压缩而非沿用不可靠的摘要。
			if (response.stopReason === 'error' && !signal.aborted) {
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
			if (strictMethod) throw error;
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`Compaction failed: ${message}`, 'error');
			// Fall back to default compaction
			return;
		}
	};
}
