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

import {
	buildCompactionHandler,
	branchContainsLeaf,
	branchLeafRelation,
} from '../../../extensions/context/custom-compaction/compactor.js';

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

// ── 摘要期间分支切换（review 落点回主线）：必须取消，不能把旁支摘要落到主干 ──────────

describe('buildCompactionHandler — 摘要期间分支切换取消压缩', () => {
	beforeEach(() => {
		vi.mocked(complete).mockReset();
		vi.mocked(getAdapter).mockReturnValue(undefined);
	});

	function makeCtx(
		leafRef: { id: string | null },
		branchRef: { ids: string[] } = { ids: ['root', 'review-leaf'] },
	): any {
		return {
			model: { provider: 'mock', id: 'm1', maxTokens: 4096 },
			modelRegistry: {
				getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true, apiKey: 'key' }),
			},
			ui: { notify: vi.fn() },
			sessionManager: {
				getLeafId: () => leafRef.id,
				getBranch: () => branchRef.ids.map((id) => ({ id })),
			},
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
			branchEntries: [{ id: 'review-leaf' }],
		};
	}

	it('摘要生成期间分支被切换：返回 { cancel: true }，不提交旁支摘要', async () => {
		const leafRef = { id: 'review-leaf' as string | null };
		const branchRef = { ids: ['root', 'review-leaf'] };
		let started!: () => void;
		const startedPromise = new Promise<void>((r) => {
			started = r;
		});
		let finish!: (v: any) => void;
		const finishPromise = new Promise<any>((r) => {
			finish = r;
		});
		vi.mocked(complete).mockImplementation((() => {
			started();
			return finishPromise;
		}) as any);
		setPendingProfile({ ...createDefaultProfile(), model: 'current', prompt: 'P' });

		const handler = buildCompactionHandler();
		const pending = handler(makeEvent(), makeCtx(leafRef, branchRef));
		await startedPromise;
		// 模拟 review 落点导航回主干（leafId 与祖先链都切换到另一条分支）
		leafRef.id = 'main-leaf';
		branchRef.ids = ['root', 'main-leaf'];
		finish({ content: [{ type: 'text', text: 'review summary' }], stopReason: 'end_turn' });

		const result: any = await pending;
		expect(result).toEqual({ cancel: true });
	});

	it('入口时 live leaf 已被并发导航切到主干：以 event.branchEntries 快照为基线仍取消', async () => {
		// 线上时序：review 落点导航与压缩启动同刻，handler 入口时当前 leaf/branch 已在主干，
		// 但 pi 在 await handler 之前捕获的 preparation 快照（event.branchEntries）仍是旁支。
		const leafRef = { id: 'main-leaf' as string | null };
		const branchRef = { ids: ['root', 'main-leaf'] };
		vi.mocked(complete).mockResolvedValue({
			content: [{ type: 'text', text: 'review summary' }],
			stopReason: 'end_turn',
		} as any);
		setPendingProfile({ ...createDefaultProfile(), model: 'current', prompt: 'P' });

		const handler = buildCompactionHandler();
		const result: any = await handler(makeEvent(), makeCtx(leafRef, branchRef));
		expect(result).toEqual({ cancel: true });
	});

	it('同分支追加条目（leafId 推进但 startLeaf 仍是祖先）：不取消，照常返回 compaction', async () => {
		const leafRef = { id: 'review-leaf' as string | null };
		const branchRef = { ids: ['root', 'review-leaf'] };
		let started!: () => void;
		const startedPromise = new Promise<void>((r) => {
			started = r;
		});
		let finish!: (v: any) => void;
		const finishPromise = new Promise<any>((r) => {
			finish = r;
		});
		vi.mocked(complete).mockImplementation((() => {
			started();
			return finishPromise;
		}) as any);
		setPendingProfile({ ...createDefaultProfile(), model: 'current', prompt: 'P' });

		const handler = buildCompactionHandler();
		const pending = handler(makeEvent(), makeCtx(leafRef, branchRef));
		await startedPromise;
		// 模拟其它扩展在同分支 appendEntry：leafId 前进，但 startLeaf 仍在祖先链上
		leafRef.id = 'appended-entry';
		branchRef.ids = ['root', 'review-leaf', 'appended-entry'];
		finish({ content: [{ type: 'text', text: 'summary ok' }], stopReason: 'end_turn' });

		const result: any = await pending;
		expect(result?.compaction?.summary).toBe('summary ok');
	});

	it('分支未变：照常返回 compaction', async () => {
		const leafRef = { id: 'review-leaf' as string | null };
		vi.mocked(complete).mockResolvedValue({
			content: [{ type: 'text', text: 'summary ok' }],
			stopReason: 'end_turn',
		} as any);
		setPendingProfile({ ...createDefaultProfile(), model: 'current', prompt: 'P' });

		const result: any = await buildCompactionHandler()(makeEvent(), makeCtx(leafRef));
		expect(result?.compaction?.summary).toBe('summary ok');
	});

	it('摘要期间被中止（signal.aborted）：返回 { cancel: true }，不让 pi 默认摘要接管', async () => {
		const leafRef = { id: 'review-leaf' as string | null };
		const signal = { aborted: false };
		vi.mocked(complete).mockImplementation((() =>
			Promise.reject(new Error('Request was aborted'))) as any);
		setPendingProfile({ ...createDefaultProfile(), model: 'current', prompt: 'P' });
		const event = { ...makeEvent(), signal };

		const handler = buildCompactionHandler();
		const pending = handler(event, makeCtx(leafRef));
		signal.aborted = true;
		const result: any = await pending;
		expect(result).toEqual({ cancel: true });
	});

	it('摘要期间分支被切换 + 响应 stopReason=error：仍返回 { cancel: true }，不交回默认摘要', async () => {
		const leafRef = { id: 'review-leaf' as string | null };
		const branchRef = { ids: ['root', 'review-leaf'] };
		let started!: () => void;
		const startedPromise = new Promise<void>((r) => {
			started = r;
		});
		let finish!: (v: any) => void;
		const finishPromise = new Promise<any>((r) => {
			finish = r;
		});
		vi.mocked(complete).mockImplementation((() => {
			started();
			return finishPromise;
		}) as any);
		setPendingProfile({ ...createDefaultProfile(), model: 'current', prompt: 'P' });

		const pending = buildCompactionHandler()(makeEvent(), makeCtx(leafRef, branchRef));
		await startedPromise;
		leafRef.id = 'main-leaf';
		branchRef.ids = ['root', 'main-leaf'];
		finish({
			content: [{ type: 'text', text: 'partial' }],
			stopReason: 'error',
			errorMessage: 'boom',
		});

		expect(await pending).toEqual({ cancel: true });
	});

	it('branchContainsLeaf：分支信息不可用/探针抛错时返回 false（无法确认即保守取消）', () => {
		expect(branchContainsLeaf({}, 'x')).toBe(false);
		expect(branchContainsLeaf({ sessionManager: { getBranch: () => [] } }, 'x')).toBe(false);
		expect(
			branchContainsLeaf(
				{
					sessionManager: {
						getBranch: () => {
							throw new Error('boom');
						},
					},
				},
				'x',
			),
		).toBe(false);
		expect(
			branchContainsLeaf({ sessionManager: { getBranch: () => [{ id: 'x' }] } }, 'x'),
		).toBe(true);
	});

	it('branchLeafRelation：三态区分 contains / changed / unknown', () => {
		expect(branchLeafRelation({}, 'x')).toBe('unknown');
		expect(branchLeafRelation({ sessionManager: { getBranch: () => [] } }, 'x')).toBe(
			'unknown',
		);
		expect(
			branchLeafRelation(
				{
					sessionManager: {
						getBranch: () => {
							throw new Error('boom');
						},
					},
				},
				'x',
			),
		).toBe('unknown');
		expect(
			branchLeafRelation({ sessionManager: { getBranch: () => [{ id: 'x' }] } }, 'x'),
		).toBe('contains');
		expect(
			branchLeafRelation({ sessionManager: { getBranch: () => [{ id: 'other' }] } }, 'x'),
		).toBe('changed');
	});

	it('未接管压缩（pass_through 回退 Pi 默认摘要）时只广播 active:true，不发 active:false', async () => {
		const emitted: Array<{ channel: string; data: unknown }> = [];
		const pi = {
			events: {
				emit: (channel: string, data: unknown) => {
					emitted.push({ channel, data });
				},
			},
		};
		// pass_through 机制：不接管压缩，交给 Pi 默认摘要
		const profile = {
			...createDefaultProfile(),
			mechanism: { type: 'pass_through' } as CompactionProfile['mechanism'],
		};
		setPendingProfile(profile);
		const result = await buildCompactionHandler(pi)(
			makeEvent(),
			makeCtx({ id: 'review-leaf' }),
		);
		expect(result).toBeUndefined();
		expect(emitted.map((e) => (e.data as { active: boolean }).active)).toEqual([true]);
	});

	it('摘要阻塞前/后经事件总线广播压缩态（active true/false），取消路径也发 false', async () => {
		const emitted: Array<{ channel: string; data: unknown }> = [];
		const pi = {
			events: {
				emit: (channel: string, data: unknown) => {
					emitted.push({ channel, data });
				},
			},
		};
		let started!: () => void;
		const startedPromise = new Promise<void>((r) => {
			started = r;
		});
		let finish!: (v: any) => void;
		const finishPromise = new Promise<any>((r) => {
			finish = r;
		});
		vi.mocked(complete).mockImplementation((() => {
			started();
			return finishPromise;
		}) as any);
		setPendingProfile({ ...createDefaultProfile(), model: 'current', prompt: 'P' });

		const pending = buildCompactionHandler(pi)(makeEvent(), makeCtx({ id: 'review-leaf' }));
		await startedPromise;
		// 阻塞期间（自定义摘要 await 中）必须已经广播 active:true —— 这才是 isCompacting 的信号源
		expect(emitted).toEqual([
			{ channel: 'custom-compaction:state', data: { active: true, reason: 'manual' } },
		]);
		finish({ content: [{ type: 'text', text: 'summary ok' }], stopReason: 'end_turn' });

		expect((await pending)?.compaction?.summary).toBe('summary ok');
		expect(emitted.map((e) => (e.data as { active: boolean }).active)).toEqual([true, false]);

		// 取消路径（signal 中止）同样要发 active:false，否则 review 的压缩态会卡住
		emitted.length = 0;
		const signal = { aborted: false };
		vi.mocked(complete).mockImplementation((() => {
			signal.aborted = true;
			return Promise.reject(new Error('Request was aborted'));
		}) as any);
		setPendingProfile({ ...createDefaultProfile(), model: 'current', prompt: 'P' });
		const cancelled = await buildCompactionHandler(pi)(
			{ ...makeEvent(), signal },
			makeCtx({ id: 'review-leaf' }),
		);
		expect(cancelled).toEqual({ cancel: true });
		expect(emitted.map((e) => (e.data as { active: boolean }).active)).toEqual([true, false]);
	});
});
