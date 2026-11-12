/**
 * 确认树「添加为策略」两栏页（ADR-0078，票 02）
 *
 * 验证：① 一页两栏（层级 + 覆盖范围）② Tab 切栏、enter 带宽度回调
 * ③ critical 禁用「仅同动词」并解释 ④ 结果页显示覆盖范围与命中预览
 */
import { describe, it, expect } from 'vitest';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';
import { visibleWidth } from '@earendil-works/pi-tui';
import {
	ConfirmTree,
	type AddStrategyResult,
	type ConfirmTreeDecision,
	type ConfirmTreeLeaf,
	type StrategyScope,
} from '../../../extensions/security/permission-gate/confirm-tree.js';
import { describeAddStrategyOutcome } from '../../../extensions/security/permission-gate/index.js';
import type { RuleWidth } from '../../../extensions/security/permission-gate/rule-shape.js';
import type { ManualStrategyEntry } from '../../../extensions/security/permission-gate/manual-strategies.js';

const theme = { fg: (_c: string, t: string) => t, bold: (s: string) => s };
const tui = { requestRender: () => {} };
const cwd = '/repo';

function setup(leaf: ConfirmTreeLeaf) {
	const calls: Array<{ scope: StrategyScope; width: RuleWidth }> = [];
	let result: ConfirmTreeDecision | null = null;
	const comp = new ConfirmTree(
		leaf.cmd,
		[leaf],
		tui,
		theme,
		(r) => {
			result = r;
		},
		'session',
		(_leaf, scope, _prev, width): AddStrategyResult => {
			calls.push({ scope, width });
			return { ok: true, scope, width };
		},
		undefined,
		undefined,
		cwd,
	);
	return { comp, calls, getResult: () => result };
}

const render = (c: ConfirmTree) => c.render(90).map(stripAnsi).join('\n');

describe('添加策略两栏页', () => {
	it('critical 叶子：两栏都在、verb 档显示但禁用并解释', () => {
		const { comp } = setup({
			cmd: 'rm -rf ./tmp/build',
			tier: 'critical',
			reasons: ['pattern'],
		});
		comp.handleInput('down'); // 光标先落到叶子上（根上没有"添加为策略"）
		comp.handleInput('a');
		const out = render(comp);
		expect(out).toContain('覆盖范围');
		expect(out).toContain('仅这一条命令');
		expect(out).toContain('同动词 + 同目录族');
		// 严重级不提供「仅同动词」，但必须显示并说明原因
		expect(out).toContain('仅同动词');
		expect(out).toContain('严重级命令不允许');
		expect(out).toContain('会命中:');
		expect(out).toContain('不受影响:');
		for (const line of comp.render(90)) expect(visibleWidth(line)).toBeLessThanOrEqual(90);
	});

	it('默认宽度按 tier：critical → exact，warning → verb-target', () => {
		const crit = setup({ cmd: 'rm -rf ./tmp/build', tier: 'critical', reasons: [] });
		crit.comp.handleInput('down');
		crit.comp.handleInput('a');
		crit.comp.handleInput('enter');
		expect(crit.calls[0].width).toBe('exact');

		const warn = setup({ cmd: 'git push origin main', tier: 'warning', reasons: [] });
		warn.comp.handleInput('down');
		warn.comp.handleInput('a');
		warn.comp.handleInput('enter');
		expect(warn.calls[0].width).toBe('verb-target');
	});

	it('Tab 切到范围栏后 ↑↓ 改档，enter 带所选宽度回调', () => {
		const { comp, calls } = setup({
			cmd: 'rm -rf ./tmp/build',
			tier: 'critical',
			reasons: ['pattern'],
		});
		comp.handleInput('down'); // 光标先落到叶子上（根上没有"添加为策略"）
		comp.handleInput('a');
		comp.handleInput('tab'); // 焦点 → 覆盖范围
		comp.handleInput('down'); // exact → prefix
		comp.handleInput('enter');
		expect(calls[0].width).toBe('prefix');
	});

	it('warning 叶子可切到「仅同动词」', () => {
		const { comp, calls } = setup({
			cmd: 'git push origin main',
			tier: 'warning',
			reasons: [],
		});
		comp.handleInput('down'); // 光标先落到叶子上（根上没有"添加为策略"）
		comp.handleInput('a');
		comp.handleInput('tab');
		// 光标默认落在 verb-target（该 tier 的默认档），再 ↓ 一档即「仅同动词」
		comp.handleInput('down');
		comp.handleInput('enter');
		expect(calls[0].width).toBe('verb');
	});

	// 新增 TUI 渲染必须在 2+ 种宽度下断言不超宽（AGENTS「TUI 测试强制要求」表首行）：
	// 本页每行都过 truncateToWidth，但 40/120 列下的对齐仍需钉住。
	for (const w of [40, 80, 120]) {
		it(`${w} 列：结果页显示覆盖范围与「会命中 / 不受影响」`, () => {
			const { comp } = setup({ cmd: 'rm -rf ./tmp/build', tier: 'critical', reasons: [] });
			comp.handleInput('down'); // 光标先落到叶子上（根上没有"添加为策略"）
			comp.handleInput('a');
			comp.handleInput('tab');
			comp.handleInput('down'); // prefix
			comp.handleInput('enter');
			const lines = comp.render(w);
			assertWithinWidth(lines, w);
			const out = lines.map(stripAnsi).join('\n');
			expect(out).toContain('覆盖范围：');
			expect(out).toContain('会命中:');
			expect(out).toContain('不受影响:');
			expect(out).toContain('[OK] 已加入');
		});
	}
	it('矮终端下结果页不超视口，且「任意键返回」不被裁掉', () => {
		// 面板实得 rows − 4（editor dock）：rows=12 → 8 行。结果页固定 10 行时代会
		// 把底部提示挤出视口（AGENTS 铁律「总高 ≤ 视口」）。
		const rows = 12;
		const comp = new ConfirmTree(
			'rm -rf ./tmp/build',
			[{ cmd: 'rm -rf ./tmp/build', tier: 'critical', reasons: [] }],
			{ requestRender: () => {}, terminal: { rows, columns: 90 } },
			theme,
			() => {},
			'session',
			(_leaf, scope, _prev, width): AddStrategyResult => ({ ok: true, scope, width }),
			undefined,
			undefined,
			cwd,
		);
		comp.handleInput('down');
		comp.handleInput('a');
		comp.handleInput('tab');
		comp.handleInput('enter');

		const lines = comp.render(90);
		expect(lines.length).toBeLessThanOrEqual(rows - 4);
		expect(stripAnsi(lines.join('\n'))).toContain('任意键返回');
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(90);
	});

	it('同层级只换范围：结果页报「已更新范围」而不是「已加入」', () => {
		// 走真实的决策函数（index.ts 的 onAddStrategy 就用它），不再手搓 replacedWidth：
		// 换宽度时新 key 尚不存在（existing=null），旧键只在 stale 里——这正是旧判断落空的地方。
		const stale: ManualStrategyEntry[] = [
			{
				key: 'cmd:old-width',
				command: 'rm -rf ./tmp/build',
				scope: 'session',
				createdAt: '2026-11-01T00:00:00.000Z',
				width: 'exact',
			},
		];
		const comp = new ConfirmTree(
			'rm -rf ./tmp/build',
			[{ cmd: 'rm -rf ./tmp/build', tier: 'warning', reasons: [] }],
			tui,
			theme,
			() => {},
			'session',
			(_leaf, scope, _prev, width): AddStrategyResult =>
				describeAddStrategyOutcome({ ok: true, scope, width }, scope, width, null, stale),
			undefined,
			undefined,
			cwd,
		);
		comp.handleInput('down'); // 光标先落到叶子上
		comp.handleInput('a');
		comp.handleInput('tab');
		comp.handleInput('down'); // exact → prefix
		comp.handleInput('enter');
		const out = render(comp);
		expect(out).toContain('已更新');
		expect(out).toContain('（仅这一条命令 → 仅同动词）');
		expect(out).not.toContain('[OK] 已加入');
	});
});

