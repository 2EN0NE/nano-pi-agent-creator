/**
 * `/time` 面板 —— headless snapshot 测试
 *
 * 票 01：2+ 宽度不超宽、纯横线边框、今日/目录/分钟可见、空状态、q 关闭。
 * 票 02：一级项目可展开到 worktree、噪声桶有可读标签、占比行存在。
 */
import { describe, it, expect, vi } from 'vitest';
import {
	MockTerminal,
	TuiMainScreen,
	assertWithinWidth,
	stripAnsi,
} from '../../../src/tui-testing/index.js';
import {
	TimePanel,
	type Styler,
	type TimePanelData,
} from '../../../extensions/observability/pi-time-journal/ui/panel.js';
import type { ProjectCounts } from '../../../extensions/observability/pi-time-journal/derive/episodes.js';

const styler: Styler = {
	accent: (t) => t,
	dim: (t) => t,
	muted: (t) => t,
	bold: (t) => t,
};

function counts(over: Partial<ProjectCounts> = {}): ProjectCounts {
	return {
		activeMinutes: 65,
		humanMinutes: 5,
		agentMinutes: 60,
		idleSuspectMinutes: 0,
		humanEpisodes: 1,
		agentRuns: 1,
		agentTurns: 3,
		...over,
	};
}

function episode(
	startMin: number,
	endMin: number,
	mode: 'driving' | 'autonomous',
	humanMin: number,
	agentMin: number,
) {
	const base = new Date(2026, 10, 15, 9, 0, 0).getTime();
	return {
		startMs: base + startMin * 60_000,
		endMs: base + endMin * 60_000,
		humanMs: humanMin * 60_000,
		agentMs: agentMin * 60_000,
		idleSuspectMs: 0,
		precision: 'live' as const,
		mode,
		breakdown: {
			driving: mode === 'driving' ? humanMin * 60_000 : 0,
			supervising: 0,
			autonomous: mode === 'autonomous' ? agentMin * 60_000 : 0,
			reviewing: 0,
			'idle-suspect': 0,
		},
	} as const;
}

function data(overrides: Partial<TimePanelData> = {}): TimePanelData {
	return {
		dayKey: '2026-11-15',
		home: '/Users/me',
		totals: { activeMinutes: 80, humanMinutes: 12, agentMinutes: 65 },
		ratios: { noiseRatio: 0.04, ungroupedRatio: 0 },
		projects: [
			{
				key: '/Users/me/Projects/agent',
				label: '/Users/me/Projects/agent',
				kind: 'named',
				activeMinutes: 65,
				humanMinutes: 5,
				agentMinutes: 60,
				children: [
					{
						cwd: '/Users/me/Projects/agent/security',
						activeMinutes: 40,
						humanMinutes: 2,
						agentMinutes: 38,
					},
					{
						cwd: '/Users/me/Projects/agent/tool',
						activeMinutes: 25,
						humanMinutes: 3,
						agentMinutes: 22,
					},
				],
			},
			{
				key: '/Users/me/Projects/other',
				label: '/Users/me/Projects/other',
				kind: 'named',
				activeMinutes: 15,
				humanMinutes: 7,
				agentMinutes: 5,
				children: [
					{
						cwd: '/Users/me/Projects/other',
						activeMinutes: 15,
						humanMinutes: 7,
						agentMinutes: 5,
					},
				],
			},
			{
				key: '__noise__',
				label: '__noise__',
				kind: 'noise',
				activeMinutes: 0,
				humanMinutes: 0,
				agentMinutes: 0,
				children: [],
			},
		],
		timelines: [
			{
				key: '/Users/me/Projects/agent',
				label: '/Users/me/Projects/agent',
				kind: 'named',
				counts: counts(),
				episodes: [episode(0, 41, 'autonomous', 0, 29), episode(72, 92, 'driving', 12, 0)],
			},
		],
		...overrides,
	};
}

function mount(d: TimePanelData, done = () => {}) {
	const tui = new TuiMainScreen(new MockTerminal(80, 24));
	const comp = new TimePanel(d, styler, tui as never, done);
	return { tui, comp };
}

