/**
 * custom-compaction compactor — 过程指标与 supplement 语义测试
 *
 * Covers:
 *   - estimateSavedTokens：savedTokens 估算纯函数（边界：tokensBefore=0、空摘要）
 *   - setCompactResult / getAndClearCompactResult：一次压缩只消费一次
 *   - setPendingSupplement / getAndClearPendingSupplement：补充说明一次消费
 *
 * 背景：doCompact onComplete/onError 会无条件清理 supplement（防残留到下次压缩）。
 * 这里固化模块级的一次消费语义——消费点（session_before_compact）取走即清空，
 * 未被消费的（pass_through / 失败回退）由 doCompact 在压缩结束后兜底清理。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
	estimateSavedTokens,
	setCompactResult,
	getAndClearCompactResult,
	setPendingSupplement,
	getAndClearPendingSupplement,
	setPendingProfile,
	getAndClearPendingProfile,
} from '../../../extensions/context/custom-compaction/compactor.js';

beforeEach(() => {
	// 模块级状态隔离
	setPendingSupplement(undefined);
	getAndClearCompactResult();
});

// ── estimateSavedTokens ─────────────────────────────────────────

describe('estimateSavedTokens', () => {
	it('estimates saved tokens as tokensBefore - summaryChars/4', () => {
		expect(estimateSavedTokens(10000, 2000)).toBe(9500); // 2000/4 = 500
	});

	it('floors at zero when summary is longer than the source', () => {
		expect(estimateSavedTokens(100, 10000)).toBe(0);
	});

	it('handles zero tokensBefore', () => {
		expect(estimateSavedTokens(0, 2000)).toBe(0);
	});

	it('handles empty summary', () => {
		expect(estimateSavedTokens(5000, 0)).toBe(5000);
	});

	it('rounds half chars up (Math.round)', () => {
		expect(estimateSavedTokens(1000, 10)).toBe(997); // 10/4 = 2.5 → Math.round → 3
	});
});

// ── CompactResult 一次消费 ──────────────────────────────────────

describe('CompactResult one-shot semantics', () => {
	it('returns null when nothing recorded', () => {
		expect(getAndClearCompactResult()).toBeNull();
	});

	it('records and consumes exactly once', () => {
		setCompactResult({ tokensBefore: 1000, summaryLength: 200, savedTokens: 950 });
		expect(getAndClearCompactResult()).toEqual({
			tokensBefore: 1000,
			summaryLength: 200,
			savedTokens: 950,
		});
		// 第二次读取为 null（一次压缩只报一次指标）
		expect(getAndClearCompactResult()).toBeNull();
	});
});

// ── Supplement 一次消费 ─────────────────────────────────────────

describe('supplement one-shot semantics', () => {
	it('is undefined when nothing set', () => {
		expect(getAndClearPendingSupplement()).toBeUndefined();
	});

	it('consumes and clears on read (getAndClear)', () => {
		setPendingSupplement('请保留所有文件路径');
		expect(getAndClearPendingSupplement()).toBe('请保留所有文件路径');
		expect(getAndClearPendingSupplement()).toBeUndefined();
	});

	it('overwrite: later set replaces earlier', () => {
		setPendingSupplement('first');
		setPendingSupplement('second');
		expect(getAndClearPendingSupplement()).toBe('second');
	});

	it('explicit clear (undefined) empties the pending supplement', () => {
		setPendingSupplement('will be cleared');
		setPendingSupplement(undefined);
		expect(getAndClearPendingSupplement()).toBeUndefined();
	});
});

// ── buildCompactionHandler：使用 profile 自定义 prompt ────────────
// 移除实验臂覆盖后，compactor 直接读 profile.prompt（不再有 lab 覆盖）。

import { buildCompactionHandler } from '../../../extensions/context/custom-compaction/compactor.js';

// vi.mock 必须在使用前声明（vitest hoisted）；这里用 importOriginal 保留真实实现，
// 只替换 compactor 的外部依赖点
vi.mock('@earendil-works/pi-ai/compat', async (importOriginal) => {
	const mod = await importOriginal<typeof import('@earendil-works/pi-ai/compat')>();
	return { ...mod, complete: vi.fn() };
});
vi.mock(
	'../../../extensions/context/custom-compaction/mechanisms/index.js',
	async (importOriginal) => {
		const mod =
			await importOriginal<
				typeof import('../../../extensions/context/custom-compaction/mechanisms/index.js')
			>();
		return { ...mod, getAdapter: vi.fn() };
	},
);
vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => {
	const mod = await importOriginal<typeof import('@earendil-works/pi-coding-agent')>();
	return { ...mod, compact: vi.fn() };
});
import { vi } from 'vitest';
import { complete } from '@earendil-works/pi-ai/compat';
import { getAdapter } from '../../../extensions/context/custom-compaction/mechanisms/index.js';
import {
	createDefaultProfile,
	type CompactionProfile,
} from '../../../extensions/context/custom-compaction/types.js';

describe('buildCompactionHandler — uses profile prompt', () => {
	beforeEach(() => {
		// mock.calls 跨测试累积（vitest 默认不自动 clear），每个用例清空后取 calls[0]
		vi.mocked(complete).mockClear();
	});

	function makeProfile(overrides: Partial<CompactionProfile> = {}): CompactionProfile {
		return {
			...createDefaultProfile(),
			prompt: 'PROFILE_CUSTOM_PROMPT',
			...overrides,
		};
	}

	function makeCtx(): any {
		return {
			model: { provider: 'mock', id: 'm1' },
			modelRegistry: {
				getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true, apiKey: 'key' }),
			},
			ui: { notify: vi.fn() },
		};
	}

	function makeEvent(): any {
		return {
			reason: 'manual',
			willRetry: false,
			preparation: {
				messagesToSummarize: [{ role: 'user', content: 'hi' }],
				turnPrefixMessages: [],
				tokensBefore: 1000,
				firstKeptEntryId: 'first',
				previousSummary: undefined,
			},
			signal: { aborted: false },
		};
	}

	async function summarize(): Promise<string> {
		setPendingProfile(makeProfile());
		vi.mocked(getAdapter).mockReturnValue(undefined);
		vi.mocked(complete).mockResolvedValue({
			content: [{ type: 'text', text: 'summary ok' }],
			stopReason: 'end_turn',
		} as any);

		const handler = buildCompactionHandler();
		await handler(makeEvent(), makeCtx());

		const call = vi.mocked(complete).mock.calls[0];
		expect(call).toBeDefined();
		const messages = (call[1] as { messages: Array<{ content: Array<{ text: string }> }> })
			.messages;
		return messages[0].content[0].text as string;
	}

	it('uses the profile custom prompt directly (no lab arm override)', async () => {
		const text = await summarize();
		expect(text).toContain('PROFILE_CUSTOM_PROMPT');
	});
});

// ── 摘要请求的 maxTokens 口径（对齐 pi 1.4 内置：取模型输出上限） ──────────
// 内置 1.4 起不再固定摘要上限，由模型 output limit 决定；溢出恢复路径保留小预算。

describe('buildCompactionHandler — summary maxTokens', () => {
	beforeEach(() => {
		vi.mocked(complete).mockClear();
	});

	function ctxWith(maxTokens: number): any {
		return {
			model: { provider: 'mock', id: 'm1', maxTokens },
			modelRegistry: {
				getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true, apiKey: 'key' }),
			},
			ui: { notify: vi.fn() },
		};
	}

	function eventWith(over: { reason?: string; willRetry?: boolean } = {}): any {
		return {
			reason: over.reason ?? 'manual',
			willRetry: over.willRetry ?? false,
			preparation: {
				messagesToSummarize: [{ role: 'user', content: 'hi' }],
				turnPrefixMessages: [],
				tokensBefore: 1000,
				firstKeptEntryId: 'first',
				previousSummary: undefined,
			},
			signal: { aborted: false },
		};
	}

	async function runAndGetMaxTokens(ctx: any, event: any): Promise<number | undefined> {
		setPendingProfile({ ...createDefaultProfile(), model: 'current' });
		vi.mocked(getAdapter).mockReturnValue(undefined);
		vi.mocked(complete).mockResolvedValue({
			content: [{ type: 'text', text: 'summary ok' }],
			stopReason: 'end_turn',
		} as any);

		await buildCompactionHandler()(event, ctx);
		const call = vi.mocked(complete).mock.calls[0];
		expect(call).toBeDefined();
		return (call[2] as { maxTokens?: number }).maxTokens;
	}

	it('uses the model output limit for a normal summary', async () => {
		expect(await runAndGetMaxTokens(ctxWith(64000), eventWith())).toBe(64000);
	});

	it('keeps the small budget when recovering from overflow', async () => {
		expect(await runAndGetMaxTokens(ctxWith(64000), eventWith({ reason: 'overflow' }))).toBe(
			2048,
		);
	});

	it('keeps the small budget when the event will be retried', async () => {
		expect(await runAndGetMaxTokens(ctxWith(64000), eventWith({ willRetry: true }))).toBe(2048);
	});

	it('falls back to the conservative value when the model reports no usable limit', async () => {
		expect(await runAndGetMaxTokens(ctxWith(0), eventWith())).toBe(8192);
	});
});

// ── summarize.ts: resolveSummaryModel 严格抛错 vs resolveSummaryModelOrNull 回退 ──

import {
	resolveSummaryModel,
	resolveSummaryModelOrNull,
	summarizeWithProfile,
} from '../../../extensions/context/custom-compaction/summarize.js';
import { compact as nativeCompact } from '@earendil-works/pi-coding-agent';

describe('resolveSummaryModel (strict) vs resolveSummaryModelOrNull (fallback)', () => {
	const currentModel = { provider: 'mock', id: 'current-model' } as any;
	const foundModel = { provider: 'other', id: 'fast' } as any;

	function makeModelCtx(found?: any): any {
		return {
			model: currentModel,
			modelRegistry: {
				find: vi.fn(() => found),
			},
		};
	}

	it('returns ctx.model when profile.model is "current"', () => {
		const profile: CompactionProfile = { ...createDefaultProfile(), model: 'current' };
		expect(resolveSummaryModel(profile, makeModelCtx())).toBe(currentModel);
	});

	it('returns the registry model when found', () => {
		const profile: CompactionProfile = { ...createDefaultProfile(), model: 'other/fast' };
		expect(resolveSummaryModel(profile, makeModelCtx(foundModel))).toBe(foundModel);
	});

	it('throws (does NOT fall back to ctx.model) when specified model is missing from registry', () => {
		const profile: CompactionProfile = { ...createDefaultProfile(), model: 'other/missing' };
		expect(() => resolveSummaryModel(profile, makeModelCtx(undefined))).toThrow(
			/Summary model other\/missing is unavailable/,
		);
		// 非严格版本仍保持向后兼容的回退
		expect(resolveSummaryModelOrNull(profile, makeModelCtx(undefined))).toBe(currentModel);
	});

	it('throws (does NOT fall back to ctx.model) when model spec format is invalid', () => {
		const profile = {
			...createDefaultProfile(),
			model: 'bad-spec-no-slash',
		} as unknown as CompactionProfile;
		expect(() => resolveSummaryModel(profile, makeModelCtx(undefined))).toThrow(
			/invalid model spec/,
		);
		expect(resolveSummaryModelOrNull(profile, makeModelCtx(undefined))).toBe(currentModel);
	});
});

describe('summarizeWithProfile — nativeCompact 取消/空摘要判定', () => {
	function makeNativeCtx(): any {
		return {
			model: { provider: 'mock', id: 'm1' },
			modelRegistry: {
				getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true, apiKey: 'key' }),
			},
		};
	}

	beforeEach(() => {
		vi.mocked(nativeCompact).mockReset();
	});

	it('signal 已中止但 nativeCompact 仍返回 → 抛 Compaction cancelled 而非落盘残缺摘要', async () => {
		const abort = new AbortController();
		abort.abort();
		vi.mocked(nativeCompact).mockResolvedValue({ summary: '<read-files></read-files>' } as any);
		const profile = { ...createDefaultProfile(), nativePrompt: true } as CompactionProfile;
		await expect(
			summarizeWithProfile({
				ctx: makeNativeCtx(),
				profile,
				preparation: {
					firstKeptEntryId: 'e1',
					messagesToSummarize: [],
					turnPrefixMessages: [],
				} as any,
				signal: abort.signal,
			}),
		).rejects.toThrow(/Compaction cancelled/);
	});

	it('nativeCompact 返回空白摘要 → 抛 Summary returned no content', async () => {
		vi.mocked(nativeCompact).mockResolvedValue({ summary: '   \n ' } as any);
		const profile = { ...createDefaultProfile(), nativePrompt: true } as CompactionProfile;
		await expect(
			summarizeWithProfile({
				ctx: makeNativeCtx(),
				profile,
				preparation: {
					firstKeptEntryId: 'e1',
					messagesToSummarize: [],
					turnPrefixMessages: [],
				} as any,
				signal: new AbortController().signal,
			}),
		).rejects.toThrow(/Summary returned no content/);
	});
});
