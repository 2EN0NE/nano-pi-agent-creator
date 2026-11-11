import { describe, it, expect } from 'vitest';
import {
	adoptAgentPlan,
	checkEqualParts,
	countLines,
	estimateMinChunks,
	parseAgentPlan,
	planByHeadings,
	planByLines,
	planEqual,
	findHeadings,
	findSectionHeadings,
	usableHeadings,
	validateChunkBytes,
	validateChunkPlan,
} from '../../../extensions/verification/doc-review/chunking.js';

const md = [
	'# 标题',
	'',
	'引言内容',
	'',
	'## 第一节',
	'A 内容',
	'',
	'## 第二节',
	'B 内容',
	'',
	'## 第三节',
	'C 内容',
].join('\n');

const tiny = { maxLines: 2000, maxBytes: 48 * 1024, maxChunks: 30 };

/**
 * PDF 提取文本的真实形态（实测自美团技术博客）：有章节编号、**没有** markdown 标题。
 * markitdown 对 PDF 也不产 `#`（3 份真实 PDF 全是 0 个），所以「按标题分」只能靠这些编号行。
 */
const pdfish = [
	'2026/7/25 20:34  某篇文章',
	'',
	'01 什么是客户端健壮性',
	'正文 a',
	'0.9k',
	'02 基于接口数据变异的方案',
	'正文 b',
	'03 变异数据的构造和异常检测',
	'正文 c',
	'04 总结及展望',
	'正文 d',
].join('\n');

describe('findSectionHeadings（PDF 提取文本的章节标题）', () => {
	it('识别连续编号，行号对准原文', () => {
		const found = findSectionHeadings(pdfish);
		expect(found.map((h) => h.line)).toEqual([3, 6, 8, 10]);
		expect(found[0].title).toBe('什么是客户端健壮性');
		expect(found.every((h) => h.level === 1)).toBe(true);
	});

	it('编号不递增 → 不认（那是正文清单，不是章节）', () => {
		expect(findSectionHeadings('2 甲\n1 乙\n3 丙')).toEqual([]);
	});

	it('阅读数这种「数字.数字」不当标题', () => {
		expect(findSectionHeadings('0.9k\n1.2万\n正文')).toEqual([]);
	});

	it('少于 3 个 → 不认（两个撑不起按标题分）', () => {
		expect(findSectionHeadings('01 甲\n正文\n02 乙')).toEqual([]);
	});

	it('中文序号 / 点号 / 顿号变体都能认', () => {
		expect(
			findSectionHeadings(['一、概述', '正文', '二、方案', '正文', '三、结论'].join('\n'))
				.length,
		).toBe(3);
		expect(
			findSectionHeadings(['1. 概述', '正文', '2. 方案', '正文', '3. 结论'].join('\n'))
				.length,
		).toBe(3);
	});
});

describe('usableHeadings / planByHeadings（PDF 也能按标题分）', () => {
	it('markdown 标题优先于章节编号', () => {
		expect(usableHeadings(md)).toEqual({ headings: findHeadings(md), source: 'markdown' });
	});

	it('没有 markdown 标题时退回章节编号', () => {
		expect(usableHeadings(pdfish)?.source).toBe('sections');
	});

	it('两种标题都没有 → null', () => {
		expect(usableHeadings('就是一段普通正文，没有任何标题。')).toBeNull();
	});

	it('planByHeadings 真按章节切（块标签带 §）', () => {
		const plan = planByHeadings(pdfish);
		expect(plan.chunks.length).toBeGreaterThanOrEqual(4);
		expect(plan.chunks.some((c) => c.label.includes('§'))).toBe(true);
		// 不再是「没有可用标题，已按行切分」那条降级说明
		expect(plan.notes).toBeUndefined();
	});
});

