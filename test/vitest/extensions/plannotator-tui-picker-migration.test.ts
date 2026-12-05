/**
 * plannotator-tui 选择器迁移 — headless 测试（ADR-0139 D1/D2/D6，批次 2）
 *
 * 验证：
 * ① 顶框是 `── plannotator-tui · <上下文> `（插件名 + 上下文），不是裸中文标题
 * ② footer 动作标记 accent + 显式文字；空态中文
 * ③ 搜索常驻 → `F1` 打开帮助并列出命令；`?` 仍是文字
 */
import { describe, it, expect } from 'vitest';
import { pickCandidate } from '../../../extensions/tui/plannotator-tui/picker.js';
import { plannotatorCommands } from '../../../extensions/tui/plannotator-tui/commands.js';
import { stripAnsi } from '../../../src/tui-testing/index.js';

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';

const theme: any = {
	fg: (color: string, text: string) => (color === 'accent' ? `${ACCENT}${text}${RESET}` : text),
	bold: (text: string) => text,
};

// 面板会向键位表问 `f1` 是否被占用（`f1HelpAvailable`）；空表 = 无冲突
const keybindings = { matches: () => false, getResolvedBindings: () => ({}) };

function mount(candidates: any[]) {
	let component: any = null;
	let editor = '';
	const ctx: any = {
		ui: {
			custom: (cb: any) => {
				component = cb(
					{ requestRender: () => {}, terminal: { rows: 30, columns: 80 } },
					theme,
					keybindings,
					() => {},
				);
				return Promise.resolve(null);
			},
			getEditorText: () => editor,
			setEditorText: (t: string) => {
				editor = t;
			},
			confirm: async () => true,
		},
	};
	void pickCandidate(ctx, '全部文件', candidates);
	return { component, editorText: () => editor };
}

const candidates = [
	{ display: 'docs/a.md', isDirectory: false },
	{ display: 'docs/', isDirectory: true },
] as any;

describe('plannotator-tui 选择器', () => {
	it('顶框写插件名 + 上下文，footer 动作标记 accent', () => {
		const { component } = mount(candidates);
		const lines = component.render(80);
		expect(stripAnsi(lines[0])).toContain('── plannotator-tui · 全部文件');
		const footer = lines.at(-2) ?? '';
		expect(footer).toContain(`${ACCENT}Enter 打开`);
	});

	it('空态中文', () => {
		const { component } = mount([]);
		expect(stripAnsi(component.render(80).join('\n'))).toContain('没有匹配的文件');
	});

	it('`?` 是过滤文字；`F1` 打开帮助并列出命令', () => {
		const { component, editorText } = mount(candidates);
		component.handleInput('?');
		expect(stripAnsi(component.render(80).join('\n'))).not.toContain('plannotator-tui · 帮助');

		component.handleInput('\x1b[11~'); // F1
		const help = stripAnsi(component.render(80).join('\n'));
		expect(help).toContain('plannotator-tui · 帮助');
		for (const command of plannotatorCommands) expect(help).toContain(command.usage);

		component.handleInput('\r');
		expect(editorText()).toBe('/plannotator-tui');
	});
});
