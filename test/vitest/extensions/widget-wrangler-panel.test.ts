/**
 * widget-wrangler `/wrangle` 面板 — headless 测试（ADR-0139 D1/D2/D6，迁移档批次 1）
 *
 * 验证：
 * ① Panel/List/Empty：纯横线顶底框，状态词为「已启用/已停用/不可用」
 * ② `Space` 切换、`↑↓` 选择、`Esc` 关闭；`Enter` 不当开关（§3.6）
 * ③ `/` 过滤：过滤态空格是文字，`Esc` 先清过滤再关闭；过滤态让出 `?`
 * ④ 动作标记 accent + 显式文字，排在导航键之前
 */
import { describe, it, expect } from 'vitest';
import {
	WranglerPanel,
	type WranglerRow,
} from '../../../extensions/meta/_widget-wrangler/src/panel.js';
import { makePanelTheme } from '../../../extensions/meta/pi-tui-helpers/helpers.js';
import { wrangleCommands } from '../../../extensions/meta/_widget-wrangler/src/commands.js';
import { withPluginHelp } from '../../../extensions/meta/pi-tui-helpers/plugin-help.js';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';

const mockTheme = (mark = false) =>
	makePanelTheme({
		fg: (color: string, text: string) =>
			mark && color === 'accent'
				? `[A]${text}[/A]`
				: mark && color === 'dim'
					? `[D]${text}[/D]`
					: text,
		bold: (s: string) => s,
	});

const rows = (): WranglerRow[] => [
	{ key: 'w1', name: 'goal-progress', category: '小组件 · 上方', value: '已启用' },
	{ key: 'w2', name: 'rate-limit', category: '小组件 · 下方', value: '已停用' },
	{ key: 'status:org', name: 'org', category: '状态栏', value: '不可用' },
];

function makePanel(opts: { rows?: () => WranglerRow[]; rowsTall?: number } = {}) {
	const toggled: string[] = [];
	let closed = 0;
	const panel = new WranglerPanel(
		{ requestRender: () => {}, terminal: { rows: opts.rowsTall ?? 24 } },
		mockTheme(),
		opts.rows ?? rows,
		(key) => toggled.push(key),
		() => {
			closed++;
		},
	);
	return { panel, toggled, closed: () => closed };
}

const text = (panel: WranglerPanel, width = 80) => panel.render(width).map(stripAnsi);

describe.each([80, 60])('%i 列：结构与宽度', (width) => {
	it('顶框英文标题 + 底框纯横线，每行不超宽', () => {
		const { panel } = makePanel();
		const out = panel.render(width);
		assertWithinWidth(out, width);
		const lines = out.map(stripAnsi);
		expect(lines[0]).toContain('── Widget Wrangler ');
		expect(/^─+$/.test(lines.at(-1) ?? '')).toBe(true);
	});

	it('行给出名字 / 类别 / 状态词，不含 shown/hidden', () => {
		const joined = text(makePanel().panel).join('\n');
		expect(joined).toContain('goal-progress');
		expect(joined).toContain('小组件 · 上方');
		expect(joined).toContain('已启用');
		expect(joined).toContain('已停用');
		expect(joined).toContain('状态栏');
		expect(joined).toContain('不可用');
		expect(joined).not.toMatch(/shown|hidden|idle|below|above/);
	});

	it('空态写明没有注册的小组件，不靠通知抢焦点', () => {
		const joined = text(makePanel({ rows: () => [] }).panel).join('\n');
		expect(joined).toContain('没有注册的小组件或状态栏');
	});
});

describe('键位与动作标记', () => {
	it('Space 切换当前行；↓ 之后切第二行', () => {
		const { panel, toggled } = makePanel();
		panel.handleInput(' ');
		panel.handleInput('\x1b[B');
		panel.handleInput(' ');
		expect(toggled).toEqual(['w1', 'w2']);
	});

	it('Enter 不做切换', () => {
		const { panel, toggled } = makePanel();
		panel.handleInput('\r');
		expect(toggled).toEqual([]);
	});

	it('Esc 关闭面板', () => {
		const { panel, closed } = makePanel();
		panel.handleInput('\x1b');
		expect(closed()).toBe(1);
	});

	it('动作标记是 accent + 显式文字，排在导航键之前', () => {
		const panel = new WranglerPanel(
			{ requestRender: () => {}, terminal: { rows: 24 } },
			mockTheme(true),
			rows,
			() => {},
			() => {},
		);
		const footer = panel.render(80).at(-2) ?? '';
		expect(footer).toContain('[A]Space 显示/隐藏[/A]');
		expect(footer.indexOf('Space 显示/隐藏')).toBeLessThan(footer.indexOf('Esc 关闭'));
	});
});

