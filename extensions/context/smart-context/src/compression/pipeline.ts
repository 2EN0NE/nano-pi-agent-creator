import type { ToolResultsMode } from '../config.js';
import type { CompressorStats } from './types.js';
import type { ContentStore } from './store.js';
import type { Summarizer } from './haiku-summarize.js';
import { deduplicateLines } from './stages/dedup.js';
import { foldLogs } from './stages/log-fold.js';
import { compactJson } from './stages/json-compact.js';
import { bm25Score, type ScoredMessage } from './stages/bm25.js';
import { deltaCompress } from './stages/delta.js';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('smart-context:pipeline');

interface Message {
	role: string;
	content: any;
	toolCallId?: string;
	[key: string]: any;
}

interface ContentBlock {
	type: string;
	text?: string;
	[key: string]: any;
}

export interface AggressionProfile {
	protectedTurns: number;
	minSavingsRatio: number;
	summarizeMinChars: number;
	bm25DropThreshold: number;
	largeToolOutputChars: number;
	toolStubHeadChars: number;
	compressDespiteCache: boolean;
}

const BALANCED_PROFILE: AggressionProfile = {
	protectedTurns: 4,
	minSavingsRatio: 0.15,
	summarizeMinChars: 400,
	bm25DropThreshold: 0.25,
	largeToolOutputChars: 4000,
	toolStubHeadChars: 600,
	compressDespiteCache: false,
};

const AGGRESSIVE_PROFILE: AggressionProfile = {
	protectedTurns: 2,
	minSavingsRatio: 0.1,
	summarizeMinChars: 250,
	bm25DropThreshold: 0.35,
	largeToolOutputChars: 2000,
	toolStubHeadChars: 400,
	compressDespiteCache: true,
};

/** 恢复指针标记：出现即代表原文已登记到 store（避免链路反复叠加指针） */
const RECOVER_MARK = 'recover_context(';

const SMALL_CONTEXT_WINDOW = 200_000;
const HIGH_USAGE_RATIO = 0.6;

/** 窗口是否紧张（安全阀条件）：小窗口模型或高用量 → 必须激进压缩 */
export function isWindowTight(ctx: any): boolean {
	const model = ctx.getModel?.();
	const contextWindow: number | undefined = model?.contextWindow;
	const usage = ctx.getContextUsage?.();
	const usedTokens: number | undefined = usage?.tokens;

	const smallWindow =
		typeof contextWindow === 'number' &&
		contextWindow > 0 &&
		contextWindow < SMALL_CONTEXT_WINDOW;

	const highUsage =
		typeof usedTokens === 'number' &&
		typeof contextWindow === 'number' &&
		contextWindow > 0 &&
		usedTokens / contextWindow >= HIGH_USAGE_RATIO;

	return smallWindow || highUsage;
}

/** 按实验臂取压缩 profile（compression-aggression 实验的臂映射） */
export function profileForArm(armId: 'balanced' | 'aggressive'): AggressionProfile {
	return armId === 'aggressive' ? AGGRESSIVE_PROFILE : BALANCED_PROFILE;
}

function resolveProfile(ctx: any): AggressionProfile {
	return isWindowTight(ctx) ? AGGRESSIVE_PROFILE : BALANCED_PROFILE;
}

// 工具结果压缩策略（`with-recovery` | `none`）的词汇单一定义在 config.ts：
// 之所以只有两档：报告曾建议三档（含"折叠但不可恢复"），那正是不可逆丢失的形态，
// 不再提供（省 token 的收益不值得牺牲可审计性）。

interface CompressorDeps {
	store: ContentStore;
	// 管线只用到 summarize / getStats；getUnavailable / resetSession 归 index.ts 与
	// `/smart-context` 状态行消费（ADR-0103 D5），不必让测试桩实现它们。
	summarizer: Pick<Summarizer, 'summarize' | 'getStats'>;
	/** 每次压缩时读一次（配置可能被外部修改）；默认 with-recovery。 */
	toolResultsMode?: () => ToolResultsMode;
}

