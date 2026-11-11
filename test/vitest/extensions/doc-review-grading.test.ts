import { describe, it, expect } from 'vitest';
import {
	blockingFindings,
	countByPriority,
	hasBlockingFindings,
	mergeReviews,
	parseReview,
	verdictSaysBlocking,
} from '../../../extensions/verification/doc-review/grading.js';
import { BLOCKING_LEVELS } from '../../../extensions/verification/doc-review/types.js';

describe('parseReview', () => {
	it('解析带位置的发现、加分项、维度评级与跨块备注', () => {
		const text = [
			'### 块 1（L1-88）',
			'- [P0] L142 · 收益与表格矛盾 · 修正数字或口径',
			'- [P2] L201 §2.3 · 与 L45 重复表述',
			'- [+] L88 · 有可核对的基线与测量方法',
			'维度 3（证据与举证）：弱 · 通篇无数据',
			'跨块备注：L88 与 L201 疑似重复',
		].join('\n');
		const parsed = parseReview(text);
		expect(parsed.findings).toHaveLength(2);
		expect(parsed.findings[0]).toMatchObject({ priority: 'P0', line: 142 });
		expect(parsed.findings[0].problem).toContain('收益与表格矛盾');
		expect(parsed.findings[1].anchor).toBe('§2.3');
		expect(parsed.plus).toHaveLength(1);
		expect(parsed.ratings[0]).toMatchObject({ dimension: '证据与举证', level: '弱' });
		expect(parsed.crossNotes[0]).toContain('疑似重复');
	});

	it('缺位置的条目不进 findings，进 unlocated（不计入阻塞）', () => {
		const parsed = parseReview('- [P0] 某处可能有问题 · 建议核对');
		expect(parsed.findings).toHaveLength(0);
		expect(parsed.unlocated).toHaveLength(1);
	});

	it('代码围栏内的伪条目不算发现', () => {
		const text = ['```', '- [P0] L10 · 这是示例', '```'].join('\n');
		expect(parseReview(text).findings).toHaveLength(0);
	});

	it('allowP0=false 时 P0 一律不计入阻塞（无参照源的 digest）', () => {
		const text = '- [P0] L10 · 与原文不符\n- [P1] L20 · 主要论点缺失';
		const parsed = parseReview(text, { allowP0: false });
		expect(parsed.findings.map((f) => f.priority)).toEqual(['P1']);
		expect(parsed.unlocated[0].priority).toBe('P0');
	});
});

describe('阻塞判定', () => {
	it('阻塞级别常量恰为 P0/P1（推翻 review 的 P0/P1/P2）', () => {
		expect([...BLOCKING_LEVELS]).toEqual(['P0', 'P1']);
	});

	it('P2/P3 不阻塞，P0/P1 阻塞', () => {
		const parsed = parseReview('- [P2] L1 · 结构问题\n- [P3] L2 · 措辞');
		expect(hasBlockingFindings(parsed.findings)).toBe(false);

		const blocking = parseReview('- [P1] L3 · 结论缺前提');
		expect(blockingFindings(blocking.findings)).toHaveLength(1);
	});

	it('按级别计数', () => {
		const parsed = parseReview('- [P0] L1 · a\n- [P1] L2 · b\n- [P1] L3 · c');
		expect(countByPriority(parsed.findings)).toEqual({ P0: 1, P1: 2, P2: 0, P3: 0 });
	});

	it('结论词只在一条条目都没解析到时作兜底', () => {
		expect(verdictSaysBlocking('结论：阻塞')).toBe(true);
		expect(verdictSaysBlocking('结论：无阻塞')).toBe(false);
	});
});

describe('mergeReviews', () => {
	it('去重同级别同位置同问题前缀，并跨集合合并', () => {
		const a = parseReview('- [P1] L20 · 结论缺前提');
		const b = parseReview('- [P1] L20 · 结论缺前提（重复）\n- [+ ] L9 · 亮点');
		const merged = mergeReviews([a, b]);
		expect(merged.findings).toHaveLength(1);
		expect(merged.plus).toHaveLength(0);
	});

	it('按级别与行号排序', () => {
		const merged = mergeReviews([
			parseReview('- [P2] L50 · c'),
			parseReview('- [P0] L80 · a\n- [P1] L10 · b'),
		]);
		expect(merged.findings.map((f) => f.priority)).toEqual(['P0', 'P1', 'P2']);
	});
});
