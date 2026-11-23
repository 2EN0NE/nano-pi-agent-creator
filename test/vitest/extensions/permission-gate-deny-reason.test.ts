/**
 * ticket 04「拒绝原因三档」— 不依赖界面的一条链：确认框按键 → 决策 → 审计字段 → 分析计数。
 *
 * 核心不变量：**只有人明确标为「危险」的才进危险标签集**。
 * 历史行缺字段 → `unknown`，既不算危险也不算非安全（不能凭空造标签）。
 */
import { describe, it, expect } from 'vitest';
import {
	ConfirmTree,
	type ConfirmTreeDecision,
} from '../../../extensions/security/permission-gate/confirm-tree';
import {
	denyReasonOf,
	type AuditEntry,
} from '../../../extensions/security/permission-gate/audit-log';
import { computeAnalytics } from '../../../extensions/security/permission-gate/analytics';

const leaves = [{ cmd: 'rm -rf dist/', tier: 'critical' as const, reasons: ['destructive'] }];

function setup() {
	let result: ConfirmTreeDecision | null = null;
	const comp = new ConfirmTree(
		'rm -rf dist/',
		leaves,
		{ requestRender: () => {}, terminal: { rows: 24 } } as never,
		{ fg: (_c: string, t: string) => t, bold: (s: string) => s } as never,
		(r) => {
			result = r;
		},
	);
	return { comp, getResult: () => result };
}

/** esc 先进「已记住这次拒绝」页，再按 reasonKey 结束 */
function denyWith(reasonKey: string): ConfirmTreeDecision | null {
	const { comp, getResult } = setup();
	comp.handleInput('escape');
	comp.handleInput(reasonKey);
	return getResult();
}

describe('确认框：拒绝原因三档', () => {
	it('默认不记原因（任意键关闭即可，不多一步；也不把意图噪声写成「危险」）', () => {
		expect(denyWith('x')).toBe('deny');
	});

	it('d = 危险、u = 此刻不想跑、m = 跑错了', () => {
		expect(denyWith('d')).toBe('deny-danger');
		expect(denyWith('u')).toBe('deny-unwanted');
		expect(denyWith('m')).toBe('deny-mistake');
	});

	it('提示行把三档都写出来（面板自解释）', () => {
		const { comp } = setup();
		comp.handleInput('escape');
		const out = comp
			.render(120)
			.join('\n')
			.replace(/\x1b\[[0-9;]*m/g, '');
		expect(out).toContain('d 危险');
		expect(out).toContain('u 不想跑');
		expect(out).toContain('m 跑错了');
		// 提示行不带括注：40 列要放得下三档 + 关闭（默认=不记原因，正文有说明）
		expect(out).toContain('任意键关闭');
	});
});

describe('审计读取：缺字段不默认归入危险', () => {
	it('缺 denyReason 的历史行 → unknown', () => {
		expect(denyReasonOf({} as Pick<AuditEntry, 'denyReason'>)).toBe('unknown');
	});

	it('手改/未知取值一律 unknown（不得被静默归入某一档）', () => {
		expect(denyReasonOf({ denyReason: 'oops' as never })).toBe('unknown');
	});

	it('显式值原样返回', () => {
		expect(denyReasonOf({ denyReason: 'danger' })).toBe('danger');
		expect(denyReasonOf({ denyReason: 'unwanted' })).toBe('unwanted');
		expect(denyReasonOf({ denyReason: 'mistake' })).toBe('mistake');
	});
});

describe('分析计数：危险与非安全分开', () => {
	const base = {
		id: 'x',
		ts: new Date().toISOString(),
		tool: 'bash',
		command: 'rm -rf dist/',
		tier: 'critical' as const,
		decision: 'deny' as const,
		denyCause: 'user' as const,
		reasons: ['destructive'],
	};

	it('三档分别计数，且历史行进 unknown 而不是 danger', () => {
		const m = computeAnalytics([
			{ ...base, denyReason: 'danger' },
			{ ...base, denyReason: 'unwanted' },
			{ ...base, denyReason: 'mistake' },
			{ ...base },
		] as AuditEntry[]);
		expect(m.denyReasons).toEqual({ danger: 1, other: 2, unknown: 1 });
	});

	it('系统/模型拒绝不计入人拒绝原因', () => {
		const m = computeAnalytics([
			{ ...base, denyCause: 'model' },
			{ ...base, denyCause: 'unattended' },
		] as AuditEntry[]);
		expect(m.denyReasons).toEqual({ danger: 0, other: 0, unknown: 0 });
	});
});
