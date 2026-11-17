/**
 * 工具结果折叠的**可恢复性**契约（ADR-0103 D1 的工具结果分支）
 *
 * 事故背景：`tool_result` 钩子把工具输出原地折叠（重复行去重 / 日志行合并 /
 * 大文件裁头尾），却既不登记原文、也不留 `recover_context` 指针。消息级压缩一直有指针，
 * 工具结果这条路径没有 —— 对 `bash` / `grep` 就是**永久丢失**：重跑命令未必拿到
 * 同一份输出（时序、副作用、非确定性）。
 *
 * 本文件钉住三条：
 *   ① 任何有损替换的产物里出现的 `recover_context("<id>")`，store 必须能按 id 取回原文；
 *   ② 原文登记与「真正替换」同步（没替换就不登记，D4）；
 *   ③ 加提示后没有净收益时不做替换（不产出比原文更长的「压缩」结果）。
 */
import { describe, it, expect } from 'vitest';
import { createCompressor } from '../../../extensions/context/smart-context/src/compression/pipeline.js';
import { createContentStore } from '../../../extensions/context/smart-context/src/compression/store.js';

function makeCompressor() {
	const store = createContentStore();
	const compressor = createCompressor({
		store,
		summarizer: {
			summarize: async () => null,
			getStats: () => ({ calls: 0, cacheHits: 0 }),
		} as any,
	});
	return { compressor, store };
}

/** 从文本里取出 recover_context 的 id（没有则返回 null） */
function recoverId(text: string): string | null {
	const m = /recover_context\("([^"]+)"\)/.exec(text);
	return m ? m[1] : null;
}

describe('compressToolResult（tool_result 钩子路径）', () => {
	it('折叠后带可用的恢复指针：id 能从 store 取回原文', () => {
		const { compressor, store } = makeCompressor();
		const noisy = `${Array.from({ length: 200 }, (_, i) => `same line ${i % 3}`).join('\n')}\n`;

		const out = compressor.compressToolResult('bash', [{ type: 'text', text: noisy }]);

		expect(out, '重复行应被折叠').toBeDefined();
		const folded = out![0].text as string;
		expect(folded.length).toBeLessThan(noisy.length);

		const id = recoverId(folded);
		expect(id, '折叠结果必须留 recover_context 指针').not.toBeNull();
		expect(store.get(id!)?.original).toBe(noisy);
		expect(compressor.getStats().forms.trim).toBe(1);
	});

	it('read 大文件裁头尾同样带指针（原文仍在 store）', () => {
		const { compressor, store } = makeCompressor();
		const body = Array.from({ length: 400 }, (_, i) => `line ${i} 内容不同避免被去重`).join(
			'\n',
		);

		const out = compressor.compressToolResult('read', [{ type: 'text', text: body }]);

		expect(out).toBeDefined();
		const trimmed = out![0].text as string;
		expect(trimmed.length).toBeLessThan(body.length);
		const id = recoverId(trimmed);
		expect(id).not.toBeNull();
		expect(store.get(id!)?.original).toBe(body);
	});

	it('净收益不足时不替换、也不登记（不留「可恢复 N 项」虚高）', () => {
		const { compressor, store } = makeCompressor();
		// 只比阈值长一点点 + 没有任何可折叠结构 → 折叠几乎不省，加提示后反而更长
		const text = `x${'y'.repeat(499)}`;

		const out = compressor.compressToolResult('bash', [{ type: 'text', text }]);

		expect(out).toBeUndefined();
		expect(store.size()).toBe(0);
		expect(compressor.getStats().forms.trim).toBe(0);
	});
});

describe('deltaCompress（同一工具消息的重复压缩）', () => {
	it('unchanged 标记也带可恢复指针（原文不丢）', async () => {
		const { compressor, store } = makeCompressor();
		// 250 字符、逐行唯一：既不触发结构折叠（>4000 才裁），也 >200 让 delta 生效
		const text = Array.from({ length: 10 }, (_, i) => `unique-${i}-${'x'.repeat(15)}`).join(
			'\n',
		);
		const ctx = {
			sessionManager: { getEntries: () => [] },
			getModel: () => ({ contextWindow: 1_000_000 }),
		} as any;
		const profile = {
			protectedTurns: 4,
			minSavingsRatio: 0.15,
			summarizeMinChars: 400,
			bm25DropThreshold: 0.25,
			largeToolOutputChars: 4000,
			toolStubHeadChars: 600,
			compressDespiteCache: false,
		};
		const build = (body: string) => {
			const msgs: any[] = [
				{ role: 'user', content: 'q0' },
				{ role: 'assistant', content: 'a0' },
				{
					role: 'toolResult',
					toolCallId: 'call-1',
					content: [{ type: 'text', text: body }],
				},
			];
			for (let i = 1; i < 5; i++) {
				msgs.push(
					{ role: 'user', content: `q${i}` },
					{ role: 'assistant', content: `a${i}` },
				);
			}
			return msgs;
		};

		const first = (await compressor.compress(build(text), ctx, profile)) as any[];
		expect(first[2].content[0].text).toBe(text); // 首轮无前序 hash → 不动

		const second = (await compressor.compress(build(text), ctx, profile)) as any[];
		const stub = second[2].content[0].text as string;
		expect(stub).toContain('unchanged from previous call');
		const id = recoverId(stub);
		expect(id, 'unchanged 标记必须带恢复指针').not.toBeNull();
		expect(store.get(id!)?.original).toBe(text);
	});
});

describe('maybeTrimLargeToolOutput（既在上下文里的历史工具消息）', () => {
	it('结构折叠也留指针，且缓存复用同一指针', async () => {
		const { compressor, store } = makeCompressor();
		const noisy = `${Array.from({ length: 200 }, (_, i) => `dup line ${i % 4}`).join('\n')}\n`;
		const ctx = {
			sessionManager: { getEntries: () => [] },
			getModel: () => ({ contextWindow: 1_000_000 }),
		} as any;

		// 5 个用户轮，工具结果落在保护区外（balanced protectedTurns=4）
		const msgs: any[] = [
			{ role: 'user', content: 'q0' },
			{ role: 'assistant', content: 'a0' },
			{ role: 'toolResult', content: [{ type: 'text', text: noisy }] },
		];
		for (let i = 1; i < 5; i++) {
			msgs.push({ role: 'user', content: `q${i}` }, { role: 'assistant', content: `a${i}` });
		}

		const out = (await compressor.compress(msgs, ctx, {
			protectedTurns: 4,
			minSavingsRatio: 0.15,
			summarizeMinChars: 400,
			bm25DropThreshold: 0.25,
			largeToolOutputChars: 4000,
			toolStubHeadChars: 600,
			compressDespiteCache: false,
		})) as any[];

		const folded = out[2].content[0].text as string;
		expect(folded.length).toBeLessThan(noisy.length);
		const id = recoverId(folded);
		expect(id, '结构折叠必须有恢复指针').not.toBeNull();
		expect(store.get(id!)?.original).toBe(noisy);

		// 第二次压缩：命中 stableCompressions 缓存，指针仍是同一个 id（原文可取回）
		const out2 = (await compressor.compress(out, ctx, {
			protectedTurns: 4,
			minSavingsRatio: 0.15,
			summarizeMinChars: 400,
			bm25DropThreshold: 0.25,
			largeToolOutputChars: 4000,
			toolStubHeadChars: 600,
			compressDespiteCache: false,
		})) as any[];
		expect(recoverId(out2[2].content[0].text as string)).toBe(id);
	});
});
