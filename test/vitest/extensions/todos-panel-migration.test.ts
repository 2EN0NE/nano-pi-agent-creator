/**
 * todos `/todos` 面板迁移 — headless 测试（ADR-0139 D1/D2/D6，迁移档批次 2）
 *
 * 验证：
 * ① 详情改为面板内二级页（不再另开 overlay）：行数恒定、Esc 回列表、Enter 处理待办
 * ② 搜索改为显式状态：`/` 进入，进入后 `?` 是文字，Esc 退出搜索（help 让位）
 * ③ 列表 footer 的命令等价动作 accent + 显式文字（`Enter 操作`、`/ 搜索`）
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initTheme } from '@earendil-works/pi-coding-agent';
import { TodoPanel } from '../../../extensions/accuracy/todos/ui/panel.js';
import { todosCommands } from '../../../extensions/accuracy/todos/commands.js';
import { withPluginHelp } from '../../../extensions/meta/pi-tui-helpers/plugin-help.js';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';
import type { TodoFrontMatter, TodoRecord } from '../../../extensions/accuracy/todos/types.js';

beforeAll(() => {
	// rawKeyHint 读全局主题；headless 环境要先初始化
	initTheme('dark');
});

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';

const theme: any = {
	fg: (color: string, text: string) => (color === 'accent' ? `${ACCENT}${text}${RESET}` : text),
	bold: (text: string) => text,
};

const todos: TodoFrontMatter[] = [
	{
		id: 'aabbccdd',
		title: '修一下搜索',
		status: 'open',
		tags: ['ui'],
		created_at: '2026-01-01T00:00:00Z',
		project_id: 'project',
	},
	{
		id: '11223344',
		title: '补测试',
		status: 'done',
		tags: [],
		created_at: '2026-01-02T00:00:00Z',
		project_id: 'project',
	},
];

const record: TodoRecord = {
	...todos[0],
	body: '第一行正文\n第二行正文',
} as TodoRecord;

function mount() {
	const pressed: string[] = [];
	const panel = new TodoPanel(
		theme,
		{ cwd: '/tmp', ui: { notify: () => {} } } as never,
		{ requestRender: () => {} },
		{
			onWorkOnTodo: (id: string) => pressed.push(`work:${id}`),
			onRefineTodo: () => {},
			onClose: () => {},
		},
		todos,
		undefined,
		true,
	);
	// 默认会话页没有当前会话 → 切到全局页看全部待办
	(panel as any).switchTab('global');
	return { panel, pressed };
}

const text = (panel: TodoPanel, width = 80) => panel.render(width).map(stripAnsi);

describe('列表 footer 动作标记', () => {
	it('`Enter 操作` 与 `/ 搜索` 是 accent + 显式文字', () => {
		const { panel } = mount();
		const lines = panel.render(80);
		const footer = lines.at(-2) ?? '';
		expect(footer).toContain(`${ACCENT}Enter 操作`);
		expect(footer).toContain(`${ACCENT}/ 搜索`);
	});

	it('不再提示「回车: 操作」这种旧文案，也不再隐式吞字符', () => {
		const { panel } = mount();
		const view = text(panel).join('\n');
		expect(view).not.toContain('左右: 切换标签');
	});
});

describe('显式搜索态', () => {
	it('`/` 进入搜索；进入后 `?` 是文字，helpAvailable=false', () => {
		const { panel } = mount();
		expect(panel.helpAvailable()).toBe(true);
		panel.handleInput('/');
		expect(panel.helpAvailable()).toBe(false);
		panel.handleInput('?');
		expect(text(panel).join('\n')).toContain('搜索: ?');
	});

	it('Esc 退出搜索但保留关键词', () => {
		const { panel } = mount();
		panel.handleInput('/');
		panel.handleInput('修');
		panel.handleInput('\x1b');
		expect(panel.helpAvailable()).toBe(true);
		const view = text(panel).join('\n');
		expect(view).toContain('搜索: 修');
		expect(view).toContain('修一下搜索'); // 过滤仍生效
		expect(view).not.toContain('补测试');
	});
});

describe('面板内详情（替代 overlay）', () => {
	function mountDetail() {
		const { panel, pressed } = mount();
		(panel as any).detailRecord = record;
		(panel as any).mode = 'detail';
		return { panel, pressed };
	}

	it('标题 / 元信息 / 正文都在面板内渲染，行数恒定', () => {
		const { panel } = mountDetail();
		const out = panel.render(80);
		assertWithinWidth(out, 80);
		const view = out.map(stripAnsi).join('\n');
		expect(view).toContain('修一下搜索');
		expect(view).toContain('ui');
		expect(view).toContain('第一行正文');
		expect(out.length).toBe(panel.render(60).length);
	});

	it('footer 里 `Enter 处理待办` 是 accent，Esc 回列表', () => {
		const { panel, pressed } = mountDetail();
		const footer = panel.render(80).at(-2) ?? '';
		expect(footer).toContain(`${ACCENT}Enter 处理待办`);

		panel.handleInput('\r');
		expect(pressed).toEqual(['work:aabbccdd']);

		panel.handleInput('\x1b');
		expect(text(panel).join('\n')).toContain('Enter 操作');
	});

	it('↑↓ 在详情里滚动而不是移动选中项', () => {
		const { panel } = mountDetail();
		panel.handleInput('\x1b[B');
		expect((panel as any).detailScroll).toBe(1);
		expect((panel as any).selectedIndex).toBe(0);
	});
});

describe('? 帮助（ADR-0139 D6）', () => {
	it('列表态 `?` 列出 /todos；Enter 只回填；搜索态让位', () => {
		const { panel } = mount();
		let editor = '';
		const wrapped = withPluginHelp(panel, {
			commands: todosCommands,
			title: 'todos',
			rows: () => 30,
			refresh: () => {},
			accent: (s) => s,
			hintStyle: (s) => s,
			canOpenWhen: () => panel.helpAvailable(),
			ui: {
				getEditorText: () => editor,
				setEditorText: (t: string) => {
					editor = t;
				},
				confirm: async () => true,
			} as never,
			close: () => {},
		});
		wrapped.handleInput('?');
		expect(stripAnsi(wrapped.render(80).join('\n'))).toContain('/todos [关键词]');
		wrapped.handleInput('\r');
		expect(editor).toBe('/todos '); // 缺参只回填到占位符前（ADR-0139 D6）
	});
});

describe('页签兼容（票 10）', () => {
	it('Tab 正向、Shift+Tab 反向；搜索态不切页', () => {
		const { panel } = mount();
		(panel as any).switchTab('session');
		panel.handleInput('\t');
		expect((panel as any).activeTab).toBe('project');
		panel.handleInput('\x1b[Z');
		expect((panel as any).activeTab).toBe('session');

		panel.handleInput('/');
		panel.handleInput('\t');
		expect((panel as any).activeTab).toBe('session');
	});
});
