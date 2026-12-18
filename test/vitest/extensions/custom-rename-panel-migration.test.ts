/**
 * custom-rename `/auto-rename` 面板迁移 — headless 测试（ADR-0139 D1/D2/D6，批次 1）
 *
 * 验证：
 * ① 外壳收口：顶框 + 固定高度列表 + footer + 底横线，行数恒定
 * ② 模型不可用时给文字说明（未接 ui-decision 能力位，不做彩色接管）
 * ③ `?` 帮助列出 `/auto-rename`；`Enter` 只回填；`Esc` 回面板
 */
import { describe, it, expect, vi } from 'vitest';
import {
	MockTerminal,
	stripAnsi,
	assertWithinWidth,
	makeMockTheme,
} from '../../../src/tui-testing/index.js';
import {
	RenameSettingsPanel,
	type RenameSettingsDeps,
} from '../../../extensions/tui/custom-rename/src/ui.js';
import { autoRenameCommands } from '../../../extensions/tui/custom-rename/src/commands.js';
import { withPluginHelp } from '../../../extensions/meta/pi-tui-helpers/plugin-help.js';
import type { RenameSessionConfig } from '../../../extensions/tui/custom-rename/src/pure.js';

const MODEL_SPECS = ['deepseek/deepseek-chat', 'stub/stub-model'];

function cfg(overrides: Partial<RenameSessionConfig> = {}): RenameSessionConfig {
	return {
		enabled: true,
		model: { type: 'ref', ref: 'deepseek/deepseek-chat' },
		maxTitleLength: 50,
		thinkingLevel: 'off',
		...overrides,
	};
}

function mount(config = cfg()) {
	const term = new MockTerminal(80, 24);
	const deps: RenameSettingsDeps = {
		getConfig: () => config,
		getModelSpecs: () => MODEL_SPECS,
		applyPatch: vi.fn(() => true),
		notify: vi.fn(),
		onClose: vi.fn(),
	};
	const panel = new RenameSettingsPanel(term as never, makeMockTheme() as never, deps);
	return { panel, deps, term };
}

/**
 * 同上，但 `tui` 同时暴露 `terminal`：`Editor` 的 render 会读 `tui.terminal.rows`，
 * 只有「输入长度」子菜单需要（纯 `MockTerminal` 当不了 TUI）。
 */
function mountWithEditorTerminal(config = cfg()) {
	const term = new MockTerminal(80, 24);
	const deps: RenameSettingsDeps = {
		getConfig: () => config,
		getModelSpecs: () => MODEL_SPECS,
		applyPatch: vi.fn(() => true),
		notify: vi.fn(),
		onClose: vi.fn(),
	};
	const tui = { terminal: term, requestRender: () => {} };
	const panel = new RenameSettingsPanel(tui as never, makeMockTheme() as never, deps);
	return { panel, deps, term };
}

const text = (panel: RenameSettingsPanel, width = 80) => panel.render(width).map(stripAnsi);

describe.each([80, 60])('%i 列：外壳收口', (width) => {
	it('顶框 + footer + 底横线，每行不超宽', () => {
		const { panel } = mount();
		const out = panel.render(width);
		assertWithinWidth(out, width);
		const lines = out.map(stripAnsi);
		expect(lines[0]).toContain('── auto-rename 设置 ');
		expect(lines.at(-2)).toContain('Esc 退出');
		expect(/^─+$/.test(lines.at(-1) ?? '')).toBe(true);
	});

	it('行数恒定：切换配置不改总行数', () => {
		const a = mount(cfg({ enabled: true })).panel.render(width).length;
		const b = mount(cfg({ enabled: false, model: { type: 'ref', ref: '' } })).panel.render(
			width,
		).length;
		expect(a).toBe(b);
	});
});

describe('模型状态说明', () => {
	it('显式模型可用时标「已配置」', () => {
		const { panel } = mount();
		panel.handleInput('\x1b[B'); // 选中「重命名模型」行，description 才显示
		expect(text(panel).join('\n')).toContain('已配置');
	});

	it('显式模型不在可用列表时用文字说明模型不可用（不用颜色接管）', () => {
		const { panel } = mount(cfg({ model: { type: 'ref', ref: 'gone/model' } }));
		panel.handleInput('\x1b[B');
		const joined = text(panel).join('\n');
		expect(joined).toContain('模型不可用：gone/model');
	});

	it('跟随当前模型时不指定，无不可用提示', () => {
		const { panel } = mount(cfg({ model: { type: 'ref', ref: '' } }));
		panel.handleInput('\x1b[B');
		const joined = text(panel).join('\n');
		expect(joined).toContain('不指定则用会话当前模型');
		expect(joined).not.toContain('模型不可用');
	});
});

