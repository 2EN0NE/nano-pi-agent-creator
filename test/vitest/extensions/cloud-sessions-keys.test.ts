import { beforeAll, describe, expect, it, vi } from 'vitest';
import { initTheme } from '@earendil-works/pi-coding-agent';
import { stripAnsi } from '../../../src/tui-testing/index.js';

const cfg = {
	provider: 'git' as const,
	autoPush: true,
	pullOnStart: false,
	pushDebounceMs: 60000,
	pollIntervalMs: 300000,
	machineId: 'test-machine',
	git: { repo: 'git@example.com:sessions.git', branch: 'main', remoteName: 'origin' },
	icloud: { dir: '/tmp/icloud' },
};

vi.mock('../../../extensions/auto/cloud-sessions/src/config.js', () => ({
	configFilePath: () => '/tmp/cloud-sessions-config.json',
	isProviderConfigured: () => true,
	loadConfig: async () => cfg,
	loadProjectMatchConfig: async () => ({ suffixSegments: 0, gitRemote: false }),
	projectMatchConfigPath: () => '/tmp/cloud-sessions-project-match.json',
	readRawConfigFile: async () => null,
}));

beforeAll(() => initTheme('dark'));

const flush = async () => {
	await Promise.resolve();
	await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('cloud-sessions 键位规范化', () => {
	it('普通/Kitty Enter 与 Esc 都可操作；Kitty Esc 取消编辑不丢原状态', async () => {
		const { default: cloudSessions } =
			await import('../../../extensions/auto/cloud-sessions/src/index.js');
		let commandHandler: ((args: string, ctx: any) => Promise<void>) | undefined;
		const pi: any = {
			on: () => {},
			registerCommand: (_name: string, options: any) => {
				commandHandler = options.handler;
			},
		};
		cloudSessions(pi);

		const theme: any = {
			fg: (_c: string, text: string) => text,
			bg: (_c: string, text: string) => text,
			bold: (text: string) => text,
		};
		const components: Array<{ panel: any }> = [];
		const ctx: any = {
			mode: 'tui',
			hasUI: true,
			cwd: '/tmp',
			ui: {
				theme,
				notify: vi.fn(),
				setStatus: vi.fn(),
				getEditorText: () => '',
				setEditorText: () => {},
				confirm: async () => true,
				custom: (callback: any) =>
					new Promise((resolve) => {
						const tui = {
							requestRender: () => {},
							terminal: { rows: 30, columns: 80 },
						};
						const panel = callback(
							tui,
							theme,
							{ getResolvedBindings: () => ({}) },
							(value: any) => resolve(value),
						);
						components.push({ panel });
					}),
			},
		};

		const run = commandHandler!('', ctx);
		await flush();
		expect(components).toHaveLength(1);

		// 主面板：↓ 到「高级设置」，普通 Enter 打开
		components[0].panel.handleInput('\x1b[B');
		components[0].panel.handleInput('\r');
		await flush();
		expect(components).toHaveLength(2);

		const settings = components[1].panel;
		// ↓↓ 到轮询间隔：Kitty Enter 进编辑，输入 9 后 Kitty Esc 取消
		settings.handleInput('\x1b[B');
		settings.handleInput('\x1b[B');
		settings.handleInput('\x1b[13u');
		settings.handleInput('9');
		settings.handleInput('\x1b[27u');
		let view = stripAnsi(settings.render(80).join('\n'));
		expect(view).toContain('轮询间隔（毫秒）：300000');
		expect(view).not.toContain('输入数字，Enter 确认');

		// 普通 Enter 再进编辑，普通 Esc 取消后原值保持不变
		settings.handleInput('\r');
		settings.handleInput('8');
		settings.handleInput('\x1b');
		view = stripAnsi(settings.render(80).join('\n'));
		expect(view).toContain('轮询间隔（毫秒）：300000');
		expect(view).not.toContain('输入数字，Enter 确认');

		// Kitty Esc 关闭设置面板；回到主面板后再用 Kitty Esc 关闭整个命令
		settings.handleInput('\x1b[27u');
		await flush();
		expect(components.length).toBeGreaterThanOrEqual(3);
		components.at(-1)!.panel.handleInput('\x1b[27u');
		await run;
	});
});
