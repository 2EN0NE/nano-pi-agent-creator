/**
 * pi-model-router 面板的 headless TUI 管线测试（MockTerminal + TuiMainScreen + dispatchInput）。
 *
 * 与直接调用 component.handleInput 的测试互补：这里走 pi-tui 的输入入口与快照渲染管线，
 * 验证 Tab/箭头/Space/Enter/Esc 的真实按键语义、六视图快照宽度、三行页脚与选中状态。
 * 真实 PTY e2e 见 test/e2e/extensions/pi-model-router/tui-expect.smoke.test.sh（本机无 pty 时阻塞）。
 */
import { describe, expect, it } from 'vitest';
import {
	MockTerminal,
	TuiMainScreen,
	assertWithinWidth,
	dispatchInput,
	makeMockTheme,
	renderToSnapshot,
	stripAnsi,
} from '../../../src/tui-testing/index.js';
import {
	emptyCost,
	openRouterPanel,
	type PanelClassifierView,
	type PanelConfigMutation,
	type PanelData,
} from '../../../extensions/auto/pi-model-router/upstream/router-panel.js';
import { emptyProfiles } from '../../../extensions/auto/pi-model-router/upstream/model-profiles.js';

const theme = makeMockTheme();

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

function baseData(): PanelData {
	return {
		status: {
			enabled: true,
			takeover: 'auto',
			model: 'fixture/a',
			tier: 'general',
			tierSource: 'config',
			recent: { tier: 'general', tierSource: 'regex' },
			strategy: 'weighted',
			classifier: '关（配置关闭）',
			pinned: null,
		},
		pool: [
			{
				tier: 'general',
				rows: [
					{ model: 'fixture/a', success: 1, attempts: 2, cooldownMinutes: 12 },
					{ model: 'fixture/b', success: 2, attempts: 2, cooldownMinutes: null },
				],
			},
		],
		decisions: [
			{
				ts: '2026-12-15T06:30:00.000Z',
				tier: 'general',
				tierSource: 'regex',
				model: 'fixture/a',
				skipped: [{ model: 'fixture/b', reason: 'weighted_score', evidence: '3.0 < 4.0' }],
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
		catalog: ['fixture/a', 'fixture/b'],
		profiles: emptyProfiles(),
		classifier: classifierView(),
		classifierCatalog: ['typesafe/jev-latest'],
	};
}

function mount() {
	const term = new MockTerminal(80, 24);
	const tui = new TuiMainScreen(term);
	let data = baseData();
	let component:
		| { render(width: number): string[]; handleInput(data: string): void; invalidate(): void }
		| undefined;
	const applied: PanelConfigMutation[] = [];
	let recovered: string[] = [];
	let closed = false;
	const ctx = {
		mode: 'tui',
		ui: {
			custom: (
				factory: (
					tuiArg: unknown,
					themeArg: unknown,
					keys: unknown,
					done: () => void,
				) => {
					render(width: number): string[];
					handleInput(data: string): void;
					invalidate(): void;
				},
			) => {
				component = factory({ requestRender: () => {} }, theme, {}, () => {
					closed = true;
				});
				return new Promise<unknown>(() => {});
			},
		},
	};
	void openRouterPanel(ctx as never, () => data, {
		recover: async (model) => {
			recovered.push(model);
		},
		mutateConfig: async (mutation) => {
			applied.push(mutation);
			if (mutation.kind === 'set-default') {
				data = {
					...data,
					status: { ...data.status, tier: mutation.tier },
					config: { ...data.config!, defaultTier: mutation.tier },
				};
			}
			if (mutation.kind === 'set-classifier-enabled') {
				data = {
					...data,
					classifier: { ...data.classifier!, effectiveEnabled: mutation.enabled },
				};
			}
			return { ok: true };
		},
	});
	if (!component) throw new Error('panel component not captured');
	tui.addChild(component as never);
	tui.setFocus(component as never);
	const snapshot = (width = 80): string[] => renderToSnapshot(tui, width, 24).map(stripAnsi);
	const input = (key: string): void => dispatchInput(tui as never, key);
	return {
		tui,
		component,
		snapshot,
		input,
		applied,
		recovered,
		closed: () => closed,
	};
}

const tick = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 20));

describe('pi-model-router 面板 headless TUI 管线', () => {
	it('打开即渲染 15 行纯横线面板：六 tab + 三行自解释页脚，80/60 列不超宽', () => {
		const h = mount();
		for (const width of [80, 60]) {
			const lines = h.snapshot(width);
			const panel = lines.filter((line) => line.trim().length > 0);
			expect(panel.length).toBeGreaterThan(0);
			assertWithinWidth(lines.map(stripAnsi), width);
			const text = panel.join('\n');
			expect(text).toContain('── 模型路由器 ');
			expect(text).not.toMatch(/[┌┐└┘╭╮╰╯│]/);
			for (const label of ['[状态]', '池健康', '决策记录', '成本', '配置', '分类器']) {
				expect(text).toContain(label);
			}
			expect(text).toContain('说明  看当前谁在决定模型');
			expect(text).toContain('当前：自动');
			expect(text).toContain('o 开关路由');
		}
	});

	it('Tab/箭头切换六个视图，Space 设默认档位走真实按键入口，Enter 进入权重编辑', async () => {
		const h = mount();
		h.input('\t'); // pool
		expect(h.snapshot().join('\n')).toContain('[池健康]');
		expect(h.snapshot().join('\n')).toContain('> fixture/a');
		h.input('c');
		await tick();
		expect(h.recovered).toEqual(['fixture/a']);

		h.input('\t'); // decisions
		h.input('\r');
		expect(h.snapshot().join('\n')).toContain('3.0 < 4.0');
		h.input('\t'); // cost
		h.input('\t'); // config
		expect(h.snapshot().join('\n')).toContain('[配置]');
		for (let i = 0; i < 4; i += 1) h.input('\x1b[B'); // quick 档位行
		expect(h.snapshot().join('\n')).toContain('> [ ] quick  1 个模型');
		h.input(' ');
		await tick();
		expect(h.applied).toEqual([{ kind: 'set-default', tier: 'quick' }]);
		expect(h.snapshot().join('\n')).toContain('> [x] quick  1 个模型');
		h.input('\r');
		expect(h.snapshot().join('\n')).toContain('档位权重 quick');
		h.input('\x1b'); // 返回配置视图
		expect(h.snapshot().join('\n')).toContain('[配置]');
	});

	it('分类器页 Space 开关、Enter 不改状态；Esc 关闭面板', async () => {
		const h = mount();
		h.input('\x1b[D'); // 状态 ← 分类器
		expect(h.snapshot().join('\n')).toContain('[分类器]');
		h.input('\r');
		await tick();
		expect(h.applied).toEqual([]);
		h.input(' ');
		await tick();
		expect(h.applied).toEqual([{ kind: 'set-classifier-enabled', enabled: true }]);
		h.input('\x1b');
		expect(h.closed()).toBe(true);
	});
});
