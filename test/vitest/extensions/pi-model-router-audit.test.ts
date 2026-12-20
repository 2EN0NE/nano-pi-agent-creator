/**
 * 决策审计汇总与导出（ADR-0177 D6 / D3）：纯函数口径。
 */
import { describe, expect, it } from 'vitest';
import {
	decisionsCsv,
	formatAuditText,
	summarizeDecisions,
} from '../../../extensions/auto/pi-model-router/upstream/decision-audit.js';
import type { RouteDecisionRecord } from '../../../extensions/auto/pi-model-router/upstream/router-decisions.js';

const base = {
	candidatePool: [],
	skipped: [],
	classifierCostUsd: null,
	promptTokens: null,
} as const;

const records: RouteDecisionRecord[] = [
	{
		...base,
		ts: '2026-12-19T10:00:00.000Z',
		kind: 'dispatch',
		decisionId: 'd-1',
		tier: 'general',
		tierSource: 'regex',
		model: 'fixture/a',
		skipped: [{ model: 'fixture/b', reason: 'weighted_score', evidence: '3.0 < 4.0' }],
	},
	{
		...base,
		ts: '2026-12-19T10:00:05.000Z',
		kind: 'outcome',
		decisionId: 'd-1',
		model: 'fixture/a',
		outcome: 'success',
		durationMs: 1200,
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 },
	},
	{
		...base,
		ts: '2026-12-19T11:00:00.000Z',
		kind: 'outcome',
		decisionId: 'd-missing',
		model: 'fixture/b',
		outcome: 'failure',
		durationMs: 300,
	},
	{
		...base,
		ts: '2026-12-19T09:00:00.000Z',
		kind: 'not-opted-in',
		tierSource: 'opt-in:none',
	},
];

describe('summarizeDecisions', () => {
	const summary = summarizeDecisions(records, {
		days: 7,
		now: new Date('2026-12-20T10:00:00.000Z'),
	});

	it('按 kind 计数并汇总派发分布', () => {
		expect(summary.counts.byKind).toEqual({
			dispatch: 1,
			outcome: 2,
			'not-opted-in': 1,
		});
		expect(summary.dispatches.total).toBe(1);
		expect(summary.dispatches.byModel).toEqual({ 'fixture/a': 1 });
		expect(summary.dispatches.byTier).toEqual({ general: 1 });
	});

	it('结果分布、usage unknown 与未匹配派发分开计', () => {
		expect(summary.outcomes.total).toBe(2);
		// 孤立 outcome（d-missing）不计入 byStatus/byModel（ADR-0177 D3），只计 unmatched。
		expect(summary.outcomes.byStatus).toEqual({ success: 1 });
		expect(summary.outcomes.byModel).toEqual({ 'fixture/a': { success: 1 } });
		expect(summary.outcomes.usageUnknown).toBe(1);
		expect(summary.outcomes.unmatched).toBe(1);
	});

	it('剔除原因 top 与分类器成本 unknown 计数', () => {
		expect(summary.skipped.top).toEqual([{ reason: 'weighted_score', count: 1 }]);
		expect(summary.classifierCostUsd).toEqual({ known: 0, unknown: 1 });
	});

	it('成本记在同批 judgment 记录上的 dispatch 不算 unknown', () => {
		const paired = [
			{
				...base,
				ts: '2026-12-19T10:00:00.000Z',
				kind: 'dispatch' as const,
				decisionId: 'd-pool',
				tier: 'general',
				tierSource: 'regex',
				model: 'fixture/a',
				classifierCostUsd: null,
			},
			{
				...base,
				ts: '2026-12-19T10:00:01.000Z',
				kind: 'pool-judgment' as const,
				decisionId: 'd-pool',
				classifierCostUsd: 0.004,
			},
		];
		const result = summarizeDecisions(paired, {
			days: 7,
			now: new Date('2026-12-20T10:00:00.000Z'),
		});
		expect(result.classifierCostUsd).toEqual({ known: 0.004, unknown: 0 });
		// 对不上任何 judgment 成本的 dispatch 仍算 unknown
		const orphan = summarizeDecisions([{ ...paired[0]!, decisionId: 'd-orphan' }], {
			days: 7,
			now: new Date('2026-12-20T10:00:00.000Z'),
		});
		expect(orphan.classifierCostUsd).toEqual({ known: 0, unknown: 1 });
	});

	it('not-called 的池判定与其 dispatch 都不计 unknown（根本没调分类器）', () => {
		const notCalled: RouteDecisionRecord[] = [
			{
				...base,
				ts: '2026-12-19T10:00:00.000Z',
				kind: 'dispatch',
				decisionId: 'd-nc',
				tier: 'general',
				tierSource: 'regex',
				model: 'fixture/a',
			},
			{
				...base,
				ts: '2026-12-19T10:00:00.000Z',
				kind: 'pool-judgment',
				decisionId: 'd-nc',
				poolJudgment: {
					version: 'v2',
					outcome: 'not-called',
					reason: 'model-unavailable',
					durationMs: 0,
				},
			},
		];
		const result = summarizeDecisions(notCalled, {
			days: 7,
			now: new Date('2026-12-20T10:00:00.000Z'),
		});
		expect(result.classifierCostUsd).toEqual({ known: 0, unknown: 0 });
		expect(result.dispatches.total).toBe(1);
	});

	it('窗口字段按天回推', () => {
		expect(summary.window).toMatchObject({ days: 7, from: '2026-12-13', to: '2026-12-20' });
	});

	it('文本汇总包含窗口/派发/结果/未知口径', () => {
		const text = formatAuditText(summary).join('\n');
		expect(text).toContain('近 7 天');
		expect(text).toContain('派发 1 次');
		expect(text).toContain('usage unknown 1');
		expect(text).toContain('未匹配派发 1');
		expect(text).toContain('无结果派发 0');
	});

	it('关联统计与记录顺序无关（outcome 排在 dispatch 前面也不算未匹配），并计入无结果派发', () => {
		const dispatch = {
			...base,
			ts: '2026-12-19T10:00:00.000Z',
			kind: 'dispatch' as const,
			decisionId: 'd-1',
			tier: 'general',
			tierSource: 'regex',
			model: 'fixture/a',
		};
		const outcome = {
			...base,
			ts: '2026-12-19T10:00:05.000Z',
			kind: 'outcome' as const,
			decisionId: 'd-1',
			model: 'fixture/a',
			outcome: 'success' as const,
			durationMs: 10,
		};
		const orphanDispatch = { ...dispatch, ts: '2026-12-19T09:00:00.000Z', decisionId: 'd-2' };
		// 读侧按 ts 倒序返回：outcome 在 dispatch 之前
		const result = summarizeDecisions([outcome, dispatch, orphanDispatch], {
			days: 7,
			now: new Date('2026-12-20T10:00:00.000Z'),
		});
		expect(result.outcomes.unmatched).toBe(0);
		expect(result.outcomes.noOutcome).toBe(1);
	});
});

