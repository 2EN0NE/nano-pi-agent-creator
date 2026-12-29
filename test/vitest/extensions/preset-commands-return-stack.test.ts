import { beforeAll, describe, expect, it } from 'vitest';
import { initTheme } from '@earendil-works/pi-coding-agent';
import commandsExtension from '../../../extensions/meta/preset/commands.js';
import { stripAnsi } from '../../../src/tui-testing/index.js';

const theme: any = {
	fg: (_c: string, text: string) => text,
	bg: (_c: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	underline: (text: string) => text,
	inverse: (text: string) => text,
};

beforeAll(() => initTheme('dark'));

function mount() {
	let handler: ((args: string, ctx: any) => Promise<void>) | undefined;
	const pi: any = {
		registerCommand: (
			_name: string,
			opts: { handler: (args: string, ctx: any) => Promise<void> },
		) => {
			handler = opts.handler;
		},
		getCommands: () => [
			{
				name: 'alpha',
				source: 'extension',
				description: 'Alpha 命令',
				sourceInfo: { path: '/tmp/alpha.ts' },
			},
			{
				name: 'beta',
				source: 'skill',
				description: 'Beta 命令',
				sourceInfo: { path: '/tmp/beta.md' },
			},
		],
	};
	commandsExtension(pi);
	const run = handler;
	if (!run) throw new Error('/commands 未注册');

	let component: any = null;
	let closed = 0;
	const notices: string[] = [];
	const ctx: any = {
		mode: 'tui',
		hasUI: true,
		ui: {
			notify: (message: string) => notices.push(message),
			custom: (cb: any) => {
				component = cb(
					{ requestRender: () => {}, terminal: { rows: 30, columns: 80 } },
					theme,
					{ getResolvedBindings: () => ({}) },
					() => {
						closed += 1;
					},
				);
			},
			getEditorText: () => '',
			setEditorText: () => {},
			confirm: async () => true,
		},
	};
	void run('', ctx);
	return {
		component,
		notices,
		closedCount: () => closed,
	};
}

describe('/commands 返回栈', () => {
	it('Enter 在面板内进来源详情，Esc 回列表并保留筛选；取消不 notify', () => {
		initTheme('dark');
		const { component, notices, closedCount } = mount();
		expect(component).toBeTruthy();
		for (const ch of 'alp') component.handleInput(ch);
		let view = stripAnsi(component.render(80).join('\n'));
		expect(view).toContain('/alpha');
		expect(view).not.toContain('/beta');

		component.handleInput('\r');
		view = stripAnsi(component.render(80).join('\n'));
		expect(view).toContain('命令来源');
		expect(view).toContain('/tmp/alpha.ts');
		expect(closedCount()).toBe(0);
		expect(notices).toEqual([]);

		component.handleInput('\u001b');
		view = stripAnsi(component.render(80).join('\n'));
		expect(view).toContain('/alpha');
		expect(view).not.toContain('/beta');
		expect(view).not.toContain('命令来源');
		expect(notices).toEqual([]);
	});

	it('详情确认中文提示后通知路径并回列表；列表 Esc 才关闭', () => {
		initTheme('dark');
		const { component, notices, closedCount } = mount();
		component.handleInput('\r');
		component.handleInput('\r');
		expect(notices).toEqual(['/tmp/alpha.ts']);
		const view = stripAnsi(component.render(80).join('\n'));
		expect(view).toContain('/alpha');
		expect(closedCount()).toBe(0);
		component.handleInput('\u001b');
		expect(closedCount()).toBe(1);
	});

	it('非 TUI：查询结果与帮助文案区分', async () => {
		let handler: ((args: string, ctx: any) => Promise<void>) | undefined;
		commandsExtension({
			registerCommand: (_name: string, opts: any) => {
				handler = opts.handler;
			},
			getCommands: () => [
				{
					name: 'alpha',
					source: 'extension',
					description: 'Alpha',
					sourceInfo: { path: '/a' },
				},
			],
		} as any);
		const notices: string[] = [];
		const ctx: any = { mode: 'json', ui: { notify: (m: string) => notices.push(m) } };
		await handler!('', ctx);
		expect(notices.at(-1)).toContain('可用命令');
		expect(notices.at(-1)).toContain('/alpha');
		await handler!('help', ctx);
		expect(notices.at(-1)).toContain('/commands（命令）');
	});

	it('列表/详情视图行数恒定（§7.3.1 铁律①），无来源路径的命令不提示 Enter', () => {
		const { component } = mount();
		const listRows = component.render(80).length;
		component.handleInput('\r');
		const detailView = stripAnsi(component.render(80).join('\n'));
		expect(component.render(80).length).toBe(listRows);
		expect(detailView).toContain('Enter 显示来源路径');
		component.handleInput('\u001b');
		expect(component.render(80).length).toBe(listRows);

		let handler: ((args: string, ctx: any) => Promise<void>) | undefined;
		commandsExtension({
			registerCommand: (_name: string, opts: any) => {
				handler = opts.handler;
			},
			getCommands: () => [
				{ name: 'nopath', source: 'extension', description: '无路径命令', sourceInfo: {} },
			],
		} as any);
		let noPath: any = null;
		const ctx: any = {
			mode: 'tui',
			hasUI: true,
			ui: {
				notify: () => {},
				custom: (cb: any) => {
					noPath = cb(
						{ requestRender: () => {}, terminal: { rows: 30, columns: 80 } },
						theme,
						{ getResolvedBindings: () => ({}) },
						() => {},
					);
				},
				getEditorText: () => '',
				setEditorText: () => {},
				confirm: async () => true,
			},
		};
		void handler!('', ctx);
		noPath.handleInput('\r');
		const noPathView = stripAnsi(noPath.render(80).join('\n'));
		expect(noPathView).toContain('（该命令没有来源路径）');
		expect(noPathView).not.toContain('Enter 显示来源路径');
	});

	it('q 是过滤文字（不关闭面板）；Enter 进详情再 Esc 返回后来源列保留', () => {
		const { component, closedCount } = mount();
		component.handleInput('q');
		expect(closedCount()).toBe(0);
		expect(stripAnsi(component.render(80).join('\n'))).toContain('preset · 命令');

		const fresh = mount();
		const initial = stripAnsi(fresh.component.render(80).join('\n'));
		expect(initial).toContain('扩展');
		fresh.component.handleInput('\r');
		fresh.component.handleInput('\u001b');
		const back = stripAnsi(fresh.component.render(80).join('\n'));
		expect(back).toContain('/alpha');
		expect(back).toContain('扩展');
		expect(fresh.closedCount()).toBe(0);
	});
});