export function createCompressor(deps: CompressorDeps) {
	const { store, summarizer } = deps;
	const toolResultsMode = (): ToolResultsMode => deps.toolResultsMode?.() ?? 'with-recovery';

	const state = {
		turnsProcessed: 0,
		totalInputChars: 0,
		totalOutputChars: 0,
		previousToolHashes: new Map<string, string>(),
		stableCompressions: new Map<string, string>(),
		// 替换形态计数（ADR-0103 D5）：让「这一轮替换成了什么」可 grep，
		// 而不是只有一串 saved 字符数。invariant：不存在「正文全丢」的形态。
		forms: { summary: 0, lowRelevance: 0, stub: 0, trim: 0, delta: 0 },
	};

	async function compress(
		messages: Message[],
		ctx: any,
		profileOverride?: AggressionProfile,
	): Promise<Message[]> {
		state.turnsProcessed++;
		if (messages.length < 4) {
			log.debug('Skipped (too few messages)', { count: messages.length });
			return messages;
		}

		const lastUserIdx = findLastUserMessage(messages);
		if (lastUserIdx === -1) {
			log.debug('Skipped (no user message)');
			return messages;
		}

		const profile = profileOverride ?? resolveProfile(ctx);
		const cacheActive = detectActiveCache(ctx);
		const query = extractText(messages[lastUserIdx]);
		const protectedBoundary = findProtectedBoundary(messages, profile.protectedTurns);

		log.debug('Compression start', {
			totalMessages: messages.length,
			protectedTurns: profile.protectedTurns,
			protectedBoundary,
			cacheActive,
			queryLength: query.length,
		});

		const scored = scoreMessages(messages, query, protectedBoundary);
		const result: (Message | null)[] = new Array(messages.length).fill(null);
		const summarizeQueue: Array<{
			index: number;
			msg: Message;
			score: number | undefined;
		}> = [];

		for (let i = 0; i < messages.length; i++) {
			const msg = messages[i];

			if (i >= protectedBoundary) {
				result[i] = msg;
				continue;
			}

			if (isToolResult(msg)) {
				if (toolResultsMode() === 'none') {
					result[i] = msg;
					continue;
				}
				if (!cacheActive || profile.compressDespiteCache) {
					const delta = deltaCompress(msg, state.previousToolHashes, {
						put: (text) => store.put(text, msg.role, state.turnsProcessed),
					});
					if (delta) {
						state.forms.delta++;
						result[i] = delta;
						continue;
					}
					const trimmed = maybeTrimLargeToolOutput(msg, profile);
					if (trimmed) {
						result[i] = trimmed;
						continue;
					}
				}
				result[i] = compressToolMessage(msg);
				continue;
			}

			if (msg.role === 'assistant' || msg.role === 'user') {
				if (cacheActive && !profile.compressDespiteCache) {
					result[i] = msg;
					continue;
				}
				const stableKey = store.makeId(extractText(msg));
				const cachedForm = state.stableCompressions.get(stableKey);
				if (cachedForm !== undefined) {
					result[i] = replaceText(msg, cachedForm);
					continue;
				}
				if (extractText(msg).length >= profile.summarizeMinChars) {
					summarizeQueue.push({ index: i, msg, score: scored.get(i) });
				} else {
					result[i] = msg;
				}
				continue;
			}

			result[i] = msg;
		}

		if (summarizeQueue.length > 0) {
			const settled = await Promise.allSettled(
				summarizeQueue.map(({ msg, score }) =>
					maybeCompressMessage(msg, score, ctx, profile),
				),
			);
			for (let j = 0; j < summarizeQueue.length; j++) {
				const r = settled[j];
				result[summarizeQueue[j].index] =
					r.status === 'fulfilled' && r.value ? r.value : summarizeQueue[j].msg;
			}
		}

		const finalResult = result.filter((m): m is Message => m !== null);
		trackStats(messages, finalResult);
		return finalResult;
	}

	async function maybeCompressMessage(
		msg: Message,
		score: number | undefined,
		ctx: any,
		profile: AggressionProfile,
	): Promise<Message | null> {
		const text = extractText(msg);
		if (text.length < profile.summarizeMinChars) return null;

		const stableKey = store.makeId(text);
		const cachedForm = state.stableCompressions.get(stableKey);
		if (cachedForm !== undefined) {
			return replaceText(msg, cachedForm);
		}

		const relevant = score !== undefined && score >= profile.bm25DropThreshold;

		// 摘要缺失（模型不存在/鉴权失败/调用报错/返回空）或摘要不够短 → 保留原文
		// （ADR-0103 D2 fail-open）。管线的唯一降级方向是「不压缩」，绝不降级成「删正文」。
		const summary = await summarizer.summarize(text, ctx);
		const worthIt = summary && summary.length < text.length * (1 - profile.minSavingsRatio);
		if (!worthIt) return null;

		const form: keyof typeof state.forms = relevant ? 'summary' : 'lowRelevance';
		// id 与 store.put 内部算法一致（同一 makeId），因此可以先拼再决定是否登记
		const id = store.makeId(text);
		const replacement = relevant
			? `${summary}\n[full original: recover_context("${id}")]`
			: `[low-relevance, summarized] ${summary}\n[full: recover_context("${id}")]`;
		if (replacement.length >= text.length) return null;

		// D4：确认替换后才登记原文，否则「可恢复 N 项」虚高、
		// 且 store 里会堆积模型永远看不到的 id
		store.put(text, msg.role, state.turnsProcessed);
		state.stableCompressions.set(stableKey, replacement);
		state.forms[form]++;
		return replaceText(msg, replacement);
	}

	function maybeTrimLargeToolOutput(msg: Message, profile: AggressionProfile): Message | null {
		const text = extractText(msg);
		if (text.length < profile.largeToolOutputChars) return null;

		const stableKey = store.makeId(text);
		const cachedForm = state.stableCompressions.get(stableKey);
		if (cachedForm !== undefined) {
			return replaceText(msg, cachedForm);
		}

		let structural = text;
		structural = foldLogs(structural);
		structural = deduplicateLines(structural);
		structural = compactJson(structural);
		if (structural.length < text.length * (1 - profile.minSavingsRatio)) {
			// 结构折叠同样是有损替换：必须留恢复指针，否则 bash/grep 这类
			// 「重跑也拿不回同一份输出」的结果就永久丢失（与消息级摘要同等纪律）。
			const id = store.makeId(text);
			const marked = text.includes(RECOVER_MARK)
				? structural
				: `${structural}\n[full original: recover_context("${id}")]`;
			// D4：加提示后没有净收益就不替换（否则等于「压缩反而更长」）
			if (marked.length >= text.length) return null;
			store.put(text, msg.role, state.turnsProcessed);
			state.stableCompressions.set(stableKey, marked);
			state.forms.trim++;
			return replaceText(msg, marked);
		}

		const id = store.makeId(text);
		const head = text.slice(0, profile.toolStubHeadChars);
		const stub = `${head}\n[... ${text.length - profile.toolStubHeadChars} chars trimmed — recover_context("${id}") for full output ...]`;

		// D4：确认替换后才登记原文
		if (stub.length >= text.length) return null;

		store.put(text, msg.role, state.turnsProcessed);
		state.stableCompressions.set(stableKey, stub);
		state.forms.stub++;
		return replaceText(msg, stub);
	}

	function compressToolResult(
		toolName: string,
		content: ContentBlock[],
	): ContentBlock[] | undefined {
		if (toolResultsMode() === 'none') return undefined;
		const textBlock = content.find((c) => c.type === 'text' && c.text);
		if (!textBlock || !textBlock.text || textBlock.text.length < 500) return undefined;

		let text = textBlock.text;
		const originalLen = text.length;

		text = foldLogs(text);
		text = deduplicateLines(text);
		text = compactJson(text);

		if (toolName === 'read') {
			text = trimLargeFileOutput(text);
		}

		if (text.length >= originalLen) return undefined;

		// 工具结果折叠是**有损**替换：必须登记原文 + 留恢复指针（与消息级摘要同一纪律）。
		// 对 bash/grep 尤其重要——重跑命令未必能拿到同一份输出（时序/副作用/非确定性）。
		const id = store.makeId(textBlock.text);
		const marked = `${text}\n[full original: recover_context("${id}")]`;
		// D4：加上恢复提示后没有净收益就不替换（否则等于「压缩反而更长」）
		if (marked.length >= originalLen) return undefined;

		store.put(textBlock.text, 'tool', state.turnsProcessed);
		state.forms.trim++;

		const saved = originalLen - marked.length;
		log.debug(
			'Tool result compressed | tool=%s original=%s saved=%s ratio=%s%%',
			toolName,
			originalLen,
			saved,
			Math.round((saved / originalLen) * 100),
		);

		return content.map((c) => {
			if (c.type === 'text' && c.text === textBlock.text) {
				return { ...c, text: marked };
			}
			return c;
		});
	}

	function getStats(): CompressorStats {
		const ratio =
			state.totalInputChars > 0
				? Math.round((1 - state.totalOutputChars / state.totalInputChars) * 100)
				: 0;
		const haiku = summarizer.getStats();
		return {
			turnsProcessed: state.turnsProcessed,
			totalSaved: state.totalInputChars - state.totalOutputChars,
			ratio,
			haikuCalls: haiku.calls,
			haikuCacheHits: haiku.cacheHits,
			storedItems: store.size(),
			forms: { ...state.forms },
		};
	}

	function scoreMessages(
		messages: Message[],
		query: string,
		boundary: number,
	): Map<number, number> {
		const scorable: ScoredMessage[] = [];
		for (let i = 0; i < boundary; i++) {
			const text = extractText(messages[i]);
			if (text.length > 20 && !state.stableCompressions.has(store.makeId(text))) {
				scorable.push({ text, index: i });
			}
		}
		return bm25Score(scorable, query);
	}

	function compressToolMessage(msg: Message): Message {
		if (!msg.content || !Array.isArray(msg.content)) return msg;

		let changed = false;
		const newContent = msg.content.map((block: any) => {
			if (block.type !== 'text' || !block.text || block.text.length < 300) return block;
			const original = block.text;
			let text = original;
			text = foldLogs(text);
			text = deduplicateLines(text);
			text = compactJson(text);
			if (text.length >= original.length) return block;
			// 同样是有损替换：留恢复指针（已在指针就不再叠加，避免链路累积）
			const id = store.makeId(original);
			const marked = original.includes(RECOVER_MARK)
				? text
				: `${text}\n[full original: recover_context("${id}")]`;
			if (marked.length >= original.length) return block;
			store.put(original, msg.role, state.turnsProcessed);
			changed = true;
			return { ...block, text: marked };
		});

		if (!changed) return msg;
		state.forms.trim++;
		return { ...msg, content: newContent };
	}

	function trackStats(input: Message[], output: Message[]) {
		state.totalInputChars += input.reduce((s, m) => s + messageSize(m), 0);
		state.totalOutputChars += output.reduce((s, m) => s + messageSize(m), 0);
	}

	return { compress, compressToolResult, getStats };
}