describe('decisionsCsv', () => {
	it('扁平一行一条按 ts 升序，空值留空、不写 0 冒充', () => {
		const csv = decisionsCsv(records);
		const lines = csv.trim().split('\n');
		expect(lines[0]).toContain('ts,kind,decisionId,tier,tierSource,model,outcome');
		expect(lines).toHaveLength(records.length + 1);
		// 升序：09:00 的 not-opted-in 在最前
		expect(lines[1]).toContain('not-opted-in');
		const outcomeLine = lines.find((line) => line.includes('d-1') && line.includes('outcome'));
		expect(outcomeLine).toContain(',success,1200,0.01,10,5,');
		// 缺 usage 的 outcome：costUsd/tokens 列留空
		const unknownLine = lines.find((line) => line.includes('d-missing'));
		expect(unknownLine).toContain(',failure,300,,,,');
	});
});

describe('换模型未归因（ticket 04）', () => {
	const base = {
		ts: '2026-12-19T09:00:00.000Z',
		kind: 'dispatch' as const,
		candidatePool: [],
		skipped: [],
		classifierCostUsd: null,
		promptTokens: null,
	};
	const dispatch = {
		...base,
		kind: 'dispatch' as const,
		decisionId: 'd-9',
		tier: 'general',
		tierSource: 'regex',
		model: 'fixture/a',
	};
	const matched = {
		...base,
		ts: '2026-12-19T09:01:00.000Z',
		kind: 'outcome' as const,
		decisionId: 'd-9',
		model: 'fixture/a',
		outcome: 'success' as const,
		durationMs: 100,
	};
	const mismatched = {
		...base,
		ts: '2026-12-19T09:02:00.000Z',
		kind: 'outcome' as const,
		decisionId: 'd-9',
		model: 'fixture/b',
		outcome: 'failure' as const,
		attribution: 'model-mismatch' as const,
		durationMs: 200,
	};

	it('mismatched 计入独立计数，不污染 byStatus / byModel', () => {
		const summary = summarizeDecisions([dispatch, matched, mismatched], {
			days: 7,
			now: new Date('2026-12-20T10:00:00.000Z'),
		});
		expect(summary.outcomes.total).toBe(2);
		expect(summary.outcomes.byStatus).toEqual({ success: 1 });
		expect(summary.outcomes.byModel).toEqual({ 'fixture/a': { success: 1 } });
		expect(summary.outcomes.mismatched).toBe(1);
		// 有 outcome 记录（即使是 mismatched）就不算 noOutcome
		expect(summary.outcomes.noOutcome).toBe(0);
		expect(formatAuditText(summary).join('\n')).toContain('改模型未归因 1');
	});

	it('只有 mismatched 时成功/尝试为 0，但 noOutcome 也不虚增', () => {
		const summary = summarizeDecisions([dispatch, mismatched], {
			days: 7,
			now: new Date('2026-12-20T10:00:00.000Z'),
		});
		expect(summary.outcomes.byStatus).toEqual({});
		expect(summary.outcomes.byModel).toEqual({});
		expect(summary.outcomes.mismatched).toBe(1);
		expect(summary.outcomes.noOutcome).toBe(0);
	});
});