describe('planByHeadings', () => {
	it('按二级标题切节，并包含首个标题之前的前言', () => {
		const plan = planByHeadings(md);
		expect(plan.chunks.length).toBeGreaterThan(1);
		expect(plan.chunks[0].start).toBe(1);
		expect(plan.chunks.at(-1)!.end).toBe(countLines(md));
		expect(plan.chunks.every((c) => c.start <= c.end)).toBe(true);
	});

	it('无可用标题时退化为整篇并按行硬切，不静默截断', () => {
		const flat = Array.from({ length: 30 }, (_, i) => `行 ${i + 1}`).join('\n');
		const plan = planByHeadings(flat, { ...tiny, maxLines: 10 });
		// 策略仍是 headings，不能自指地标 degradedFrom（报告会写「从「headings」降级为按标题分」）
		expect(plan.degradedFrom).toBeUndefined();
		expect(plan.notes?.[0]).toContain('没有可用标题');
		expect(plan.chunks.length).toBeGreaterThan(1);
		expect(validateChunkPlan(plan, { ...tiny, maxLines: 10 }).ok).toBe(true);
	});

	it('单节超过硬上限时按行二次切并带 (k/n) 标签', () => {
		const long = '## 大节\n' + Array.from({ length: 60 }, (_, i) => `行 ${i}`).join('\n');
		const plan = planByHeadings(long, { ...tiny, maxLines: 20 });
		expect(plan.chunks.length).toBeGreaterThan(1);
		expect(plan.chunks.some((c) => /\(\d+\/\d+\)/.test(c.label))).toBe(true);
	});

	it('小节数超过块数上限时合并相邻小节，而不是产出碎片化计划', () => {
		const many = [
			'# 总标题',
			...Array.from({ length: 40 }, (_, i) => `## 小节 ${i + 1}\n\n内容 ${i + 1}`),
		].join('\n\n');
		const limits = { ...tiny, maxChunks: 5 };
		const plan = planByHeadings(many, limits);
		expect(plan.chunks.length).toBeLessThanOrEqual(5);
		expect(plan.chunks[0].start).toBe(1);
		expect(plan.chunks.at(-1)!.end).toBe(countLines(many));
		expect(validateChunkPlan(plan, limits).ok).toBe(true);
		expect(plan.notes?.[0]).toContain('合并相邻小节');
	});

	it('小节边界合不进上限时退回按行均分，仍然块数 ≤ 上限', () => {
		const section = (n: number) =>
			Array.from({ length: 13 }, (_, i) => (i === 0 ? `## 节 ${n}` : `内容 ${n}-${i}`)).join(
				'\n',
			);
		const text = [section(1), section(2), section(3)].join('\n');
		// 每节 13 行，两节合并 = 26 行 > maxLines 20 → 小节边界合不动，必须退回按行均分
		const limits = { ...tiny, maxLines: 20, maxChunks: 2 };
		const plan = planByHeadings(text, limits);
		expect(plan.chunks).toHaveLength(2);
		expect(validateChunkPlan(plan, limits).ok).toBe(true);
		expect(plan.notes?.[0]).toContain('按行均分');
	});

	it('标题数极端多时不逐对合并（O(n²) 会卡死 TUI），直接退回按行均分', () => {
		// 40 000 个 `##` 行：合并循环是「扫一遍找最优对 + 整数组复制」，旧实现实测 8 008ms 同步阻塞，
		// 而这篇文稿只有 ~200KB、完全在包络内——闸门看不见标题数量，必须在这里有界。
		const text = Array.from({ length: 40_000 }, (_, i) => `## 节 ${i + 1}`).join('\n');
		const started = performance.now();
		const plan = planByHeadings(text, tiny);
		const elapsed = performance.now() - started;

		expect(elapsed).toBeLessThan(5000);
		expect(plan.chunks.length).toBeLessThanOrEqual(tiny.maxChunks);
		expect(plan.notes?.[0]).toContain('按行均分');
		expect(validateChunkPlan(plan, tiny).ok).toBe(true);
	});
});

