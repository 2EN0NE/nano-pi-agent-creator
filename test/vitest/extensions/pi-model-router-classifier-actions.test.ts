/**
 * 票 26/27/31/32 真实扩展接线：
 * 面板按键 → index.ts / panel-config → model-profiles.json / config.json / runtime/state.json 落盘与重载；
 * 以及 /ui-decision discover 能力位注册与接管状态。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import bifrostExtension from '../../../extensions/auto/pi-model-router/upstream/index.js';

const dirs: string[] = [];
const previousAgent = process.env.PI_CODING_AGENT_DIR;

interface Component {
	render(width: number): string[];
	handleInput(data: string): void;
}

type EventHandler = (payload?: unknown) => void;

interface HarnessClassifierModel {
	type: 'classifier';
	provider: string;
	id: string;
}

function makeHarness(
	configSeed: Record<string, unknown> | null,
	runtimeState?: Record<string, unknown>,
	options: { classifierModels?: HarnessClassifierModel[]; classifierConfigured?: boolean } = {},
) {
	const dir = mkdtempSync(join(tmpdir(), 'router-classifier-actions-'));
	dirs.push(dir);
	const cwd = join(dir, 'cwd');
	const agent = join(dir, 'agent');
	const dataDir = join(agent, 'extensions-data', 'pi-model-router');
	mkdirSync(join(dataDir, 'runtime'), { recursive: true });
	mkdirSync(cwd, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agent;
	const userConfigPath = join(dataDir, 'config.json');
	if (configSeed !== null) writeFileSync(userConfigPath, JSON.stringify(configSeed));
	const runtimeStatePath = join(dataDir, 'runtime', 'state.json');
	if (runtimeState) writeFileSync(runtimeStatePath, JSON.stringify(runtimeState));
	process.chdir(cwd);

	const model = {
		provider: 'fixture',
		id: 'chat',
		name: 'chat',
		api: 'openai-completions',
		cost: { input: 0.1, output: 0.1 },
		contextWindow: 100_000,
	};
	const alt = {
		provider: 'fixture',
		id: 'alt',
		name: 'alt',
		api: 'openai-completions',
		cost: { input: 0.1, output: 0.1 },
		contextWindow: 100_000,
	};
	const catalog = [model, alt];
	const classifierModels = options.classifierModels ?? [];
	let command: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	const eventHandlers = new Map<string, EventHandler[]>();
	const pi = {
		events: {
			on(event: string, handler: EventHandler) {
				eventHandlers.set(event, [...(eventHandlers.get(event) ?? []), handler]);
				return () => {};
			},
			emit(event: string, payload?: unknown) {
				for (const handler of eventHandlers.get(event) ?? []) handler(payload);
			},
		},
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
			getModelsOfType: (_type: 'classifier', provider?: string) =>
				classifierModels.filter(
					(item) => provider === undefined || item.provider === provider,
				),
			findOfType: (_type: 'classifier', provider: string, id: string) =>
				classifierModels.find((item) => item.provider === provider && item.id === id),
			getModelOfType: (_type: 'classifier', provider: string, id: string) =>
				classifierModels.find((item) => item.provider === provider && item.id === id),
			getAvailableOfType: async (_type: 'classifier', provider?: string) =>
				classifierModels.filter(
					(item) => provider === undefined || item.provider === provider,
				),
			hasConfiguredAuth: () => options.classifierConfigured !== false,
			classify: async () => ({
				api: 'systemone',
				provider: 'typesafe',
				model: 'jev-latest',
				answers: {},
				stopReason: 'error',
				timestamp: 0,
			}),
			getProviderAuthStatus: () => ({ configured: false }),
			refresh: async () => ({ refreshed: [], errors: new Map() }),
		},
		sessionManager: {
			getHeader: () => ({ id: 'classifier-actions-session' }),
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
	const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 30));
	const readConfig = () => JSON.parse(readFileSync(userConfigPath, 'utf8'));
	const readProfiles = () =>
		JSON.parse(readFileSync(join(dataDir, 'model-profiles.json'), 'utf8'));
	const close = async () => {
		component?.handleInput('q');
		await panelPromise;
	};
	const openConfig = () => {
		for (let i = 0; i < 4; i += 1) component!.handleInput('\x1b[C');
	};
	const openClassifier = () => component!.handleInput('\x1b[D');
	return {
		component: component!,
		ctx,
		cwd,
		agent,
		userConfigPath,
		runtimeStatePath,
		dataDir,
		eventHandlers,
		tick,
		readConfig,
		readProfiles,
		close,
		openConfig,
		openClassifier,
	};
}

afterEach(() => {
	if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgent;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('面板评分/权重/信号真实落盘（票 26/27）', () => {
	it('e 评分 → model-profiles.json；w 权重；g 信号开关都写用户级档案', async () => {
		const h = makeHarness({
			enabled: true,
			cache: { enabled: false },
			models: { general: ['fixture/chat'] },
			default: 'general',
			strategy: 'weighted',
		});
		h.openConfig();
		h.component.handleInput('\x1b[B');
		h.component.handleInput('\x1b[B');
		h.component.handleInput('\x1b[B'); // fixture/chat
		h.component.handleInput('e');
		for (let i = 0; i < 7; i += 1) h.component.handleInput('5');
		h.component.handleInput('\r');
		await h.tick();
		const profiles = h.readProfiles();
		expect(profiles.models['fixture/chat'].scores).toEqual({
			reasoning: 5,
			coding: 5,
			longContext: 5,
			contextWindow: 5,
			toolUse: 5,
			cost: 5,
			speed: 5,
		});

		h.component.handleInput('w');
		for (const digit of ['5', '4', '3', '2', '1', '0', '5']) h.component.handleInput(digit);
		h.component.handleInput('\r');
		await h.tick();
		expect(h.readProfiles().tiers.general.weights).toEqual({
			reasoning: 5,
			coding: 4,
			longContext: 3,
			contextWindow: 2,
			toolUse: 1,
			cost: 0,
			speed: 5,
		});

		h.component.handleInput('g');
		h.component.handleInput(' ');
		h.component.handleInput('\r');
		await h.tick();
		expect(h.readProfiles().promptSignals[0].enabled).toBe(false);
		await h.close();
	});
});

describe('b 生成完整配置（票 28/31）', () => {
	it('默认 strategy=weighted + 各档 weighted + classifier.enabled=false + 生成 criteria', async () => {
		const h = makeHarness({
			enabled: true,
			cache: { enabled: false },
			models: { general: ['fixture/chat'] },
			default: 'general',
		});
		h.openConfig();
		h.component.handleInput('b');
		h.component.handleInput('b');
		await h.tick();
		h.component.handleInput('\x1b'); // 跳过自动评分向导
		const config = h.readConfig();
		expect(config.strategy).toBe('weighted');
		expect(Object.keys(config.models).length).toBeGreaterThan(0);
		expect(Object.values(config.categoryStrategies)).toEqual(
			Object.keys(config.models).map(() => 'weighted'),
		);
		expect(config.classifier.enabled).toBe(false);
		expect(Object.keys(config.classifier.criteria)).toEqual(
			expect.arrayContaining(Object.keys(config.models)),
		);
		expect(Object.values(config.classifier.criteria)[0]).toContain('档位「');
		await h.close();
	});
});

describe('分类器 tab 真实状态与写入（票 31）', () => {
	it('旧 state 冲突可见；修复清理 legacy 字段并保留未知字段；o 开关写 config；面板状态随实际变化', async () => {
		const h = makeHarness(
			{
				enabled: true,
				cache: { enabled: false },
				models: { general: ['fixture/chat'] },
				default: 'general',
				strategy: 'weighted',
				classifier: {
					enabled: true,
					backend: 'prompt',
					model: 'fixture/chat',
					criteria: { general: 'x' },
				},
			},
			{ classifierEnabled: false, unknown: 'keep' },
		);
		expect(h.component.render(120).join('\n')).toContain('关（旧状态冲突）');
		h.openClassifier();
		const screen = () => h.component.render(120).join('\n');
		expect(screen()).toContain('[分类器]');
		expect(screen()).toContain('旧状态冲突：按 Enter 清理 legacy classifierEnabled');
		for (let i = 0; i < 4; i += 1) h.component.handleInput('\x1b[B'); // repair 行
		h.component.handleInput('\r');
		await h.tick();
		const stateJson = JSON.parse(readFileSync(h.runtimeStatePath, 'utf8'));
		expect(stateJson).toEqual({ unknown: 'keep' });
		expect(screen()).toContain('开（模型接管）');
		expect(screen()).toContain('模型接管（总控由 /ui-decision 管理）');

		for (let i = 0; i < 4; i += 1) h.component.handleInput('\x1b[A'); // 回到开关行
		h.component.handleInput(' ');
		await h.tick();
		expect(h.readConfig().classifier.enabled).toBe(false);
		expect(screen()).toContain('关（配置关闭）');
		expect(screen()).toContain('可用，Space 开启');

		h.component.handleInput(' ');
		await h.tick();
		expect(h.readConfig().classifier.enabled).toBe(true);
		expect(screen()).toContain('开（模型接管）');
		await h.close();
	});

	it('分类器页改后端/模型/criteria 与 g 重生成都写 config.json 并通过校验', async () => {
		const h = makeHarness({
			enabled: true,
			cache: { enabled: false },
			models: { general: ['fixture/chat'] },
			default: 'general',
			strategy: 'weighted',
			classifier: {
				enabled: true,
				backend: 'prompt',
				model: 'fixture/chat',
				criteria: { general: 'x' },
			},
		});
		h.openClassifier();
		for (let i = 0; i < 5; i += 1) h.component.handleInput('\x1b[A');
		h.component.handleInput('\x1b[B'); // 后端
		h.component.handleInput('\r');
		for (let i = 0; i < 3; i += 1) h.component.handleInput('\x1b[A'); // prompt → auto
		h.component.handleInput('\r');
		await h.tick();
		expect(h.readConfig().classifier.backend).toBeUndefined();

		for (let i = 0; i < 5; i += 1) h.component.handleInput('\x1b[A');
		h.component.handleInput('\x1b[B');
		h.component.handleInput('\x1b[B'); // 判定模型
		h.component.handleInput('\r');
		expect(h.component.render(120).join('\n')).toContain('选择 prompt 判定模型');
		h.component.handleInput('\x1b[A');
		h.component.handleInput('\r'); // 当前 fixture/chat → 上一项 fixture/alt
		await h.tick();
		expect(h.readConfig().classifier.model).toBe('fixture/alt');

		for (let i = 0; i < 5; i += 1) h.component.handleInput('\x1b[A');
		for (let i = 0; i < 3; i += 1) h.component.handleInput('\x1b[B'); // criteria general
		h.component.handleInput('\r');
		expect(h.component.render(120).join('\n')).toContain('编辑 general criteria');
		h.component.handleInput('X');
		h.component.handleInput('\r');
		await h.tick();
		expect(h.readConfig().classifier.criteria.general).toBe('xX');

		h.component.handleInput('g');
		await h.tick();
		expect(h.readConfig().classifier.criteria.general).toContain('档位「general」');
		await h.close();
	});
});

describe('/ui-decision 能力位注册（票 32）', () => {
	it('discover 暴露 pi-model-router:classifier 与中文说明；takeover 与面板共用判定', async () => {
		const h = makeHarness({
			enabled: true,
			cache: { enabled: false },
			models: { general: ['fixture/chat'] },
			default: 'general',
			strategy: 'weighted',
			classifier: {
				enabled: true,
				backend: 'prompt',
				model: 'fixture/chat',
				criteria: { general: 'x' },
			},
		});
		const discovered: Array<{
			plugin: string;
			id: string;
			label: string;
			description: string;
			takeover: (ctx: unknown) => Promise<string>;
		}> = [];
		for (const handler of h.eventHandlers.get('ui-decision:discover') ?? []) {
			handler((item: (typeof discovered)[number]) => discovered.push(item));
		}
		expect(discovered.map((item) => item.id)).toEqual([
			'pi-model-router:classifier',
			'pi-model-router:pool-selection',
		]);
		expect(await discovered[1]!.takeover(h.ctx)).toBe('本地关闭');
		expect(discovered[0]).toMatchObject({
			plugin: 'pi-model-router',
			id: 'pi-model-router:classifier',
		});
		expect(discovered[0]!.label).toContain('档位判定');
		expect(await discovered[0]!.takeover(h.ctx)).toBe('模型接管');
		expect(h.eventHandlers.has('ui-decision:changed')).toBe(true);
		h.openClassifier();
		h.component.handleInput(' ');
		await h.tick();
		expect(await discovered[0]!.takeover(h.ctx)).toBe('本地关闭');
		for (let i = 0; i < 12; i++) h.component.handleInput('\x1b[B');
		h.component.handleInput(' ');
		await h.tick();
		expect(await discovered[0]!.takeover(h.ctx)).toBe('本地关闭');
		expect(await discovered[1]!.takeover(h.ctx)).toBe('模型不可用');
		await h.close();
	});
});

describe('重置后空用户态可用（票 23）', () => {
	it('没有 config/model-profiles/state 时面板显示空池提示、无旧状态冲突、无加载报错，可 b 重新生成', async () => {
		const errors: string[] = [];
		const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
			errors.push(args.map(String).join(' '));
		});
		try {
			const h = makeHarness(null);
			const screen = () => h.component.render(120).join('\n');
			expect(screen()).toContain('还没有模型池');
			expect(screen()).not.toContain('旧状态冲突');
			expect(errors.filter((line) => line.includes('[bifrost/config] error:'))).toEqual([]);
			h.openConfig();
			expect(screen()).toContain('（还没有模型池：按 b 生成，或按 n 建档位）');
			h.component.handleInput('b');
			h.component.handleInput('b');
			await h.tick();
			h.component.handleInput('\x1b');
			await h.tick();
			expect(Object.keys(h.readConfig().models).length).toBeGreaterThan(0);
			await h.close();
		} finally {
			spy.mockRestore();
		}
	});
});

describe('pi-native 判定模型目录与选择（ADR-0168 D10 / 票 31）', () => {
	it('按 type=classifier 读取目录（对齐 permission-gate getAvailableOfType），可选 typesafe/jev-latest', async () => {
		const h = makeHarness(
			{
				enabled: true,
				cache: { enabled: false },
				models: { general: ['fixture/chat'] },
				default: 'general',
				strategy: 'weighted',
				classifier: {
					enabled: true,
					backend: 'pi-native',
					piNative: {},
					criteria: { general: 'x' },
				},
			},
			undefined,
			{ classifierModels: [{ type: 'classifier', provider: 'typesafe', id: 'jev-latest' }] },
		);
		const screen = () => h.component.render(120).join('\n');
		h.openClassifier();
		expect(screen()).toContain('自动选择（Pi 分类器目录）');
		expect(screen()).toContain('开（模型接管）');
		h.component.handleInput('\x1b[B');
		h.component.handleInput('\x1b[B'); // 判定模型
		h.component.handleInput('\r');
		expect(screen()).toContain('选择 pi-native 判定模型');
		expect(screen()).toContain('typesafe/jev-latest');
		h.component.handleInput('\x1b[B'); // 自动选择 → typesafe/jev-latest
		h.component.handleInput('\r');
		await h.tick();
		expect(h.readConfig().classifier.piNative.model).toBe('typesafe/jev-latest');
		expect(screen()).toContain('typesafe/jev-latest');
		await h.close();
	});

	it('分类器无凭据时不把不可用模型放进可选目录', async () => {
		const h = makeHarness(
			{
				enabled: true,
				cache: { enabled: false },
				models: { general: ['fixture/chat'] },
				default: 'general',
				strategy: 'weighted',
				classifier: { enabled: true, backend: 'pi-native', criteria: { general: 'x' } },
			},
			undefined,
			{
				classifierModels: [{ type: 'classifier', provider: 'typesafe', id: 'jev-latest' }],
				classifierConfigured: false,
			},
		);
		const screen = () => h.component.render(120).join('\n');
		h.openClassifier();
		expect(screen()).toContain('关（后端不可用）');
		expect(screen()).toContain('没有可用的 classifier 模型');
		expect(screen()).not.toContain('typesafe/jev-latest');
		await h.close();
	});
});
