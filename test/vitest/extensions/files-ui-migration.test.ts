/**
 * files 插件 TUI 迁移 — headless 测试（ADR-0139 D1/D2/D6，迁移档批次 2）
 *
 * 验证：
 * ① 文件选择器：搜索常驻 → 用 `F1` 打开帮助（`?` 仍是文字）；footer 动作标记 accent
 * ② 空态与页脚中文；动作选择器写清外部去向（Finder / 系统默认程序 / 外部编辑器）
 * ③ 动作选择器 `?` 列出 /files、/diff、/changes
 */
import { describe, it, expect } from 'vitest';
import { showFileSelector, showActionSelector } from '../../../extensions/tui/files/ui.js';
import { filesCommands } from '../../../extensions/tui/files/commands.js';
import { stripAnsi, assertWithinWidth } from '../../../src/tui-testing/index.js';

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';

const theme: any = {
	fg: (color: string, text: string) => (color === 'accent' ? `${ACCENT}${text}${RESET}` : text),
	bold: (text: string) => text,
};

// 面板会向键位表问 `f1` 是否被占用（`f1HelpAvailable`）；空表 = 无冲突
const keybindings = { matches: () => false, getResolvedBindings: () => ({}) };

function mountSelector(files: any[]) {
	let component: any = null;
	const ctx: any = {
		hasUI: true,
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
			notify: () => {},
			getEditorText: () => '',
			setEditorText: () => {},
			confirm: async () => true,
		},
	};
	void showFileSelector(ctx, files);
	return component;
}

function mountActions() {
	let component: any = null;
	const ctx: any = {
		hasUI: true,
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
			notify: () => {},
			getEditorText: () => '',
			setEditorText: () => {},
			confirm: async () => true,
		},
	};
	void showActionSelector(ctx, {
		canQuickLook: true,
		canEdit: true,
		canViewChanges: true,
		canFileDiff: false,
	});
	return component;
}

const sampleFiles = [
	{ canonicalPath: '/tmp/a.ts', displayPath: 'a.ts', isDirectory: false, isTracked: true },
	{ canonicalPath: '/tmp/dir', displayPath: 'dir/', isDirectory: true, isTracked: false },
] as any;

describe('文件选择器', () => {
	it('80/60 列不超宽，footer 动作标记是 accent + 显式文字', () => {
		const component = mountSelector(sampleFiles);
		for (const width of [80, 60]) {
			assertWithinWidth([...component.render(width)], width);
		}
		const footer = component.render(80).at(-2) ?? '';
		expect(footer).toContain(`${ACCENT}Space 多选`);
		expect(footer).toContain(`${ACCENT}Enter 确认`);
	});

	it('`?` 是文字（进搜索框），`F1` 才打开帮助并列出 /files', () => {
		const component = mountSelector(sampleFiles);
		component.handleInput('?');
		expect(stripAnsi(component.render(80).join('\n'))).not.toContain('files · 帮助');

		component.handleInput('\x1b[11~'); // F1
		const help = stripAnsi(component.render(80).join('\n'));
		expect(help).toContain('files · 帮助');
		expect(help).toContain('/files');
	});

	it('空态是中文', () => {
		const component = mountSelector([]);
		expect(stripAnsi(component.render(80).join('\n'))).toContain('没有匹配的文件');
	});
});

describe('动作选择器', () => {
	it('顶框用插件名（只有一个 ── 前缀），外部去向写清楚', () => {
		const component = mountActions();
		const lines = component.render(80).map(stripAnsi);
		const view = lines.join('\n');
		expect(view).toContain('files · 动作');
		// TitleBar 自己会拼 `── 标题 `：重复前缀会渲染成 `── ── files · 动作`
		expect(lines[0]?.trimEnd().startsWith('── files · 动作 ')).toBe(true);
		expect(lines[0]).not.toContain('── ──');
		expect(view).toContain('在文件管理器中显示');
		expect(view).toContain('用系统默认程序打开');
		expect(view).toContain('用外部编辑器打开');
	});

	it('footer 的 `Enter 执行所选动作` 是 accent；`?` 列出三条命令', () => {
		const component = mountActions();
		const footer = component.render(80).at(-2) ?? '';
		expect(footer).toContain(`${ACCENT}Enter 执行所选动作`);

		component.handleInput('?');
		const help = stripAnsi(component.render(80).join('\n'));
		for (const command of filesCommands) expect(help).toContain(command.usage);
	});
});