describe('planByLines', () => {
	it('按行硬切到单块上限以内', () => {
		const text = Array.from({ length: 30 }, (_, i) => `行 ${i + 1}`).join('\n');
		const limits = { ...tiny, maxLines: 10 };
		const plan = planByLines(text, limits);
		expect(plan.chunks).toHaveLength(3);
		expect(validateChunkPlan(plan, limits).ok).toBe(true);
	});

	it('行长方差大时按行装箱，不切出超字节上限的块', () => {
		// 200 行 × 30KB：按「总字节 / 48KB」算块数会切出 60KB 的块（旧算法 126 块 × 2 行）
		const text = Array.from({ length: 200 }, () => 'x'.repeat(30 * 1024)).join('\n');
		const limits = { ...tiny, maxChunks: 200 };
		const plan = planByLines(text, limits);
		expect(plan.chunks).toHaveLength(200);
		expect(validateChunkBytes(plan, text, limits).ok).toBe(true);
	});
});

describe('validateChunkPlan', () => {
	const base = { strategy: 'agent' as const, totalLines: 100 };

	it('接受连续覆盖的计划', () => {
		expect(
			validateChunkPlan(
				{
					...base,
					chunks: [
						{ index: 1, start: 1, end: 50, label: 'a' },
						{ index: 2, start: 51, end: 100, label: 'b' },
					],
				},
				tiny,
			).ok,
		).toBe(true);
	});

	it('报出缺口（首块不从 1 开始、中间断裂、末块未到文件尾）', () => {
		const result = validateChunkPlan(
			{
				...base,
				chunks: [
					{ index: 1, start: 5, end: 20, label: 'a' },
					{ index: 2, start: 30, end: 60, label: 'b' },
				],
			},
			tiny,
		);
		expect(result.ok).toBe(false);
		expect(result.errors.join(' ')).toContain('1-4');
		expect(result.errors.join(' ')).toContain('21-29');
		expect(result.errors.join(' ')).toContain('61-100');
	});

	it('报出重叠与重复', () => {
		const overlap = validateChunkPlan(
			{
				...base,
				chunks: [
					{ index: 1, start: 1, end: 60, label: 'a' },
					{ index: 2, start: 50, end: 100, label: 'b' },
				],
			},
			tiny,
		);
		expect(overlap.ok).toBe(false);
		expect(overlap.errors.join(' ')).toContain('重叠');

		const dup = validateChunkPlan(
			{
				...base,
				chunks: [
					{ index: 1, start: 1, end: 100, label: 'a' },
					{ index: 2, start: 1, end: 100, label: 'a' },
				],
			},
			tiny,
		);
		expect(dup.errors.join(' ')).toContain('重复');
	});

	it('报出单块超行数与块数超上限（碎片化）', () => {
		const tooManyLines = validateChunkPlan(
			{ ...base, totalLines: 5000, chunks: [{ index: 1, start: 1, end: 5000, label: 'a' }] },
			tiny,
		);
		expect(tooManyLines.errors.join(' ')).toContain('超过 2000 行上限');

		const many = validateChunkPlan(
			{
				strategy: 'agent',
				totalLines: 40,
				chunks: Array.from({ length: 4 }, (_, i) => ({
					index: i + 1,
					start: i * 10 + 1,
					end: (i + 1) * 10,
					label: 'x',
				})),
			},
			{ ...tiny, maxChunks: 2 },
		);
		expect(many.errors.join(' ')).toContain('块数 4 超过上限 2');
	});

	it('空计划判不可用', () => {
		expect(validateChunkPlan({ ...base, chunks: [] }, tiny).ok).toBe(false);
	});
});

