/**
 * pi-model-router 面板 TUI 交互回归（§3.6/§3.7/§3.8）：
 * - Space 切换状态、Enter 进入编辑/详情，二者不串
 * - 配置页 Space 设默认档位、Enter 在档位/模型行进入权重/评分编辑
 * - 每个 tab 独立记住选中位置，切走再切回不回到第一行
 * - 三行自解释页脚（说明 / 选中上下文 / 键位）且 60 列不截断键位
 * - 状态页展示当前默认档位，最近决策单独一行（旧决策不再冒充当前配置）
 * - 分类器判定模型选择器从当前模型开始高亮
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { visibleWidth } from '@earendil-works/pi-tui';
import { afterEach, describe, expect, it } from 'vitest';
import {
	PANEL_ROWS,
	emptyCost,
	openRouterPanel,
	renderPanel,
	type PanelClassifierView,
	type PanelConfigMutation,
	type PanelData,
	type PanelState,
} from '../../../extensions/auto/pi-model-router/upstream/router-panel.js';
import {
	emptyProfiles,
	neutralModelScores,
	type ModelProfiles,
} from '../../../extensions/auto/pi-model-router/upstream/model-profiles.js';
import bifrostExtension from '../../../extensions/auto/pi-model-router/upstream/index.js';

const theme = {
	fg: (_tone: string, text: string) => text,
	bold: (text: string) => text,
};

function classifierView(patch: Partial<PanelClassifierView> = {}): PanelClassifierView {
	return {
		configuredEnabled: true,
		effectiveEnabled: false,
		enablementSource: 'configuration',
		stateLabel: '关（配置关闭）',
		ready: false,
		usable: true,
		usableLabel: '可用，Space 开启',
		backend: { effective: 'prompt', auto: true, reason: 'no credential detected' },
		modelBackend: 'prompt',
		promptModel: 'fixture/a',
		piNativeModel: '',
		modelLabel: 'fixture/a',
		criteria: { general: '档位「general」偏好维度：推理、编码。' },
		configErrors: [],
		takeover: 'none',
		takeoverLabel: '未接管（配置关闭）',
		takeoverReason: 'disabled',
		canRepairLegacy: false,
		...patch,
	};
}

function baseData(patch: Partial<PanelData> = {}): PanelData {
	const profiles: ModelProfiles = emptyProfiles();
	for (const model of ['fixture/a', 'fixture/b']) {
		profiles.models[model] = {
			scores: neutralModelScores(),
			updatedAt: '2026-12-15T00:00:00Z',
		};
	}
	return {
		status: {
			enabled: true,
			takeover: 'auto',
			model: 'fixture/a',
			tier: 'general',
			tierSource: 'config',
			strategy: 'weighted',
			classifier: '关（配置关闭）',
			pinned: null,
		},
		pool: [
			{
				tier: 'general',
				rows: [
					{ model: 'fixture/a', recentFailures: 1, cooldownMinutes: 12 },
					{ model: 'fixture/b', recentFailures: 0, cooldownMinutes: null },
				],
			},
		],
		decisions: [
			{
				ts: '2026-12-15T06:30:00.000Z',
				tier: 'general',
				tierSource: 'regex',
				model: 'fixture/a',
				skipped: [],
			},
			{
				ts: '2026-12-15T06:31:00.000Z',
				tier: 'quick',
				tierSource: 'classifier',
				model: 'fixture/b',
				skipped: [],
			},
		],
		cost: emptyCost(),
		config: {
			defaultTier: 'general',
			strategy: 'weighted',
			tiers: [
				{ tier: 'general', models: ['fixture/a'] },
				{ tier: 'quick', models: ['fixture/b'] },
			],
		},
		catalog: ['fixture/a', 'fixture/b', 'fixture/c'],
		profiles,
		classifier: classifierView(),
		classifierCatalog: ['typesafe/jev-latest', 'typesafe/other'],
		...patch,
	};
}

interface Component {
	render(width: number): string[];
	handleInput(data: string): void;
}

function mount(load: () => PanelData, actions: Parameters<typeof openRouterPanel>[2] = {}) {
	let component: Component | undefined;
	const ctx = {
		mode: 'tui',
		ui: {
			custom: (factory: (tui: unknown, t: unknown, k: unknown, d: unknown) => Component) => {
				component = factory({ requestRender: () => {} }, theme, {}, () => {});
				return new Promise<unknown>(() => {});
			},
		},
	};
	void openRouterPanel(ctx as never, load, actions);
	return component!;
}

function openConfig(component: Component): void {
	for (let i = 0; i < 4; i += 1) component.handleInput('\x1b[C');
}

const tick = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 20));

describe('面板交互语义（Space 状态 / Enter 编辑）', () => {
	it('配置页 Space 设默认档位、Enter 在档位/模型行进入权重/评分编辑', async () => {
		const calls: PanelConfigMutation[] = [];
		let data = baseData();
		const component = mount(() => data, {
			mutateConfig: async (mutation) => {
				calls.push(mutation);
				if (mutation.kind === 'set-default') {
					data = baseData({
						config: {
							defaultTier: mutation.tier,
							strategy: 'weighted',
							tiers: data.config?.tiers ?? [],
						},
					});
				}
				return { ok: true };
			},
		});
		openConfig(component);
		// targets: 0 默认档位 / 1 策略 / 2 general 档 / 3 fixture/a / 4 quick 档 / 5 fixture/b
		for (let i = 0; i < 4; i += 1) component.handleInput('\x1b[B');
		expect(component.render(100).join('\n')).toContain('> [ ] quick  1 个模型');
		component.handleInput(' ');
		await tick();
		expect(calls).toEqual([{ kind: 'set-default', tier: 'quick' }]);
		const afterDefault = component.render(100).join('\n');
		expect(afterDefault).toContain('> [x] quick  1 个模型');
		expect(afterDefault).toContain('默认档位  quick');

		// Enter 在档位行进入权重编辑（不是静默切开关或加模型）
		component.handleInput('\r');
		expect(component.render(100).join('\n')).toContain('档位权重 quick');
		component.handleInput('\x1b'); // 返回配置页，保留选中位置
		expect(component.render(100).join('\n')).toContain('[配置]');
		component.handleInput('\x1b[B'); // fixture/b（模型行）
		component.handleInput('\r');
		expect(component.render(100).join('\n')).toContain('评分 fixture/b');
	});

	it('模型选择器：Space 勾选/取消，未勾选 Enter 不关闭选择器，Esc 返回保留视图', () => {
		const data = baseData({
			config: {
				defaultTier: 'general',
				strategy: 'weighted',
				tiers: [{ tier: 'general', models: ['fixture/a'] }],
			},
		});
		const component = mount(() => data);
		openConfig(component);
		component.handleInput('\x1b[B');
		component.handleInput('\x1b[B'); // general 档位行
		component.handleInput('a');
		expect(component.render(100).join('\n')).toContain('添加模型到 general');
		// fixture/a 已在池中；光标默认 0
		component.handleInput(' ');
		expect(component.render(100).join('\n')).toContain('已勾选 0');
		component.handleInput('\x1b[B'); // fixture/b
		component.handleInput(' '); // 勾选
		expect(component.render(100).join('\n')).toContain('[x] fixture/b');
		expect(component.render(100).join('\n')).toContain('已勾选 1');
		component.handleInput(' ');
		expect(component.render(100).join('\n')).toContain('[ ] fixture/b');
		component.handleInput('\r'); // 未勾选 → 保留选择器并提示
		expect(component.render(100).join('\n')).toContain('未勾选任何模型');
		expect(component.render(100).join('\n')).toContain('添加模型到 general');
		component.handleInput('\x1b');
		expect(component.render(100).join('\n')).toContain('[配置]');
	});

	it('池内选模独立开关：Enter 不改状态，Space 只写池内选模', () => {
		const calls: PanelConfigMutation[] = [];
		const data = baseData({ poolSelection: { enabled: false, label: '本地关闭' } });
		const component = mount(() => data, {
			mutateConfig: async (mutation) => {
				calls.push(mutation);
				return { ok: true };
			},
		});
		component.handleInput('\x1b[D');
		for (let i = 0; i < 12; i++) component.handleInput('\x1b[B');
		const lines = component.render(60);
		expect(lines).toHaveLength(15);
		expect(lines.join('\n')).toContain('选中：池内选模');
		component.handleInput('\r');
		expect(calls).toEqual([]);
		component.handleInput(' ');
		expect(calls).toEqual([{ kind: 'set-pool-selection-enabled', enabled: true }]);
	});

	it('分类器页 Enter 不改状态；Space 只在开关行切换；Enter 在模型行从当前模型高亮', () => {
		const calls: PanelConfigMutation[] = [];
		const data = baseData({
			classifier: classifierView({
				backend: { effective: 'pi-native', auto: false, reason: 'explicit' },
				modelBackend: 'pi-native',
				piNativeModel: 'typesafe/jev-latest',
				modelLabel: 'typesafe/jev-latest',
			}),
		});
		const component = mount(() => data, {
			mutateConfig: async (mutation) => {
				calls.push(mutation);
				return { ok: true };
			},
		});
		component.handleInput('\x1b[D'); // 状态 ← 分类器
		component.handleInput('\r');
		expect(calls).toEqual([]);
		component.handleInput(' ');
		expect(calls[0]).toEqual({ kind: 'set-classifier-enabled', enabled: true });
		component.handleInput('\x1b[B'); // 后端
		component.handleInput('\x1b[B'); // 判定模型
		component.handleInput('\r');
		const screen = component.render(100).join('\n');
		expect(screen).toContain('选择 pi-native 判定模型');
		expect(screen).toContain('> typesafe/jev-latest');
	});
});

describe('面板导航状态保持与自解释页脚', () => {
	it('每个 tab 独立记住选中位置；切走再切回不重置', () => {
		const component = mount(() => baseData());
		component.handleInput('\t'); // pool
		component.handleInput('\x1b[B'); // 选中第 2 个模型 fixture/b
		expect(component.render(100).join('\n')).toContain('> fixture/b');
		component.handleInput('\t'); // decisions
		component.handleInput('\x1b[B'); // 选中第 2 条
		expect(component.render(100).join('\n')).toContain('> 12-15 06:31');
		component.handleInput('\t'); // cost
		component.handleInput('\t'); // config
		for (let i = 0; i < 5; i += 1) component.handleInput('\x1b[B'); // fixture/b
		expect(component.render(100).join('\n')).toContain('>   fixture/b');
		component.handleInput('\t'); // classifier
		component.handleInput('\x1b[D'); // 回 config：保留 fixture/b
		expect(component.render(100).join('\n')).toContain('>   fixture/b');
		component.handleInput('\x1b[D'); // 回 cost
		component.handleInput('\x1b[D'); // 回 decisions：保留第 2 条
		expect(component.render(100).join('\n')).toContain('> 12-15 06:31');
		component.handleInput('\x1b[D'); // 回 pool：保留第 2 个模型
		expect(component.render(100).join('\n')).toContain('> fixture/b');
	});

	it('池健康默认就高亮第 1 个模型并可 c 恢复冷却（不再需要先按 ↓）', async () => {
		const recovered: string[] = [];
		const component = mount(() => baseData(), {
			recover: async (model) => {
				recovered.push(model);
			},
		});
		component.handleInput('\t'); // pool
		expect(component.render(100).join('\n')).toContain('> fixture/a');
		component.handleInput('c');
		await tick();
		expect(recovered).toEqual(['fixture/a']);
	});

	it('决策页 Enter 与 ^⇧O 都能展开/折叠，换行自动折叠', () => {
		const component = mount(() =>
			baseData({
				decisions: [
					{
						ts: '2026-12-15T06:30:00.000Z',
						tier: 'general',
						tierSource: 'regex',
						model: 'fixture/a',
						skipped: [
							{ model: 'fixture/b', reason: 'weighted_score', evidence: '3.0 < 4.0' },
						],
					},
					{
						ts: '2026-12-15T06:31:00.000Z',
						tier: 'quick',
						tierSource: 'classifier',
						model: 'fixture/b',
						skipped: [],
					},
				],
			}),
		);
		component.handleInput('\x1b[C');
		component.handleInput('\x1b[C'); // decisions
		expect(component.render(100).join('\n')).not.toContain('3.0 < 4.0');
		component.handleInput('\r');
		expect(component.render(100).join('\n')).toContain('3.0 < 4.0');
		component.handleInput('\x1b[B');
		expect(component.render(100).join('\n')).not.toContain('3.0 < 4.0');
	});

	it.each(['status', 'pool', 'decisions', 'cost', 'config', 'classifier'] as const)(
		'%s 视图固定三行页脚：说明 / 选中上下文 / 键位，且 60 列键位不截断',
		(view) => {
			const state: PanelState = {
				view,
				data: baseData({
					status: {
						...baseData().status,
						tier: 'quick',
						recent: { tier: 'general', tierSource: 'regex' },
					},
				}),
				selected: 0,
				expanded: false,
			};
			const lines = renderPanel(state, 60, theme);
			expect(lines).toHaveLength(PANEL_ROWS);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
			expect(lines[11]).toContain('说明');
			expect(lines[12]).toMatch(/选中|当前|只读/);
			expect(lines[13]).not.toContain('...');
		},
	);

	it('状态页：档位显示当前默认档位，最近判定单独一行（旧决策不冒充当前配置）', () => {
		const text = renderPanel(
			{
				view: 'status',
				data: baseData({
					status: {
						...baseData().status,
						tier: 'quick',
						recent: { tier: 'general', tierSource: 'regex' },
					},
				}),
				selected: 0,
				expanded: false,
			},
			80,
			theme,
		).join('\n');
		expect(text).toContain('档位  quick（默认档位）');
		expect(text).toContain('最近判定  general（来源 正则）');
		expect(text).not.toContain('档位  general');
	});

	it('状态页空池 + 最近判定同时存在时仍显示全部字段（开关不被滚出）', () => {
		const data = baseData({
			config: { defaultTier: 'general', strategy: 'weighted', tiers: [] },
			pool: [],
			status: {
				...baseData().status,
				tier: 'general',
				recent: { tier: 'general', tierSource: 'regex' },
			},
		});
		const text = renderPanel(
			{ view: 'status', data, selected: 0, expanded: false },
			80,
			theme,
		).join('\n');
		expect(text).toContain('还没有模型池：按 b 生成，或按 a 加模型');
		expect(text).toContain('最近判定  general（来源 正则）');
		expect(text).toMatch(/开关\s+开/);
	});
});

// ── 真实扩展接线：默认档位落盘 + 状态页不再被旧决策覆盖 ──────────────
const dirs: string[] = [];
const previousAgent = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
	if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgent;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('真实扩展接线：默认档位与最近决策分离', () => {
	it('Space 设默认档位落盘；状态页显示 quick 默认档位，最近判定仍为历史 general', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'router-tui-interactions-'));
		dirs.push(dir);
		const agent = join(dir, 'agent');
		const cwd = join(dir, 'cwd');
		const dataDir = join(agent, 'extensions-data', 'pi-model-router');
		mkdirSync(join(dataDir, 'runtime', 'decisions'), { recursive: true });
		mkdirSync(cwd, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = agent;
		const configPath = join(dataDir, 'config.json');
		writeFileSync(
			configPath,
			JSON.stringify(
				{
					enabled: true,
					cache: { enabled: false },
					models: { general: ['fixture/chat'], quick: ['fixture/alt'] },
					default: 'general',
					strategy: 'weighted',
					classifier: { enabled: false },
				},
				null,
				2,
			),
		);
		const day = new Date().toISOString().slice(0, 10);
		writeFileSync(
			join(dataDir, 'runtime', 'decisions', `${day}.jsonl`),
			`${JSON.stringify({
				ts: '2026-12-15T06:30:00.000Z',
				kind: 'dispatch',
				tier: 'general',
				tierSource: 'regex',
				model: 'fixture/chat',
				candidatePool: ['fixture/chat'],
				skipped: [],
				classifierCostUsd: null,
				promptTokens: null,
			})}\n`,
		);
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
			const models = [
				{ provider: 'fixture', id: 'chat', name: 'chat', api: 'openai-completions' },
				{ provider: 'fixture', id: 'alt', name: 'alt', api: 'openai-completions' },
			];
			let component: Component | undefined;
			let finish: (() => void) | undefined;
			const ctx = {
				cwd,
				mode: 'tui',
				hasUI: true,
				signal: new AbortController().signal,
				model: models[0],
				modelRegistry: {
					getAvailable: () => models,
					getAll: () => models,
					find: (provider: string, id: string) =>
						models.find((model) => model.provider === provider && model.id === id),
					getProviderAuthStatus: () => ({ configured: true }),
					refresh: async () => ({ refreshed: [], errors: new Map() }),
				},
				sessionManager: {
					getHeader: () => ({ id: 'tui-interactions-session' }),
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
							() => finish?.(),
						);
						return new Promise<void>((resolve) => {
							finish = resolve;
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
			openConfig(component!);
			for (let i = 0; i < 4; i += 1) component!.handleInput('\x1b[B'); // quick 档位行
			component!.handleInput(' ');
			await tick();
			expect(JSON.parse(readFileSync(configPath, 'utf8')).default).toBe('quick');
			component!.handleInput('\t'); // 配置 → 分类器
			component!.handleInput('\t'); // 分类器 → 状态
			const status = component!.render(100).join('\n');
			expect(status).toContain('[状态]');
			expect(status).toContain('档位  quick（默认档位）');
			expect(status).toContain('最近判定  general（来源 正则）');
			component!.handleInput('q');
			await panelPromise;
		} finally {
			process.chdir(previousCwd);
		}
	});
});
