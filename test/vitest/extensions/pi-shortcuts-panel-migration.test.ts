/**
 * pi-shortcuts 面板迁移 — headless 测试（ADR-0139 D1/D2/D6，批次 1）
 *
 * 验证：
 * ① editor：列表态 `Enter 编辑` 是 accent + 显式文字；结果三态用颜色区分（成功/冲突/提示）
 * ② editor：`?` 打开帮助（列表态），编辑态（自由输入）让出 `?`
 * ③ palette：`?` 打开帮助；若某插件把 `?` 注册成子键，快捷键优先
 */
import { describe, it, expect } from 'vitest';
import { showEditor } from '../../../extensions/meta/pi-shortcuts/ui/editor.ts';
import { showPalette } from '../../../extensions/meta/pi-shortcuts/ui/palette.ts';
import { ShortcutRegistry } from '../../../extensions/meta/pi-shortcuts/core/registry.ts';
import { shortcutsCommands } from '../../../extensions/meta/pi-shortcuts/commands.ts';
import { stripAnsi } from '../../../src/tui-testing/index.ts';

/**
 * 真实 ANSI 色码（零可见宽度）：假标记（`[A]…[/A]`）会改变行长、被 Container 折行，
 * 断言就落在错误行上。用颜色码断言「哪一段是 accent / success / error」。
 */
const ACCENT = '\x1b[35m';
const SUCCESS = '\x1b[32m';
const ERROR = '\x1b[31m';
const RESET = '\x1b[0m';

function markTheme(): any {
	const wrap = (code: string) => (text: string) => `${code}${text}${RESET}`;
	return {
		fg: (color: string, text: string) => {
			if (color === 'accent') return wrap(ACCENT)(text);
			if (color === 'success') return wrap(SUCCESS)(text);
			if (color === 'error') return wrap(ERROR)(text);
			return text;
		},
		bg: (_c: string, text: string) => text,
		bold: (text: string) => text,
		getFgAnsi: () => '',
		getBgAnsi: () => '',
		getColorMode: () => 'truecolor' as const,
	};
}

function makeRegistry(withQuestionMark = false): ShortcutRegistry {
	const registry = new ShortcutRegistry();
	registry.register({
		name: 'files',
		keys: ['f'],
		description: '文件列表',
		handler: () => {},
	});
	if (withQuestionMark) {
		registry.register({
			name: 'probe',
			keys: ['?'],
			description: '占用问号的插件快捷键',
			handler: () => {},
		});
	}
	return registry;
}

function mockConfigStore(saveOk = true): any {
	let config = { prefixKey: 'alt+.', paletteOnPrefix: true, remap: [] as never[] };
	return {
		get: () => config,
		save: (next: any, _scope: string) => {
			if (saveOk) config = { ...config, ...next };
			return saveOk;
		},
		reload: () => config,
	};
}

function mountEditor(registry: ShortcutRegistry, opts: { theme?: any; saveOk?: boolean } = {}) {
	let component: any = null;
	let editor = '';
	const tui = { requestRender: () => {}, terminal: { rows: 30, columns: 80 } };
	const ctx = {
		hasUI: true,
		ui: {
			custom: (cb: any) => {
				component = cb(tui, opts.theme ?? markTheme(), { matches: () => false }, () => {});
				return Promise.resolve(undefined);
			},
			getEditorText: () => editor,
			setEditorText: (t: string) => {
				editor = t;
			},
			confirm: async () => true,
		},
	} as any;
	void showEditor(ctx, registry, mockConfigStore(opts.saveOk ?? true), () => {});
	return { component, editorText: () => editor };
}

function mountPalette(registry: ShortcutRegistry) {
	let component: any = null;
	const tui = { requestRender: () => {}, terminal: { rows: 24, columns: 80 } };
	const ctx = {
		mode: 'tui',
		ui: {
			custom: (cb: any) => {
				component = cb(tui, markTheme(), { matches: () => false }, () => {});
				return Promise.resolve(undefined);
			},
			getEditorText: () => '',
			setEditorText: () => {},
			confirm: async () => true,
		},
	} as any;
	void showPalette(ctx, registry, 'alt+.');
	return { component };
}

describe('editor：动作标记与结果三态', () => {
	it('列表 footer 里 `Enter 编辑前缀键` 是 accent + 显式文字', () => {
		const { component } = mountEditor(makeRegistry());
		const footer = component.render(80).at(-2) ?? '';
		expect(footer).toContain(`${ACCENT}Enter 编辑前缀键`);
	});

	it('快捷键 Tab 的 footer 标 `Enter 编辑子键`', () => {
		const { component } = mountEditor(makeRegistry());
		component.handleInput('\t');
		const footer = component.render(80).at(-2) ?? '';
		expect(footer).toContain(`${ACCENT}Enter 编辑子键`);
	});

	it('保存成功用 success 色（不是普通提示）', () => {
		const { component } = mountEditor(makeRegistry());
		component.handleInput('\r'); // 编辑前缀键（初始值 alt+.）
		component.handleInput('\r'); // 原样提交 → 保存成功
		const view = component.render(80).join('\n');
		expect(view).toContain(`${SUCCESS}  前缀键已保存到 user 层`);
	});

	it('保存失败用 error 色（不是普通提示）', () => {
		const { component } = mountEditor(makeRegistry(), { saveOk: false });
		component.handleInput('\r'); // 编辑前缀键
		component.handleInput('\r'); // 提交 → 保存失败
		const view = component.render(80).join('\n');
		expect(view).toContain(`${ERROR}  保存失败`);
	});
});

describe('editor：? 帮助', () => {
	it('列表态 `?` 打开帮助并列出 /shortcuts', () => {
		const { component } = mountEditor(makeRegistry());
		component.handleInput('?');
		const help = stripAnsi(component.render(80).join('\n'));
		expect(help).toContain('pi-shortcuts · 帮助');
		expect(help).toContain('/shortcuts');
	});

	it('帮助里 Enter 只回填命令，不执行', () => {
		const { component, editorText } = mountEditor(makeRegistry());
		component.handleInput('?');
		component.handleInput('\r');
		expect(editorText()).toBe('/shortcuts');
	});

	it('编辑态（自由输入）`?` 是文字，不开帮助', () => {
		const { component } = mountEditor(makeRegistry());
		component.handleInput('\r'); // 进入前缀键编辑
		component.handleInput('?');
		const view = stripAnsi(component.render(80).join('\n'));
		expect(view).not.toContain('pi-shortcuts · 帮助');
	});
});

describe('palette：? 帮助与快捷键优先', () => {
	it('没有插件占用 `?` 时，`?` 打开帮助', () => {
		const { component } = mountPalette(makeRegistry());
		component.handleInput('?');
		const help = stripAnsi(component.render(80).join('\n'));
		expect(help).toContain('/shortcuts');
	});

	it('有插件把 `?` 注册成子键时，快捷键优先（不开帮助）', () => {
		const { component } = mountPalette(makeRegistry(true));
		component.handleInput('?');
		const view = stripAnsi(component.render(80).join('\n'));
		expect(view).not.toContain('pi-shortcuts · 帮助');
	});

	it('命令表与帮助同源', () => {
		expect(shortcutsCommands[0].usage).toBe('/shortcuts');
	});
});
