/**
 * resources-tree `/resource-tree` 面板 — headless 测试（ADR-0139 D1/D2/D6，迁移档批次 1）
 *
 * 验证：
 * ① Panel/List/Empty 三态：纯横线顶框 + 设置行 + 资源概览，全 0 时给空态
 * ② 状态词统一为「已启用/已停用/已展开/已收起」，不再出现 ON/OFF
 * ③ `Space` 切换、`↑↓` 选择、`Esc` 关闭；`Enter` 不当切换（§3.6 硬规矩）
 * ④ 动作标记同时有 accent 与显式文字，且排在导航键之前
 * ⑤ `?` 帮助列出 `/resource-tree`，`Enter` 只回填不执行，`Esc` 回到面板
 */
import { describe, it, expect } from 'vitest';
import {
	ResourceTreeSettingsPanel,
	type SettingsRow,
} from '../../../extensions/context/resources-tree/widget/settings.js';
import { makePanelTheme } from '../../../extensions/meta/pi-tui-helpers/helpers.js';
import { resourceTreeCommands } from '../../../extensions/context/resources-tree/commands.js';
import { withPluginHelp } from '../../../extensions/meta/pi-tui-helpers/plugin-help.js';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';

const WIDTHS = [80, 60];

/** accent 用显式标记包住，断言「哪一段是 accent」，不依赖真彩色 */
const markTheme = () =>
	makePanelTheme({
		fg: (color: string, text: string) =>
			color === 'accent' ? `[A]${text}[/A]` : color === 'dim' ? `[D]${text}[/D]` : text,
		bold: (s: string) => s,
	});

const plainTheme = () =>
	makePanelTheme({ fg: (_c: string, t: string) => t, bold: (s: string) => s });

type Flags = { visible: boolean; collapsed: boolean };

function makePanel(flags: Flags, counts = { tools: 3, skills: 7, context: 2 }) {
	const rows = (): SettingsRow[] => [
		{
			name: '常驻面板',
			category: '视图',
			value: flags.visible ? '已启用' : '已停用',
			toggle: () => {
				flags.visible = !flags.visible;
			},
		},
		{
			name: '面板模式',
			category: '布局',
			value: flags.collapsed ? '已收起' : '已展开',
			toggle: () => {
				flags.collapsed = !flags.collapsed;
			},
		},
	];
	return new ResourceTreeSettingsPanel(
		{ requestRender: () => {} },
		plainTheme(),
		rows,
		() => counts,
		() => {},
	);
}

const text = (panel: ResourceTreeSettingsPanel, width = 80) => panel.render(width).map(stripAnsi);

describe.each(WIDTHS)('%i 列：结构与宽度', (width) => {
	it('顶框为英文标题 + 纯横线，底框纯横线，每行不超宽', () => {
		const out = makePanel({ visible: true, collapsed: true }).render(width);
		assertWithinWidth(out, width);
		const lines = out.map(stripAnsi);
		expect(lines[0]).toContain('── Resource Tree Settings ');
		expect(/^─+$/.test(lines.at(-1) ?? '')).toBe(true);
	});

	it('设置行给出名字 / 类别 / 状态词，且不含 ON/OFF', () => {
		const lines = text(makePanel({ visible: true, collapsed: false }));
		const joined = lines.join('\n');
		expect(joined).toContain('常驻面板');
		expect(joined).toContain('视图');
		expect(joined).toContain('已启用');
		expect(joined).toContain('面板模式');
		expect(joined).toContain('布局');
		expect(joined).toContain('已展开');
		expect(joined).not.toMatch(/\bON\b|\bOFF\b|COLLAPSED|EXPANDED/);
	});

	it('资源概览列出三类计数；全 0 时显示空态', () => {
		expect(text(makePanel({ visible: true, collapsed: true })).join('\n')).toContain(
			'资源  工具 3 · 技能 7 · 上下文 2',
		);
		const empty = text(
			makePanel({ visible: true, collapsed: true }, { tools: 0, skills: 0, context: 0 }),
		).join('\n');
		expect(empty).toContain('没有可见资源');
		expect(empty).not.toContain('资源  工具');
	});
});

