/**
 * review — 阻塞判定的口径与计数（ADR-0146 D2/D3）
 *
 * ## 为什么要有这层
 *
 * 循环「继续还是收尾」只由一个纯函数决定。它过去返回布尔、把 `[P2]` 也当阻塞，并且
 * 「findings 段里存在任意标签行」会**压掉 verdict 回落**——一份只有 `[P3]` 行的报告即使
 * verdict 写 `needs attention` 也会被判无阻塞。这三条都会让循环停在错的地方，且不报错。
 *
 * 现在它还必须交出计数与判定依据（`tag` / `verdict` / `none`），供报告与日志复用；
 * 数字一旦与判定分叉，报告就会说一套、循环做一套。
 *
 * ## 断言口径
 *
 *   - P0/P1 标签行 → 阻塞（basis `tag`），并给出计数与原文行；
 *   - 只有 P2/P3 标签行 → **回落 verdict 词**（basis `verdict`），不得因「有标签行」直接判定；
 *   - 代码围栏内的行、rubric 的优先级定义行不算发现；
 *   - 不提供循环修复的方案 → 永不阻塞（basis `none`）。
 *
 * @see docs/adr/0138-review-loop-report-and-closing.md
 */

import { describe, it, expect } from 'vitest';
import { analyzeBlocking } from '../../../extensions/verification/review/blocking.js';
import { loadProfiles, ReviewProfile } from '../../../extensions/verification/review/profiles.js';

const PROFILES = loadProfiles();
const CODE = PROFILES.find((p) => p.id === 'code-review') as ReviewProfile;
const ANALYSIS = PROFILES.find((p) => p.id === 'test-analysis') as ReviewProfile;

/** 组装一份结构真实的报告：findings 段 + verdict 段 */
function report(findings: string[], verdict: string): string {
	return [
		'## Review scope',
		'- 本次 diff',
		'',
		'## Findings',
		...findings,
		'',
		'## Verdict',
		verdict,
		'',
		'## Fix queue',
		'- 无',
	].join('\n');
}

describe('analyzeBlocking — 阻塞级别', () => {
	it('P0 标签行 → 阻塞，basis=tag，计数与原文行可读', () => {
		const text = report(
			['- [P0] src/a.ts:12 · 崩溃 · 修复空指针', '- [P2] src/b.ts:3 · 命名'],
			'correct',
		);
		const result = analyzeBlocking(text, CODE);

		expect(result.blocking).toBe(true);
		expect(result.basis).toBe('tag');
		expect(result.counts).toEqual({ P0: 1, P1: 0, P2: 1, P3: 0 });
		expect(result.blockingLines).toEqual(['- [P0] src/a.ts:12 · 崩溃 · 修复空指针']);
	});

	it('P1 标签行 → 阻塞', () => {
		const result = analyzeBlocking(report(['- [P1] src/a.ts:1 · 逻辑错误'], 'correct'), CODE);

		expect(result.blocking).toBe(true);
		expect(result.basis).toBe('tag');
		expect(result.counts.P1).toBe(1);
	});

	it('只有 P2 标签行时回落 verdict：needs attention 仍阻塞', () => {
		const result = analyzeBlocking(
			report(['- [P2] src/a.ts:9 · 可读性'], 'needs attention'),
			CODE,
		);

		expect(result.basis).toBe('verdict');
		expect(result.counts.P2).toBe(1);
		expect(result.blocking).toBe(true);
	});

	it('只有 P3 标签行且 verdict=correct → 收尾', () => {
		const result = analyzeBlocking(report(['- [P3] src/a.ts:9 · 注释'], 'correct'), CODE);

		expect(result.basis).toBe('verdict');
		expect(result.blocking).toBe(false);
	});

	it('无任何标签行 → 按 verdict 判定', () => {
		expect(analyzeBlocking(report(['- 结构清晰'], 'correct'), CODE).blocking).toBe(false);
		expect(analyzeBlocking(report(['- 有一处问题'], 'needs attention'), CODE).blocking).toBe(
			true,
		);
	});
});