describe('? 帮助（ADR-0139 D6）', () => {
	function withHelp() {
		const { panel } = mount();
		let editorText = '';
		let closed = 0;
		const wrapped = withPluginHelp(panel, {
			commands: autoRenameCommands,
			title: 'custom-rename',
			rows: () => 30,
			refresh: () => {},
			accent: (s) => s,
			hintStyle: (s) => s,
			ui: {
				getEditorText: () => editorText,
				setEditorText: (t: string) => {
					editorText = t;
				},
				confirm: async () => true,
			} as never,
			close: () => {
				closed++;
			},
		});
		return { wrapped, editorText: () => editorText, closed: () => closed };
	}

	it('? 打开帮助并列出 /auto-rename', () => {
		const { wrapped } = withHelp();
		wrapped.handleInput('?');
		const help = stripAnsi(wrapped.render(80).join('\n'));
		expect(help).toContain('custom-rename · 帮助');
		expect(help).toContain('/auto-rename');
	});

	it('Enter 只回填命令，不执行也不改配置', () => {
		const { wrapped, editorText, closed } = withHelp();
		wrapped.handleInput('?');
		wrapped.handleInput('\r');
		expect(editorText()).toBe('/auto-rename');
		expect(closed()).toBe(1); // 只关闭面板（回主输入栏），不调业务处理器
	});

	it('Esc 回到面板（帮助不改变设置列表）', () => {
		const { wrapped } = withHelp();
		wrapped.handleInput('?');
		wrapped.handleInput('\x1b');
		expect(stripAnsi(wrapped.render(80).join('\n'))).toContain('重命名模型');
	});
});

describe('文本输入态让出 `?`（ADR-0144 D3）', () => {
	it('「标题最大长度」子菜单切进/切出 `isEditingText()`', () => {
		const { panel } = mount();
		expect(panel.isEditingText()).toBe(false);
		panel.handleInput('\x1b[B'); // → 重命名模型
		panel.handleInput('\x1b[B'); // → 标题最大长度
		panel.handleInput('\r'); // 进入 Editor 子菜单
		expect(panel.isEditingText()).toBe(true);
		panel.handleInput('\x1b'); // Esc 取消 → 回列表
		expect(panel.isEditingText()).toBe(false);
	});

	it('输入态下 `?` 交给面板，不开帮助（ADR-0144 D3 判据）', () => {
		// Editor 的 render 需要真实 TUI 终端，headless 下只验证接线：`?` 必须被转发到面板
		const forwarded: string[] = [];
		let editing = true;
		const wrapped = withPluginHelp(
			{
				render: () => ['── auto-rename 设置 ', '输入数字后回车确认 · Esc 取消', '────'],
				invalidate() {},
				handleInput: (data: string) => forwarded.push(data),
			},
			{
				commands: autoRenameCommands,
				title: 'custom-rename',
				rows: () => 30,
				refresh: () => {},
				accent: (s) => s,
				hintStyle: (s) => s,
				canOpenWhen: () => !editing,
				ui: {
					getEditorText: () => '',
					setEditorText: () => {},
					confirm: async () => true,
				} as never,
				close: () => {},
			},
		);

		wrapped.handleInput('?');
		expect(forwarded).toEqual(['?']);
		expect(stripAnsi(wrapped.render(80).join('\n'))).not.toContain('· 帮助');

		// 退出输入态后恢复：`?` 重新打开帮助
		editing = false;
		wrapped.handleInput('?');
		expect(forwarded).toEqual(['?']);
		expect(stripAnsi(wrapped.render(80).join('\n'))).toContain('custom-rename · 帮助');
	});
});

describe('footer 只列当前真能按的键', () => {
	// 回归：footer 曾无条件写列表页的「修改 · Esc 退出」，进入选模型 / 输入长度的子菜单后
	// `回车`/`Esc` 的语义已经变成「选中 / 返回 / 取消」，提示与真实键位冲突（SPEC-0003 C6）。
	it('列表态：回车/空格 修改 · Esc 退出', () => {
		const { panel } = mount();
		expect(text(panel).at(-2)).toContain('回车/空格 修改 · Esc 退出');
	});

	it('选模型子菜单态：提示改为 Enter 选中 / Esc 返回，退出子菜单后复原', () => {
		const { panel } = mount();
		panel.handleInput('\x1b[B'); // → 重命名模型
		panel.handleInput('\r'); // 进入 SelectList 子菜单
		const opened = text(panel).join('\n');
		expect(opened).toContain('↑↓ 选择 · Enter 选中 · Esc 返回');
		expect(opened).not.toContain('回车/空格 修改 · Esc 退出');

		panel.handleInput('\x1b'); // Esc 退出子菜单
		const back = text(panel).join('\n');
		expect(back).toContain('回车/空格 修改 · Esc 退出');
		expect(back).not.toContain('Enter 选中');
	});

	it('标题长度输入子菜单态：提示改为 Enter 确认 / Esc 取消', () => {
		const { panel } = mountWithEditorTerminal();
		panel.handleInput('\x1b[B'); // → 重命名模型
		panel.handleInput('\x1b[B'); // → 标题最大长度
		panel.handleInput('\r'); // 进入 Editor
		const lines = text(panel);
		expect(lines.at(-2)).toContain('Enter 确认 · Esc 取消');
		expect(lines.join('\n')).not.toContain('回车/空格 修改');
	});
});

describe('Kitty Esc 兼容（票 06）', () => {
	it('长度输入子菜单按 Kitty Esc 序列取消并回列表，不关闭面板', () => {
		const { panel, deps } = mountWithEditorTerminal();
		panel.handleInput('\x1b[B');
		panel.handleInput('\x1b[B');
		panel.handleInput('\r'); // 进入标题最大长度子菜单
		panel.handleInput('\x1b[27u'); // Kitty Esc
		const view = stripAnsi(panel.render(80).join('\n'));
		expect(view).toContain('自动重命名');
		expect(deps.onClose).not.toHaveBeenCalled();
	});
});
