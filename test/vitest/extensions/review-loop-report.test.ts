/**
 * review — 循环报告的内容与渲染（ADR-0146 D1/D2/D6）
 *
 * ## 为什么要有这层
 *
 * 报告是用户唯一能回看的循环痕迹。它必须做到三件事：① 数字来自代码解析；
 * ② 窄屏丢字段时**结论词**不能丢；③ 默认只占一行、展开才吃明细。
 * 这三条都是「看起来对、实际会骗人」的地方，只靠人眼看一次 UI 不足以钉住。
 *
 * @see docs/adr/0138-review-loop-report-and-closing.md
 */

import { describe, it, expect } from 'vitest';
import {
	MAX_DETAIL_LINES,
	LoopReportCard,
	OUTCOME_LABELS,
	reportDetailLines,
	summaryForWidth,
	summaryVariants,
	type LoopReportData,
} from '../../../extensions/verification/review/report.js';
import {
	MockTerminal,
	TuiMainScreen,
	assertWithinWidth,
	renderToSnapshot,
	stripAnsi,
} from '../../../src/tui-testing/index.js';

function theme(): any {
	return {
		fg: (_c: string, text: string) => text,
		bg: (_c: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		inverse: (text: string) => text,
	};
}

function sample(overrides: Partial<LoopReportData> = {}): LoopReportData {
	return {
		profileId: 'code-review',
		mode: 'branch',
		outcome: 'not-converged',
		passesUsed: 2,
		maxPasses: 10,
		passes: [
			{
				pass: 1,
				blocking: true,
				counts: { P0: 1, P1: 2, P2: 3, P3: 0 },
				basis: 'tag',
				blockingLines: ['- [P0] src/a.ts:12 · 空指针', '- [P1] src/b.ts:4 · 漏判'],
			},
			{
				pass: 2,
				blocking: true,
				counts: { P0: 0, P1: 1, P2: 1, P3: 0 },
				basis: 'verdict',
				blockingLines: ['- [P1] src/c.ts:9 · 边界未处理'],
			},
		],
		remaining: ['- [P1] src/c.ts:9 · 边界未处理'],
		targetDegrades: ['pass 2: staged → uncommitted'],
		branchLabels: ['code-review p1', 'code-review p2'],
		blockingLevels: ['P0', 'P1'],
		...overrides,
	};
}

describe('摘要', () => {
	it('最宽档含轮次、结局、计数与剩余', () => {
		const [full] = summaryVariants(sample());
		expect(full).toContain('2/10 轮');
		expect(full).toContain('未收敛');
		expect(full).toContain('P0×0');
		expect(full).toContain('P1×1');
		expect(full).toContain('阻塞 1');
		expect(full).toContain('剩余 1');
	});

	it('计数按生效等级求和：配置 P2 后只有 P2 也计入阻塞', () => {
		const data = sample({
			blockingLevels: ['P0', 'P1', 'P2'],
			passes: [
				{
					pass: 1,
					blocking: true,
					counts: { P0: 0, P1: 0, P2: 2, P3: 0 },
					basis: 'tag',
					blockingLines: ['- [P2] src/a.ts:9 · 命名'],
				},
			],
			passesUsed: 1,
		});
		const [full] = summaryVariants(data);
		expect(full).toContain('阻塞 2（P0×0 P1×0 P2×2）');
	});

	it('收窄时先丢计数与轮次，结局词始终保留', () => {
		const variants = summaryVariants(sample());
		expect(variants[1]).toContain('未收敛');
		expect(variants[1]).not.toContain('P0×');
		expect(variants[2]).toBe('review · 未收敛');
	});

	/**
	 * 回归（审查发现 P2）：靠 verdict 词阻塞的那一轮没有生效等级的 `[Pn]` 行，计数恒为 0。
	 * 摘要若照抄 `countBlocking()` 就会同时输出「未收敛」与「阻塞 0 / 剩余 0」——
	 * 这正是 `loopStatusText`、pass 通知、明细行三处都特判过的自相矛盾，
	 * 而收起态的这一行才是用户最常看到的那个。
	 */
	it('verdict 阻塞且零计数：摘要写判定依据，不写「阻塞 0 / 剩余 0」', () => {
		const data = sample({
			outcome: 'not-converged',
			passesUsed: 10,
			maxPasses: 10,
			passes: [
				{
					pass: 10,
					blocking: true,
					counts: { P0: 0, P1: 0, P2: 3, P3: 0 },
					basis: 'verdict',
					blockingLines: [],
				},
			],
			remaining: [],
		});
		const [full] = summaryVariants(data);
		expect(full).toContain('阻塞：verdict 判定');
		expect(full).not.toContain('阻塞 0');
		// 唯一的「剩余」段在未收敛且无逐字条目时必须消失，否则读成「没问题」
		expect(full).not.toContain('剩余');
		// 明细行接手解释这一轮为什么阻塞
		expect(reportDetailLines(data).join('\n')).toContain('剩余条目：无逐字条目');
	});

	it('收敛（无阻塞）时仍保留「剩余 0」，与未收敛的省略区分开', () => {
		const data = sample({
			outcome: 'converged',
			passes: [
				{
					pass: 2,
					blocking: false,
					counts: { P0: 0, P1: 0, P2: 0, P3: 0 },
					basis: 'verdict',
					blockingLines: [],
				},
			],
			remaining: [],
		});
		const [full] = summaryVariants(data);
		expect(full).toContain('阻塞 0（P0×0 P1×0）');
		expect(full).toContain('剩余 0');
	});

	it('按宽度选档：宽松取全量，40 列取能放下的最宽档', () => {
		expect(summaryForWidth(sample(), 200)).toBe(summaryVariants(sample())[0]);
		const narrow = summaryForWidth(sample(), 40);
		expect(narrow).toContain('未收敛');
		expect(narrow.length).toBeLessThanOrEqual(40);
	});

	it('四种结局都有可读文案', () => {
		for (const [outcome, label] of Object.entries(OUTCOME_LABELS)) {
			const text = summaryVariants(
				sample({ outcome: outcome as LoopReportData['outcome'] }),
			)[0];
			expect(text).toContain(label);
		}
	});
});

describe('明细', () => {
	it('每轮一行，含四个等级的计数与判定依据', () => {
		const text = reportDetailLines(sample()).join('\n');
		// 四个等级全列：明细是事后唯一能看到「哪一级在拦」的地方
		expect(text).toContain('pass 1 · 阻塞 · P0×1 P1×2 P2×3 P3×0 · 依据 tag');
		expect(text).toContain('pass 2 · 阻塞 · P0×0 P1×1 P2×1 P3×0 · 依据 verdict');
	});

	it('明细里写明本次采用的收敛判定等级（事后可解释为什么收敛）', () => {
		expect(reportDetailLines(sample()).join('\n')).toContain('收敛判定等级：P0/P1');
		expect(
			reportDetailLines(sample({ blockingLevels: ['P0', 'P1', 'P2'] })).join('\n'),
		).toContain('收敛判定等级：P0/P1/P2');
	});

	it('剩余条目逐字引用，审查旁支与目标降级各一行', () => {
		const text = reportDetailLines(sample()).join('\n');
		expect(text).toContain('- [P1] src/c.ts:9 · 边界未处理');
		expect(text).toContain('审查旁支：code-review p1、code-review p2');
		expect(text).toContain('目标降级：pass 2: staged → uncommitted');
	});

	it('靠 verdict 阻塞、无条目原文时，不能写成「剩余 0 条」', () => {
		const text = reportDetailLines(
			sample({
				outcome: 'not-converged',
				remaining: [],
				passes: [
					{
						pass: 1,
						blocking: true,
						counts: { P0: 0, P1: 0, P2: 0, P3: 0 },
						basis: 'verdict',
						blockingLines: [],
					},
				],
				passesUsed: 1,
				maxPasses: 1,
			}),
		).join('\n');
		expect(text).toContain('剩余条目：无逐字条目');
		expect(text).toContain('verdict');
	});

	it('失败原因只在失败时有', () => {
		expect(reportDetailLines(sample()).join('\n')).not.toContain('原因：');
		expect(
			reportDetailLines(sample({ outcome: 'infra-error', failureDetail: 'model 503' })).join(
				'\n',
			),
		).toContain('原因：model 503');
	});

	it('恢复相关字段：resumedCount / resumable 只在展开态有提示，摘要不变', () => {
		expect(reportDetailLines(sample()).join('\n')).not.toContain('已恢复');
		expect(reportDetailLines(sample()).join('\n')).not.toContain('可恢复');

		const resumed = sample({
			runId: 'run-1',
			resumedCount: 2,
			resumable: true,
			outcome: 'aborted',
		});
		const detail = reportDetailLines(resumed).join('\n');
		expect(detail).toContain('已恢复：2 次');
		expect(detail).toContain('可恢复：输入 /review resume 继续');
		expect(summaryVariants(resumed)).toEqual(summaryVariants(sample({ outcome: 'aborted' })));
	});

	it('明细行数有上限，超出时标注另有', () => {
		const many = Array.from({ length: 40 }, (_, i) => ({
			pass: i + 1,
			blocking: true,
			counts: { P0: 0, P1: 1, P2: 0, P3: 0 },
			basis: 'tag' as const,
			blockingLines: ['- [P1] x'],
		}));
		const lines = reportDetailLines(sample({ passes: many, passesUsed: 40, maxPasses: 40 }));
		expect(lines.length).toBeLessThanOrEqual(MAX_DETAIL_LINES);
		expect(lines.join('\n')).toContain('另有');
	});
});

describe('卡片渲染', () => {
	for (const width of [40, 80]) {
		it(`${width} 列不超宽，顶边框是插件英文名`, () => {
			const tui = new TuiMainScreen(new MockTerminal(width, 24));
			tui.addChild(new LoopReportCard(theme(), sample(), false));
			const snapshot = renderToSnapshot(tui, width, 24);
			assertWithinWidth(snapshot, width);
			const text = stripAnsi(snapshot.join('\n'));
			expect(text).toContain('── review ');
			expect(text).toContain('未收敛');
		});
	}

	it('收起态只有三行（顶边框 / 摘要 / 底边框）', () => {
		expect(new LoopReportCard(theme(), sample(), false).render(80)).toHaveLength(3);
	});

	it('展开态追加明细且仍不超宽', () => {
		const lines = new LoopReportCard(theme(), sample(), true).render(80);
		expect(lines.length).toBeGreaterThan(3);
		assertWithinWidth(lines, 80);
		expect(stripAnsi(lines.join('\n'))).toContain('依据 tag');
	});

	it('结局决定颜色（收敛=success，失败=error）', () => {
		const colored: any = { ...theme(), fg: (c: string, t: string) => `[${c}]${t}` };
		expect(
			new LoopReportCard(colored, sample({ outcome: 'converged' }), false)
				.render(80)
				.join('\n'),
		).toContain('[success]');
		expect(
			new LoopReportCard(colored, sample({ outcome: 'infra-error' }), false)
				.render(80)
				.join('\n'),
		).toContain('[error]');
	});

	/**
	 * 回归（审查发现 P2）：`blockingLevels` 是后加的字段，而报告是**已落盘的会话 entry**。
	 * 旧会话里的条目没有它，直取值会让 renderer 抛错（摘要行收起态也渲染，所以不是「展开才碰」）。
	 */
	it('旧条目（无 blockingLevels 字段）按默认 P0/P1 渲染，不抛错', () => {
		const legacy = sample();
		delete (legacy as Partial<LoopReportData>).blockingLevels;
		expect(() => new LoopReportCard(theme(), legacy, false).render(80)).not.toThrow();
		expect(
			stripAnsi(new LoopReportCard(theme(), legacy, true).render(80).join('\n')),
		).toContain('阻塞 1（P0×0 P1×1）');
		expect(reportDetailLines(legacy).join('\n')).toContain('收敛判定等级：P0/P1');
	});
});
