/**
 * loop 面板迁移 — headless 测试（ADR-0139 D1/D2/D6，B 类收尾）
 *
 * 验证：
 * ① 顶框带插件名（`── loop · 选择循环预设`），2 种宽度不超宽
 * ② footer 的 `Enter 确认` 是 accent，排在导航键之前
 * ③ `?` 打开帮助并列出 `/loop`；Enter 只回填不执行
 * ④ 命令表与文本帮助同源
 */
import { describe, it, expect } from 'vitest';
import { createLoopPresetPanel, withLoopPanelHelp } from '../../../extensions/auto/loop/panel.js';
import { loopCommands, renderLoopHelpText } from '../../../extensions/auto/loop/commands.js';
import { stripAnsi, assertWithinWidth } from '../../../src/tui-testing/index.js';
import type { SelectItem } from '@earendil-works/pi-tui';

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';

const theme: any = {
	fg: (color: string, text: string) => (color === 'accent' ? `${ACCENT}${text}${RESET}` : text),
	bold: (text: string) => text,
};

const items: SelectItem[] = [
	{ value: 'tests', label: '跑测试', description: '每轮跑测试直到通过' },
	{ value: 'self', label: '自检', description: '每轮自检直到没有待修项' },
	{ value: 'custom', label: '自定义', description: '' },
];

function mount() {
	const tui = { terminal: { rows: 30 }, requestRender: () => {} };
	let editor = '';
	let cancelled = false;
	const ui: any = {
		getEditorText: () => editor,
		setEditorText: (t: string) => {
			editor = t;
		},
		confirm: async () => true,
	};
	const panel = createLoopPresetPanel({
		items,
		theme,
		onSelect: () => {},
		onCancel: () => {},
		requestRender: () => {},
	});
	const wrapped: any = withLoopPanelHelp(panel, {
		tui: tui as any,
		theme,
		ui,
		onCancel: () => {
			cancelled = true;
		},
	});
	return { wrapped, editorText: () => editor, wasCancelled: () => cancelled };
}

describe('loop 预设面板', () => {
	it('顶框带插件名，80/40 宽度都不超宽', () => {
		const { wrapped } = mount();
		for (const width of [80, 40]) {
			const lines: string[] = wrapped.render(width);
			expect(stripAnsi(lines[0]!)).toContain('── loop · 选择循环预设');
			assertWithinWidth(lines, width);
		}
	});

	it('窄屏 footer 不折行、底框仍贴底（`truncateToWidth` 兜底）', () => {
		// 宽度 < footer 文案宽度时，裸 Text 会把 `Enter 确认 · ↑↓ 选择 · Esc 取消` 折成两行，
		// 底框被挤走（docs/ui/template-ui/AGENTS.md 第 4 条要求每行 truncateToWidth 包裹）。
		for (const width of [40, 30, 24, 20]) {
			const lines: string[] = mount().wrapped.render(width);
			assertWithinWidth(lines, width);
			const plain = lines.map(stripAnsi);
			expect(plain.at(-1)!.trim(), `width=${width} 底框应仍是最后一行`).toMatch(/^─+$/);
			// 折行时倒数第二行只剩前半句（`Enter 确认 · ↑↓ 选`），折出的第二行占掉底框位置
			expect(plain.at(-2)!, `width=${width} footer 应紧贴底框`).toContain('Enter 确认');
			expect(plain.filter((l) => l.includes('Enter 确认')).length).toBe(1);
		}
	});

	it('footer 的 `Enter 确认` 是 accent，且在导航键之前，紧贴底框', () => {
		const { wrapped } = mount();
		const lines: string[] = wrapped.render(80);
		const footer = lines.find((l) => stripAnsi(l).includes('Enter 确认'))!;
		// footer 自截断组件带一个前导空格（与 `presetListPanel` 的 `panelFooter` 同口径）
		expect(footer).toContain(`${ACCENT} Enter 确认`);
		expect(footer.indexOf('Enter 确认')).toBeLessThan(footer.indexOf('Esc 取消'));
		// 底框必须是最后一行，footer 紧贴其上一行（`? 帮助` 提示按该行注入）
		expect(stripAnsi(lines.at(-1)!).trim()).toMatch(/^─+$/);
		expect(stripAnsi(lines.at(-2)!)).toContain('Enter 确认');
	});

	it('`?` 打开帮助、列出 `/loop`；Enter 只回填不执行', async () => {
		const { wrapped, editorText, wasCancelled } = mount();
		wrapped.handleInput('?');
		const help = stripAnsi(wrapped.render(80).join('\n'));
		for (const command of loopCommands) expect(help).toContain(command.usage);
		expect(wasCancelled()).toBe(false);

		wrapped.handleInput('\r');
		await new Promise((r) => setTimeout(r, 0));
		expect(editorText()).toBe('/loop');
		expect(wasCancelled()).toBe(true);
	});
});

describe('状态栏与确认文案', () => {
	it('跳出条件的摘要回落为中文（状态栏可见）', async () => {
		const { summarizeCondition } = await import('../../../extensions/auto/loop/index.js');
		expect(summarizeCondition('tests')).toBe('测试全部通过');
		expect(summarizeCondition('self')).toBe('任务已完成');
		expect(summarizeCondition('custom')).toBe('自定义条件');
	});
});

describe('命令表同源', () => {
	it('文本帮助覆盖全部命令', () => {
		const text = renderLoopHelpText();
		for (const command of loopCommands) expect(text).toContain(command.usage);
	});
});