describe('diff 面板', () => {
	it('长 diff 收进视口、可滚动到末行，且每行不超宽', async () => {
		const content = Array.from({ length: 50 }, (_, i) => `+line ${i + 1}`).join('\n');
		const { showDiffInPiPanel } = await import('../../../extensions/tui/files/ui.js');
		let component: any = null;
		const ctx: any = {
			hasUI: true,
			ui: {
				custom: (cb: any) => {
					component = cb(
						{ requestRender: () => {}, terminal: { rows: 12, columns: 80 } },
						theme,
						keybindings,
						() => {},
					);
					return Promise.resolve(null);
				},
				notify: () => {},
				getEditorText: () => '',
				setEditorText: () => {},
				confirm: async () => true,
			},
		};
		void showDiffInPiPanel(ctx, 'files · diff', content);
		const lines = component.render(60);
		// 面板实得 = rows − 4（editor dock 占用），渲染总高不得超过它，否则底框/退出提示会被裁掉
		expect(lines.length).toBeLessThanOrEqual(12 - 4);
		assertWithinWidth(lines, 60);
		expect(stripAnsi(lines[0] ?? '')).toContain('files · diff');
		expect(stripAnsi(lines.at(-2) ?? '')).toContain('q/Esc 关闭');
		for (let i = 0; i < 60; i += 1) component.handleInput('\u001b[B');
		const bottom = component.render(60).map(stripAnsi).join('\n');
		expect(bottom).toContain('line 50');
		expect(bottom).toContain('/ 50 行');
	});

	it('普通 Esc、Kitty Esc 与 q 都能关闭；? 打开公开命令帮助', async () => {
		const { showDiffInPiPanel } = await import('../../../extensions/tui/files/ui.js');
		for (const key of ['\u001b', '\u001b[27u', 'q']) {
			let closed = 0;
			let component: any = null;
			const ctx: any = {
				hasUI: true,
				ui: {
					custom: (cb: any) => {
						component = cb(
							{ requestRender: () => {}, terminal: { rows: 20, columns: 80 } },
							theme,
							keybindings,
							() => {
								closed += 1;
							},
						);
						return Promise.resolve(null);
					},
					notify: () => {},
					getEditorText: () => '',
					setEditorText: () => {},
					confirm: async () => true,
				},
			};
			void showDiffInPiPanel(ctx, 'files · diff', '+a');
			component.handleInput(key);
			expect(closed).toBe(1);
		}
		let component: any = null;
		const ctx: any = {
			hasUI: true,
			ui: {
				custom: (cb: any) => {
					component = cb(
						{ requestRender: () => {}, terminal: { rows: 20, columns: 80 } },
						theme,
						keybindings,
						() => {},
					);
					return Promise.resolve(null);
				},
				notify: () => {},
				getEditorText: () => '',
				setEditorText: () => {},
				confirm: async () => true,
			},
		};
		void showDiffInPiPanel(ctx, 'files · diff', '+a');
		component.handleInput('?');
		const help = stripAnsi(component.render(80).join('\n'));
		expect(help).toContain('files · diff · 帮助');
		expect(help).toContain('/diff');
		expect(help).toContain('/changes');
	});

	it('超宽行按面板宽度换行（不硬截断丢后半段），每行仍不超宽', async () => {
		const { showDiffInPiPanel } = await import('../../../extensions/tui/files/ui.js');
		let component: any = null;
		const ctx: any = {
			hasUI: true,
			ui: {
				custom: (cb: any) => {
					component = cb(
						{ requestRender: () => {}, terminal: { rows: 20, columns: 60 } },
						theme,
						keybindings,
						() => {},
					);
					return Promise.resolve(null);
				},
				notify: () => {},
				getEditorText: () => '',
				setEditorText: () => {},
				confirm: async () => true,
			},
		};
		const longLine = `+${'x'.repeat(150)}END`;
		void showDiffInPiPanel(ctx, 'files · diff', longLine);
		const lines = component.render(60);
		assertWithinWidth(lines, 60);
		const text = lines.map(stripAnsi).join('\n');
		expect(text).toContain('END');
		expect(text).toContain('/ 1 行');
	});
});
