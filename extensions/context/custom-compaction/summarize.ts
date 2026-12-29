/**
 * 摘要生成：目前由 `turn_end` 无中断边界路径使用；中断式 `session_before_compact`
 *（`compactor.ts`）仍保留各自实现。模型解析提供两个口径：
 * - `resolveSummaryModelOrNull`：非严格回退（非法/未找到 `log.warn` 后回退当前模型，供 `compactor.ts` 宿主/手动路径）；
 * - `resolveSummaryModel`：严格抛错（不静默回退 `ctx.model`，供 `turn_end` 边界由 `runPlan` 按静态计划降级，对齐 ADR-0133 D5）。
 *
 * - `nativePrompt` / `pass_through`：复用 Pi 原生摘要模板与原生切点准备（`compact()`）。
 * - 其他 `summarize`：用方法提示词拼装单轮 `complete()`。
 *
 * 本模块**抛错**（不吞异常）：调用方决定是否降级为 Pi 默认 / 静态计划换下一个方法。
 */

import { type Api, type Model, type Usage, complete } from '@earendil-works/pi-ai/compat';
import {
	compact as nativeCompact,
	convertToLlm,
	serializeConversation,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
} from '@earendil-works/pi-coding-agent';
import { createLogger } from '@zenone/pi-logger';
import type { CompactionProfile } from './types.js';
import { DEFAULT_COMPACTION_PROMPT } from './types.js';

const log = createLogger('custom-compaction:summarize');

/** 溢出恢复时的摘要预算：上下文已近满，用小预算尽快拿到可用摘要。 */
const OVERFLOW_SUMMARY_MAX_TOKENS = 2048;
/** 模型未暴露可用输出上限时的保守回退值。 */
const FALLBACK_SUMMARY_MAX_TOKENS = 8192;

export interface SummarizeInput {
	ctx: ExtensionContext;
	profile: CompactionProfile;
	preparation: SessionBeforeCompactEvent['preparation'];
	signal?: AbortSignal;
	/** 宿主/手动入口携带的额外指令 */
	customInstructions?: string;
	/** 手动触发时 Tab 追加的补充说明 */
	supplement?: string;
	/** 溢出恢复：用小预算尽快拿到摘要 */
	overflowRecovery?: boolean;
}

export interface SummarizeOutput {
	summary: string;
	usage?: Usage;
	/** Pi 原生摘要返回的 details（readFiles / modifiedFiles 等） */
	details?: Record<string, unknown>;
}

/**
 * 解析摘要模型（不抛错版）：非法/未找到一律 `log.warn` 后回退当前模型，仍缺则 null。
 * 中断式路径（`compactor.ts`）依赖 null 走「通知 + 交回 Pi 默认」，故与抛错版分开。
 */
export function resolveSummaryModelOrNull(
	profile: CompactionProfile,
	ctx: Pick<ExtensionContext, 'model' | 'modelRegistry'>,
): Model<Api> | null {
	if (profile.model === 'current') {
		if (ctx.model) return ctx.model;
		log.warn("profile.model is 'current' but ctx.model is undefined");
		return null;
	}
	const slashIdx = profile.model.indexOf('/');
	if (slashIdx <= 0 || slashIdx >= profile.model.length - 1) {
		log.warn('invalid model spec in profile:', profile.model);
		return ctx.model ?? null;
	}
	const provider = profile.model.slice(0, slashIdx);
	const modelId = profile.model.slice(slashIdx + 1);
	const found = ctx.modelRegistry.find(provider, modelId);
	if (found) return found;
	log.warn('configured model not found in registry:', profile.model);
	return ctx.model ?? null;
}

/** 解析摘要模型（严格抛错版）：边界路径不静默回退 `ctx.model`，失败即方法失败（由 `runPlan` 按静态计划降级）。 */
export function resolveSummaryModel(
	profile: CompactionProfile,
	ctx: Pick<ExtensionContext, 'model' | 'modelRegistry'>,
): Model<Api> {
	if (profile.model === 'current') {
		if (ctx.model) return ctx.model;
		throw new Error("profile.model is 'current' but ctx.model is undefined");
	}
	const slashIdx = profile.model.indexOf('/');
	if (slashIdx <= 0 || slashIdx >= profile.model.length - 1) {
		throw new Error(`invalid model spec in profile: ${profile.model}`);
	}
	const provider = profile.model.slice(0, slashIdx);
	const modelId = profile.model.slice(slashIdx + 1);
	const found = ctx.modelRegistry.find(provider, modelId);
	if (found) return found;
	throw new Error(`Summary model ${profile.model} is unavailable`);
}

/** 过滤认证头里的 null 值（只保留字符串值） */
export function stringHeaders(
	headers: Record<string, string | null> | undefined,
): Record<string, string> | undefined {
	if (!headers) return undefined;
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (typeof value === 'string') out[key] = value;
	}
	return out;
}

/**
 * 把认证解析结果里的请求级覆盖（`baseUrl` / `env`）套到模型上。
 * 两条摘要路径共用：只传 apiKey/headers 会让这类模型在普通会话正常、摘要却打到默认端点或直接失败。
 */
export function modelWithAuthOverrides<T extends Model<Api>>(
	modelInfo: T,
	auth: { baseUrl?: string },
): T {
	return auth.baseUrl ? { ...modelInfo, baseUrl: auth.baseUrl } : modelInfo;
}