describe('analyzeBlocking — 误报防护', () => {
	it('代码围栏内的标签行不计入', () => {
		const text = report(['- 无问题', '```', '- [P0] 这是示例不是发现', '```'], 'correct');
		const result = analyzeBlocking(text, CODE);

		expect(result.counts.P0).toBe(0);
		expect(result.blocking).toBe(false);
	});

	it('rubric 的优先级定义行不计入', () => {
		const text = report(['- [P0] - drop everything immediately'], 'correct');
		const result = analyzeBlocking(text, CODE);

		expect(result.counts.P0).toBe(0);
		expect(result.blocking).toBe(false);
	});

	it('多个优先级同行（rubric 回显）不计入', () => {
		const result = analyzeBlocking(report(['- [P0] / [P1] 选一个'], 'correct'), CODE);

		expect(result.counts.P0).toBe(0);
		expect(result.counts.P1).toBe(0);
	});
});

describe('analyzeBlocking — 可配置的阻塞等级（ADR-0146 D10）', () => {
	it('只配 P0 时，P1 不再阻塞（放宽）', () => {
		const result = analyzeBlocking(report(['- [P1] src/a.ts:1 · 逻辑错误'], 'correct'), CODE, {
			blockingLevels: ['P0'],
		});
		expect(result.blocking).toBe(false);
		expect(result.basis).toBe('verdict');
		expect(result.counts.P1).toBe(1);
	});

	it('加上 P2 时，P2 标签行直接阻塞（收紧）', () => {
		const result = analyzeBlocking(report(['- [P2] src/a.ts:9 · 可读性'], 'correct'), CODE, {
			blockingLevels: ['P0', 'P1', 'P2'],
		});
		expect(result.blocking).toBe(true);
		expect(result.basis).toBe('tag');
		expect(result.blockingLines).toEqual(['- [P2] src/a.ts:9 · 可读性']);
	});

	it('不传等级时与默认一致（P0/P1）', () => {
		const text = report(['- [P2] src/a.ts:9 · 可读性'], 'correct');
		expect(analyzeBlocking(text, CODE).blocking).toBe(false);
		expect(analyzeBlocking(text, CODE, { blockingLevels: ['P0', 'P1'] }).blocking).toBe(false);
	});

	/**
	 * 回归（审查发现 P2）：等级**不接管** verdict 回落（D10 修订注记）。
	 *
	 * 一个自然的误读是「`["P0"]` = 只有 P0 能拦住循环」，于是想把「存在标签行就压掉
	 * verdict」写进来。那会让默认 `["P0","P1"]` 下「只有 `[P2]` + needs attention」被
	 * 读成无阻塞——正是 D3 规则 2 明令禁止的静默倒退。故这里钉住真实语义：
	 * 等级只管标签行，生效等级内没有标签行时结论词说了算。
	 */
	it('只配 P0 时，[P1] 行 + 阻塞结论词仍然阻塞（verdict 回落不受等级影响）', () => {
		const result = analyzeBlocking(
			report(['- [P1] src/a.ts:1 · 逻辑错误'], 'needs attention'),
			CODE,
			{ blockingLevels: ['P0'] },
		);
		expect(result.blocking).toBe(true);
		expect(result.basis).toBe('verdict');
		expect(result.blockingLines).toEqual([]);
		expect(result.counts.P1).toBe(1);
	});
});

describe('analyzeBlocking — 方案差异', () => {
	it('test-analysis 的 blocking 词表（gaps found）生效', () => {
		const text = [
			'## 分析范围',
			'- 覆盖率',
			'',
			'## 发现列表',
			'- 缺少边界测试',
			'',
			'## 结论',
			'gaps found',
		].join('\n');
		const result = analyzeBlocking(text, ANALYSIS);

		expect(result.blocking).toBe(true);
		expect(result.basis).toBe('verdict');
	});

	it('不提供循环修复的方案永不阻塞，basis=none', () => {
		const noLoop: ReviewProfile = { ...CODE, id: 'x', supportsLoopFixing: false };
		const result = analyzeBlocking(
			report(['- [P0] src/a.ts:1 · 崩溃'], 'needs attention'),
			noLoop,
		);

		expect(result.blocking).toBe(false);
		expect(result.basis).toBe('none');
	});
});