describe('TimePanel', () => {
	it('在 80 / 120 宽度下渲染不超宽', () => {
		for (const w of [80, 120]) {
			const { comp } = mount(data());
			assertWithinWidth(comp.render(w), w);
		}
	});

	it('纯横线边框 + 今日标题 + 项目（~ 化）+ 计数', () => {
		const { comp } = mount(data());
		const out = comp.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('pi-time-journal');
		expect(out).toContain('2026-11-15');
		expect(out).toContain('今天');
		expect(out).toContain('~/Projects/agent');
		expect(out).toContain('(2)');
		expect(out).toContain('1h05m');
		expect(out).not.toContain('│');
		expect(out).not.toContain('╭');
	});

	it('← → 切日、t 切窗口（数据源支持时）', async () => {
		const days: string[] = [];
		let window = 1;
		const d = data();
		const { comp } = mount({
			...d,
			onShiftDay: async (delta) => {
				days.push(String(delta));
				return { ...d, dayKey: delta < 0 ? '2026-11-14' : '2026-11-16', isToday: false };
			},
			onCycleWindow: async () => {
				window = 7;
				return { ...d, windowDays: 7 };
			},
		});

		comp.handleInput('\u001b[D'); // ←
		comp.handleInput('\u001b[C'); // →
		comp.handleInput('t');
		await new Promise((r) => setTimeout(r, 0));

		expect(days).toEqual(['-1', '1']);
		expect(window).toBe(7);
		const out = comp.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('前 7 天'); // 窗口标题
	});

	it('没有 onShiftDay 时不响应方向键（不假装能切）', () => {
		const { comp } = mount(data());
		const before = comp.render(80).map(stripAnsi).join('\n');
		comp.handleInput('\u001b[D');
		expect(comp.render(80).map(stripAnsi).join('\n')).toBe(before);
	});

	it('噪声桶有可读标签，占比行可见', () => {
		const { comp } = mount(data());
		const out = comp.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('临时/测试路径');
		expect(out).toContain('噪声 4%');
	});

	it('enter 展开 worktree，再 enter 收起', () => {
		const { comp } = mount(data());
		const before = comp.render(80).map(stripAnsi).join('\n');
		expect(before).not.toContain('agent/security');

		comp.handleInput('\r'); // 光标在第 0 行（agent 项目）
		const expanded = comp.render(80).map(stripAnsi).join('\n');
		expect(expanded).toContain('agent/security');
		assertWithinWidth(comp.render(80), 80);

		comp.handleInput('\r');
		const collapsed = comp.render(80).map(stripAnsi).join('\n');
		expect(collapsed).not.toContain('agent/security');
	});

	it('j 移动光标、q 关闭', () => {
		const done = vi.fn();
		const { comp } = mount(data(), done);
		comp.handleInput('j');
		expect(done).not.toHaveBeenCalled();
		comp.handleInput('q');
		expect(done).toHaveBeenCalledTimes(1);
	});

	it('空状态给出可读提示而不是空白', () => {
		const { comp } = mount(
			data({ projects: [], totals: { activeMinutes: 0, humanMinutes: 0, agentMinutes: 0 } }),
		);
		const out = comp.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('今天还没有记录');
		assertWithinWidth(comp.render(80), 80);
	});
});

describe('TimePanel 时间线视图（票 03）', () => {
	it('v 切到时间线：显示起止、形式字符与段数', () => {
		const { comp } = mount(data());
		comp.handleInput('v');
		const out = comp.render(80).map(stripAnsi).join('\n');

		expect(out).toContain('09:00-09:41');
		expect(out).toContain('10:12-10:32');
		expect(out).toContain('2 段');
		expect(out).toContain('#'); // driving
		expect(out).toContain(':'); // autonomous
		expect(out).toContain('我在操作');
		assertWithinWidth(comp.render(80), 80);
	});

	it('v 再按一次切回项目视图', () => {
		const { comp } = mount(data());
		comp.handleInput('v');
		expect(comp.render(80).map(stripAnsi).join('\n')).toContain('09:00-09:41');
		comp.handleInput('v');
		const back = comp.render(80).map(stripAnsi).join('\n');
		expect(back).not.toContain('09:00-09:41');
		expect(back).toContain('~/Projects/agent');
	});
});

describe('TimePanel 视口（票 17 / ADR-0122 D7）', () => {
	/** 造 N 段 episode，模拟 90 天档一次渲染几百行的场景。 */
	function manyEpisodes(n: number) {
		return {
			key: '/Users/me/Projects/agent',
			label: '/Users/me/Projects/agent',
			kind: 'named' as const,
			counts: counts(),
			episodes: Array.from({ length: n }, (_v, i) =>
				episode(
					i * 120,
					i * 120 + 30,
					i % 2 === 0 ? 'autonomous' : 'driving',
					i % 2 === 0 ? 0 : 12,
					i % 2 === 0 ? 20 : 0,
				),
			),
		};
	}

	it('时间线视图的渲染行数受视口上限约束（不再全量 push）', () => {
		const { comp } = mount(data({ timelines: [manyEpisodes(349)], maxRows: 10 }));
		comp.handleInput('v'); // 切到时间线视图
		const lines = comp.render(80);
		// 10 行内容 + 标题/摘要/分隔/图例等固定开销
		expect(lines.length).toBeLessThanOrEqual(24);
		assertWithinWidth(lines, 80);
		const out = lines.map(stripAnsi).join('\n');
		expect(out).toContain('共 349 段');
	});

	it('光标移出首屏后仍然可见（光标跟随）', () => {
		const { comp } = mount(data({ timelines: [manyEpisodes(40)], maxRows: 8 }));
		comp.handleInput('v');
		for (let i = 0; i < 20; i++) comp.handleInput('j'); // 一路往下
		const out = comp.render(80).map(stripAnsi).join('\n');
		// 切片起点必须跟着走，否则光标行根本不在渲染结果里
		expect(out).not.toContain('第 1–');
		expect(out).toMatch(/共 40 段/);
		assertWithinWidth(comp.render(80), 80);
	});

	it('列表不超过视口时不出位置提示', () => {
		const { comp } = mount(data({ timelines: [manyEpisodes(3)], maxRows: 10 }));
		comp.handleInput('v');
		const out = comp.render(80).map(stripAnsi).join('\n');
		expect(out).not.toContain('共 3 段');
	});
});
