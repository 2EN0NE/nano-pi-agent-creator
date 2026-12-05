/**
 * review 面板迁移 — headless 测试（ADR-0139 D1/D2/D6，批次 3）
 *
 * 验证：
 * ① 面板顶框带插件名（`review · …`），footer 动作标记 accent 且排在导航键之前
 * ② `?`（或搜索态下 `F1`）打开帮助并列出命令；Enter 只回填
 * ③ 提交选择器的键位提示中文化
 */
import { describe, it, expect } from 'vitest';
import {
	createTargetSelectorComponent,
	withReviewHelp,
	commitSelectorKeyHint,
	commitSelectorHint,
} from '../../../extensions/verification/review/index';
import {
	reviewCommands,
	renderReviewHelpText,
} from '../../../extensions/verification/review/command-help.js';
import { stripAnsi, assertWithinWidth } from '../../../src/tui-testing/index.js';

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';
const theme: any = {
	fg: (color: string, text: string) => (color === 'accent' ? `${ACCENT}${text}${RESET}` : text),
	bold: (text: string) => text,
};
const items = [
	{ value: 'a', label: '未提交的改动', description: '' },
	{ value: 'b', label: '对比基分支', description: '' },
] as any;

describe('目标选择器', () => {
	it('顶框带插件名；footer accent 动作在前、导航键在后', () => {
		const component = createTargetSelectorComponent({
			items,
			title: '审查目标',
			theme,
			onSelect: () => {},
			onCancel: () => {},
		} as any);
		const lines = component.render(80);
		expect(stripAnsi(lines[0])).toContain('── review · 审查目标');
		const footer = lines.find((l) => stripAnsi(l).includes('Esc 返回'))!;
		expect(footer).toContain(`${ACCENT}Enter 确认`);
		expect(footer.indexOf('Enter 确认')).toBeLessThan(footer.indexOf('Esc 返回'));
		assertWithinWidth(lines, 80);
	});

	it('`?` 打开帮助、列出命令，Enter 只回填（复用生产接线 withReviewHelp）', async () => {
		const panel = createTargetSelectorComponent({
			items,
			title: '审查目标',
			theme,
			onSelect: () => {},
			onCancel: () => {},
		} as any);
		let editor = '';
		let closed = false;
		const ui: any = {
			getEditorText: () => editor,
			setEditorText: (t: string) => {
				editor = t;
			},
			confirm: async () => true,
		};
		const wrapped: any = withReviewHelp(panel, {
			ui,
			theme,
			done: () => {
				closed = true;
			},
			refresh: () => {},
			rows: () => 30,
		});

		wrapped.handleInput('?');
		const help = stripAnsi(wrapped.render(80).join('\n'));
		for (const command of reviewCommands) expect(help).toContain(command.usage);

		wrapped.handleInput('\r');
		await new Promise((r) => setTimeout(r, 0));
		expect(editor).toBe('/review');
		expect(closed).toBe(true);
	});
});

describe('提交选择器键位提示', () => {
	it('中文化且动作在前', () => {
		expect(commitSelectorHint('single')).toContain('审查这一条提交');
		expect(commitSelectorKeyHint('more')).toContain('Enter 选中');
		expect(commitSelectorKeyHint('more')).not.toContain('回车');
	});
});

describe('命令声明表同源', () => {
	it('文本帮助覆盖全部命令', () => {
		const text = renderReviewHelpText();
		for (const command of reviewCommands) expect(text).toContain(command.usage);
	});
	it('Enter 只回填不执行（命令都是 `/` 前缀）', () => {
		for (const command of reviewCommands) expect(command.usage.startsWith('/')).toBe(true);
	});
});
