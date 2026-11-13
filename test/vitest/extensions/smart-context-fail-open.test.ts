/**
 * smart-context 压缩降级语义测试 — ADR-0103（可恢复压缩 / fail-open）
 *
 * 事故复盘：分类器模型不可用时，管线曾把整条消息正文替换成一行
 * `[compressed <role> message — N chars — recover_context("id")]`，正文全丢。
 * 上下文里堆满这种样例后，模型会照抄它当回答（现场那条 1083 字符的消息
 * 从未被 provider 生成过）。
 *
 * 本文件钉住两条契约：
 *   D1 可恢复压缩：凡出现 recover_context(id)，该 id 必须能从 store 取回原文
 *   D2 失败保留：摘要拿不到 / 不够短 → 逐字保留原文，不得产出占位符
 *   D4 只有真正替换才登记
 */
import { describe, it, expect } from 'vitest';
import {
	createCompressor,
	profileForArm,
	type AggressionProfile,
} from '../../../extensions/context/smart-context/src/compression/pipeline.js';
import { createContentStore } from '../../../extensions/context/smart-context/src/compression/store.js';

const LONG_TEXT = 'z'.repeat(800);

/** cacheActive=false 的 ctx（sessionManager 无 entries ⇒ detectActiveCache 返回 false） */
function makeCtx() {
	return {
		sessionManager: { getEntries: () => [] },
		getModel: () => ({ contextWindow: 1_000_000 }),
	} as any;
}

/**
 * 6 个用户轮 + 一条置顶长回答。
 * balanced（protectedTurns=4）的保护区边界落在 index 4，长回答在 index 1 会被处理；
 * aggressive（protectedTurns=2）边界更靠后，同样覆盖。
 */
function conversation() {
	const msgs: any[] = [
		{ role: 'user', content: 'q0', timestamp: 0 },
		{ role: 'assistant', content: [{ type: 'text', text: LONG_TEXT }], timestamp: 1 },
	];
	for (let i = 1; i < 6; i++) {
		msgs.push({ role: 'user', content: `q${i}`, timestamp: i * 2 });
		msgs.push({ role: 'assistant', content: `a${i}`, timestamp: i * 2 + 1 });
	}
	return msgs;
}

function summarizerReturning(value: string | null) {
	return {
		summarize: async () => value,
		getStats: () => ({ calls: value === null ? 0 : 1, cacheHits: 0 }),
	};
}

function textOf(msg: any): string {
	if (typeof msg.content === 'string') return msg.content;
	return msg.content
		.filter((b: any) => b.type === 'text')
		.map((b: any) => b.text)
		.join('');
}

async function compressWith(
	summarizerValue: string | null,
	profile: AggressionProfile,
	store = createContentStore(),
) {
	const compressor = createCompressor({
		store,
		summarizer: summarizerReturning(summarizerValue) as any,
	});
	const out = (await compressor.compress(conversation(), makeCtx(), profile)) as any[];
	return { compressor, store, out };
}

describe('D2 失败保留：摘要不可用时逐字保留原文', () => {
	for (const [arm, profile] of [
		['aggressive', profileForArm('aggressive')],
		['balanced', profileForArm('balanced')],
	] as const) {
		it(`${arm}：summarizer 返回 null → 长回答原封不动`, async () => {
			const { out } = await compressWith(null, profile);
			expect(textOf(out[1])).toBe(LONG_TEXT);
			expect(textOf(out[1])).not.toContain('[compressed');
			expect(textOf(out[1])).not.toContain('recover_context(');
		});
	}

	it('摘要存在但不够短（未达 minSavingsRatio）→ 同样保留原文', async () => {
		// 摘要几乎和原文一样长 ⇒ 节省比达不到 10%/15% ⇒ 不值得替换
		const nearlyFull = 'y'.repeat(LONG_TEXT.length - 10);
		const { out } = await compressWith(nearlyFull, profileForArm('aggressive'));
		expect(textOf(out[1])).toBe(LONG_TEXT);
	});
});