describe('键位与动作标记', () => {
	it('Space 切换当前行，↓ 之后切换第二行', () => {
		const flags = { visible: true, collapsed: true };
		const panel = makePanel(flags);
		panel.handleInput(' ');
		expect(flags.visible).toBe(false);
		expect(text(panel).join('\n')).toContain('已停用');

		panel.handleInput('\x1b[B');
		panel.handleInput(' ');
		expect(flags.collapsed).toBe(false);
		expect(text(panel).join('\n')).toContain('已展开');
	});

	it('Enter 不做切换（Enter 只进入/编辑，Enter 不当开关）', () => {
		const flags = { visible: true, collapsed: true };
		const panel = makePanel(flags);
		panel.handleInput('\r');
		expect(flags).toEqual({ visible: true, collapsed: true });
	});

	it('Esc 关闭面板', () => {
		let closed = 0;
		const panel = new ResourceTreeSettingsPanel(
			{ requestRender: () => {} },
			plainTheme(),
			() => [],
			() => ({ tools: 0, skills: 0, context: 0 }),
			() => {
				closed++;
			},
		);
		panel.handleInput('\x1b');
		expect(closed).toBe(1);
	});

	it('动作标记是 accent + 显式文字，排在 Esc 之前', () => {
		const panel = new ResourceTreeSettingsPanel(
			{ requestRender: () => {} },
			markTheme(),
			() => [{ name: '常驻面板', category: '视图', value: '已启用', toggle: () => {} }],
			() => ({ tools: 1, skills: 1, context: 0 }),
			() => {},
		);
		const footer = panel.render(80).at(-2) ?? '';
		expect(footer).toContain('[A]Space 切换[/A]');
		expect(footer.indexOf('Space 切换')).toBeLessThan(footer.indexOf('Esc 关闭'));
	});
});

describe('? 帮助（ADR-0139 D6）', () => {
	function withHelp(flags: Flags) {
		const panel = makePanel(flags);
		let editorText = '';
		const wrapped = withPluginHelp(panel, {
			commands: resourceTreeCommands,
			title: 'resources-tree',
			rows: () => 30,
			refresh: () => {},
			accent: (s) => `[A]${s}[/A]`,
			hintStyle: (s) => `[D]${s}[/D]`,
			ui: {
				getEditorText: () => editorText,
				setEditorText: (t: string) => {
					editorText = t;
				},
				confirm: async () => true,
			} as never,
			close: () => {},
		});
		return { wrapped, editorText: () => editorText };
	}

	it('footer 提示与面板 footer 同色（dim），不写成另一套样式', () => {
		const { wrapped } = withHelp({ visible: true, collapsed: true });
		const footer = wrapped.render(80).at(-2) ?? '';
		expect(footer).toContain('[D]? 帮助[/D]');
	});

	it('? 打开帮助并列出 /resource-tree；Esc 回到面板', () => {
		const { wrapped } = withHelp({ visible: true, collapsed: true });
		wrapped.handleInput('?');
		const help = wrapped.render(80).map(stripAnsi);
		expect(help.join('\n')).toContain('resources-tree · 帮助');
		expect(help.join('\n')).toContain('/resource-tree');
		wrapped.handleInput('\x1b');
		expect(wrapped.render(80).map(stripAnsi).join('\n')).toContain('常驻面板');
	});

	it('Enter 只把命令回填到主输入，不执行、不改变面板状态', () => {
		const flags = { visible: true, collapsed: true };
		const { wrapped, editorText } = withHelp(flags);
		wrapped.handleInput('?');
		wrapped.handleInput('\r');
		expect(editorText()).toBe('/resource-tree');
		expect(flags).toEqual({ visible: true, collapsed: true });
	});

	it('帮助打开时 Space 不切换面板行（视口被帮助接管）', () => {
		const flags = { visible: true, collapsed: true };
		const { wrapped } = withHelp(flags);
		wrapped.handleInput('?');
		wrapped.handleInput(' ');
		expect(flags).toEqual({ visible: true, collapsed: true });
	});
});
