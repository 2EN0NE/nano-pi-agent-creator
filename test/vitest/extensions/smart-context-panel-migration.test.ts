/**
 * smart-context 装配面板迁移 — headless 测试（ADR-0139 D1/D2/D6，批次 1）
 *
 * 验证：
 * ① 状态词统一为「已启用 / 已停用 / 自动」，不再出现 on/off
 * ② 命令等价操作在 footer 里 accent + 显式文字（Space 装配开关、p 钉住/解除）
 * ③ `?` 帮助列出 `/smart-context` 子命令；`Enter` 只回填；`Esc` 回面板
 * ④ 面板行数恒定（PANEL_ROWS），提示注入固定键位行
 */
import { describe, it, expect } from 'vitest';
import {
	AssemblyPanel,
	PANEL_ROWS,
} from '../../../extensions/context/smart-context/src/assembly/panel.js';
import { smartContextCommands } from '../../../extensions/context/smart-context/src/assembly/commands.js';
import { withPluginHelp } from '../../../extensions/meta/pi-tui-helpers/plugin-help.js';
import { stripAnsi } from '../../../src/tui-testing/index.js';

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';

function theme(marked = false) {
	return {
		fg: (color: string, text: string) =>
			marked && color === 'accent' ? `${ACCENT}${text}${RESET}` : text,
		dim: (text: string) => text,
	};
}

function makePanel(marked = false) {
	const calls = { toggles: 0, pins: [] as string[], done: 0 };
	const panel = new AssemblyPanel({
		records: [],
		config: {
			path: '/tmp/mapping.json',
			lines: 12,
			enabled: true,
			warmupEnabled: false,
			compressionEnabled: true,
			pin: null,
			deciders: ['rule', 'classifier'],
			minConfidence: 0.5,
		},
		theme: theme(marked) as never,
		actions: {
			toggleAssembly: () => {
				calls.toggles++;
			},
			toggleWarmup: () => {},
			toggleCompression: () => {},
			pin: (id: string) => calls.pins.push(id),
			unpin: () => calls.pins.push('<unpin>'),
			reresolve: () => {},
			openPackFile: () => {},
		},
		done: () => {
			calls.done++;
		},
	});
	return { panel, calls };
}

const text = (panel: AssemblyPanel, width = 90) => panel.render(width).map(stripAnsi);

describe('状态词与动作标记', () => {
	it('当前行用「已启用 / 已停用 / 自动」，不含 on/off/auto', () => {
		const joined = text(makePanel().panel).join('\n');
		expect(joined).toContain('已启用');
		expect(joined).toContain('自动');
		expect(joined).not.toMatch(/\bon\b|\boff\b|\bauto\b/);
	});

	it('命令等价操作在 footer 里 accent + 显式文字', () => {
		const { panel } = makePanel(true);
		const lines = panel.render(90);
		const footer = lines[PANEL_ROWS - 1] ?? '';
		expect(footer).toContain(`${ACCENT}Space 装配开关`);
		expect(footer).toContain(`${ACCENT}p 钉住/解除`);
	});

	it('行数恒定：PANEL_ROWS', () => {
		const { panel } = makePanel();
		expect(panel.render(90).length).toBe(PANEL_ROWS);
		panel.handleInput('\x1b[B');
		expect(panel.render(90).length).toBe(PANEL_ROWS);
	});
});

describe('? 帮助（ADR-0139 D6）', () => {
	function withHelp() {
		const { panel, calls } = makePanel();
		let editorText = '';
		const wrapped = withPluginHelp(panel, {
			commands: smartContextCommands,
			title: 'smart-context',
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
			close: () => {},
			footer: () => PANEL_ROWS - 1,
		});
		return { wrapped, calls, editorText: () => editorText };
	}

	it('提示注入键位行（PANEL_ROWS-1），不落到补白上', () => {
		const { wrapped } = withHelp();
		const footer = wrapped.render(90)[PANEL_ROWS - 1] ?? '';
		expect(footer).toContain('? 帮助');
	});

	it('80 列放不下提示时提示让位，键位行本身完整（`Esc 返回` 不被截掉）', () => {
		const { wrapped } = withHelp();
		const footer = stripAnsi(wrapped.render(80)[PANEL_ROWS - 1] ?? '');
		expect(footer).toContain('Esc 返回');
		expect(footer).toContain('Space 装配开关');
		expect(footer).not.toContain('? 帮助');
	});

	it('`?` 列出全部子命令；`Enter` 只回填；`Esc` 回面板', () => {
		const { wrapped, editorText } = withHelp();
		wrapped.handleInput('?');
		const help = stripAnsi(wrapped.render(90).join('\n'));
		expect(help).toContain('/smart-context pin <packId>');
		expect(help).toContain('/smart-context compression on|off');

		wrapped.handleInput('\r');
		expect(editorText()).toBe('/smart-context');

		wrapped.handleInput('\x1b');
		expect(stripAnsi(wrapped.render(90).join('\n'))).toContain('装配');
	});

	it('帮助打开时 Space 不切换装配开关', () => {
		const { wrapped, calls } = withHelp();
		wrapped.handleInput('?');
		wrapped.handleInput(' ');
		expect(calls.toggles).toBe(0);
	});
});