describe('D1 可恢复压缩：摘要可用时 id 必须可取回原文', () => {
	it('产出摘要 + recover_context(id)，且该 id 能取回完整原文', async () => {
		const { store, out } = await compressWith('SHORT SUMMARY', profileForArm('aggressive'));
		const text = textOf(out[1]);
		expect(text).toContain('SHORT SUMMARY');

		const m = text.match(/recover_context\("([0-9a-f]+)"\)/);
		expect(m, `替换文本应含 recover_context("id")：${text}`).not.toBeNull();
		expect(store.get(m![1])?.original).toBe(LONG_TEXT);
	});

	it('保留 thinking / toolCall 等非 text 块（否则 provider 报 tool_calls 400）', async () => {
		const msgs = conversation();
		msgs[1] = {
			role: 'assistant',
			content: [
				{ type: 'thinking', thinking: 'internal' },
				{ type: 'text', text: LONG_TEXT },
			],
			timestamp: 1,
		};
		const compressor = createCompressor({
			store: createContentStore(),
			summarizer: summarizerReturning('SHORT SUMMARY') as any,
		});
		const out = (await compressor.compress(
			msgs,
			makeCtx(),
			profileForArm('aggressive'),
		)) as any[];
		expect(out[1].content.some((b: any) => b.type === 'thinking')).toBe(true);
	});
});

describe('D4 只有真正替换才登记', () => {
	it('摘要不可用时不入库（避免「可恢复 N 项」虚高）', async () => {
		const { compressor, store } = await compressWith(null, profileForArm('aggressive'));
		expect(store.size()).toBe(0);
		expect(compressor.getStats().storedItems).toBe(0);
	});

	it('摘要可用时正好登记一条', async () => {
		const { store } = await compressWith('SHORT SUMMARY', profileForArm('aggressive'));
		expect(store.size()).toBe(1);
	});
});

describe('D5 替换形态可观测：没有任何替换形态能丢正文', () => {
	it('摘要不可用 → 各形态计数全为 0（什么都没替换）', async () => {
		const { compressor } = await compressWith(null, profileForArm('aggressive'));
		const { summary, lowRelevance, stub, trim, delta } = compressor.getStats().forms;
		expect(summary + lowRelevance + stub + trim + delta).toBe(0);
	});

	it('摘要可用 → 形态计数递增（低相关路径记为 lowRelevance）', async () => {
		const { compressor } = await compressWith('SHORT SUMMARY', profileForArm('aggressive'));
		const { summary, lowRelevance } = compressor.getStats().forms;
		expect(summary + lowRelevance).toBe(1);
	});

	it('工具结果的确定性结构压缩（tool_result 路径）计入 trim', () => {
		const compressor = createCompressor({
			store: createContentStore(),
			summarizer: summarizerReturning(null) as any,
		});
		const noisy = 'same line\n'.repeat(120);
		const out = compressor.compressToolResult('bash', [{ type: 'text', text: noisy }]);
		expect(out, '重复行应被去重压缩').toBeDefined();
		expect(out?.[0].text?.length ?? noisy.length).toBeLessThan(noisy.length);
		expect(compressor.getStats().forms.trim).toBe(1);
	});

	it('cacheActive + balanced 的 tool 消息结构压缩也计入 trim', async () => {
		// 缓存活跃且臂不允许 compressDespiteCache 时，tool 消息走 compressToolMessage
		const ctx = {
			sessionManager: {
				getEntries: () => [
					{ message: { role: 'assistant', usage: { cacheRead: 100, cacheWrite: 0 } } },
				],
			},
			getModel: () => ({ contextWindow: 1_000_000 }),
		} as any;
		const compressor = createCompressor({
			store: createContentStore(),
			summarizer: summarizerReturning(null) as any,
		});
		const noisy = 'same line\n'.repeat(120);
		// 5 个用户轮，balanced 的保护区边界落在 q1，工具结果（idx 2）在保护区外
		const msgs: any[] = [
			{ role: 'user', content: 'q0' },
			{ role: 'assistant', content: 'a0' },
			{ role: 'toolResult', content: [{ type: 'text', text: noisy }] },
		];
		for (let i = 1; i < 5; i++) {
			msgs.push({ role: 'user', content: `q${i}` }, { role: 'assistant', content: `a${i}` });
		}
		const out = (await compressor.compress(msgs, ctx, profileForArm('balanced'))) as any[];
		expect(textOf(out[2]).length).toBeLessThan(noisy.length);
		expect(compressor.getStats().forms.trim).toBe(1);
	});
});
