/**
 * router 侧消费 preset 只读桥（ADR-0171 D4 / 票 14）。
 *
 * 断言两件事：① 桥的降级语义——preset 没装时 router 自有模型权威（null），
 * 但桥存在却读不出可信快照（抛错 / 形态不符）时**fail-closed**视为被接管（ADR-0049：不让权威静默回落）；
 * ② preset 声明 model 时面板把接管方显示为 preset 而不是 auto/physical。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { visibleWidth } from '@earendil-works/pi-tui';
import {
	presetTakesOverModel,
	readPresetState,
} from '../../../extensions/auto/pi-model-router/upstream/preset-bridge.js';
import {
	renderPanel,
	type PanelData,
	type RouterPanelView,
} from '../../../extensions/auto/pi-model-router/upstream/router-panel.js';
import { emptyCost } from '../../../extensions/auto/pi-model-router/upstream/router-panel.js';
import { handleModePin } from '../../../extensions/auto/pi-model-router/upstream/modules/pi/commands/session.js';

const theme = { fg: (_tone: string, text: string) => text, bold: (text: string) => text };

const snapshot = (model: boolean, label = 'plan') => ({
	name: 'plan',
	label,
	source: 'manual',
	dimensions: { model, thinking: false, tools: true, skills: false, instructions: false },
});

function installBridge(api: unknown): void {
	(globalThis as { __presetApi?: unknown }).__presetApi = api;
}

afterEach(() => {
	delete (globalThis as { __presetApi?: unknown }).__presetApi;
	if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgent;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const dirs: string[] = [];
const previousAgent = process.env.PI_CODING_AGENT_DIR;

function isolateAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), 'router-preset-pause-'));
	dirs.push(dir);
	const agent = join(dir, 'agent');
	mkdirSync(agent, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agent;
	return agent;
}

describe('preset 只读桥（消费侧）', () => {
	it('preset 扩展未加载 → null（router 自有模型权威，路由照常）', () => {
		expect(readPresetState()).toBeNull();
		expect(presetTakesOverModel()).toBeNull();
	});

	it('桥存在但没有预设激活（getState 返回 null）→ 不退避、不算接管', () => {
		installBridge({ getState: () => null });
		expect(readPresetState()).toBeNull();
		expect(presetTakesOverModel()).toBeNull();
	});

	it('声明了 model → 返回快照，router 退避', () => {
		installBridge({ getState: () => snapshot(true) });
		expect(readPresetState()?.name).toBe('plan');
		expect(presetTakesOverModel()?.label).toBe('plan');
	});

	it('没声明 model → 不退避', () => {
		installBridge({ getState: () => snapshot(false) });
		expect(presetTakesOverModel()).toBeNull();
	});

	it('接口形态不符（缺 dimensions）→ fail-closed 视为被接管，不抛错', () => {
		installBridge({ getState: () => ({ name: 'plan' }) });
		const state = readPresetState();
		expect(state?.label).toBe('接管判断不可用');
		expect(presetTakesOverModel()?.source).toBe('preset-bridge-error');
	});

	it('getState 抛错 → fail-closed 视为被接管而不是静默让回路由权威', () => {
		installBridge({
			getState: () => {
				throw new Error('boom');
			},
		});
		expect(readPresetState()?.dimensions.model).toBe(true);
		expect(presetTakesOverModel()?.label).toBe('接管判断不可用');
	});
});

describe('面板接管方 = preset', () => {
	const status = (patch: Partial<RouterPanelView>): RouterPanelView => ({
		enabled: true,
		takeover: 'preset',
		model: 'preset-model/x',
		tier: 'general',
		tierSource: 'config',
		strategy: 'first',
		classifier: 'on',
		pinned: null,
		...patch,
	});

	const data = (view: RouterPanelView): PanelData => ({
		status: view,
		pool: [],
		decisions: [],
		cost: emptyCost(),
	});

	it('显示 preset 与 preset 名，并说明路由退避', () => {
		const text = renderPanel(
			{
				view: 'status',
				data: data(status({ presetLabel: 'plan' })),
				selected: 0,
				expanded: false,
			},
			80,
			theme,
		).join('\n');
		expect(text).toContain('预设（preset 声明 model，路由退避） · plan');
		expect(text).not.toContain('auto（虚拟模型逐请求派发）');
		for (const line of text.split('\n')) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
	});

	it('没有 label 时只显示接管方短句', () => {
		const text = renderPanel(
			{
				view: 'status',
				data: data(status({ presetLabel: null })),
				selected: 0,
				expanded: false,
			},
			80,
			theme,
		).join('\n');
		expect(text).toContain('预设（preset 声明 model，路由退避）');
	});
});

describe('/model-router pin 在 preset 接管时被拒（票 14）', () => {
	const makeCtx = (): { ctx: unknown; notified: string[] } => {
		const notified: string[] = [];
		const ctx = {
			hasUI: true,
			mode: 'tui',
			model: { provider: 'mock-llm', id: 'mock-model-1' },
			ui: {
				notify: (message: string) => notified.push(message),
				setStatus: () => {},
				setWidget: () => {},
				theme: { fg: (_t: string, text: string) => text },
			},
			sessionManager: { getEntries: () => [] },
		};
		return { ctx, notified };
	};

	const makeState = () => {
		const calls: string[] = [];
		return {
			state: {
				pinned: false,
				config: {},
				enabled: true,
				saveModeState: () => {},
				getClassifierEnablementForSession: () => ({
					enabled: false,
					source: 'configuration',
				}),
				onManualControl: () => calls.push('manual'),
				selectPhysicalFromVirtual: async () => {
					calls.push('selectPhysical');
					return true;
				},
			},
			calls,
		};
	};

	it('preset 声明 model → 拒绝、pinned 不变、提示里点名 preset', async () => {
		installBridge({ getState: () => snapshot(true) });
		const { ctx, notified } = makeCtx();
		const { state, calls } = makeState();

		await handleModePin(ctx as never, state as never);

		expect(state.pinned).toBe(false);
		expect(calls).not.toContain('selectPhysical');
		expect(notified.join('\n')).toContain('Pin refused: preset「plan」declares model');
	});

	it('preset 未声明 model → 正常钉住', async () => {
		installBridge({ getState: () => snapshot(false) });
		const { ctx } = makeCtx();
		const { state } = makeState();
		const agent = isolateAgentDir();

		await handleModePin(ctx as never, state as never);

		expect(state.pinned).toBe(true);
		const decisionsDir = join(
			agent,
			'extensions-data',
			'pi-model-router',
			'runtime',
			'decisions',
		);
		const shard = join(decisionsDir, `${new Date().toISOString().slice(0, 10)}.jsonl`);
		expect(existsSync(shard)).toBe(true);
		expect(readFileSync(shard, 'utf8')).toContain('"kind":"pinned"');
	});
});
