import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { withPluginHelp, type HelpCommand } from '@zenone/pi-tui-helpers';

const routerHelpCommands: readonly HelpCommand[] = [
	{ usage: '/model-router', description: '打开模型路由器面板（非 TUI 输出当前状态）' },
	{ usage: '/model-router on', description: '开启模型路由器' },
	{ usage: '/model-router off', description: '关闭模型路由器' },
	{ usage: '/model-router reload', description: '重新加载模型路由器配置' },
];

export function wrapRouterCommand(pi: ExtensionAPI): ExtensionAPI {
	return new Proxy(pi, {
		get(target, prop, receiver) {
			if (prop === 'registerCommand') {
				return (name: string, options: any) => {
					if (name !== 'model-router' || typeof options?.handler !== 'function') {
						return target.registerCommand(name, options);
					}
					const original = options.handler;
					return target.registerCommand(name, {
						...options,
						handler: (args: string, ctx: any) => {
							if (args.trim().length !== 0 || ctx.mode !== 'tui' || !ctx.ui?.custom) {
								return original(args, ctx);
							}
							const ui = {
								...ctx.ui,
								custom: (factory: any, options?: any) =>
									// dialog-source: human /model-router 面板包装：仅人类主动调用（ADR-0161 B 类）
									ctx.ui.custom(
										(tui: any, theme: any, keybindings: any, done: any) => {
											const panel = factory(tui, theme, keybindings, done);
											return withPluginHelp(panel, {
												commands: routerHelpCommands,
												title: 'pi-model-router',
												// 文本输入态（tier/criteria/rating 备注）里 `?` 是输入字符，帮助让位（ADR-0144 D3）
												canOpenWhen: () => panel.helpAvailable?.() ?? true,
												rows: () => tui.terminal?.rows ?? 30,
												refresh: () => tui.requestRender(),
												accent: (text: string) => theme.fg('accent', text),
												hintStyle: (text: string) => theme.fg('dim', text),
												ui: ctx.ui,
												close: () => done(undefined),
											});
										},
										options,
									),
							};
							// 不能展开 ctx：pi 的 createCommandContext() 用 getter 做 assertActive()
							// 守卫，展开会把值冻结在对象上、后续访问绕过 stale-instance 检查。
							const wrappedCtx = Object.create(ctx, {
								ui: {
									value: ui,
									enumerable: true,
									configurable: true,
									writable: true,
								},
							});
							return original(args, wrappedCtx);
						},
					});
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
}
