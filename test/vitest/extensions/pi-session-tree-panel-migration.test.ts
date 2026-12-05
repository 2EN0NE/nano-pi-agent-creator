/**
 * pi-session-tree 面板迁移 — headless 测试（ADR-0139 D1/D2/D6，迁移档批次 2）
 *
 * 验证：
 * ① 首屏写明与原生 `/tree` 的边界（只读结构视图）
 * ② `?` 帮助列出 `/custom-session-tree` 与 `/tree-stats`；Enter 只回填
 * ③ 搜索/跳转/范围/标签编辑态让出 `?`
 * ④ 不带 ctx 直接构造面板时行为不变（help 不注入）
 */
import { describe, it, expect, vi } from 'vitest';
import { TuiMainScreen } from '@earendil-works/pi-tui';
import { createPanel } from '../../../extensions/meta/pi-session-tree/ui/panel.js';
import { createSessionTree } from '../../../extensions/meta/pi-session-tree/index.js';
import { sessionTreeCommands } from '../../../extensions/meta/pi-session-tree/commands.js';
import { MockTerminal, stripAnsi } from '../../../src/tui-testing/index.js';

vi.mock('@earendil-works/pi-coding-agent', () => ({
	copyToClipboard: () => {},
	rawKeyHint: (key: string, description: string) => `${key} ${description}`,
}));

function theme(): any {
	const make = () => (text: string) => text;
	const slots: Record<string, any> = {};
	for (const slot of [
		'accent',
		'border',
		'borderAccent',
		'borderMuted',
		'success',
		'error',
		'warning',
		'muted',
		'dim',
		'text',
		'toolTitle',
		'customMessageLabel',
	]) {
		slots[slot] = make();
	}
	return {
		...slots,
		fg: (slot: string, text: string) => (slots[slot] ?? make())(text),
		bold: (text: string) => text,
	};
}

const keybindings = { matches: () => false };

function makeTree() {
	const entries = [
		{
			id: 'r001',
			parentId: null,
			type: 'message',
			timestamp: 't0',
			message: { role: 'user', content: 'hi' },
		},
	];
	return createSessionTree({
		// getTree() 返回根节点数组（见 createSessionTree 的 getRoots）
		getTree: () => [
			{
				entry: entries[0],
				children: [],
				label: undefined,
			},
		],
		getLeafId: () => 'r001',
		getCwd: () => '/fake',
		getSessionId: () => 'sess-1234',
		getSessionDir: () => '/fake',
		getSessionFile: () => '/fake',
		getEntry: (id: string) => (id === 'r001' ? entries[0] : undefined),
		getLabel: () => undefined,
		getBranch: () => [],
		buildContextEntries: () => [],
		getHeader: () => null,
		getEntries: () => entries,
		getLeafEntry: () => entries[0],
		getSessionName: () => undefined,
	} as never);
}

function mount(withCtx: boolean) {
	const term = new MockTerminal(80, 24);
	const tui = new TuiMainScreen(term);
	let editor = '';
	let closed = 0;
	const ctx: any = {
		ui: {
			getEditorText: () => editor,
			setEditorText: (t: string) => {
				editor = t;
			},
			confirm: async () => true,
		},
	};
	const component = (createPanel as any)(
		tui,
		theme(),
		keybindings,
		() => {
			closed++;
		},
		makeTree(),
		'sess-1234',
		...(withCtx ? [ctx] : []),
	);
	return { component, editorText: () => editor, closed: () => closed };
}

describe('会话树面板：边界与帮助', () => {
	it('首屏写明只读边界（与原生 /tree 区分）', () => {
		const { component } = mount(true);
		expect(stripAnsi(component.render(80).join('\n'))).toContain(
			'只读结构视图；切分支用 /tree',
		);
	});

	it('`?` 打开帮助并列出两条命令；Enter 只回填', () => {
		const { component, editorText } = mount(true);
		component.handleInput('?');
		const help = stripAnsi(component.render(80).join('\n'));
		for (const command of sessionTreeCommands) expect(help).toContain(command.usage);

		component.handleInput('\r');
		expect(editorText()).toBe('/custom-session-tree');
	});

	it('搜索态让出 `?`（作为搜索文字）', () => {
		const { component } = mount(true);
		component.handleInput('/');
		component.handleInput('?');
		expect(stripAnsi(component.render(80).join('\n'))).not.toContain('pi-session-tree · 帮助');
	});

	it('不带 ctx 构造时行为不变（无帮助注入）', () => {
		const { component } = mount(false);
		component.handleInput('?');
		expect(stripAnsi(component.render(80).join('\n'))).not.toContain('帮助');
	});
});
