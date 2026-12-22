/**
 * permission-gate 提升确认卡片 — headless snapshot 测试（Ticket 07）
 *
 * AGENTS.md 对 TUI 是强制要求：多宽度不超宽、无 emoji/方角边框、按键后状态切换正确。
 */
import { describe, it, expect } from 'vitest';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';
import { makeThemeColors } from '@zenone/pi-tui-helpers';

const DOWN = '\x1b[B';
import {
	PromotionCard,
	type PromotionCardResult,
} from '../../../extensions/security/permission-gate/promotion-card';
import type { PromotionCandidate } from '../../../extensions/security/permission-gate/promotion';
import type {
	PromotionLevel,
	PromotionPlan,
} from '../../../extensions/security/permission-gate/promotion-adopt';

/** 与 answer.tui.test.ts 同款最小 theme（makeThemeColors 只需 fg/bold） */
function mockTheme(): {
	fg: (c: string, t: string) => string;
	bold: (t: string) => string;
} {
	return { fg: (_c: string, t: string) => t, bold: (t: string) => t };
}

const candidate: PromotionCandidate = {
	dimension: 'sameTool',
	key: 'tool:rm',
	tool: 'rm',
	command: 'rm -rf /tmp/probe/nested',
	dir: '/tmp/probe/nested',
	tier: 'warning',
	evidence: {
		sessionManual: 4,
		sessionAuto: 0,
		historyDirectories: 5,
		historySessions: 9,
		userDenials: 0,
	},
};

const threeLevels: Array<{ level: PromotionLevel; path: string }> = [
	{ level: 'leaf', path: '/tmp/probe/nested' },
	{ level: 'parent', path: '/tmp/probe' },
	{ level: 'root', path: '/tmp' },
];

function makeCard(
	levels = threeLevels,
	onDone: (r: PromotionCardResult) => void = () => {},
): PromotionCard {
	return new PromotionCard(candidate, levels, makeThemeColors(mockTheme() as never), onDone);
}

describe('PromotionCard 渲染', () => {
	it('在 80 / 120 宽度下不超宽、不崩溃', () => {
		for (const w of [80, 120]) {
			assertWithinWidth(makeCard().render(w), w);
		}
	});

	it('纯横线范式：无竖线、无方角、无 emoji', () => {
		const out = makeCard().render(80).map(stripAnsi).join('\n');
		for (const bad of ['│', '┌', '┐', '└', '┘', '✓', '✗', '📋', '✅']) {
			expect(out).not.toContain(bad);
		}
		expect(out).toContain('── 提升建议');
	});

	it('说明为什么没能自动放行，并展示目标', () => {
		const out = makeCard().render(80).map(stripAnsi).join('\n');
		expect(out).toContain('已被你人工放行 4 次');
		expect(out).toContain('从未自动放行');
		expect(out).toContain('/tmp/probe/nested');
	});

	it('台阶三级，默认停在第 ① 级（具体路径）', () => {
		const out = makeCard().render(80).map(stripAnsi).join('\n');
		expect(out).toContain('> （默认）具体路径：/tmp/probe/nested');
		expect(out).toContain('父目录：/tmp/probe');
		expect(out).toContain('目标根：/tmp');
	});

	it('条件默认勾选', () => {
		const card = makeCard();
		expect(card.hasProvenanceCondition).toBe(true);
		expect(card.render(80).map(stripAnsi).join('\n')).toContain('[x] 仅限本会话创建的路径');
	});

	it('认不出目标根时只展示两级（不猜）', () => {
		const out = makeCard(threeLevels.slice(0, 2)).render(80).map(stripAnsi).join('\n');
		expect(out).toContain('父目录');
		expect(out).not.toContain('目标根');
	});
});