describe('parseAgentPlan / adoptAgentPlan', () => {
	const doc = Array.from({ length: 200 }, (_, i) => `行 ${i + 1}`).join('\n');

	it('宽松解析：忽略解释文字，只收 CHUNK 行', () => {
		const text = [
			'我先看结构：',
			'CHUNK 1: 1-100 | 上半',
			'- CHUNK 2: 101-200 | 下半',
			'以上。',
		].join('\n');
		const { chunks } = parseAgentPlan(text, 200);
		expect(chunks.map((c) => [c.start, c.end])).toEqual([
			[1, 100],
			[101, 200],
		]);
	});

	it('未解析到 CHUNK 行时给出错误', () => {
		expect(parseAgentPlan('我建议分两块', 200).errors[0]).toContain('未解析到任何 CHUNK 行');
	});

	it('验算通过则采纳', () => {
		const { plan, errors } = adoptAgentPlan(doc, 'CHUNK 1: 1-200 | 整篇', 30);
		expect(errors).toEqual([]);
		expect(plan?.chunks).toHaveLength(1);
	});

	it('有缺口时不采纳，并给出可操作错误', () => {
		const { plan, errors } = adoptAgentPlan(doc, 'CHUNK 1: 1-100 | 上半', 30);
		expect(plan).toBeNull();
		expect(errors.join(' ')).toContain('101-200');
	});

	it('按调用方的 maxChunks 验算：配置调到 100 时 40 块计划应被采纳', () => {
		// 回归：曾用 DEFAULT_LIMITS（maxChunks=30）二次验算，配置调高后合法计划被拒并降级
		const big = Array.from({ length: 400 }, (_, i) => `行 ${i + 1}`).join('\n');
		const proposal = Array.from({ length: 40 }, (_, i) => {
			const start = i * 10 + 1;
			return `CHUNK ${i + 1}: ${start}-${start + 9} | 段 ${i + 1}`;
		}).join('\n');
		const { plan, errors } = adoptAgentPlan(big, proposal, 100);
		expect(errors).toEqual([]);
		expect(plan?.chunks).toHaveLength(40);
	});

	it('块数仍超调用方上限时拒绝（不是一概放行）', () => {
		const big = Array.from({ length: 400 }, (_, i) => `行 ${i + 1}`).join('\n');
		const proposal = Array.from({ length: 40 }, (_, i) => {
			const start = i * 10 + 1;
			return `CHUNK ${i + 1}: ${start}-${start + 9} | 段 ${i + 1}`;
		}).join('\n');
		const { plan, errors } = adoptAgentPlan(big, proposal, 30);
		expect(plan).toBeNull();
		expect(errors.join(' ')).toContain('超过上限 30');
	});
});

