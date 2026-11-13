import { getComplete } from '../host-ai.js';
import { loadConfig } from '../config.js';
import { createHash } from 'node:crypto';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('smart-context:summarize');

const SUMMARIZE_PROMPT = `You compress conversation messages for an AI coding agent's context. Produce a dense summary that preserves ALL load-bearing facts: decisions made, file paths, function/variable names, API contracts, error messages, requirements, and open questions. Drop filler, pleasantries, and verbose explanations.

Output ONLY the compressed summary, no preamble. Be terse but lossless on facts.`;

export function createSummarizer() {
	const cache = new Map<string, string>();
	let calls = 0;
	let cacheHits = 0;
	/** 本会话摘要不可用的原因（null = 可用）；供 `/smart-context` 状态行显示 */
	let unavailable: string | null = null;
	/** 本会话是否已提示过（ADR-0103 D5：每会话一次，不按消息刷屏） */
	let noticed = false;

	/** 记下不可用原因；同一会话只提示一次（TUI + 日志各一次），之后静默 */
	function markUnavailable(ctx: any, reason: string): null {
		unavailable = reason;
		if (noticed) return null;
		noticed = true;

		const available = availableModels(ctx);
		const hint = available ? `（可用：${available}）` : '';
		const text =
			`smart-context: 摘要不可用 —— ${reason}${hint}。` +
			`本次会话的压缩已降级为确定性压缩（日志/合并/JSON 紧凑），长消息不再被摘要。` +
			`修法：改 smart-context 配置里的 classifier 指向真实存在的 provider/model。`;

		log.warn(
			'Summarizer unavailable for this session | reason=%s hint=%s',
			reason,
			available ?? '',
		);
		try {
			ctx.ui?.notify?.(text, 'warning');
		} catch {
			// 通知失败不影响压缩主流程
		}
		return null;
	}

	function availableModels(ctx: any): string | null {
		try {
			const all: Array<{ provider?: string; id?: string }> =
				ctx.modelRegistry?.getAll?.() ?? [];
			const names = [...new Set(all.map((m) => `${m.provider}/${m.id}`))];
			if (names.length === 0) return null;
			const shown = names.slice(0, 4).join(', ');
			return names.length > 4 ? `${shown} …` : shown;
		} catch {
			return null;
		}
	}

	async function summarize(text: string, ctx: any): Promise<string | null> {
		const key = createHash('sha256').update(text).digest('hex').slice(0, 16);
		const cached = cache.get(key);
		if (cached !== undefined) {
			cacheHits++;
			log.debug('Cache hit', {
				key,
				originalLen: text.length,
				summaryLen: cached.length,
			});
			return cached;
		}

		const { classifier } = loadConfig(ctx.cwd);
		const target = `${classifier.provider}/${classifier.model}`;
		const model = ctx.modelRegistry?.find?.(classifier.provider, classifier.model);
		if (!model) return markUnavailable(ctx, `分类器模型 ${target} 不存在`);

		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok || !auth.apiKey) {
			return markUnavailable(ctx, `分类器模型 ${target} 鉴权失败`);
		}

		try {
			calls++;
			log.debug('Calling summarizer model', {
				provider: classifier.provider,
				model: classifier.model,
				inputLen: text.length,
				callNumber: calls,
			});

			const complete = await getComplete();
			if (!complete) return markUnavailable(ctx, '宿主 complete() 不可用');

			const response = await complete(
				model,
				{
					messages: [
						{
							role: 'user' as const,
							content: [
								{
									type: 'text' as const,
									text: `<message>\n${text}\n</message>`,
								},
							],
							timestamp: Date.now(),
						},
					],
					systemPrompt: SUMMARIZE_PROMPT,
				},
				{
					apiKey: auth.apiKey,
					headers: auth.headers,
					maxTokens: Math.min(1024, Math.ceil(text.length / 8)),
					signal: ctx.signal,
				},
			);

			const summary = response.content
				.filter(
					(c: { type: string; text?: string }): c is { type: 'text'; text: string } =>
						c.type === 'text' && typeof c.text === 'string',
				)
				.map((c: { text: string }) => c.text.trim())
				.join('\n');

			if (!summary) return markUnavailable(ctx, `分类器模型 ${target} 返回空响应`);

			const ratio = Math.round((1 - summary.length / text.length) * 100);
			log.info(
				'Summarization complete | original=%s summary=%s ratio=%s%% key=%s',
				text.length,
				summary.length,
				ratio,
				key,
			);

			unavailable = null;
			cache.set(key, summary);
			return summary;
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			return markUnavailable(ctx, `分类器模型 ${target} 调用失败：${detail}`);
		}
	}

	function getStats() {
		return { calls, cacheHits };
	}

	/** 本会话摘要不可用的原因；null 表示可用（供 `/smart-context` 状态行） */
	function getUnavailable(): string | null {
		return unavailable;
	}

	/** 新会话开始：允许再提示一次（每个会话都该知道自己的压缩在降级） */
	function resetSession(): void {
		noticed = false;
		unavailable = null;
	}

	return { summarize, getStats, getUnavailable, resetSession };
}

export type Summarizer = ReturnType<typeof createSummarizer>;