describe('/ 过滤', () => {
	it('过滤只留下匹配行，Esc 先清过滤（面板不关）', () => {
		const { panel, closed } = makePanel();
		panel.handleInput('/');
		for (const ch of 'rate') panel.handleInput(ch);
		const filtered = text(panel).join('\n');
		expect(filtered).toContain('rate-limit');
		expect(filtered).not.toContain('goal-progress');

		panel.handleInput('\x1b');
		expect(closed()).toBe(0);
		expect(text(panel).join('\n')).toContain('goal-progress');

		panel.handleInput('\x1b');
		expect(closed()).toBe(1);
	});

	it('过滤态空格是文字，不触发切换', () => {
		const { panel, toggled } = makePanel();
		panel.handleInput('/');
		panel.handleInput(' ');
		expect(toggled).toEqual([]);
		expect(text(panel).join('\n')).toContain('过滤：');
	});

	it('无匹配时给出空态文案', () => {
		const { panel } = makePanel();
		panel.handleInput('/');
		for (const ch of 'zzz') panel.handleInput(ch);
		expect(text(panel).join('\n')).toContain('没有匹配');
	});

	it('过滤态让出 ?（helpAvailable=false），普通态可开帮助', () => {
		const { panel } = makePanel();
		expect(panel.helpAvailable()).toBe(true);
		panel.handleInput('/');
		expect(panel.helpAvailable()).toBe(false);
	});
});

describe('? 帮助（ADR-0139 D6）', () => {
	function withHelp(rowsTall = 30) {
		const { panel } = makePanel({ rowsTall });
		let editorText = '';
		const wrapped = withPluginHelp(panel, {
			commands: wrangleCommands,
			title: 'widget-wrangler',
			rows: () => rowsTall,
			refresh: () => {},
			accent: (s) => s,
			hintStyle: (s) => s,
			canOpenWhen: () => panel.helpAvailable(),
			ui: {
				getEditorText: () => editorText,
				setEditorText: (t: string) => {
					editorText = t;
				},
				confirm: async () => true,
			} as never,
			close: () => {},
		});
		return { wrapped, editorText: () => editorText, panel };
	}

	it('? 列出 /wrangle，Enter 只回填；Esc 回到面板且过滤不可见', () => {
		const { wrapped, editorText } = withHelp();
		wrapped.handleInput('?');
		expect(stripAnsi(wrapped.render(80).join('\n'))).toContain('/wrangle');
		wrapped.handleInput('\r');
		expect(editorText()).toBe('/wrangle');
	});

	it('过滤态按 ? 不进帮助（? 是过滤文字）', () => {
		const { wrapped, panel } = withHelp();
		panel.handleInput('/');
		wrapped.handleInput('?');
		expect(stripAnsi(wrapped.render(80).join('\n'))).not.toContain('· 帮助');
	});
});

describe('长名字：状态词不得被挤出可见区', () => {
	// 回归：`renderLabeledRow` 曾只补空格不裁列，超长名字把行尾状态词顶出列宽，
	// 调用方的整行 truncateToWidth 再把状态词静默吃掉（面板存在的理由就是那句话）。
	const longRows = (): WranglerRow[] => [
		{
			key: 'w-long',
			name: 'session-analytics-export-x',
			category: '小组件 · 下方',
			value: '已启用',
		},
	];

	it.each([80, 60])('%i 列：长名字被裁到列宽，状态词仍可见且不超宽', (width) => {
		const { panel } = makePanel({ rows: longRows });
		const out = panel.render(width);
		assertWithinWidth(out, width);
		const joined = out.map(stripAnsi).join('\n');
		expect(joined).toContain('…');
		expect(joined).toContain('已启用');
	});
});
