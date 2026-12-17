/**
 * 票 27/31/32：配置视图评分/权重/信号交互 + 分类器 tab + 决策加权明细 + /ui-decision 状态共用。
 */
import { visibleWidth } from '@earendil-works/pi-tui';
import { describe, expect, it } from 'vitest';
import {
	PANEL_ROWS,
	emptyCost,
	openRouterPanel,
	prefillRatingScores,
	renderPanel,
	type PanelClassifierView,
	type PanelConfigMutation,
	type PanelData,
	type PanelState,
	type RouterPanelView,
} from '../../../extensions/auto/pi-model-router/upstream/router-panel.js';
import {
	emptyProfiles,
	neutralModelScores,
	type ModelProfiles,
} from '../../../extensions/auto/pi-model-router/upstream/model-profiles.js';
import { resolveClassifierTakeover } from '../../../extensions/auto/pi-model-router/upstream/classifier-takeover.js';

const theme = {
	fg: (_tone: string, text: string) => text,
	bold: (text: string) => text,
};

const view: RouterPanelView = {
	enabled: true,
	takeover: 'auto',
	model: 'fixture/a',
	tier: 'general',
	tierSource: 'config',
	strategy: 'weighted',
	classifier: '关（旧状态冲突）',
	pinned: null,
};

function classifierView(patch: Partial<PanelClassifierView> = {}): PanelClassifierView {
	return {
		configuredEnabled: true,
		effectiveEnabled: false,
		enablementSource: 'legacy-conflict',
		stateLabel: '关（旧状态冲突）',
		ready: false,
		usable: true,
		usableLabel: '可用，Space 开启',
		backend: { effective: 'prompt', auto: true, reason: 'no credential detected' },
		modelBackend: 'prompt',
		promptModel: 'fixture/classifier',
		piNativeModel: '',
		modelLabel: 'fixture/classifier',
		criteria: { general: '档位「general」偏好维度：推理、编码、上下文窗口。' },
		configErrors: [],
		legacyConflict: { saved: false, configured: true },
		takeover: 'none',
		takeoverLabel: '未接管（旧状态冲突）',
		takeoverReason: 'legacy_conflict',
		canRepairLegacy: true,
		...patch,
	};
}

function baseData(patch: Partial<PanelData> = {}): PanelData {
	const profiles = patch.profiles ?? emptyProfiles();
	return {
		status: view,
		pool: [
			{
				tier: 'general',
				rows: [{ model: 'fixture/a', success: 0, attempts: 0, cooldownMinutes: null }],
			},
		],
		decisions: [],
		cost: emptyCost(),
		config: {
			defaultTier: 'general',
			strategy: 'weighted',
			tiers: [{ tier: 'general', models: ['fixture/a'] }],
		},
		catalog: ['fixture/a', 'fixture/new'],
		profiles,
		classifier: classifierView(),
		classifierCatalog: ['fixture/classifier'],
		...patch,
	};
}

function state(patch: Partial<PanelState> = {}): PanelState {
	return {
		view: 'classifier',
		data: baseData(),
		selected: 0,
		expanded: false,
		...patch,
	};
}

describe('分类器 tab 渲染（票 31）', () => {
	it.each([60, 80, 120])('%i 宽：六 tab 完整可见且每行不超宽、行数恒定', (width) => {
		const lines = renderPanel(state(), width, theme);
		expect(lines).toHaveLength(PANEL_ROWS);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		const text = lines.join('\n');
		for (const label of ['状态', '池健康', '决策记录', '成本', '配置', '[分类器]']) {
			expect(text).toContain(label);
		}
		const tabs = lines[1]!;
		expect(visibleWidth(tabs)).toBeLessThanOrEqual(width);
	});

	it('显示真实状态/可用提示/后端/判定模型/接管状态（注明总控）/criteria/修复入口', () => {
		const text = renderPanel(state(), 120, theme).join('\n');
		expect(text).toContain('关（旧状态冲突）');
		expect(text).toContain('可用，Space 开启');
		expect(text).toContain('auto：no credential detected');
		expect(text).toContain('fixture/classifier');
		expect(text).toContain('未接管（旧状态冲突）');
		expect(text).toContain('/ui-decision');
		expect(text).toContain('[general]');
		expect(text).toContain('旧状态冲突：按 Enter 清理 legacy classifierEnabled');
	});

	it('状态视图的分类字段显示真实状态而非仅 config', () => {
		const text = renderPanel(
			{
				view: 'status',
				data: baseData({ status: { ...view, classifier: '关（旧状态冲突）' } }),
				selected: 0,
				expanded: false,
			},
			80,
			theme,
		).join('\n');
		expect(text).toContain('关（旧状态冲突）');
	});
});

