import { describe, it, expect } from 'vitest';
import {
	ReportCard,
	countSourceRefs,
	reportLines,
	type ReportData,
} from '../../../extensions/verification/doc-review/report.js';
import { parseReview } from '../../../extensions/verification/doc-review/grading.js';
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

function sample(overrides: Partial<ReportData> = {}): ReportData {
	const parsed = parseReview(
		[
			'- [P0] L142 · 收益与表格矛盾 · 修正数字',
			'- [P1] L88 · 结论缺前提',
			'- [P2] L201 · 重复表述',
			'- [+] L10 · 有基线',
		].join('\n'),
	);
	return {
		typeLabel: '技术文章',
		path: 'notes/article.md',
		mode: 'loop',
		passes: 2,
		sourceChecked: false,
		sampled: 0,
		coverage: { done: 12, total: 12, chunks: [] },
		verdict: 'blocking',
		counts: { P0: 1, P1: 1, P2: 1, P3: 0 },
		blocking: parsed.findings.filter((f) => f.priority === 'P0' || f.priority === 'P1'),
		nonBlocking: parsed.findings.filter((f) => f.priority === 'P2' || f.priority === 'P3'),
		unlocated: [],
		plus: parsed.plus,
		ratings: [{ dimension: '证据与举证', level: '弱', note: '通篇无数据' }],
		notes: [],
		changes: ['pass 1：修正 L142 的收益数字'],
		...overrides,
	};
}

describe('reportLines', () => {
	it('包含结论、覆盖统计、阻塞与加分项', () => {
		const text = reportLines(sample()).join('\n');
		expect(text).toContain('阻塞（P0 ×1，P1 ×1）');
		expect(text).toContain('覆盖：12/12 块');
		expect(text).toContain('[P0] L142');
		expect(text).toContain('加 分 项'.replace(/ /g, '') || '加分项');
		expect(text).toContain('改动轨迹');
	});

	it('无参照源时标注未校验忠实度', () => {
		expect(reportLines(sample()).join('\n')).toContain('未校验忠实度');
	});

	it('有参照源时给出抽查数', () => {
		const text = reportLines(
			sample({ sourcePath: 'raw.md', sourceChecked: true, sampled: 7 }),
		).join('\n');
		expect(text).toContain('抽查 7 处');
	});

	it('无阻塞时结论为「无阻塞」', () => {
		const text = reportLines(
			sample({ verdict: 'clean', counts: { P0: 0, P1: 0, P2: 0, P3: 0 }, blocking: [] }),
		).join('\n');
		expect(text).toContain('无阻塞');
	});
});

describe('ReportCard 渲染', () => {
	for (const width of [40, 80]) {
		it(`${width} 列不超宽`, () => {
			const tui = new TuiMainScreen(new MockTerminal(width, 24));
			tui.addChild(new ReportCard(theme(), sample()));
			const snapshot = renderToSnapshot(tui, width, 24);
			assertWithinWidth(snapshot, width);
			expect(stripAnsi(snapshot.join('\n'))).toContain('doc-review 报告');
		});
	}

	it('超长报告被折叠（高度有上限）', () => {
		const many = Array.from({ length: 200 }, (_, i) => `- [P1] L${i + 1} · 问题 ${i}`).join(
			'\n',
		);
		const parsed = parseReview(many);
		const card = new ReportCard(
			theme(),
			sample({ blocking: parsed.findings, counts: { P0: 0, P1: 200, P2: 0, P3: 0 } }),
		);
		const lines = card.render(80);
		expect(lines.length).toBeLessThanOrEqual(62);
		expect(stripAnsi(lines.join('\n'))).toContain('已省略');
	});
});

describe('countSourceRefs', () => {
	it('只数条目里出现的原文位置（不采信模型自述）', () => {
		const parsed = parseReview(
			[
				'- [P0] L10 · 与原文不符 · 原文见 [src] raw.md:L120',
				'- [P1] L20 · 覆盖缺失 · 已核对 raw.md:L300',
				'- [P0] L30 · 同一处 · [src] raw.md:L120',
			].join('\n'),
		);
		expect(countSourceRefs(parsed.findings, parsed.plus)).toBe(2);
	});

	it('没有原文位置时为 0（无源模式）', () => {
		const parsed = parseReview('- [P0] L10 · 与原文不符');
		expect(countSourceRefs(parsed.findings, parsed.plus)).toBe(0);
	});
});