describe('planEqual / checkEqualParts', () => {
	const doc = Array.from({ length: 100 }, () => 'x'.repeat(100)).join('\n');

	it('均分覆盖全文', () => {
		const plan = planEqual(doc, 4);
		expect(plan.chunks).toHaveLength(4);
		expect(plan.chunks[0].start).toBe(1);
		expect(plan.chunks.at(-1)!.end).toBe(countLines(doc));
		expect(validateChunkPlan(plan).ok).toBe(true);
	});

	it('N 过小时给出最小可行 N（不发送读不完的块）', () => {
		const result = checkEqualParts(doc, 1, { maxLines: 2000, maxBytes: 1024, maxChunks: 30 });
		expect(result.ok).toBe(false);
		expect(result.minParts).toBeGreaterThan(1);
		expect(result.errors[0]).toContain('至少需要');
	});

	it('N 超上限或非正整数被拒', () => {
		expect(checkEqualParts(doc, 0).ok).toBe(false);
		expect(checkEqualParts(doc, 999).errors[0]).toContain('超过上限');
	});

	it('minParts 按行装箱算：超长行占满一块，不能被字节均值掩盖', () => {
		const longLines = Array.from({ length: 10 }, () => 'x'.repeat(30 * 1024)).join('\n');
		const result = checkEqualParts(longLines, 5);
		expect(result.minParts).toBe(10);
		expect(result.ok).toBe(false);
		expect(result.errors[0]).toContain('至少需要 10 段');
	});

	it('均分几何下界：行长倾斜时不能拿装箱下界放行（闸门放行、buildPlan 中止）', () => {
		// 1 条 40KB 行 + 100 条 1KB 行：装箱下界 3，但均分 3 段首块 73KB（超 48KB）
		const text = [
			'x'.repeat(40 * 1024),
			...Array.from({ length: 100 }, () => 'y'.repeat(1024)),
		].join('\n');
		const limits = { maxLines: 2000, maxBytes: 48 * 1024, maxChunks: 100 };
		const tooFew = checkEqualParts(text, 3, limits);
		expect(tooFew.ok).toBe(false);
		expect(tooFew.minParts).toBe(13);
		expect(tooFew.errors[0]).toContain('至少需要 13 段');
		expect(checkEqualParts(text, 13, limits).ok).toBe(true);
	});

	it('回归：可行性对 N 不单调，二分会把可行段数判成不可行', () => {
		// 6 行，第 3/4 行各 40KB。等行数切分 N=2 → per=3，两块各约 42KB（≤48KB）可行；
		// 而 N=4 → per=2，第二块（第 3/4 行）共 80KB 超限——可行性在 N 上不是上闭的，
		// 二分中点一旦落在不可行的 N=4 上就会把可行解 N=2 整段丢弃。
		const text = ['a', 'b', 'x'.repeat(40 * 1024), 'y'.repeat(40 * 1024), 'c', 'd'].join('\n');
		const limits = { maxLines: 2000, maxBytes: 48 * 1024, maxChunks: 30 };
		expect(validateChunkBytes(planEqual(text, 2, limits), text, limits).ok).toBe(true);
		const result = checkEqualParts(text, 2, limits);
		expect(result.ok).toBe(true);
		expect(result.errors).toEqual([]);
	});

	it('用户填的 N 逐个验算：N ≥ minParts 也可能不可行（非单调）', () => {
		// 同上几何：N=2 与 N=6 可行，N=3（per=2，第二块含两条 40KB 行 = 80KB）不可行。
		// 只比「N ≥ minParts」会放行 N=3，用户答完段数屏后整个评审在 buildPlan 被中止。
		const text = ['a', 'b', 'x'.repeat(40 * 1024), 'y'.repeat(40 * 1024), 'c', 'd'].join('\n');
		const limits = { maxLines: 2000, maxBytes: 48 * 1024, maxChunks: 30 };
		expect(validateChunkBytes(planEqual(text, 3, limits), text, limits).ok).toBe(false);
		const tooFew = checkEqualParts(text, 3, limits);
		expect(tooFew.ok).toBe(false);
		expect(tooFew.minParts).toBe(2);
		expect(tooFew.errors[0]).toContain('可行性对段数不单调');
		expect(checkEqualParts(text, 6, limits).ok).toBe(true);
	});

	it('单行超单块上限：报出行号，而不是一个永远达不到的最小段数', () => {
		const result = checkEqualParts(['a', 'x'.repeat(60 * 1024)].join('\n'), 3);
		expect(result.ok).toBe(false);
		expect(result.errors[0]).toContain('第 2 行');
	});
});

describe('estimateMinChunks（按行装箱）', () => {
	it('短行按字节累计装箱，结果与实际可切块数一致', () => {
		// 每行 1025B（含换行），单块 48KB → 47 行一块，200 行 → 5 块
		const text = Array.from({ length: 200 }, () => 'x'.repeat(1024)).join('\n');
		expect(estimateMinChunks(text).chunks).toBe(5);
	});

	it('行数上限也参与装箱', () => {
		const text = Array.from({ length: 2500 }, () => 'x').join('\n');
		expect(estimateMinChunks(text).chunks).toBe(2);
	});

	it('单行超 maxBytes 时给出 oversizedLine', () => {
		expect(estimateMinChunks('x'.repeat(60 * 1024)).oversizedLine).toBe(1);
	});

	it('空文稿算 1 块（不报 0 块）', () => {
		expect(estimateMinChunks('').chunks).toBe(1);
	});
});
