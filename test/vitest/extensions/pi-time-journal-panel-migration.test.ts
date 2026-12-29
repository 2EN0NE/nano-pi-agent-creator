/**
 * pi-time-journal `/time` 面板迁移 — headless 测试（ADR-0139 D1/D2/D6，批次 2）
 *
 * 验证：
 * ① footer 里命令等价动作 `e 导出`（= `/time export`）用 accent + 显式文字
 * ② `?` 帮助列出 `/time` 子命令；Enter 只回填；提示注入底框上一行
 */
import { describe, it, expect } from 'vitest';
import { MockTerminal, TuiMainScreen, stripAnsi } from '../../../src/tui-testing/index.js';
import {
	TimePanel,
	type Styler,
	type TimePanelData,
} from '../../../extensions/observability/pi-time-journal/ui/panel.js';
import { timeCommands } from '../../../extensions/observability/pi-time-journal/commands.js';
import { withPluginHelp } from '../../../extensions/meta/pi-tui-helpers/plugin-help.js';

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';

const markStyler: Styler = {
	accent: (t) => `${ACCENT}${t}${RESET}`,
	dim: (t) => t,
	muted: (t) => t,
	bold: (t) => t,
};
const plainStyler: Styler = { accent: (t) => t, dim: (t) => t, muted: (t) => t, bold: (t) => t };

function data(over: Partial<TimePanelData> = {}): TimePanelData {
	return {
		dayKey: '2026-11-15',
		isToday: true,
		projects: [
			{
				key: 'p1',
				cwd: '/repo/alpha',
				label: 'alpha',
				parent: null,
				children: [],
				counts: {
					activeMinutes: 30,
					humanMinutes: 5,
					agentMinutes: 25,
					idleSuspectMinutes: 0,
					humanEpisodes: 1,
					agentRuns: 1,
					agentTurns: 2,
				},
			},
		] as never,
		totals: { activeMinutes: 30, humanMinutes: 5, agentMinutes: 25 },
		home: '/repo',
		onExport: async () => '/tmp/export.csv',
		...over,
	};
}

function mount(styler: Styler, d = data()) {
	const tui = new TuiMainScreen(new MockTerminal(80, 24));
	const comp = new TimePanel(d, styler, tui as never, () => {});
	return comp;
}

describe('footer 动作标记', () => {
	it('`e 导出` 是 accent + 显式文字', () => {
		const comp = mount(markStyler);
		const footer = comp.render(80).at(-2) ?? '';
		expect(footer).toContain(`${ACCENT}e 导出`);
	});

	it('不再出现旧文案「e 导出」的无强调版本', () => {
		const comp = mount(plainStyler);
		const text = stripAnsi(comp.render(80).join('\n'));
		expect(text).toContain('e 导出');
		expect(text).toContain('Esc 返回/关闭');
	});

	it('时间线视图同样给 `e 导出` 加 accent（两视图同口径）', () => {
		// timelines 存在时 `v` 才能切过去；用时间线独有的 footer 前缀证明真的切了视图
		const comp = mount(markStyler, data({ timelines: [] } as never));
		comp.handleInput('v');
		const footer = comp.render(80).at(-2) ?? '';
		expect(footer).toContain('我/它 单位分钟');
		expect(footer).toContain(`${ACCENT}e 导出`);
		expect(footer).toContain('Esc 返回/关闭');
	});
});

describe('? 帮助（ADR-0139 D6）', () => {
	it('列出 /time 的子命令；Enter 只回填；Esc 回面板', () => {
		const panel = mount(plainStyler);
		let editor = '';
		const wrapped = withPluginHelp(panel, {
			commands: timeCommands,
			title: 'pi-time-journal',
			rows: () => 30,
			refresh: () => {},
			accent: (s) => s,
			hintStyle: (s) => s,
			ui: {
				getEditorText: () => editor,
				setEditorText: (t: string) => {
					editor = t;
				},
				confirm: async () => true,
			} as never,
			close: () => {},
			footer: (lines) => Math.max(0, lines.length - 2),
		});
		wrapped.handleInput('?');
		const help = stripAnsi(wrapped.render(80).join('\n'));
		for (const command of timeCommands) expect(help).toContain(command.usage);

		wrapped.handleInput('\r');
		expect(editor).toBe('/time');

		wrapped.handleInput('\x1b');
		expect(stripAnsi(wrapped.render(80).join('\n'))).toContain('e 导出');
	});

	it('提示注入底框上一行', () => {
		const panel = mount(plainStyler);
		const wrapped = withPluginHelp(panel, {
			commands: timeCommands,
			title: 'pi-time-journal',
			rows: () => 30,
			refresh: () => {},
			accent: (s) => s,
			hintStyle: (s) => s,
			ui: {
				getEditorText: () => '',
				setEditorText: () => {},
				confirm: async () => true,
			} as never,
			close: () => {},
			footer: (lines) => Math.max(0, lines.length - 2),
		});
		const lines = wrapped.render(80);
		expect(lines.at(-2)).toContain('? 帮助');
		expect(stripAnsi(lines.at(-1) ?? '')).toMatch(/^─+$/);
		expect(stripAnsi(lines.at(-2) ?? '')).toContain('Esc 返回/关闭');
	});
});

describe('窄屏退出提示', () => {
	it('48 列下底框上一行仍保留 Esc 返回/关闭', () => {
		const comp = mount(plainStyler);
		const lines = comp.render(48).map(stripAnsi);
		expect(lines.at(-2)).toContain('Esc 返回/关闭');
		expect(lines.at(-1)).toMatch(/^─+$/);
	});

	it.each([
		[80, 24],
		[60, 20],
		[48, 12],
	])('%i×%i 下总高不超过面板实得行数，最后两行是 footer 与底框', (cols, rows) => {
		const projects = Array.from({ length: 30 }, (_v, i) => ({
			key: `/repo/p${i}`,
			cwd: `/repo/p${i}`,
			label: `p${i}`,
			kind: 'named' as const,
			parent: null,
			children: [],
			counts: {
				activeMinutes: 10,
				humanMinutes: 2,
				agentMinutes: 8,
				idleSuspectMinutes: 0,
				humanEpisodes: 1,
				agentRuns: 1,
				agentTurns: 1,
			},
		}));
		const episodes = Array.from({ length: 30 }, (_v, i) => ({
			startMs: i * 120_000,
			endMs: i * 120_000 + 30_000,
			humanMs: 12_000,
			agentMs: 18_000,
			idleSuspectMs: 0,
			mode: 'driving',
			precision: 'exact',
			label: '',
		}));
		const d = data({
			projects: projects as never,
			ratios: { noiseRatio: 0.1, ungroupedRatio: 0.2 },
			timelines: [
				{
					key: '/repo/p0',
					label: '/repo/p0',
					kind: 'named',
					episodes: episodes as never,
					counts: projects[0]!.counts,
				},
			],
		});
		const tui = new TuiMainScreen(new MockTerminal(cols, rows));
		const comp = new TimePanel(d, plainStyler, tui as never, () => {});

		const check = (lines: string[], label: string) => {
			expect(lines.length, `${label} 总高`).toBeLessThanOrEqual(rows - 4);
			expect(lines.at(-1), `${label} 底框`).toMatch(/^─+$/);
			expect(lines.at(-2), `${label} footer`).toContain('Esc 返回/关闭');
		};
		check(comp.render(cols).map(stripAnsi), '项目视图');
		comp.handleInput('v');
		check(comp.render(cols).map(stripAnsi), '时间线视图');
	});
});
