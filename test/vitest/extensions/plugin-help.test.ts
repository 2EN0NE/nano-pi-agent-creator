import { describe, expect, it, vi } from 'vitest';
import { modelTakeoverLabel, withPluginHelp } from '../../../extensions/meta/pi-tui-helpers/api.js';

import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';

it('接管动效只改变颜色，无色时仍保留文字', () => {
	const a = modelTakeoverLabel('模型接管', 0, 'truecolor');
	const b = modelTakeoverLabel('模型接管', 190, 'truecolor');
	if (process.env.NO_COLOR === undefined) expect(a).not.toBe(b);
	expect(stripTerminalSequences(a)).toBe('模型接管');
	expect(stripTerminalSequences(b)).toBe('模型接管');
	expect(visibleWidth(a)).toBe(visibleWidth(b));
	expect(modelTakeoverLabel('仅记录', 190, 'truecolor')).toBe('仅记录');
	expect(modelTakeoverLabel('模型接管', 190)).toBe('模型接管');
});

describe('插件内帮助', () => {
	it('取消替换草稿会留在帮助；Esc 恢复原视图', async () => {
		const fill = vi.fn();
		const close = vi.fn();
		const confirm = vi.fn().mockResolvedValue(false);
		const panel = withPluginHelp(
			{ render: () => ['── original', '> 原选中项', 'Esc 返回', '────'], invalidate() {} },
			{
				commands: [{ usage: '/ui-decision', description: '总控' }],
				rows: () => 12,
				refresh() {},
				accent: (s) => s,
				ui: { getEditorText: () => '原草稿', setEditorText: fill, confirm },
				close,
			},
		);
		panel.handleInput('?');
		panel.handleInput('\r');
		await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
		expect(panel.render(48).join('\n')).toContain('/ui-decision');
		expect(fill).not.toHaveBeenCalled();
		expect(close).not.toHaveBeenCalled();
		panel.handleInput('\x1b');
		expect(panel.render(48).join('\n')).toContain('> 原选中项');
	});
	it('输入态保留问号和 Tab，F1 打开，Enter 仅回填命令前缀', async () => {
		const input = vi.fn();
		const fill = vi.fn();
		const panel = withPluginHelp(
			{ render: () => ['normal'], invalidate() {}, handleInput: input },
			{
				commands: [{ usage: '/btw <问题>', draft: '/btw ', description: 'btw 面板' }],
				input: true,
				inputHelpAvailable: true,
				rows: () => 12,
				refresh() {},
				accent: (s) => s,
				ui: { getEditorText: () => '', setEditorText: fill, confirm: async () => false },
				close() {},
			},
		);
		panel.handleInput('?');
		panel.handleInput('\t');
		expect(input.mock.calls).toEqual([['?'], ['\t']]);
		panel.handleInput('\x1bOP');
		expect(panel.render(48).join('\n')).toContain('/btw <问题>');
		panel.handleInput('\r');
		await vi.waitFor(() => expect(fill).toHaveBeenCalledExactlyOnceWith('/btw '));
	});
	it('F1 不可用/冲突时改为静态提示，不显示 F1 帮助（ADR-0139 D6 / SPEC-0003 C6）', () => {
		const input = vi.fn();
		const panel = withPluginHelp(
			{ render: () => ['normal', 'Esc 关闭'], invalidate() {}, handleInput: input },
			{
				commands: [{ usage: '/btw <问题>', description: 'btw 面板' }],
				input: true,
				inputHelpAvailable: false,
				rows: () => 12,
				refresh() {},
				accent: (s) => s,
				ui: { getEditorText: () => '', setEditorText: vi.fn(), confirm: async () => false },
				close() {},
			},
		);
		// 宽终端下完整可见；窄终端只允许截断（不允许静默变回 `F1 帮助`）
		const view = stripTerminalSequences(panel.render(100).join('\n'));
		expect(view).not.toContain('F1 帮助');
		expect(view).toContain('面板内帮助不可用；返回主输入栏后可用 / 查找命令');
		expect(stripTerminalSequences(panel.render(40)[0] ?? '')).toContain('面板内帮助不可用');
		// 键位不被吞：F1 与 `?` 都交给面板自己
		panel.handleInput('?');
		panel.handleInput('\x1bOP');
		expect(input.mock.calls).toEqual([['?'], ['\x1bOP']]);
	});
	it('未表态（未确认 F1 可达）也不得宣称 F1 帮助，键位交回面板', () => {
		const input = vi.fn();
		const panel = withPluginHelp(
			{ render: () => ['normal', 'Esc 关闭'], invalidate() {}, handleInput: input },
			{
				commands: [{ usage: '/tools', description: '工具' }],
				// 没传 inputHelpAvailable：不能默认当成「F1 可用」
				input: true,
				rows: () => 12,
				refresh() {},
				accent: (s) => s,
				ui: { getEditorText: () => '', setEditorText: vi.fn(), confirm: async () => false },
				close() {},
			},
		);
		const view = stripTerminalSequences(panel.render(100).join('\n'));
		expect(view).not.toContain('F1 帮助');
		expect(view).toContain('面板内帮助不可用');
		panel.handleInput('\x1bOP');
		expect(input.mock.calls).toEqual([['\x1bOP']]);
	});
	it('beforeFill 拒绝时不开面板外动作：不回填、不关闭、帮助仍开着（防静默丢内容）', async () => {
		const fill = vi.fn();
		const close = vi.fn();
		const beforeFill = vi.fn().mockResolvedValue(false);
		const panel = withPluginHelp(
			{ render: () => ['── original', 'Esc 返回', '────'], invalidate() {} },
			{
				commands: [{ usage: '/answer', description: '逐项作答' }],
				rows: () => 12,
				refresh() {},
				accent: (s) => s,
				ui: { getEditorText: () => '', setEditorText: fill, confirm: async () => true },
				close,
				beforeFill,
			},
		);
		panel.handleInput('?');
		panel.handleInput('\r');
		await vi.waitFor(() => expect(beforeFill).toHaveBeenCalledOnce());
		expect(fill).not.toHaveBeenCalled();
		expect(close).not.toHaveBeenCalled();
		// 帮助仍开着：用户取消后回到列表继续选
		expect(panel.render(48).join('\n')).toContain('/answer');
	});
	it('beforeFill 放行时才回填并关闭面板', async () => {
		const fill = vi.fn();
		const close = vi.fn();
		const panel = withPluginHelp(
			{ render: () => ['── original', 'Esc 返回', '────'], invalidate() {} },
			{
				commands: [{ usage: '/answer', description: '逐项作答' }],
				rows: () => 12,
				refresh() {},
				accent: (s) => s,
				ui: { getEditorText: () => '', setEditorText: fill, confirm: async () => true },
				close,
				beforeFill: async () => true,
			},
		);
		panel.handleInput('?');
		panel.handleInput('\r');
		await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
		expect(fill).toHaveBeenCalledOnce();
	});
	it('提示与 footer 同色', () => {
		const panel = withPluginHelp(
			{ render: () => ['── 面板', '> 行', 'Esc 返回', '────'], invalidate() {} },
			{
				commands: [{ usage: '/ui-decision', description: '总控' }],
				rows: () => 12,
				refresh() {},
				accent: (s) => `[a]${s}`,
				hintStyle: (s) => `[d]${s}`,
				ui: { getEditorText: () => '', setEditorText: vi.fn(), confirm: async () => false },
				close() {},
			},
		);
		expect(stripTerminalSequences(panel.render(48)[2])).toContain('[d]? 帮助[d] · Esc 返回');
	});
	it('窄屏放不下提示时整条丢弃提示，保留面板自己的退出键位行', () => {
		const footer = '↑↓ 选择 · Enter 选定 · Esc 取消';
		const panel = withPluginHelp(
			{ render: () => ['── 面板', footer, '────'], invalidate() {} },
			{
				commands: [{ usage: '/x', description: '演示' }],
				input: true,
				// 静态替代提示很长（约 25 列），窄屏必然放不下
				inputHelpAvailable: false,
				rows: () => 12,
				refresh() {},
				accent: (s) => s,
				ui: { getEditorText: () => '', setEditorText: vi.fn(), confirm: async () => false },
				close() {},
			},
		);
		const narrow = stripTerminalSequences(panel.render(40)[1] ?? '');
		// 退出键位必须完整存活（截断前插会把 `Esc 取消` 吃掉）
		expect(narrow).toContain('Esc 取消');
		expect(narrow).not.toContain('面板内帮助不可用');
		// 宽终端仍然给提示
		expect(stripTerminalSequences(panel.render(90)[1] ?? '')).toContain('面板内帮助不可用');
	});
	it('footer 已被补满整宽时，注入提示不留下行尾省略号', () => {
		// `Container` 的子项会把每行补到整宽（trailing 空白），此前拼接用的是未 trim 的行，
		// 于是 `truncateToWidth` 把尾随空白换成 `…` —— 用户看到行尾莫名多出一个省略号。
		const footer = '  Enter 编辑 · Esc 返回' + ' '.repeat(55);
		const panel = withPluginHelp(
			{ render: () => ['── 面板', footer, '────'], invalidate() {} },
			{
				commands: [{ usage: '/x', description: '演示' }],
				rows: () => 12,
				refresh() {},
				accent: (s) => s,
				hintStyle: (s) => s,
				ui: { getEditorText: () => '', setEditorText: vi.fn(), confirm: async () => false },
				close() {},
			},
		);
		const line = stripTerminalSequences(panel.render(80)[1] ?? '');
		expect(line).toContain('? 帮助 · Enter 编辑 · Esc 返回');
		expect(line).not.toContain('…');
		expect(line.trimEnd().endsWith('Esc 返回')).toBe(true);
	});
});

describe('? 帮助只渲染命令表', () => {
	it('命令条目来自 commands，文本帮助的键位说明不进入帮助面板', () => {
		const panel = withPluginHelp(
			{ render: () => ['── 面板', '内容', 'Esc 关闭', '────'], invalidate() {} },
			{
				commands: [{ usage: '/demo <参数>', description: '演示命令' }],
				rows: () => 12,
				refresh() {},
				accent: (s) => s,
				ui: { getEditorText: () => '', setEditorText: vi.fn(), confirm: async () => false },
				close() {},
			},
		);
		panel.handleInput('?');
		const body = stripTerminalSequences(panel.render(60).join('\n'));
		expect(body).toContain('/demo <参数>');
		expect(body).toContain('演示命令');
		expect(body).not.toContain('面板内：');
		expect(body).not.toContain('Tab 切标签');
		expect(body).toContain('Esc 返回 · Enter 回填 · ↑↓ 选择');
	});
});