describe('PromotionCard 键盘交互', () => {
	it('↓ 切换台阶、Space 取消勾选、e 展开证据', () => {
		const card = makeCard();
		card.handleInput('\x1b[B');
		expect(card.render(80).map(stripAnsi).join('\n')).toContain('> 父目录');
		expect(card.render(80).map(stripAnsi).join('\n')).not.toContain('> （默认）');

		card.handleInput(' ');
		const afterSpace = card.render(80).map(stripAnsi).join('\n');
		expect(card.hasProvenanceCondition).toBe(false);
		expect(afterSpace).toContain('[ ] 仅限本会话创建的路径');
		expect(afterSpace).toContain('放宽');

		expect(card.render(80).map(stripAnsi).join('\n')).not.toContain('历史：');
		card.handleInput('e');
		const afterEvidence = card.render(80).map(stripAnsi).join('\n');
		expect(afterEvidence).toContain('历史：5 目录 / 9 会话 / 0 次用户拒绝');
		expect(afterEvidence).toContain('tool:rm');
	});

	it('↑↓ 不越界', () => {
		const card = makeCard();
		card.handleInput('\x1b[A');
		card.handleInput('\x1b[A');
		expect(card.render(80).map(stripAnsi).join('\n')).toContain('> （默认）具体路径');
		for (let i = 0; i < 6; i++) card.handleInput('j');
		expect(card.render(80).map(stripAnsi).join('\n')).toContain('> 目标根');
	});

	it('Enter 进入预览确认（默认焦点返回修改），下移到确认采纳才写入', () => {
		let got: PromotionCardResult | null = null;
		const card = makeCard(threeLevels, (r) => {
			got = r;
		});
		card.handleInput('j');
		card.handleInput('\r');
		expect(got).toBeNull();
		const confirmText = card.render(80).map(stripAnsi).join('\n');
		expect(confirmText).toContain('预览确认');
		expect(confirmText).toContain('> 返回修改');
		card.handleInput('\r');
		expect(got).toBeNull();
		card.handleInput('\r');
		card.handleInput(DOWN);
		expect(card.render(80).map(stripAnsi).join('\n')).toContain('> 确认采纳');
		card.handleInput('\r');
		expect(got).toEqual({ action: 'adopt', level: 'parent', requireProvenance: true });
	});

	it('Enter 在取消勾选后经预览确认回传 requireProvenance=false', () => {
		let got: PromotionCardResult | null = null;
		const card = makeCard(threeLevels, (r) => {
			got = r;
		});
		card.handleInput(' ');
		card.handleInput('\n');
		card.handleInput(DOWN);
		card.handleInput('\n');
		expect(got).toEqual({ action: 'adopt', level: 'leaf', requireProvenance: false });
	});

	it('d 忽略、Esc 取消（不落盘）', () => {
		let got: PromotionCardResult | null = null;
		const a = makeCard(threeLevels, (r) => {
			got = r;
		});
		a.handleInput('d');
		expect(got).toEqual({ action: 'ignore' });

		const b = makeCard(threeLevels, (r) => {
			got = r;
		});
		b.handleInput('\x1b');
		expect(got).toEqual({ action: 'cancel' });
	});
});

describe('PromotionCard 提升预览', () => {
	it('展示目标文件、最小改动、生效时机与撤销，并在确认时带回当次计划', () => {
		const plan: PromotionPlan = {
			targetPath: '/tmp/pg-user/config.json',
			beforeContent: null,
			summary: '提升 tool:rm',
			details: [
				'目标文件：/tmp/pg-user/config.json',
				'计数层：project → user',
				'生效时机：下次启动或 /reload',
				'撤销：可在已提升列表撤回',
			],
			canApply: true,
		};
		let got: PromotionCardResult | null = null;
		const card = new PromotionCard(
			candidate,
			threeLevels,
			makeThemeColors(mockTheme() as never),
			(r) => {
				got = r;
			},
			() => plan,
		);
		for (const w of [80, 120]) assertWithinWidth(card.render(w), w);
		const out = card.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('目标文件：/tmp/pg-user/config.json');
		expect(out).toContain('生效时机');
		expect(out).toContain('撤销');
		card.handleInput('\r');
		expect(got).toBeNull();
		expect(card.render(80).map(stripAnsi).join('\n')).toContain(
			'目标文件：/tmp/pg-user/config.json',
		);
		card.handleInput(DOWN);
		card.handleInput('\r');
		expect(got).toMatchObject({ action: 'adopt', plan });
	});

	it('详情在建卡后变长时用末行提示截断，保持行数恒定且不静默丢行', () => {
		let grow = false;
		const card = new PromotionCard(
			candidate,
			threeLevels,
			makeThemeColors(mockTheme() as never),
			() => {},
			() => ({
				targetPath: '/tmp/pg-user/config.json',
				beforeContent: null,
				summary: '提升',
				details: grow
					? Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行详情`)
					: ['目标文件：x', '撤销：y'],
				canApply: true,
			}),
		);
		const baseSize = card.render(80).length;
		grow = true;
		card.handleInput(' '); // 切换条件 → 重新取预览（建卡行数已固定）
		const out = card.render(80).map(stripAnsi).join('\n');
		expect(card.render(120).length).toBe(baseSize);
		expect(out).toContain('行详情未显示');
		for (const w of [80, 120]) assertWithinWidth(card.render(w), w);
	});

	it('render 行数在不同台阶与条件勾选下保持恒定（TUI 三铁律①）', () => {
		const card = new PromotionCard(
			candidate,
			threeLevels,
			makeThemeColors(mockTheme() as never),
			() => {},
			(level, requireProvenance) => ({
				targetPath: '/tmp/pg-user/config.json',
				beforeContent: null,
				summary: '提升',
				details:
					level === 'leaf'
						? ['目标文件：x', '撤销：y']
						: [
								'目标文件：x',
								'计数层：project → user',
								`信任范围：${requireProvenance ? '仅限本会话创建的路径' : '未挂条件'}`,
								'撤销：y',
								'遮蔽：z',
								'生效时机：/reload',
							],
				canApply: true,
			}),
		);
		const sizes = new Set<number>();
		sizes.add(card.render(80).length);
		for (let i = 0; i < 3; i++) {
			card.handleInput('j');
			sizes.add(card.render(80).length);
		}
		card.handleInput(' ');
		sizes.add(card.render(80).length);
		card.handleInput('j');
		sizes.add(card.render(80).length);
		card.handleInput('\r');
		sizes.add(card.render(80).length);
		card.handleInput(DOWN);
		sizes.add(card.render(80).length);
		expect(sizes.size).toBe(1);
		for (const w of [80, 120]) assertWithinWidth(card.render(w), w);
	});
});