/** 摘要 token 预算：溢出恢复用保守值，否则取模型输出上限（缺失时告警并回退）。 */
export function resolveSummaryMaxTokens(modelInfo: Model<Api>, overflowRecovery: boolean): number {
	const modelCeiling = modelInfo.maxTokens;
	const ceilingUsable = Number.isFinite(modelCeiling) && modelCeiling > 0;
	if (overflowRecovery) return OVERFLOW_SUMMARY_MAX_TOKENS;
	if (!ceilingUsable) {
		log.warn(
			`Model reports no usable output limit (${String(modelCeiling)}); falling back to ${FALLBACK_SUMMARY_MAX_TOKENS} for summary`,
		);
		return FALLBACK_SUMMARY_MAX_TOKENS;
	}
	return modelCeiling;
}

/** 拼装摘要提示词：补充指令/额外指令 + 方法提示词（缺省用 Pi 默认模板） */
export function buildSummaryPromptText(
	profile: CompactionProfile,
	extraInstructions: string | undefined,
): string {
	const basePrompt = profile.prompt.trim() || DEFAULT_COMPACTION_PROMPT;
	return extraInstructions ? `${extraInstructions}\n\n---\n\n${basePrompt}` : basePrompt;
}

/** 拼装单轮摘要 user 消息（prompt + 上次摘要上下文 + 序列化对话） */
export function buildSummaryUserMessage(
	promptText: string,
	previousSummary: string | undefined,
	allMessages: unknown[],
): {
	role: 'user';
	content: Array<{ type: 'text'; text: string }>;
	timestamp: number;
} {
	const conversationText = serializeConversation(convertToLlm(allMessages as never));
	const previousContext = previousSummary
		? `\n\nPrevious session summary for context:\n${previousSummary}`
		: '';
	return {
		role: 'user',
		content: [
			{
				type: 'text',
				text: `${promptText}${previousContext}

<conversation>
${conversationText}
</conversation>`,
			},
		],
		timestamp: Date.now(),
	};
}

/** 提取助手回复的摘要文本（优先 text，再退 thinking，最后序列化全部块） */
export function extractSummaryText(content: ReadonlyArray<unknown>): string {
	let summary = content
		.filter(
			(c): c is { type: 'text'; text: string } =>
				typeof c === 'object' && c !== null && (c as { type?: string }).type === 'text',
		)
		.map((c) => c.text)
		.join('\n');
	if (!summary.trim()) {
		summary = content
			.filter(
				(c): c is { type: 'thinking'; thinking: string } =>
					typeof c === 'object' &&
					c !== null &&
					(c as { type?: string }).type === 'thinking',
			)
			.map((c) => c.thinking)
			.join('\n');
	}
	if (!summary.trim()) {
		summary = content
			.map((c) => {
				if (typeof c !== 'object' || c === null) return '';
				const block = c as { text?: unknown; thinking?: unknown };
				if (typeof block.text === 'string') return block.text;
				if (typeof block.thinking === 'string') return block.thinking;
				try {
					return JSON.stringify(c);
				} catch {
					return '';
				}
			})
			.filter(Boolean)
			.join('\n');
	}
	return summary;
}

export async function summarizeWithProfile(input: SummarizeInput): Promise<SummarizeOutput> {
	const { ctx, profile, preparation, signal } = input;
	const modelInfo = resolveSummaryModel(profile, ctx);
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(modelInfo);
	if (!auth.ok) throw new Error(auth.error);
	const headers = stringHeaders(auth.headers as Record<string, string | null> | undefined);
	// 请求参数必须与宿主一致：认证解析可能给出 baseUrl（请求级端点覆盖）与 env（自定义 provider）。
	const requestModel = modelWithAuthOverrides(modelInfo, auth);

	if (profile.nativePrompt || profile.mechanism.type === 'pass_through') {
		const result = await nativeCompact(
			preparation,
			requestModel,
			auth.apiKey,
			headers,
			input.supplement ?? input.customInstructions,
			signal,
			undefined,
			undefined,
			auth.env,
		);
		// Pi 原生 compact() 仅在 stopReason=error/length 时抛错，signal 中止可能返回残缺摘要；
		// 与宿主 AgentSession.compact() 一致，显式判定取消并拒绝空摘要。
		if (signal?.aborted) throw new Error('Compaction cancelled');
		if (!result.summary.trim()) throw new Error('Summary returned no content');
		return {
			summary: result.summary,
			usage: result.usage,
			details:
				result.details && typeof result.details === 'object'
					? (result.details as Record<string, unknown>)
					: undefined,
		};
	}

	const { messagesToSummarize, turnPrefixMessages, previousSummary } = preparation;
	const allMessages = [...messagesToSummarize, ...turnPrefixMessages];
	if (allMessages.length === 0) throw new Error('Nothing to compact');
	const summaryMessages = [
		buildSummaryUserMessage(
			buildSummaryPromptText(profile, input.supplement ?? input.customInstructions),
			previousSummary,
			allMessages,
		),
	];

	const completeOptions: Record<string, unknown> = {
		maxTokens: resolveSummaryMaxTokens(modelInfo, input.overflowRecovery ?? false),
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
	if (response.stopReason === 'error' || response.stopReason === 'aborted') {
		throw new Error(response.errorMessage ?? `Summary ${response.stopReason}`);
	}
	const summary = extractSummaryText(response.content as ReadonlyArray<unknown>);
	if (!summary.trim()) throw new Error('Summary returned no content');
	return { summary, usage: response.usage };
}
