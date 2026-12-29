/**
 * 状态视图交互的**真实扩展接线**验证（不依赖 PTY）：
 * `bifrostExtension(pi)` 注册的 `/model-router` 无参 handler → `openRouterPanel` →
 * `actions.setEnabled` → `handleModeOff` → `writeOptIn(false)`。
 *
 * 为什么有它：e2e 的交互用例需要真实 PTY（本机 pty 紧张时不可跑）；这一层锁住
 * 「面板按键 → index.ts 接线 → 同一份状态落盘」的链路，e2e 仍保留作真实 Pi 验收。
 */
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import bifrostExtension from '../../../extensions/auto/pi-model-router/upstream/index.js';

const dirs: string[] = [];
const previousAgent = process.env.PI_CODING_AGENT_DIR;

function sandbox(): { cwd: string; agent: string } {
	const dir = mkdtempSync(join(tmpdir(), 'router-panel-actions-'));
	dirs.push(dir);
	const agent = join(dir, 'agent');
	const cwd = join(dir, 'cwd');
	mkdirSync(join(agent, 'extensions-data', 'pi-model-router'), { recursive: true });
	mkdirSync(cwd, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agent;
	writeFileSync(
		join(agent, 'extensions-data', 'pi-model-router', 'config.json'),
		JSON.stringify({
			enabled: true,
			classifier: { enabled: false },
			cache: { enabled: false },
			models: { general: ['fixture/chat'] },
		}),
	);
	return { cwd, agent };
}

afterEach(() => {
	if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgent;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Component {
	render(width: number): string[];
	handleInput(data: string): void;
}

describe('/model-router 面板交互接线（状态视图 o 开关）', () => {
	it('无参 /model-router 打开面板，按 o 调 handleModeOff 并写 opt-in enabled=false', async () => {
		const { cwd, agent } = sandbox();
		const previousCwd = process.cwd();
		process.chdir(cwd);
		try {
			let command: ((args: string, ctx: unknown) => Promise<void>) | undefined;
			const pi = {
				registerCommand: (
					name: string,
					opts: { handler: (args: string, ctx: unknown) => Promise<void> },
				) => {
					if (name === 'model-router') command = opts.handler;
				},
				registerVirtualModel: () => {},
				registerTool: () => {},
				on: () => () => {},
				registerShortcut: () => {},
				registerFlag: () => {},
				getFlag: () => undefined,
				registerMessageRenderer: () => {},
				registerEntryRenderer: () => {},
				registerMarkdownTransformer: () => {},
				registerToolRenderer: () => {},
				exec: async () => ({ stdout: '', stderr: '', code: 0 }),
			};
			bifrostExtension(pi as never);
			expect(command).toBeTypeOf('function');

			const model = {
				provider: 'fixture',
				id: 'chat',
				name: 'chat',
				api: 'openai-completions',
			};
			let component: Component | undefined;
			let finishPanel: (() => void) | undefined;
			const ctx = {
				cwd,
				mode: 'tui',
				hasUI: true,
				signal: new AbortController().signal,
				model,
				modelRegistry: {
					getAvailable: () => [model],
					getAll: () => [model],
					find: (provider: string, id: string) =>
						provider === 'fixture' && id === 'chat' ? model : undefined,
					getProviderAuthStatus: () => ({ configured: false }),
					refresh: async () => ({ refreshed: [], errors: new Map() }),
				},
				sessionManager: {
					getHeader: () => ({ id: 'panel-actions-session' }),
					getBranch: () => [],
					getEntries: () => [],
				},
				ui: {
					theme: { fg: (_tone: string, text: string) => text },
					custom: (
						factory: (
							tui: unknown,
							theme: unknown,
							keys: unknown,
							done: () => void,
						) => Component,
					) => {
						component = factory(
							{ requestRender: () => {} },
							{
								fg: (_tone: string, text: string) => text,
								bold: (text: string) => text,
							},
							{},
							() => finishPanel?.(),
						);
						return new Promise<void>((resolve) => {
							finishPanel = resolve;
						});
					},
					setStatus: () => {},
					setWidget: () => {},
					notify: () => {},
					setWorkingMessage: () => {},
					setWorkingVisible: () => {},
					setEditorText: () => {},
				},
			};

			const panelPromise = command!('', ctx);
			expect(component).toBeDefined();
			expect(component!.render(80).join('\n')).toMatch(/开关\s+开/);

			component!.handleInput('o');
			await new Promise<void>((resolve) => setTimeout(resolve, 50));

			const marker = join(
				agent,
				'extensions-data',
				'pi-model-router',
				'runtime',
				'router-opted-in.json',
			);
			expect(existsSync(marker)).toBe(true);
			expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({
				version: 1,
				enabled: false,
			});
			// 进入 disabled 状态写一条状态转换记录（ticket 01）
			const decisionsDir = join(
				agent,
				'extensions-data',
				'pi-model-router',
				'runtime',
				'decisions',
			);
			const lines = existsSync(decisionsDir)
				? readdirSync(decisionsDir)
						.filter((name) => name.endsWith('.jsonl'))
						.flatMap((name) =>
							readFileSync(join(decisionsDir, name), 'utf8').trim().split('\n'),
						)
				: [];
			expect(lines.some((line) => line.includes('"kind":"disabled"'))).toBe(true);
			const after = component!.render(80).join('\n');
			expect(after).toMatch(/开关\s+关/);
			expect(after).toContain('关闭（路由关闭）');

			component!.handleInput('q');
			await panelPromise;
		} finally {
			process.chdir(previousCwd);
		}
	});
});

describe('/model-router 面板交互接线（配置视图 CRUD 落盘）', () => {
	it('配置视图 b 生成模型池、a 多选添加模型，写入用户级 config.json 并重载', async () => {
		const { cwd, agent } = sandbox();
		const previousCwd = process.cwd();
		process.chdir(cwd);
		try {
			let command: ((args: string, ctx: unknown) => Promise<void>) | undefined;
			const pi = {
				registerCommand: (
					name: string,
					opts: { handler: (args: string, ctx: unknown) => Promise<void> },
				) => {
					if (name === 'model-router') command = opts.handler;
				},
				registerVirtualModel: () => {},
				registerTool: () => {},
				on: () => () => {},
				registerShortcut: () => {},
				registerFlag: () => {},
				getFlag: () => undefined,
				registerMessageRenderer: () => {},
				registerEntryRenderer: () => {},
				registerMarkdownTransformer: () => {},
				registerToolRenderer: () => {},
				exec: async () => ({ stdout: '', stderr: '', code: 0 }),
			};
			bifrostExtension(pi as never);
			expect(command).toBeTypeOf('function');

			const baseModel = {
				provider: 'fixture',
				id: 'chat',
				name: 'chat',
				api: 'openai-completions',
				cost: { input: 0.1, output: 0.1 },
			};
			const altModel = {
				provider: 'fixture',
				id: 'alt',
				name: 'alt',
				api: 'openai-completions',
				cost: { input: 0.1, output: 0.1 },
			};
			let catalog = [baseModel, altModel];
			const model = baseModel;
			let component: Component | undefined;
			let finishPanel: (() => void) | undefined;
			const ctx = {
				cwd,
				mode: 'tui',
				hasUI: true,
				signal: new AbortController().signal,
				model,
				modelRegistry: {
					getAvailable: () => catalog,
					getAll: () => catalog,
					find: (provider: string, id: string) =>
						catalog.find((item) => item.provider === provider && item.id === id),
					getProviderAuthStatus: () => ({ configured: true }),
					refresh: async () => ({ refreshed: [], errors: new Map() }),
				},
				sessionManager: {
					getHeader: () => ({ id: 'panel-config-actions-session' }),
					getBranch: () => [],
					getEntries: () => [],
				},
				ui: {
					theme: { fg: (_tone: string, text: string) => text },
					custom: (
						factory: (
							tui: unknown,
							theme: unknown,
							keys: unknown,
							done: () => void,
						) => Component,
					) => {
						component = factory(
							{ requestRender: () => {} },
							{
								fg: (_tone: string, text: string) => text,
								bold: (text: string) => text,
							},
							{},
							() => finishPanel?.(),
						);
						return new Promise<void>((resolve) => {
							finishPanel = resolve;
						});
					},
					setStatus: () => {},
					setWidget: () => {},
					notify: () => {},
					setWorkingMessage: () => {},
					setWorkingVisible: () => {},
					setEditorText: () => {},
				},
			};

			const userConfigPath = join(agent, 'extensions-data', 'pi-model-router', 'config.json');
			const panelPromise = command!('', ctx);
			expect(component).toBeDefined();
			for (let i = 0; i < 4; i += 1) component!.handleInput('\x1b[C'); // 状态 → 配置
			expect(component!.render(80).join('\n')).toContain('[配置]');
			expect(component!.render(80).join('\n')).toContain('[x] general  1 个模型');

			// 已有模型池 → b 需二次确认，第二次才覆盖生成
			component!.handleInput('b');
			expect(component!.render(80).join('\n')).toContain('再按 b 确认覆盖现有模型池');
			component!.handleInput('b');
			let disk = JSON.parse(readFileSync(userConfigPath, 'utf8')) as {
				models?: Record<string, string[]>;
				default?: string;
			};
			expect(disk.models).toEqual({ quick: ['fixture/alt', 'fixture/chat'] });
			expect(disk.default).toBe('quick');
			expect(existsSync(join(cwd, '.pi', 'bifrost.json'))).toBe(false);
			// 生成后自动进入未评分模型评分向导（ADR-0168 D8）；Esc 跳过后回到配置视图
			expect(component!.render(80).join('\n')).toContain('评分 fixture/alt');
			component!.handleInput('\x1b');
			expect(component!.render(80).join('\n')).toContain('[x] quick  2 个模型');

			// a 多选添加模型：新模型只在本次 catalog 里（模拟刷新后新增的可用模型）
			catalog = [
				baseModel,
				altModel,
				{
					provider: 'fixture',
					id: 'new',
					name: 'new',
					api: 'openai-completions',
					cost: { input: 0.1, output: 0.1 },
				},
			];
			component!.handleInput('r'); // 刷新 catalog
			component!.handleInput('\x1b[B'); // 默认档位
			component!.handleInput('\x1b[B'); // 策略
			component!.handleInput('\x1b[B'); // quick 档位标题
			component!.handleInput('a');
			expect(component!.render(80).join('\n')).toContain('添加模型到 quick');
			// catalog 排序：fixture/alt（已在池）、fixture/chat（已在池）、fixture/new
			component!.handleInput('\x1b[B');
			component!.handleInput('\x1b[B'); // → fixture/new
			component!.handleInput(' ');
			component!.handleInput('\r');
			disk = JSON.parse(readFileSync(userConfigPath, 'utf8')) as {
				models?: Record<string, string[]>;
				default?: string;
			};
			expect(disk.models?.quick).toEqual(['fixture/alt', 'fixture/chat', 'fixture/new']);
			expect(component!.render(80).join('\n')).toContain('评分 fixture/new');
			component!.handleInput('\x1b');
			expect(component!.render(80).join('\n')).toContain('fixture/new');

			component!.handleInput('q');
			await panelPromise;
		} finally {
			process.chdir(previousCwd);
		}
	});
});
