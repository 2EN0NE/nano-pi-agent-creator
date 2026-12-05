/**
 * `f1HelpAvailable()` —— 输入态面板 `F1` 帮助的唯一闸门。
 *
 * SPEC-0003 C6 的验收要求 headless 覆盖「不可用 / 未知 / **键位冲突**」三条都不得宣称
 * `F1 帮助`。前两条由 `plugin-help.test.ts` 用 `inputHelpAvailable: false / 未表态` 覆盖；
 * 第三条只能经本函数触发（读全局键位表），故这里 mock `getKeybindings` 覆盖冲突分支。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const bindings = vi.hoisted(() => ({ value: {} as Record<string, string | string[]> }));

vi.mock('@earendil-works/pi-tui', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@earendil-works/pi-tui')>();
	return {
		...actual,
		getKeybindings: () => ({ getResolvedBindings: () => bindings.value }),
	};
});

import { f1HelpAvailable, withPluginHelp } from '../../../extensions/meta/pi-tui-helpers/api.js';

beforeEach(() => {
	bindings.value = {};
});

describe('f1HelpAvailable：键位冲突判定', () => {
	it('没有任何动作占用 f1（含空值/多值混合）→ 可用', () => {
		bindings.value = {
			'tui.editor.cursorLeft': ['left', 'ctrl+b'],
			'tui.editor.jumpForward': 'ctrl+]',
			'app.empty.action': [],
		};
		expect(f1HelpAvailable()).toBe(true);
	});

	it('任一动作把 f1 绑走 → 不可用（即便它不是帮助动作）', () => {
		bindings.value = {
			'tui.editor.historyPrevious': ['f1'],
			'app.other': 'ctrl+o',
		};
		expect(f1HelpAvailable()).toBe(false);
	});
});

describe('f1HelpAvailable 与面板接线：冲突时不得冒充 F1 帮助', () => {
	function mount() {
		const forwarded: string[] = [];
		const panel = withPluginHelp(
			{
				render: () => ['── 面板', '内容行', 'Esc 关闭'],
				invalidate() {},
				handleInput: (data: string) => forwarded.push(data),
			},
			{
				commands: [{ usage: '/x', description: '演示' }],
				input: true,
				// 真实接线方式：面板不自己猜，一律问 f1HelpAvailable()
				inputHelpAvailable: f1HelpAvailable(),
				rows: () => 24,
				refresh() {},
				accent: (s) => s,
				ui: {
					getEditorText: () => '',
					setEditorText: () => {},
					confirm: async () => true,
				},
				close() {},
			},
		);
		return { panel, forwarded };
	}

	it('f1 被占用时：footer 换成静态替代路径，F1 交回面板（不打开帮助）', () => {
		bindings.value = { 'app.some.action': 'f1' };
		const { panel, forwarded } = mount();
		const view = panel.render(100).join('\n');
		expect(view).not.toContain('F1 帮助');
		expect(view).toContain('面板内帮助不可用');
		panel.handleInput('\x1bOP');
		expect(forwarded).toEqual(['\x1bOP']);
	});

	it('f1 空闲时：footer 显示 F1 帮助并可打开', () => {
		const { panel, forwarded } = mount();
		expect(panel.render(100).join('\n')).toContain('F1 帮助');
		panel.handleInput('\x1bOP');
		expect(forwarded).toEqual([]);
		expect(panel.render(100).join('\n')).toContain('/x');
	});
});