describe('配置视图评分/权重/信号（票 26/27）', () => {
	const profiles = (): ModelProfiles => {
		const p = emptyProfiles();
		p.models['fixture/a'] = { scores: neutralModelScores(), updatedAt: '2026-12-15T00:00:00Z' };
		return p;
	};

	it('显示信号摘要与未评分标记', () => {
		const data = baseData({
			profiles: { ...profiles(), models: {} },
			config: {
				defaultTier: 'general',
				strategy: 'weighted',
				tiers: [{ tier: 'general', models: ['fixture/a'] }],
			},
		});
		const text = renderPanel(
			{ view: 'config', data, selected: 0, expanded: false },
			120,
			theme,
		).join('\n');
		expect(text).toContain('信号');
		expect(text).toContain('代码/调试 开');
		expect(text).toContain('fixture/a  （未评分）');
	});

	interface Component {
		render(width: number): string[];
		handleInput(data: string): void;
	}

	const makeHarness = (
		options: { data?: () => PanelData; saveResult?: { ok: boolean; message?: string } } = {},
	) => {
		const calls: PanelConfigMutation[] = [];
		let component: Component | undefined;
		const ctx = {
			mode: 'tui',
			ui: {
				custom: (
					factory: (tui: unknown, t: unknown, k: unknown, d: unknown) => Component,
				) => {
					component = factory({ requestRender: () => {} }, theme, {}, () => {});
					return new Promise<unknown>(() => {});
				},
			},
		};
		void openRouterPanel(
			ctx as never,
			() => options.data?.() ?? baseData({ profiles: profiles() }),
			{
				mutateConfig: async (mutation) => {
					calls.push(mutation);
					return options.saveResult ?? { ok: true };
				},
			},
		);
		return { component: component!, calls };
	};

	const openConfig = (component: Component): void => {
		for (let i = 0; i < 4; i += 1) component.handleInput('\x1b[C');
	};

	it('e 打开评分向导：1–5 打分 + t 备注 + Enter 保存并传给 mutateConfig', async () => {
		const h = makeHarness();
		openConfig(h.component);
		h.component.handleInput('\x1b[B');
		h.component.handleInput('\x1b[B');
		h.component.handleInput('\x1b[B'); // fixture/a
		h.component.handleInput('e');
		expect(h.component.render(120).join('\n')).toContain('评分 fixture/a');
		for (let i = 0; i < 7; i += 1) h.component.handleInput('5');
		h.component.handleInput('t');
		h.component.handleInput('h');
		h.component.handleInput('i');
		h.component.handleInput('\r'); // 结束备注编辑
		h.component.handleInput('\r'); // 保存
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(h.calls).toEqual([
			{
				kind: 'save-model-profile',
				model: 'fixture/a',
				scores: {
					reasoning: 5,
					coding: 5,
					longContext: 5,
					contextWindow: 5,
					toolUse: 5,
					cost: 5,
					speed: 5,
				},
				note: 'hi',
			},
		]);
	});

	it('a 添加模型后自动进入未评分模型评分向导；Esc 可跳过', async () => {
		let added = false;
		let component: Component | undefined;
		const calls: PanelConfigMutation[] = [];
		const ctx = {
			mode: 'tui',
			ui: {
				custom: (
					factory: (tui: unknown, t: unknown, k: unknown, d: unknown) => Component,
				) => {
					component = factory({ requestRender: () => {} }, theme, {}, () => {});
					return new Promise<unknown>(() => {});
				},
			},
		};
		const data = (): PanelData =>
			baseData({
				profiles: profiles(),
				catalog: ['fixture/a', 'fixture/new'],
				config: {
					defaultTier: 'general',
					strategy: 'weighted',
					tiers: [
						{
							tier: 'general',
							models: added ? ['fixture/a', 'fixture/new'] : ['fixture/a'],
						},
					],
				},
			});
		void openRouterPanel(ctx as never, data, {
			mutateConfig: async (mutation) => {
				calls.push(mutation);
				if (mutation.kind === 'add-models') added = true;
				return { ok: true };
			},
		});
		openConfig(component!);
		component!.handleInput('\x1b[B');
		component!.handleInput('\x1b[B');
		component!.handleInput('\x1b[B'); // 档位 general
		component!.handleInput('a');
		component!.handleInput('\x1b[B'); // fixture/new
		component!.handleInput(' ');
		component!.handleInput('\r');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(component!.render(120).join('\n')).toContain('评分 fixture/new');
		component!.handleInput('\x1b');
		expect(component!.render(120).join('\n')).toContain('[配置]');
		expect(calls[0]).toEqual({ kind: 'add-models', tier: 'general', models: ['fixture/new'] });
	});

	it('w 打开档位权重编辑；数字键 0–5 修改并保存', async () => {
		const h = makeHarness();
		openConfig(h.component);
		h.component.handleInput('\x1b[B');
		h.component.handleInput('\x1b[B'); // general 标题
		h.component.handleInput('w');
		expect(h.component.render(120).join('\n')).toContain('档位权重 general');
		for (const digit of ['5', '4', '3', '2', '1', '0', '5']) h.component.handleInput(digit);
		h.component.handleInput('\r');
		await new Promise((resolve) => setTimeout(resolve, 20));
		const call = h.calls[0];
		expect(call?.kind).toBe('save-tier-weights');
		if (call?.kind === 'save-tier-weights') {
			expect(call.tier).toBe('general');
			expect(call.weights).toEqual({
				reasoning: 5,
				coding: 4,
				longContext: 3,
				contextWindow: 2,
				toolUse: 1,
				cost: 0,
				speed: 5,
			});
		}
	});

	it('g 打开信号编辑：空格开关、←→ 调 boost、Enter 保存', async () => {
		const h = makeHarness();
		openConfig(h.component);
		h.component.handleInput('g');
		expect(h.component.render(120).join('\n')).toContain('信号开关与 boost');
		h.component.handleInput(' ');
		h.component.handleInput('\x1b[C');
		h.component.handleInput('\r');
		await new Promise((resolve) => setTimeout(resolve, 20));
		const call = h.calls[0];
		expect(call?.kind).toBe('save-prompt-signals');
		if (call?.kind === 'save-prompt-signals') {
			expect(call.signals[0]?.enabled).toBe(false);
			expect(call.signals[0]?.boost.coding).toBe(3);
		}
	});

	it('全 0 权重保存失败时回显中文原因', async () => {
		const h = makeHarness({
			saveResult: { ok: false, message: '档位 general 的 7 维权重不能全为 0' },
		});
		openConfig(h.component);
		h.component.handleInput('\x1b[B');
		h.component.handleInput('\x1b[B');
		h.component.handleInput('w');
		for (let i = 0; i < 7; i += 1) h.component.handleInput('0');
		h.component.handleInput('\r');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(h.component.render(120)[12]).toContain('不能全为 0');
	});
});

