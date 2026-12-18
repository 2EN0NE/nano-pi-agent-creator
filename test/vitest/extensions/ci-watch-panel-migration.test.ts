/**
 * ci-watch 面板迁移 — headless 测试（ADR-0139 D1/D2/D6，迁移档批次 2）
 *
 * 验证：
 * ① footer 的 `Enter 选择` 是 accent + 显式文字，排在导航键之前
 * ② `?` 帮助列出 `/ci-watch` 两条用法；Enter 只回填
 * ③ 帮助里不暗示「重跑」（该插件没有这个能力）
 */
import { describe, it, expect } from 'vitest';
import { makeCiWatchPanel } from '../../../extensions/verification/ci-watch/src/index.js';
import {
	ciWatchCommands,
	renderCiWatchHelpText,
} from '../../../extensions/verification/ci-watch/src/commands.js';
import { stripAnsi } from '../../../src/tui-testing/index.js';

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';

const theme: any = {
	fg: (color: string, text: string) => (color === 'accent' ? `${ACCENT}${text}${RESET}` : text),
	bold: (text: string) => text,
};

function mount() {
	let component: any = null;
	let editor = '';
	const ctx: any = {
		hasUI: true,
		ui: {
			custom: (cb: any) => {
				component = cb(
					{ requestRender: () => {}, terminal: { rows: 30, columns: 80 } },
					theme,
					{},
					() => {},
				);
			},
			notify: () => {},
			getEditorText: () => editor,
			setEditorText: (t: string) => {
				editor = t;
			},
			confirm: async () => true,
		},
	};
	const state: any = {
		autoMode: false,
		pollConfig: { minMs: 5000, maxMs: 30000, stepMs: 5000 },
		pollConfigExpanded: false,
		menuValue: null,
		monitoringStatus: null,
		autoMaxWaitMs: 900000,
	};
	makeCiWatchPanel(ctx, state, null, true, {} as never);
	return { component, state, editorText: () => editor };
}

describe('ci-watch 面板', () => {
	it('footer 的 `Enter 选择` 是 accent + 显式文字', () => {
		const { component } = mount();
		const footer = component.render(80).at(-2) ?? '';
		expect(footer).toContain(`${ACCENT}Enter 选择`);
		expect(footer.indexOf('Enter 选择')).toBeLessThan(footer.indexOf('Esc 关闭'));
	});

	it('`?` 列出两条用法；Enter 只回填不执行', () => {
		const { component, editorText } = mount();
		component.handleInput('?');
		const help = stripAnsi(component.render(80).join('\n'));
		for (const command of ciWatchCommands) expect(help).toContain(command.usage);
		component.handleInput('\r');
		expect(editorText()).toBe('/ci-watch');
	});

	it('footer 提示与实际按键统一为 Ctrl+Shift+O，Kitty 序列可展开配置', () => {
		const { component, state } = mount();
		const footer = stripAnsi(component.render(80).at(-2) ?? '');
		expect(footer).toContain('Ctrl+Shift+O');
		expect(footer).not.toContain('Ctrl+O');
		expect(renderCiWatchHelpText()).toContain('Ctrl+Shift+O');
		expect(state.pollConfigExpanded).toBe(false);
		component.handleInput('\x1b[111;6u');
		expect(state.pollConfigExpanded).toBe(true);
	});

	it('帮助里没有「重跑」暗示（插件无此能力）', () => {
		const text = renderCiWatchHelpText();
		expect(text).not.toContain('重跑');
		expect(text).not.toContain('rerun');
	});
});