describe('describeAddStrategyOutcome（结果页口径判据）', () => {
	const staleOf = (scope: StrategyScope, width: RuleWidth): ManualStrategyEntry => ({
		key: `cmd:${scope}-${width}`,
		command: 'rm -rf ./tmp/build',
		scope,
		createdAt: '2026-11-01T00:00:00.000Z',
		width,
	});

	it('同层换宽度（新 key 不存在）：报 replacedWidth', () => {
		const r = describeAddStrategyOutcome(
			{ ok: true, scope: 'project' },
			'project',
			'verb-target',
			null,
			[staleOf('project', 'exact')],
		);
		expect(r.movedFrom).toBeUndefined();
		expect(r.replacedWidth).toEqual({ from: 'exact', to: 'verb-target' });
	});

	it('跨层搬运：报 movedFrom（优先级高于同层换宽度）', () => {
		const r = describeAddStrategyOutcome(
			{ ok: true, scope: 'user' },
			'user',
			'verb-target',
			'project',
			[staleOf('project', 'exact'), staleOf('user', 'exact')],
		);
		expect(r.movedFrom).toBe('project');
		expect(r.replacedWidth).toBeUndefined();
	});

	it('同一层同名（无旧宽度）不编造结果', () => {
		const r = describeAddStrategyOutcome(
			{ ok: true, scope: 'user' },
			'user',
			'exact',
			'user',
			[],
		);
		expect(r.movedFrom).toBeUndefined();
		expect(r.replacedWidth).toBeUndefined();
	});
});

describe('两栏页高度预算（总高 ≤ 视口，提示行不被裁掉）', () => {
	for (const rows of [24, 18, 12, 10]) {
		it(`warning 叶子在 ${rows} 行视口内不溢出且确认键提示可见`, () => {
			const comp = new ConfirmTree(
				'rm -rf ./tmp/build',
				[{ cmd: 'rm -rf ./tmp/build', tier: 'warning', reasons: ['destructive'] }],
				{ requestRender: () => {}, terminal: { rows, columns: 80 } },
				theme,
				() => {},
				'session',
				(_leaf, scope, _prev, width): AddStrategyResult => ({ ok: true, scope, width }),
				undefined,
				undefined,
				cwd,
			);
			comp.handleInput('down');
			comp.handleInput('a');
			const lines = comp.render(80);
			assertWithinWidth(lines, 80);
			// 面板在 editor dock 里实得 rows − 4（transcript 1 + footer 3）：按整屏 rows 断言
			// 会把「底部提示行被裁」当成功。
			expect(lines.length).toBeLessThanOrEqual(rows - 4);
			const text = stripAnsi(lines.join('\n'));
			expect(text).toContain('enter 确认');
			// 两栏都必须可操作：层级与覆盖范围各有一行当前值
			expect(text).toContain('层级：');
			expect(text).toContain('范围：');
		});
	}
});
