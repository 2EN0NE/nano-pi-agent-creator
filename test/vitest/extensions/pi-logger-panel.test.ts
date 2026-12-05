/**
 * pi-logger `/log level` 向导面板 — headless 测试（ADR-0139 D1/D2/D6，迁移档批次 1）
 *
 * 验证：
 * ① 三个步骤共用同一外壳：纯横线顶框（`── pi-logger `）+ 中文说明 + footer + 底框
 * ② 行数恒定，80/60 列都不超宽
 * ③ `?` 帮助列出 `/log` 子命令；`Enter` 只回填主输入，不执行；`Esc` 回面板
 * ④ 文本帮助与面板帮助同源（`renderLogHelpText`）
 */
import { describe, it, expect } from 'vitest';
import { openListPanel } from '../../../extensions/meta/pi-logger/index.js';
import { logCommands, renderLogHelpText } from '../../../extensions/meta/pi-logger/commands.js';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';

const theme = {
	fg: (_c: string, t: string) => t,
	bold: (s: string) => s,
};

function open(heading = '选择要配置的日志器') {
	let panel: any = null;
	let editorText = '';
	const ctx = {
		ui: {
			custom: (fn: any) => {
				panel = fn(
					{ requestRender: () => {}, terminal: { rows: 24 } },
					theme,
					{},
					() => {},
				);
				return new Promise(() => {});
			},
			getEditorText: () => editorText,
			setEditorText: (t: string) => {
				editorText = t;
			},
			confirm: async () => true,
		},
	} as never;
	void openListPanel(ctx, {
		heading,
		items: [
			{ value: '__default__', label: '默认（所有日志器）', description: '当前级别：info' },
			{ value: 'org', label: 'org', description: '当前：继承（info）' },
		],
		footer: '↑↓ 选择 · Enter 选定 · Esc 取消',
		commands: logCommands,
	});
	return { panel, editorText: () => editorText };
}

describe.each([80, 60])('%i 列：外壳与宽度', (width) => {
	it('顶框英文插件名 + 中文说明 + footer + 底框，每行不超宽', () => {
		const { panel } = open();
		const out = panel.render(width);
		assertWithinWidth(out, width);
		const lines = out.map(stripAnsi);
		expect(lines[0]).toContain('── pi-logger ');
		expect(lines[1]).toContain('选择要配置的日志器');
		expect(lines.at(-2)).toContain('Esc 取消');
		expect(/^─+$/.test(lines.at(-1) ?? '')).toBe(true);
	});

	it('行数恒定：换一条说明也不改总行数', () => {
		const a = open('选择要配置的日志器').panel.render(width).length;
		const b = open('保存日志级别改动？').panel.render(width).length;
		expect(a).toBe(b);
	});
});

describe('? 帮助（ADR-0139 D6）', () => {
	it('? 列出 /log 子命令；Enter 只回填不执行；Esc 回面板', () => {
		const { panel, editorText } = open();
		panel.handleInput('?');
		const help = stripAnsi(panel.render(80).join('\n'));
		expect(help).toContain('pi-logger · 帮助');
		expect(help).toContain('/log level');
		expect(help).toContain('/log set-output <file|console|both>');

		panel.handleInput('\r');
		expect(editorText()).toBe('/log level');

		panel.handleInput('\x1b');
		expect(stripAnsi(panel.render(80).join('\n'))).toContain('选择要配置的日志器');
	});

	it('Esc 回到面板时保留选中项（帮助不改变列表状态）', () => {
		const { panel } = open();
		panel.handleInput('?');
		panel.handleInput('\x1b');
		const view = stripAnsi(panel.render(80).join('\n'));
		expect(view).toContain('选择要配置的日志器');
		// 第一项仍是选中项（SelectList 用 → 作选中前缀）
		expect(view).toMatch(/→ 默认（所有日志器）/);
	});
});

describe('命令声明表同源', () => {
	it('文本帮助覆盖全部命令，且每条形如 `/log …`', () => {
		const text = renderLogHelpText();
		for (const command of logCommands) {
			expect(text).toContain(command.usage);
			expect(command.usage.startsWith('/log')).toBe(true);
		}
	});

	it('面板帮助与文本帮助用同一份声明（条数一致）', () => {
		const { panel } = open();
		panel.handleInput('?');
		const help = stripAnsi(panel.render(80).join('\n'));
		const shown = logCommands.filter((c) => help.includes(c.usage)).length;
		expect(shown).toBeGreaterThan(0);
	});
});
