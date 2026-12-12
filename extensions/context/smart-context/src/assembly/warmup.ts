/**
 * 会话语义预热（ADR-0129 D5）。
 *
 * 默认关闭；启用时优先静态文件。关键约束：
 *   ① 只在「包已确认送达」后提交预热消息；
 *   ② 去重键 `(sessionId, model, packId)`，且**去重状态必须能从会话历史重建**
 *      —— 否则 `/reload` 与会话恢复会重复注入；
 *   ③ 用户关掉开关 → 不注入、也不进预热实验统计（`lab.ts` 的安全阀先例）。
 */

import type { Usage } from '@earendil-works/pi-ai';
import { join } from 'node:path';
import { guidanceRoot } from './paths.js';
import { nodeMappingIO, type Mapping, type MappingIO } from './mapping.js';
import { BUDGET, type FailureClass } from './types.js';

export const WARMUP_ENTRY = 'smart-context:warmup';

export function warmupKey(input: {
	sessionId: string;
	provider: string;
	id: string;
	packId: string;
}): string {
	return `${input.sessionId}|${input.provider}:${input.id}|${input.packId}`;
}

export type WarmupResult =
	| { ok: true; content: string; file: string }
	| { ok: false; failure: { kind: FailureClass; detail: string } };

/** 读静态预热文件：`mapping.warmup.default`（按包覆盖留待实验臂） */
export function readWarmup(input: {
	repoRoot: string;
	mapping: Mapping;
	io?: MappingIO;
}): WarmupResult {
	const io = input.io ?? nodeMappingIO;
	const rel = input.mapping.warmup.default;
	if (!rel) return { ok: false, failure: { kind: 'no-mapping', detail: '未声明预热文件' } };
	const text = io.readFile(join(guidanceRoot(input.repoRoot), rel));
	if (text === null) {
		return { ok: false, failure: { kind: 'dangling-ref', detail: `预热文件缺失：${rel}` } };
	}
	if (Buffer.byteLength(text, 'utf8') > BUDGET.warmup) {
		return {
			ok: false,
			failure: { kind: 'over-budget', detail: `预热超过 ${BUDGET.warmup} 字节：${rel}` },
		};
	}
	return { ok: true, content: text.trimEnd(), file: rel };
}

export type CompleteLike = (
	model: unknown,
	context: {
		messages: { role: 'user'; content: { type: 'text'; text: string }[] }[];
		systemPrompt?: string;
	},
	options: {
		apiKey?: string;
		headers?: Record<string, string>;
		maxTokens?: number;
		signal?: AbortSignal;
	},
) => Promise<{
	content: Array<{ type: string; text?: string }>;
	provider?: string;
	model?: string;
	usage?: Usage;
}>;

/** 一次生成式预热的用量（与 `pi.appendUsage()` 的入参同形，少 `kind`/`note`） */
export type WarmupUsage = { provider?: string; model?: string; usage: Usage };

/**
 * 生成式预热（实验臂）：把最近若干轮压成 3 行「交接摘要」。
 *
 * fail-open：任何失败都不阻塞轮次（调用方回落静态预热或直接跳过）。
 */
export async function generateWarmup(input: {
	complete: CompleteLike;
	model: unknown;
	apiKey?: string;
	headers?: Record<string, string>;
	transcript: string;
	deadlineMs?: number;
	/**
	 * 用量回调：生成式预热花的是真实 token，但不进会话消息。
	 * 在**读完响应后立刻**回调（早于文本可用性判定）——空文本 / 超预算的调用同样产生费用。
	 */
	onUsage?: (usage: WarmupUsage) => void;
}): Promise<WarmupResult> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), input.deadlineMs ?? 4000);
	try {
		const res = await input.complete(
			input.model,
			{
				systemPrompt:
					'你在为一次模型切换写交接摘要。只输出 3 行：做到哪、下一步、注意什么。不要寒暄，不要复述原文。',
				messages: [
					{
						role: 'user',
						content: [
							{
								type: 'text',
								text: `<transcript>\n${input.transcript.slice(-4000)}\n</transcript>`,
							},
						],
					},
				],
			},
			{
				apiKey: input.apiKey,
				headers: input.headers,
				maxTokens: 220,
				signal: controller.signal,
			},
		);
		if (res?.usage) {
			input.onUsage?.({ provider: res.provider, model: res.model, usage: res.usage });
		}
		const text = (res?.content ?? [])
			.filter((c) => c.type === 'text' && c.text)
			.map((c) => c.text as string)
			.join('\n')
			.trim();
		if (!text)
			return {
				ok: false,
				failure: { kind: 'decider-unavailable', detail: '生成式预热返回空' },
			};
		if (Buffer.byteLength(text, 'utf8') > BUDGET.warmup) {
			return { ok: false, failure: { kind: 'over-budget', detail: '生成式预热超过预算' } };
		}
		return { ok: true, content: text, file: '<generated>' };
	} catch (err) {
		const timedOut = (err as { name?: string })?.name === 'AbortError';
		return {
			ok: false,
			failure: {
				kind: timedOut ? 'validation-timeout' : 'decider-unavailable',
				detail: `生成式预热失败：${String(err)}`,
			},
		};
	} finally {
		clearTimeout(timer);
	}
}

/** 从会话历史重建去重集合（`/reload` 与会话恢复后不会重复注入） */
export function rebuildWarmupSeen(branch: readonly unknown[]): Set<string> {
	const seen = new Set<string>();
	for (const raw of branch) {
		const entry = raw as { type?: string; customType?: string; data?: { key?: string } };
		if (entry?.type === 'custom' && entry.customType === WARMUP_ENTRY && entry.data?.key) {
			seen.add(entry.data.key);
		}
	}
	return seen;
}
