/**
 * pi-rewind 面板迁移 — headless 测试（ADR-0139 D1/D2/D6，批次 3）
 *
 * 验证：
 * ① 回退选择器：顶框 `── pi-rewind · 回退检查点 `、footer `Enter 选择` accent、`?` 帮助
 * ② 检查点存储选择器：中文文案（范围/排序/命名/删除），页脚位置可被帮助注入
 * ③ 命令表与文本帮助同源
 */
import { describe, it, expect, vi } from 'vitest';
import {
	selectCheckpointItem,
	selectCheckpointIndex,
} from '../../../extensions/auto/pi-rewind/commands/rewind';
import {
	CheckpointSelectorComponent,
	type CheckpointSelectorSession,
} from '../../../extensions/auto/pi-rewind/commands/checkpoint-selector';
import {
	renderRewindHelpText,
	rewindCommands,
} from '../../../extensions/auto/pi-rewind/command-help.js';
import { registerCheckpointStorageCommand } from '../../../extensions/auto/pi-rewind/commands/checkpoint';
import { stripAnsi, assertWithinWidth } from '../../../src/tui-testing/index.js';

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';

const theme: any = {
	fg: (color: string, text: string) =>
		color === 'accent' || color === 'border' || color === 'error'
			? `${ACCENT}${text}${RESET}`
			: text,
	bg: (_c: string, text: string) => text,
	bold: (text: string) => text,
};

const KEY_LABELS: Record<string, string> = {
	'tui.select.confirm': 'enter',
	'tui.select.up': 'up',
	'tui.select.down': 'down',
	'tui.select.cancel': 'esc',
};
const keybindings = {
	getKeys: (k: string) => [KEY_LABELS[k] ?? k],
	matches: () => false,
	// 面板会向键位表问 `f1` 是否被占用（`f1HelpAvailable`）；空表 = 无冲突
	getResolvedBindings: () => ({}),
};

function mountSelector<T>(run: (ctx: any) => Promise<T | undefined>): {
	component: any;
	editorText: () => string;
} {
	let component: any = null;
	let editor = '';
	const ctx: any = {
		ui: {
			custom: (cb: any) => {
				component = cb(
					{ requestRender: () => {}, terminal: { rows: 30, columns: 80 } },
					theme,
					keybindings,
					() => {},
				);
			},
			getEditorText: () => editor,
			setEditorText: (t: string) => {
				editor = t;
			},
			confirm: async () => true,
		},
	};
	void run(ctx);
	return { component, editorText: () => editor };
}

describe('回退选择器', () => {
	it('顶框插件名 + footer `Enter 选择` accent + 导航键在后', () => {
		const { component } = mountSelector((ctx) =>
			selectCheckpointItem(ctx, ['检查点 A', '检查点 B']),
		);
		const lines = component.render(80);
		expect(stripAnsi(lines[0])).toContain('── pi-rewind · 回退检查点');
		const footer = lines.find((l: string) => l.includes('选择'))!;
		expect(footer).toContain(`${ACCENT}enter 选择`);
		expect(footer.indexOf('选择')).toBeLessThan(footer.indexOf('取消'));
		assertWithinWidth(lines, 80);
	});

	it('`?` 打开帮助并列出 /rewind、/checkpoint；Enter 只回填', () => {
		const { component, editorText } = mountSelector((ctx) =>
			selectCheckpointIndex(ctx, ['A', 'B']),
		);
		component.handleInput('?');
		const help = stripAnsi(component.render(80).join('\n'));
		for (const command of rewindCommands) expect(help).toContain(command.usage);
		component.handleInput('\r');
		expect(editorText()).toBe('/rewind');
	});
});

describe('检查点存储选择器', () => {
	const session: CheckpointSelectorSession = {
		name: '会话 A',
		firstMessage: '会话 A',
		cwd: '/tmp/x',
		checkpointRepoDir: '/tmp/x',
		sourceSessionFile: '/tmp/x/s.jsonl',
		modified: new Date(),
	} as any;

	function mountStorage() {
		const comp = new CheckpointSelectorComponent({
			currentLoader: async () => [session],
			allLoader: async () => [session],
			deleteStorage: vi.fn(async () => ({ ok: true as const })),
			requestRender: () => {},
			onClose: () => {},
			theme,
			keybindings,
		} as any);
		return comp;
	}

	it('中文文案：范围/命名/排序/删除存储，顶框带插件名', async () => {
		const comp = mountStorage();
		await new Promise((r) => setTimeout(r, 10));
		const text = stripAnsi(comp.render(120).join('\n'));
		expect(text).toContain('── pi-rewind · 检查点存储');
		expect(text).toContain('检查点（当前目录）');
		expect(text).toContain('命名：');
		expect(text).toContain('排序：');
		expect(text).toContain('删除存储');
		expect(text).not.toContain('Current Folder');
		expect(comp.footerIndex).toBeGreaterThan(0);
	});

	it('footerIndex 指向提示行（帮助注入不会落到边框上）', async () => {
		const comp = mountStorage();
		await new Promise((r) => setTimeout(r, 10));
		const lines = comp.render(120);
		expect(stripAnsi(lines[comp.footerIndex]!)).toContain('删除存储');
	});
});

describe('检查点存储选择器（/checkpoint 的接线）', () => {
	it('搜索框常驻：`?` 是文字，帮助走 `F1`（ADR-0139 D6）', () => {
		let registered: any = null;
		const pi: any = {
			registerCommand: (_name: string, def: any) => {
				registered = def;
			},
		};
		registerCheckpointStorageCommand(pi);
		let component: any = null;
		const ctx: any = {
			cwd: '/tmp/pi-rewind-wiring',
			sessionManager: { getSessionFile: () => undefined },
			ui: {
				custom: (cb: any) => {
					component = cb(
						{ requestRender: () => {}, terminal: { rows: 30, columns: 80 } },
						theme,
						keybindings,
						() => {},
					);
					return Promise.resolve(undefined);
				},
				getEditorText: () => '',
				setEditorText: () => {},
				confirm: async () => true,
			},
		};
		void registered.handler('', ctx);

		component.handleInput('?');
		const typed = stripAnsi(component.render(100).join('\n'));
		expect(typed).toContain('?');
		// `?` 进了搜索串，没有打开帮助面板（帮助面板标题是 `pi-rewind · 帮助`）
		expect(typed).not.toContain('pi-rewind · 帮助');

		component.handleInput('\x1bOP'); // F1
		const help = stripAnsi(component.render(100).join('\n'));
		expect(help).toContain('pi-rewind · 帮助');
		for (const command of rewindCommands) expect(help).toContain(command.usage);
	});
});

describe('命令声明表同源', () => {
	it('文本帮助覆盖全部命令', () => {
		const text = renderRewindHelpText();
		for (const command of rewindCommands) expect(text).toContain(command.usage);
	});
});