describe('分类器 tab 交互（票 31）', () => {
	interface Component {
		render(width: number): string[];
		handleInput(data: string): void;
	}

	const makeHarness = (classifierPatch: Partial<PanelClassifierView> = {}) => {
		const calls: PanelConfigMutation[] = [];
		let component: Component | undefined;
		const ctx = {
			mode: 'tui',
			ui: {
				custom: (
					factory: (tui: unknown, t: unknown, k: unknown, d: unknown) => Component,
				) => {
					component = factory({ requestRender: () => {} }, theme, {}, () => {});
					return new Promise<unknown>(() => {});
				},
			},
		};
		const data = (): PanelData => baseData({ classifier: classifierView(classifierPatch) });
		void openRouterPanel(ctx as never, data, {
			mutateConfig: async (mutation) => {
				calls.push(mutation);
				return { ok: true };
			},
		});
		const open = (): void => {
			component!.handleInput('\x1b[D'); // 状态 ← 分类器（最后一个 tab）
		};
		return { component: component!, calls, open };
	};

	it('Space 切换分类器开关；Enter 不改变状态（§3.6）', async () => {
		const h = makeHarness();
		h.open();
		expect(h.component.render(120).join('\n')).toContain('[分类器]');
		h.component.handleInput('\r');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(h.calls).toEqual([]);
		h.component.handleInput(' ');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(h.calls[0]).toEqual({ kind: 'set-classifier-enabled', enabled: true });
	});

	it('Enter 在后端/模型/criteria/修复行触发对应修改；g 重生成 criteria', async () => {
		const h = makeHarness();
		h.open();
		h.component.handleInput('\x1b[B'); // 后端
		h.component.handleInput('\r');
		expect(h.component.render(120).join('\n')).toContain('选择分类器后端');
		h.component.handleInput('\x1b[B'); // pi-native
		h.component.handleInput('\r');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(h.calls[0]).toEqual({ kind: 'set-classifier-backend', backend: 'pi-native' });

		h.component.handleInput('\x1b[B'); // 判定模型
		h.component.handleInput('\r');
		expect(h.component.render(120).join('\n')).toContain('选择 prompt 判定模型');
		h.component.handleInput('\x1b[B');
		h.component.handleInput('\r');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(h.calls[1]).toEqual({
			kind: 'set-classifier-model',
			backend: 'prompt',
			model: 'fixture/a',
		});

		h.component.handleInput('\x1b[B'); // criteria general
		h.component.handleInput('\r');
		expect(h.component.render(120).join('\n')).toContain('编辑 general criteria');
		h.component.handleInput('X');
		h.component.handleInput('\r');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(h.calls[2]?.kind).toBe('set-classifier-criteria');

		h.component.handleInput('g');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(h.calls[3]).toEqual({ kind: 'regenerate-classifier-criteria' });

		h.component.handleInput('\x1b[B'); // 修复行
		h.component.handleInput('\r');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(h.calls[4]).toEqual({ kind: 'repair-legacy-classifier-state' });
	});
});

