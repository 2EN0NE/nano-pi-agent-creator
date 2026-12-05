/**
 * confirm-tree 倒计时（ADR-0098，TDD）
 *
 * 语义（用户已确认）：
 *   - 只在 countdown 模式且模型**已背书**时出现（未背书不显示倒计时）
 *   - 到期 = 等价 enter（放行整条命令）
 *   - 任何人按键立即取消倒计时（不再替他决定），但按键本身照常生效
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { stripAnsi } from '../../../src/tui-testing/index.js';
import {
	ConfirmTree,
	type ConfirmTreeDecision,
	type ConfirmTreeLeaf,
	type ConfirmTreeTheme,
	type CountdownOptions,
} from '../../../extensions/security/permission-gate/confirm-tree.js';

const theme: ConfirmTreeTheme = {
	fg: (_c: string, text: string) => text,
	bold: (text: string) => text,
};

const leaves: ConfirmTreeLeaf[] = [{ cmd: 'rm -rf build', tier: 'critical', reasons: ['pattern'] }];

function setup(
	opts: {
		rows?: number;
		countdown?: CountdownOptions;
	} = {},
) {
	const decisions: ConfirmTreeDecision[] = [];
	const tree = new ConfirmTree(
		'rm -rf build',
		leaves,
		{ requestRender: () => {}, terminal: { rows: opts.rows ?? 24, columns: 80 } },
		theme,
		(r) => {
			if (r !== null) decisions.push(r);
		},
		'session',
		undefined,
		'模型背书 0.95 ≥ 0.80',
		opts.countdown,
	);
	return { tree, decisions };
}

describe('倒计时渲染', () => {
	it('显示剩余秒数（“3s 后自动放行”）', () => {
		const { tree } = setup({ countdown: { seconds: 3 } });
		const out = stripAnsi(tree.render(80).join('\n'));
		expect(out).toMatch(/3s 后自动放行/);
		expect(out).toMatch(/任意键取消/);
	});

	it('没有倒计时时不出现该文案（不引入回归）', () => {
		const { tree } = setup();
		const out = stripAnsi(tree.render(80).join('\n'));
		expect(out).not.toMatch(/后自动放行/);
	});

	it('倒计时不增加行数（仍受视口预算约束）', () => {
		const { tree } = setup({ rows: 12, countdown: { seconds: 3 } });
		const lines = tree.render(80);
		expect(lines.length).toBeLessThanOrEqual(12);
		expect(stripAnsi(lines[lines.length - 1])).toContain('放行');
	});
});

describe('倒计时到期与取消', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('到期等价 enter：放行整条命令，且只结算一次', () => {
		const { tree, decisions } = setup({ countdown: { seconds: 3 } });
		vi.advanceTimersByTime(1000);
		expect(stripAnsi(tree.render(80).join('\n'))).toMatch(/2s 后自动放行/);
		vi.advanceTimersByTime(2000);
		expect(decisions).toEqual(['allow-countdown']);
		// 继续走时不应重复结算
		vi.advanceTimersByTime(5000);
		expect(decisions).toEqual(['allow-countdown']);
	});

	it.each(['approve', 'deny'] as const)(
		'总控代际变更后 %s 旧倒计时不执行，仍可人工应答',
		(side) => {
			let token = 'at-request';
			const { tree, decisions } = setup({
				countdown: { seconds: 2, side, allowed: () => token === 'at-request' },
			});
			vi.advanceTimersByTime(1000);
			token = 'resumed';
			vi.advanceTimersByTime(5000);
			expect(decisions).toEqual([]);
			expect(stripAnsi(tree.render(80).join('\n'))).toContain('模型结果已失效');
			tree.handleInput('\r');
			expect(decisions).toEqual(['allow']);
		},
	);

	it('任意键立即取消倒计时，且该键仍生效（d 展开详情）', () => {
		const { tree, decisions } = setup({ countdown: { seconds: 3 } });
		tree.handleInput('d');
		expect(stripAnsi(tree.render(80).join('\n'))).not.toMatch(/后自动放行/);
		vi.advanceTimersByTime(10000);
		expect(decisions).toEqual([]);
	});

	it('取消后回车仍是放行（按键语义不变）', () => {
		const { tree, decisions } = setup({ countdown: { seconds: 3 } });
		tree.handleInput('d');
		tree.handleInput('\r');
		// 人按的放行仍是 'allow'，只有倒计时到期才是 'allow-countdown'
		expect(decisions).toEqual(['allow']);
	});

	it('展开也会取消倒计时（「任何按键都取消」的推论：展开态不会与倒计时并存）', () => {
		const { tree, decisions } = setup({ countdown: { seconds: 5 } });
		tree.handleInput('ctrl+shift+O');
		const out = stripAnsi(tree.render(80).join('\n'));
		expect(out).not.toMatch(/后自动放行/);
		vi.advanceTimersByTime(10000);
		expect(decisions).toEqual([]);
	});
});

describe('拒绝侧倒计时（ADR-0100 D2）', () => {
	it('文案是「自动拒绝」，不是「自动放行」', () => {
		const { tree } = setup({ countdown: { seconds: 3, label: '模型裁决拒绝', side: 'deny' } });
		const out = stripAnsi(tree.render(80).join('\n'));
		expect(out).toMatch(/3s 后自动拒绝/);
		expect(out).not.toMatch(/自动放行/);
	});

	it('到期 → deny-countdown（等价 esc，不是 enter）', () => {
		const { tree, decisions } = setup({ countdown: { seconds: 2, side: 'deny' } });
		tree.tickCountdown();
		tree.tickCountdown();
		expect(decisions).toEqual(['deny-countdown']);
	});

	it('放行侧到期仍是 allow-countdown（两侧互不影响）', () => {
		const { tree, decisions } = setup({ countdown: { seconds: 1, side: 'approve' } });
		tree.tickCountdown();
		expect(decisions).toEqual(['allow-countdown']);
	});
});