function findLastUserMessage(messages: Message[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === 'user') return i;
	}
	return -1;
}

function detectActiveCache(ctx: any): boolean {
	const entries = ctx.sessionManager?.getEntries?.();
	if (!entries) return false;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		const usage = entry?.message?.usage;
		if (!usage) continue;
		if (entry.message?.role !== 'assistant') continue;
		return (usage.cacheRead ?? 0) > 0 || (usage.cacheWrite ?? 0) > 0;
	}
	return false;
}

function findProtectedBoundary(messages: Message[], turns: number): number {
	let userCount = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === 'user') {
			userCount++;
			if (userCount === turns) return i;
		}
	}
	return 0;
}

function extractText(msg: Message): string {
	if (typeof msg.content === 'string') return msg.content;
	if (Array.isArray(msg.content)) {
		return msg.content
			.filter((c: any) => c.type === 'text')
			.map((c: any) => c.text)
			.join(' ');
	}
	return '';
}

function isToolResult(msg: Message): boolean {
	return msg.role === 'toolResult' || msg.role === 'tool';
}

function replaceText(msg: Message, text: string): Message {
	if (typeof msg.content === 'string') {
		return { ...msg, content: text };
	}
	// 保留非 text 块（thinking / toolCall / image）。
	// 若整体覆盖为单个 text 块，会丢掉 assistant 的 toolCall 块，
	// 使后续 toolResult 失去配对的 tool_calls，provider 报 400：
	// "Messages with role 'tool' must be a response to a preceding message with 'tool_calls'"
	const nonText = msg.content.filter((block: any) => block.type !== 'text');
	return {
		...msg,
		content: [{ type: 'text', text }, ...nonText],
	};
}

function trimLargeFileOutput(text: string): string {
	const lines = text.split('\n');
	if (lines.length <= 100) return text;
	const head = lines.slice(0, 40);
	const tail = lines.slice(-40);
	const omitted = lines.length - 80;
	return [...head, `\n[... ${omitted} lines omitted ...]`, ...tail].join('\n');
}

function messageSize(msg: Message): number {
	return extractText(msg).length;
}