describe('决策视图加权明细与接管纯函数（票 28/32）', () => {
	it('^⇧O 展开显示 selection 各模型加权总分与选中模型各维贡献', () => {
		const data = baseData({
			decisions: [
				{
					ts: '2026-12-15T06:30:00.000Z',
					tier: 'general',
					tierSource: 'regex',
					model: 'fixture/a',
					skipped: [
						{ model: 'fixture/b', reason: 'weighted_score', evidence: '3.0 < 4.0' },
					],
					selection: {
						strategy: 'weighted',
						tier: 'general',
						weights: {
							reasoning: 5,
							coding: 0,
							longContext: 0,
							contextWindow: 0,
							toolUse: 0,
							cost: 0,
							speed: 0,
						},
						boosts: {
							reasoning: 0,
							coding: 0,
							longContext: 0,
							contextWindow: 0,
							toolUse: 0,
							cost: 0,
							speed: 0,
						},
						scores: {
							'fixture/a': { ...neutralModelScores(), reasoning: 4 },
							'fixture/b': { ...neutralModelScores(), reasoning: 3 },
						},
					},
				},
			],
		});
		const text = renderPanel(
			{ view: 'decisions', data, selected: 0, expanded: true },
			120,
			theme,
		).join('\n');
		expect(text).toContain('fixture/a 加权 4.00');
		expect(text).toContain('贡献: 推理4×5');
		expect(text).toContain('fixture/b 加权 3.00');
	});

	it('resolver 区分总控关闭/旧冲突/配置错误/模型接管', () => {
		const base = {
			routerEnabled: true,
			configuredEnabled: true,
			backend: 'prompt',
			configErrors: [],
			backendAvailable: true,
		};
		expect(
			resolveClassifierTakeover({
				...base,
				enablement: {
					enabled: false,
					source: 'legacy-conflict',
					legacyConflict: { saved: false, configured: true },
				},
			}).reason,
		).toBe('legacy_conflict');
		expect(
			resolveClassifierTakeover({
				...base,
				enablement: { enabled: true, source: 'configuration' },
				configErrors: ['missing criteria'],
			}).reason,
		).toBe('config_error');
		expect(
			resolveClassifierTakeover({
				...base,
				enablement: { enabled: true, source: 'configuration' },
				backendAvailable: false,
			}).reason,
		).toBe('backend_unavailable');
		const ok = resolveClassifierTakeover({
			...base,
			enablement: { enabled: true, source: 'configuration' },
		});
		expect(ok).toMatchObject({ modelTakeover: true, label: '模型接管', reason: 'model' });
	});
});

describe('模型接管的流动彩标边界（票 32 / ADR-0168 D10）', () => {
	it('只有模型接管标签带 ANSI 流动色；其它接管原因保持纯文字', () => {
		const colorTheme = {
			...theme,
			getColorMode: () => '256color' as const,
		};
		const modelText = renderPanel(
			state({
				data: baseData({
					classifier: classifierView({
						takeover: 'model',
						takeoverLabel: '模型接管',
						takeoverReason: 'model',
						stateLabel: '开（模型接管）',
					}),
				}),
			}),
			120,
			colorTheme,
		).join('\n');
		expect(modelText).toContain('\x1b[38;5;');
		const offText = renderPanel(state(), 120, colorTheme).join('\n');
		expect(offText).not.toContain('\x1b[38;5;');
	});
});

describe('评分向导离线预填（票 26 / ADR-0168 D3）', () => {
	it('按 registry catalog 元数据预填 cost 与 contextWindow 参考分（便宜/大窗更高）', () => {
		const data = baseData({
			catalogMeta: {
				'fixture/a': { cost: 0.1, contextWindow: 200_000 },
				'fixture/b': { cost: 1.0, contextWindow: 32_000 },
				'fixture/c': { cost: 0.5, contextWindow: 64_000 },
			},
		});
		expect(prefillRatingScores(data, 'fixture/a').cost).toBe(5);
		expect(prefillRatingScores(data, 'fixture/a').contextWindow).toBe(5);
		expect(prefillRatingScores(data, 'fixture/b').cost).toBe(1);
		expect(prefillRatingScores(data, 'fixture/b').contextWindow).toBe(1);
		expect(prefillRatingScores(data, 'fixture/unknown')).toEqual(neutralModelScores());
	});
});
