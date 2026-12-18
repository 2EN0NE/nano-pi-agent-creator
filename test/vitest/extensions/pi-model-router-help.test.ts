import { describe, expect, it } from 'vitest';
import { wrapRouterCommand } from '../../../extensions/auto/pi-model-router/help-wrapper.js';
import { stripAnsi } from '../../../src/tui-testing/index.js';

const theme: any = {
	fg: (_c: string, text: string) => text,
	bold: (text: string) => text,
};

describe('pi-model-router 帮助接线', () => {
	it('/model-router 无参 TUI 面板包上公开命令帮助，? 可打开并 Esc 返回', async () => {
		let handler: ((args: string, ctx: any) => unknown) | undefined;
		const pi: any = {
			registerCommand: (
				_name: string,
				options: { handler: (args: string, ctx: any) => unknown },
			) => {
				handler = options.handler;
			},
		};
		const wrappedPi = wrapRouterCommand(pi);
		wrappedPi.registerCommand('model-router', {
			handler: (args: string, ctx: any) => {
				if (args.trim().length === 0 && ctx.mode === 'tui') {
					return ctx.ui.custom((_tui: any, _theme: any, _kb: any, _done: any) => ({
						render: () => ['── 模型路由器 ', '> 状态', 'Esc 关闭', '────'],
						invalidate: () => {},
						handleInput: () => {},
					}));
				}
				return Promise.resolve();
			},
		});
		let component: any = null;
		const ctx: any = {
			mode: 'tui',
			ui: {
				custom: (factory: any) => {
					component = factory(
						{ requestRender: () => {}, terminal: { rows: 24 } },
						theme,
						{ getResolvedBindings: () => ({}) },
						() => {},
					);
					return Promise.resolve();
				},
				getEditorText: () => '',
				setEditorText: () => {},
				confirm: async () => true,
			},
		};
		await handler?.('', ctx);
		expect(component).toBeTruthy();
		component.handleInput('?');
		const help = stripAnsi(component.render(80).join('\n'));
		expect(help).toContain('pi-model-router · 帮助');
		expect(help).toContain('/model-router');
		expect(help).toContain('/model-router reload');
		component.handleInput('\u001b');
		expect(stripAnsi(component.render(80).join('\n'))).toContain('> 状态');
	});

	it('文本输入态（helpAvailable=false）`?` 交给面板当输入字符，不进帮助层；options 原样透传', async () => {
		let handler: ((args: string, ctx: any) => unknown) | undefined;
		const pi: any = {
			registerCommand: (_n: string, o: { handler: (a: string, c: any) => unknown }) => {
				handler = o.handler;
			},
		};
		let inTextInput = false;
		const typed: string[] = [];
		let seenOptions: unknown;
		const wrappedPi = wrapRouterCommand(pi);
		wrappedPi.registerCommand('model-router', {
			handler: (args: string, ctx: any) => {
				if (args.trim().length === 0 && ctx.mode === 'tui') {
					return ctx.ui.custom(
						() => ({
							render: () => ['── 模型路由器 ', '> 状态', 'Esc 关闭', '────'],
							invalidate: () => {},
							helpAvailable: () => !inTextInput,
							handleInput: (data: string) => typed.push(data),
						}),
						{ overlay: true },
					);
				}
				return Promise.resolve();
			},
		});
		let component: any = null;
		const ctx: any = {
			mode: 'tui',
			ui: {
				custom: (factory: any, options?: unknown) => {
					seenOptions = options;
					component = factory(
						{ requestRender: () => {}, terminal: { rows: 24 } },
						theme,
						{ getResolvedBindings: () => ({}) },
						() => {},
					);
					return Promise.resolve();
				},
				getEditorText: () => '',
				setEditorText: () => {},
				confirm: async () => true,
			},
		};
		await handler?.('', ctx);
		expect(seenOptions).toEqual({ overlay: true });

		inTextInput = true;
		component.handleInput('?');
		expect(typed).toEqual(['?']);
		expect(stripAnsi(component.render(80).join('\n'))).not.toContain('帮助');

		inTextInput = false;
		component.handleInput('?');
		expect(stripAnsi(component.render(80).join('\n'))).toContain('pi-model-router · 帮助');
	});
});
