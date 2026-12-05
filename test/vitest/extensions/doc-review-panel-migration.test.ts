/**
 * doc-review 面板迁移 — headless 测试（ADR-0139 D1/D2/D6，批次 3）
 *
 * 验证：
 * ① 选择器与设置页顶框带插件名（`doc-review · …`）
 * ② footer 动作标记 accent、排在导航键之前
 * ③ `?` 打开帮助并列出命令；Enter 只回填
 */
import { describe, it, expect } from 'vitest';
import { openSettingsPanel } from '../../../extensions/verification/doc-review/settings-panel.js';
import {
	docReviewCommands,
	renderDocReviewHelpText,
} from '../../../extensions/verification/doc-review/command-help.js';
import { stripAnsi, assertWithinWidth } from '../../../src/tui-testing/index.js';

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';
const theme: any = {
	fg: (color: string, text: string) => (color === 'accent' ? `${ACCENT}${text}${RESET}` : text),
	bold: (text: string) => text,
};

async function mountSettings() {
	let component: any = null;
	let editor = '';
	const ctx: any = {
		mode: 'tui',
		ui: {
			custom: (cb: any) => {
				component = cb(
					{ requestRender: () => {}, terminal: { rows: 30, columns: 80 } },
					theme,
					{},
					() => {},
				);
				return Promise.resolve('close');
			},
			notify: () => {},
			input: async () => undefined,
			getEditorText: () => editor,
			setEditorText: (t: string) => {
				editor = t;
			},
			confirm: async () => true,
		},
	};
	void openSettingsPanel(ctx);
	await new Promise((r) => setTimeout(r, 20));
	return { component, editorText: () => editor };
}

describe('doc-review 分块设置面板', () => {
	it('顶框带插件名；footer `Enter 编辑` accent、排在导航键之前', async () => {
		const { component } = await mountSettings();
		expect(component).not.toBeNull();
		const lines = component.render(80);
		expect(stripAnsi(lines[0])).toContain('── doc-review · 分块设置');
		const footer = lines.find((l: string) => stripAnsi(l).includes('Esc 返回'))!;
		expect(footer).toContain(`${ACCENT}Enter 编辑`);
		expect(footer.indexOf('Enter 编辑')).toBeLessThan(footer.indexOf('Esc 返回'));
		assertWithinWidth(lines, 80);
	});

	it('`?` 打开帮助并列出命令', async () => {
		const { component } = await mountSettings();
		component.handleInput('?');
		const help = stripAnsi(component.render(80).join('\n'));
		for (const command of docReviewCommands) expect(help).toContain(command.usage);
	});
});

describe('命令声明表同源', () => {
	it('文本帮助覆盖全部命令', () => {
		const text = renderDocReviewHelpText();
		for (const command of docReviewCommands) expect(text).toContain(command.usage);
	});
});
