/**
 * pi-model-router 首屏面板：纯横线范式 + 行数恒定 + 不超宽（ADR-0084 三层验收的机器层）。
 *
 * 这里不测 pi 的 overlay 生命周期（那依赖扩展装配，见 e2e），只锁渲染契约。
 */
import { visibleWidth } from '@earendil-works/pi-tui';
import { describe, expect, it } from 'vitest';
import {
	PANEL_ROWS,
	renderRouterStatus,
	type RouterPanelView,
} from '../../../extensions/auto/pi-model-router/upstream/router-panel.js';

/** 无色主题：断言只关心可见字符与宽度，不希望 ANSI 混进期望值。 */
const theme = {
	fg: (_tone: string, text: string) => text,
	bold: (text: string) => text,
};

const view: RouterPanelView = {
	enabled: true,
	takeover: 'auto',
	model: 'mock-llm/mock-model-1',
	tier: 'general',
	tierSource: 'config',
	strategy: 'first',
	classifier: 'on',
	pinned: null,
};

const WIDTHS = [60, 80, 120];
const BOX_CHARS = /[┌┐└┘╭╮╰╯│]/;

describe('router 首屏面板', () => {
	it.each(WIDTHS)('%i 宽：每行不超宽', (width) => {
		for (const line of renderRouterStatus(view, width, theme)) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it.each(WIDTHS)('%i 宽：行数恒定且等于 PANEL_ROWS', (width) => {
		expect(renderRouterStatus(view, width, theme)).toHaveLength(PANEL_ROWS);
	});

	it('纯横线范式：无方角/圆角/竖线', () => {
		for (const line of renderRouterStatus(view, 80, theme)) {
			expect(BOX_CHARS.test(line)).toBe(false);
		}
	});

	it('顶边框带插件名，底边框是纯横线', () => {
		const lines = renderRouterStatus(view, 80, theme);
		expect(lines[0]).toContain('── 模型路由器 ');
		expect(lines[PANEL_ROWS - 1]).toMatch(/^─+$/);
	});

	it('首屏回答「谁在决定模型」：接管方/模型/档位/策略/分类/钉住/开关都在（全中文）', () => {
		const text = renderRouterStatus(view, 80, theme).join('\n');
		expect(text).toContain('自动（虚拟模型逐请求派发）');
		expect(text).toContain('mock-llm/mock-model-1');
		expect(text).toContain('general（默认档位）');
		expect(text).toContain('顺序（first）');
		expect(text).toMatch(/钉住\s+无/);
		expect(text).toMatch(/开关\s+开/);
		expect(text).toContain('档位');
		expect(text).not.toContain('tier');
	});

	it('顶部常驻 tab 条：六个视图名都在，当前页用 [名] 高亮', () => {
		const text = renderRouterStatus(view, 80, theme).join('\n');
		for (const label of ['[状态]', '池健康', '决策记录', '成本', '配置', '分类器'])
			expect(text).toContain(label);
		expect(text).not.toContain('[池健康]');
	});

	it('状态视图 footer 带交互键位提示', () => {
		const text = renderRouterStatus(view, 80, theme).join('\n');
		expect(text).toContain('o 开关路由');
		expect(text).toContain('p 钉住/取消');
	});

	it('接管方为 off 时不误报 auto', () => {
		const off = renderRouterStatus(
			{ ...view, enabled: false, takeover: 'off' },
			80,
			theme,
		).join('\n');
		expect(off).toContain('关闭（路由关闭）');
		expect(off).not.toContain('逐请求派发');
	});

	it('超长模型键被截断而不是撑爆行宽', () => {
		const long = 'x'.repeat(200);
		const lines = renderRouterStatus({ ...view, model: long, pinned: long }, 60, theme);
		expect(lines).toHaveLength(PANEL_ROWS);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
	});
});

// ── 三视图（票 16/17/18）────────────────────────────────────────────
import {
	emptyCost,
	openRouterPanel,
	PANEL_ROWS as ROWS,
	renderPanel,
	type PanelConfigMutation,
	type PanelData,
	type PanelState,
} from '../../../extensions/auto/pi-model-router/upstream/router-panel.js';

const baseData = (): PanelData => ({
	status: view,
	pool: [
		{
			tier: 'general',
			rows: [
				{
					model: 'fixture/a',
					recentFailures: 2,
					cooldownMinutes: 12,
					result: { success: 7, attempts: 9 },
				},
				{
					model: 'fixture/b',
					recentFailures: 0,
					cooldownMinutes: null,
					result: { success: 3, attempts: 3 },
				},
			],
		},
	],
	decisions: [
		{
			ts: '2026-12-14T06:30:00.000Z',
			tier: 'general',
			tierSource: 'regex',
			model: 'fixture/a',
			skipped: [{ model: 'fixture/b', reason: 'reliability', evidence: 'reliability_state' }],
		},
	],
	cost: emptyCost(),
});

const render = (patch: Partial<PanelState>): string =>
	renderPanel(
		{ view: 'status', data: baseData(), selected: 0, expanded: false, ...patch },
		80,
		theme,
	).join('\n');

describe('池健康视图（票 16）', () => {
	it('显示熔断（冷却/最近失败）与真实 outcome 的结果（成功/尝试），不是百分比', () => {
		const text = render({ view: 'pool' });
		expect(text).toContain('[general]');
		expect(text).toContain('fixture/a  冷却 12m · 最近失败 2 · 成功 7/9');
		expect(text).toContain('fixture/b  冷却 — · 最近失败 0 · 成功 3/3');
		expect(text).not.toMatch(/%/);
	});

	it('空池与全部冷却各有文案', () => {
		const empty = renderPanel(
			{ view: 'pool', data: { ...baseData(), pool: [] }, selected: 0, expanded: false },
			80,
			theme,
		).join('\n');
		expect(empty).toContain('（池为空');

		const cooling = renderPanel(
			{
				view: 'pool',
				data: {
					...baseData(),
					pool: [
						{
							tier: 'general',
							rows: [{ model: 'x', recentFailures: 0, cooldownMinutes: 5 }],
						},
					],
				},
				selected: 0,
				expanded: false,
			},
			80,
			theme,
		).join('\n');
		expect(cooling).toContain('全部模型冷却中');
	});

	it('恢复后的行渲染成 —（冷却已清）', () => {
		const data = baseData();
		const patched: PanelData = {
			...data,
			pool: [
				{
					tier: 'general',
					rows: [{ model: 'fixture/a', recentFailures: 2, cooldownMinutes: null }],
				},
			],
		};
		const text = renderPanel(
			{ view: 'pool', data: patched, selected: 0, expanded: false },
			80,
			theme,
		).join('\n');
		expect(text).toContain('冷却 —');
	});

	it('provider 级冷却单独显示（票 16 遗留项）', () => {
		const data = baseData();
		const patched: PanelData = {
			...data,
			pool: [
				{
					tier: 'general',
					rows: [
						{
							model: 'provider/*',
							recentFailures: 0,
							cooldownMinutes: null,
							providerCooldownMinutes: 30,
						},
					],
				},
			],
		};
		const text = renderPanel(
			{ view: 'pool', data: patched, selected: 0, expanded: false },
			80,
			theme,
		).join('\n');
		expect(text).toContain('冷却 — · 最近失败 0 · 结果 尚未采集  provider冷却 30m');
		expect(text).toContain('结果 尚未采集');
		expect(text).not.toContain('成功 ');
		// provider 冷却不触发「全部模型冷却中」——那一判据只看模型级 openUntil
		expect(text).not.toContain('全部模型冷却中');
	});
});

describe('tab 条与视图切换', () => {
	it.each([
		['status', '[状态]'],
		['pool', '[池健康]'],
		['decisions', '[决策记录]'],
		['cost', '[成本]'],
		['config', '[配置]'],
	] as const)('%s 视图只高亮 %s', (name, active) => {
		const text = render({ view: name });
		for (const label of ['[状态]', '[池健康]', '[决策记录]', '[成本]', '[配置]']) {
			if (label === active) expect(text).toContain(label);
			else expect(text).not.toContain(label);
		}
	});

	it('Tab / → / ← 都能切换视图，并同步换页脚与 tab 高亮', () => {
		interface Component {
			render(width: number): string[];
			handleInput(data: string): void;
		}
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
		void openRouterPanel(ctx as never, () => baseData());
		const screen = () => component!.render(80).join('\n');
		expect(screen()).toContain('[状态]');
		component!.handleInput('\t'); // Tab → 池健康
		expect(screen()).toContain('[池健康]');
		expect(screen()).toContain('c 恢复冷却');
		component!.handleInput('\x1b[Z'); // Shift+Tab 反向 → 状态
		expect(screen()).toContain('[状态]');
		component!.handleInput('\x1b[Z'); // 从第一个反向回最后一个视图
		expect(screen()).toContain('[分类器]');
		component!.handleInput('\t'); // 正向回到状态
		expect(screen()).toContain('[状态]');
		component!.handleInput('\x1b[C'); // → 池健康
		expect(screen()).toContain('[池健康]');
		component!.handleInput('\x1b[C'); // → 决策记录
		expect(screen()).toContain('[决策记录]');
		component!.handleInput('\x1b[D'); // ← 回池健康
		expect(screen()).toContain('[池健康]');
		component!.handleInput('\x1b[D'); // ← 回状态
		expect(screen()).toContain('[状态]');
	});
});

describe('决策记录视图（票 17）', () => {
	it('默认折叠：只有 tier 来源与选中模型', () => {
		const text = render({ view: 'decisions' });
		expect(text).toContain('general（来源 正则） → fixture/a');
		expect(text).not.toContain('reliability_state');
	});

	it('Ctrl+Shift+O 展开候选全表（理由 + 证据）', () => {
		const text = render({ view: 'decisions', expanded: true });
		expect(text).toContain('fixture/b · reliability · reliability_state');
	});

	it('换行后自动折叠：选中第 2 条时第 1 条的候选不再显示', () => {
		const data = baseData();
		const twoRecords: PanelData = {
			...data,
			decisions: [
				data.decisions[0]!,
				{
					...data.decisions[0]!,
					ts: '2026-12-14T06:31:00.000Z',
					model: 'fixture/b',
					skipped: [],
				},
			],
		};
		const text = renderPanel(
			{ view: 'decisions', data: twoRecords, selected: 1, expanded: true },
			80,
			theme,
		).join('\n');
		expect(text).toContain('06:31');
		expect(text).toContain('（无被剔除候选）');
		expect(text).not.toContain('reliability_state');
	});

	it('无记录时给空态而不是空白', () => {
		const text = renderPanel(
			{
				view: 'decisions',
				data: { ...baseData(), decisions: [] },
				selected: 0,
				expanded: false,
			},
			80,
			theme,
		).join('\n');
		expect(text).toContain('（暂无决策记录）');
	});

	it('时间按本机时区显示并带日期，不是 UTC 切片（06:30Z 在 UTC+9 是 15:30）', () => {
		const previous = process.env.TZ;
		process.env.TZ = 'Asia/Tokyo';
		try {
			const text = render({ view: 'decisions' });
			expect(text).toContain('12-14 15:30');
			expect(text).not.toContain('12-14 06:30');
		} finally {
			if (previous === undefined) delete process.env.TZ;
			else process.env.TZ = previous;
		}
	});

	it('按 kind 区分渲染：非派发记录不冒充「tier（来源）→ 模型」', () => {
		const data = baseData();
		const text = renderPanel(
			{
				view: 'decisions',
				data: {
					...data,
					decisions: [
						{
							...data.decisions[0]!,
							kind: 'paused-by-preset',
							tier: '?',
							tierSource: 'preset:plan',
						},
					],
				},
				selected: 0,
				expanded: false,
			},
			80,
			theme,
		).join('\n');
		expect(text).toContain('预设接管 · fixture/a');
		expect(text).not.toContain('来源');
	});

	it('派发行按 decisionId 合入 outcome 标记（成功/失败/取消）', () => {
		const data = baseData();
		const text = renderPanel(
			{
				view: 'decisions',
				data: {
					...data,
					decisions: [
						{ ...data.decisions[0]!, outcome: { status: 'success', durationMs: 1200 } },
						{
							...data.decisions[0]!,
							model: 'fixture/b',
							outcome: { status: 'failure' },
						},
					],
				},
				selected: 0,
				expanded: false,
			},
			80,
			theme,
		).join('\n');
		expect(text).toContain('→ fixture/a · 成功');
		expect(text).toContain('→ fixture/b · 失败');
	});

	it('状态转换 kind 用中文标签（钉住/已关闭），不冒充派发行', () => {
		const data = baseData();
		const text = renderPanel(
			{
				view: 'decisions',
				data: {
					...data,
					decisions: [
						{ ...data.decisions[0]!, kind: 'pinned', tier: '?' },
						{ ...data.decisions[0]!, kind: 'disabled', tier: '?' },
					],
				},
				selected: 0,
				expanded: false,
			},
			80,
			theme,
		).join('\n');
		expect(text).toContain('钉住 · fixture/a');
		expect(text).toContain('已关闭 · fixture/a');
		expect(text).not.toContain('来源');
	});
});

describe('池健康降级提示', () => {
	it('可靠性数据不可用时在页脚点名，而不是静默显示全部 —', () => {
		const text = renderPanel(
			{
				view: 'pool',
				data: {
					...baseData(),
					poolHealthIssue: 'Reliability v2 state contains invalid JSON',
				},
				selected: 0,
				expanded: false,
			},
			80,
			theme,
		).join('\n');
		expect(text).toContain('可靠性数据不可用');
		expect(text).toContain('invalid JSON');
	});
});

describe('成本视图（票 18）', () => {
	it('执行/判定/合计三列分列显示', () => {
		const text = render({
			view: 'cost',
			data: {
				...baseData(),
				cost: {
					execution: { cost: 0.12, unknown: 0 },
					classifier: { cost: 0.01, unknown: 0 },
					total: { cost: 0.13, unknown: 0 },
				},
			},
		});
		expect(text).toContain('执行（turn）    $0.1200');
		expect(text).toContain('判定（classifier）$0.0100');
		expect(text).toContain('合计            $0.1300');
	});

	it('unknown 不显示成 $0.00，并写明来源', () => {
		const text = render({
			view: 'cost',
			data: {
				...baseData(),
				cost: {
					execution: { cost: null, unknown: 2 },
					classifier: { cost: null, unknown: 1 },
					total: { cost: null, unknown: 3 },
				},
			},
		});
		expect(text).toContain('unknown');
		expect(text).not.toContain('$0.00');
		expect(text).toContain('provider 未上报金额的次数（执行 2 / 判定 1）');
		expect(text).toContain('合计因此不等于直接相加');
	});

	it('无记录时空态，不是空白行', () => {
		const text = render({ view: 'cost' });
		expect(text).toContain('（本会话尚无成本记录）');
	});
});

describe('四视图行数恒定', () => {
	it.each(['status', 'pool', 'decisions', 'cost'] as const)(
		'%s 视图恒为 PANEL_ROWS 行',
		(name) => {
			const lines = renderPanel(
				{ view: name, data: baseData(), selected: 0, expanded: false },
				80,
				theme,
			);
			expect(lines).toHaveLength(ROWS);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		},
	);
});

describe('池视图 c 恢复冷却（票 16 验收：恢复后该行随即变 —）', () => {
	it('等异步 recover 落盘后再重载，选中行从 12m 变 —', async () => {
		let cooldown: number | null = 12;
		const load = (): PanelData => ({
			status: view,
			pool: [
				{
					tier: 'general',
					rows: [{ model: 'fixture/a', recentFailures: 0, cooldownMinutes: cooldown }],
				},
			],
			decisions: [],
			cost: emptyCost(),
		});
		interface Component {
			render(width: number): string[];
			handleInput(data: string): void;
		}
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
		let staleWhilePending = false;
		void openRouterPanel(ctx as never, load, {
			// 模拟真实 store：清除是异步落盘（拿锁 + 写盘），之前同步 load() 会读到旧状态。
			recover: async () => {
				await new Promise<void>((resolve) => setTimeout(resolve, 5));
				cooldown = null;
			},
		});
		component!.handleInput('\t'); // status → pool（默认选中第 1 个模型）
		expect(component!.render(80).join('\n')).toContain('> fixture/a');
		component!.handleInput('c');
		// recover 尚未落盘时，面板不得先重载（否则看到 12m）。
		staleWhilePending = component!.render(80).join('\n').includes('冷却 12m');
		expect(staleWhilePending).toBe(true);
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
		const after = component!.render(80).join('\n');
		expect(after).toContain('冷却 —');
		expect(cooldown).toBeNull();
	});
});

describe('状态视图交互（o 开关路由 / p 钉住/取消）', () => {
	interface Component {
		render(width: number): string[];
		handleInput(data: string): void;
	}
	const makeHarness = (initial: { enabled: boolean; pinned: boolean }) => {
		let enabled = initial.enabled;
		let pinned = initial.pinned;
		const calls: string[] = [];
		const load = (): PanelData => ({
			status: {
				...view,
				enabled,
				takeover: enabled ? (pinned ? 'pinned' : 'auto') : 'off',
				pinned: pinned ? view.model : null,
			},
			pool: [],
			decisions: [],
			cost: emptyCost(),
		});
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
		void openRouterPanel(ctx as never, load, {
			setEnabled: async (next: boolean) => {
				await new Promise<void>((resolve) => setTimeout(resolve, 5));
				enabled = next;
				calls.push(`enabled:${next}`);
			},
			setPinned: async (next: boolean) => {
				await new Promise<void>((resolve) => setTimeout(resolve, 5));
				pinned = next;
				calls.push(`pinned:${next}`);
			},
		});
		return { component: component!, calls, enabled: () => enabled, pinned: () => pinned };
	};

	it('o 切换开关：等异步落盘后重载为「关」+ 接管「关闭」', async () => {
		const h = makeHarness({ enabled: true, pinned: false });
		h.component.handleInput('o');
		// 尚未落盘时不重载：面板仍显示旧值
		expect(h.component.render(80).join('\n')).toMatch(/开关\s+开/);
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
		expect(h.calls).toEqual(['enabled:false']);
		expect(h.enabled()).toBe(false);
		const after = h.component.render(80).join('\n');
		expect(after).toMatch(/开关\s+关/);
		expect(after).toContain('关闭（路由关闭）');
	});

	it('再按 o 可从关切回开（传当前状态的取反值）', async () => {
		const h = makeHarness({ enabled: false, pinned: false });
		h.component.handleInput('o');
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
		expect(h.calls).toEqual(['enabled:true']);
		expect(h.enabled()).toBe(true);
		expect(h.component.render(80).join('\n')).toMatch(/开关\s+开/);
	});

	it('p 钉住当前模型，再按 p 取消钉住', async () => {
		const h = makeHarness({ enabled: true, pinned: false });
		h.component.handleInput('p');
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
		expect(h.pinned()).toBe(true);
		expect(h.component.render(80).join('\n')).toContain('钉住（手动钉住，路由不介入）');

		h.component.handleInput('p');
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
		expect(h.calls).toEqual(['pinned:true', 'pinned:false']);
		expect(h.component.render(80).join('\n')).toMatch(/钉住\s+无/);
	});

	it('池视图里按 o / p 不触发开关与钉住（仅状态视图有效）', async () => {
		const h = makeHarness({ enabled: true, pinned: false });
		h.component.handleInput('\t'); // 切到池健康视图
		h.component.handleInput('o');
		h.component.handleInput('p');
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
		expect(h.calls).toEqual([]);
	});
});

describe('配置视图 CRUD 与选择器', () => {
	interface Component {
		render(width: number): string[];
		handleInput(data: string): void;
	}

	const configData = (
		config: PanelData['config'],
		catalog: string[] = ['fixture/a', 'fixture/b', 'fixture/c'],
	): PanelData => ({
		status: {
			...view,
			model: 'fixture/chat',
			tier: config?.defaultTier ?? 'general',
			strategy: config?.strategy ?? 'first',
		},
		pool: (config?.tiers ?? []).map((tier) => ({
			tier: tier.tier,
			rows: tier.models.map((model) => ({
				model,
				recentFailures: 0,
				cooldownMinutes: null,
			})),
		})),
		decisions: [],
		cost: emptyCost(),
		config,
		catalog,
	});

	const makeHarness = (
		options: {
			models?: Record<string, string[]>;
			defaultTier?: string;
			strategy?: string;
			catalog?: string[];
			fail?: string;
		} = {},
	) => {
		let models: Record<string, string[]> = {
			...(options.models ?? { general: ['fixture/a'] }),
		};
		let defaultTier = options.defaultTier ?? Object.keys(models)[0] ?? 'general';
		let strategy = options.strategy ?? 'first';
		const calls: PanelConfigMutation[] = [];
		const load = (): PanelData =>
			configData(
				{
					defaultTier,
					strategy,
					tiers: Object.entries(models).map(([tier, list]) => ({
						tier,
						models: [...list],
					})),
				},
				options.catalog,
			);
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
		void openRouterPanel(ctx as never, load, {
			mutateConfig: async (mutation) => {
				calls.push(mutation);
				if (options.fail) return { ok: false, message: options.fail };
				switch (mutation.kind) {
					case 'add-models': {
						const pool = models[mutation.tier] ?? [];
						models = {
							...models,
							[mutation.tier]: [
								...pool,
								...mutation.models.filter((m) => !pool.includes(m)),
							],
						};
						break;
					}
					case 'create-tier':
						models = { ...models, [mutation.tier]: [] };
						break;
					case 'remove-model':
						models = {
							...models,
							[mutation.tier]: (models[mutation.tier] ?? []).filter(
								(m) => m !== mutation.model,
							),
						};
						break;
					case 'remove-tier': {
						const next = { ...models };
						delete next[mutation.tier];
						models = next;
						if (defaultTier === mutation.tier)
							defaultTier = Object.keys(models)[0] ?? 'general';
						break;
					}
					case 'set-default':
						defaultTier = mutation.tier;
						break;
					case 'set-strategy':
						strategy = mutation.strategy;
						break;
					case 'generate-from-catalog':
						models = { general: ['fixture/a', 'fixture/b'], quick: ['fixture/c'] };
						defaultTier = 'general';
						break;
				}
				return { ok: true };
			},
		});
		const openConfig = (): void => {
			for (let i = 0; i < 4; i += 1) component!.handleInput('\x1b[C'); // 状态 → 配置
		};
		return {
			component: component!,
			openConfig,
			calls,
			models: () => models,
			defaultTier: () => defaultTier,
			strategy: () => strategy,
		};
	};

	const tick = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 15));

	it('配置视图展示默认档位/策略/档位与模型；空池给出生成提示', () => {
		const empty = renderPanel(
			{
				view: 'config',
				data: configData({ defaultTier: 'general', strategy: 'first', tiers: [] }),
				selected: 0,
				expanded: false,
			},
			60,
			theme,
		);
		expect(empty[1]).toContain('[配置]');
		const emptyText = empty.join('\n');
		expect(emptyText).toContain('默认档位  general');
		expect(emptyText).toContain('按 b 生成，或按 n 建档位');
		const full = renderPanel(
			{
				view: 'config',
				data: configData({
					defaultTier: 'general',
					strategy: 'cheapest',
					tiers: [
						{ tier: 'general', models: ['fixture/a', 'fixture/b'] },
						{ tier: 'quick', models: [] },
					],
				}),
				selected: 2,
				expanded: false,
			},
			80,
			theme,
		).join('\n');
		expect(full).toContain('最便宜（cheapest）');
		expect(full).toContain('[x] general  2 个模型');
		expect(full).toContain('[ ] quick  0 个模型');
		expect(full).toContain('> [x] general');
	});

	it.each([
		[
			'config 列表',
			{
				view: 'config',
				data: configData({
					defaultTier: 'general',
					strategy: 'first',
					tiers: [{ tier: 'general', models: ['fixture/a'] }],
				}),
				selected: 2,
				expanded: false,
			},
		],
		[
			'模型选择器',
			{
				view: 'config',
				data: configData({
					defaultTier: 'general',
					strategy: 'first',
					tiers: [{ tier: 'general', models: [] }],
				}),
				selected: 2,
				expanded: false,
				picker: { kind: 'model', tier: 'general', cursor: 0, selected: [] },
			},
		],
		[
			'档位选择器',
			{
				view: 'config',
				data: configData({
					defaultTier: 'general',
					strategy: 'first',
					tiers: [{ tier: 'general', models: [] }],
				}),
				selected: 0,
				expanded: false,
				picker: { kind: 'tier', cursor: 0 },
			},
		],
		[
			'策略选择器',
			{
				view: 'config',
				data: configData({
					defaultTier: 'general',
					strategy: 'first',
					tiers: [{ tier: 'general', models: [] }],
				}),
				selected: 1,
				expanded: false,
				picker: { kind: 'strategy', cursor: 0 },
			},
		],
		[
			'新建档位输入',
			{
				view: 'config',
				data: configData({ defaultTier: 'general', strategy: 'first', tiers: [] }),
				selected: 0,
				expanded: false,
				picker: { kind: 'input-tier', buffer: 'rq', afterCreate: null },
			},
		],
	] as Array<[string, PanelState]>)('%s 在 60 列下 footer 完整不截断', (_label, state) => {
		const lines = renderPanel(state, 60, theme);
		expect(lines).toHaveLength(PANEL_ROWS);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
		expect(lines[13]).not.toContain('...');
	});

	it('空池按 b 立即从 Pi 可用模型生成（无需确认）', async () => {
		const h = makeHarness({ models: {}, catalog: ['fixture/a'] });
		h.openConfig();
		h.component.handleInput('b');
		await tick();
		expect(h.calls).toEqual([{ kind: 'generate-from-catalog' }]);
		expect(h.models()).toEqual({ general: ['fixture/a', 'fixture/b'], quick: ['fixture/c'] });
		const text = h.component.render(80).join('\n');
		expect(text).toContain('[x] general  2 个模型');
		expect(text).toContain('fixture/a');
		expect(h.component.render(80)[12]).toContain('已从 Pi 可用模型生成模型池');
	});

	it('已有模型时 b 需二次确认，第二次按 b 才提交', async () => {
		const h = makeHarness();
		h.openConfig();
		h.component.handleInput('b');
		expect(h.calls).toEqual([]);
		expect(h.component.render(80)[12]).toContain('再按 b 确认覆盖现有模型池');
		h.component.handleInput('b');
		await tick();
		expect(h.calls).toEqual([{ kind: 'generate-from-catalog' }]);
	});

	it('a 打开模型多选：空格勾选多个候选，Enter 提交 add-models 并重载', async () => {
		const h = makeHarness({ models: { general: ['fixture/a'] } });
		h.openConfig();
		h.component.handleInput('\x1b[B'); // 默认档位
		h.component.handleInput('\x1b[B'); // 策略
		h.component.handleInput('\x1b[B'); // general 标题
		h.component.handleInput('a');
		let screen = h.component.render(80).join('\n');
		expect(screen).toContain('添加模型到 general');
		expect(screen).toContain('[ ] fixture/a  （已在池）');
		h.component.handleInput('\x1b[B'); // → fixture/b
		h.component.handleInput(' ');
		h.component.handleInput('\x1b[B'); // → fixture/c
		h.component.handleInput(' ');
		screen = h.component.render(80).join('\n');
		expect(screen).toContain('已勾选 2');
		expect(screen).toContain('> [x] fixture/c');
		h.component.handleInput('\r');
		await tick();
		expect(h.calls).toEqual([
			{ kind: 'add-models', tier: 'general', models: ['fixture/b', 'fixture/c'] },
		]);
		expect(h.models().general).toEqual(['fixture/a', 'fixture/b', 'fixture/c']);
		screen = h.component.render(80).join('\n');
		expect(screen).toContain('fixture/b');
		expect(screen).toContain('fixture/c');
	});

	it('n 新建档位：输入字母 q 不关闭面板，Enter 提交 create-tier', async () => {
		const h = makeHarness();
		h.openConfig();
		h.component.handleInput('n');
		for (const ch of 'rq') h.component.handleInput(ch);
		expect(h.component.render(80).join('\n')).toContain('新建档位名：rq_');
		h.component.handleInput('\r');
		await tick();
		expect(h.calls).toEqual([{ kind: 'create-tier', tier: 'rq' }]);
		expect(h.models()).toHaveProperty('rq');
		expect(h.component.render(80).join('\n')).toContain('[ ] rq  0 个模型');
	});

	it('d 删除模型立即生效；档位标题需二次确认删除整档', async () => {
		const h = makeHarness({ models: { general: ['fixture/a', 'fixture/b'] } });
		h.openConfig();
		h.component.handleInput('\x1b[B');
		h.component.handleInput('\x1b[B');
		h.component.handleInput('\x1b[B'); // 模型 fixture/a（targets: 0默认 1策略 2档位 3模型a）
		h.component.handleInput('d');
		await tick();
		expect(h.calls).toEqual([{ kind: 'remove-model', tier: 'general', model: 'fixture/a' }]);
		expect(h.models().general).toEqual(['fixture/b']);

		h.component.handleInput('\x1b[A'); // 回到 general 标题
		h.component.handleInput('d');
		expect(h.calls).toHaveLength(1);
		expect(h.component.render(80)[12]).toContain('再按 d 确认删除档位 general（1 个模型）');
		h.component.handleInput('d');
		await tick();
		expect(h.calls[1]).toEqual({ kind: 'remove-tier', tier: 'general' });
		expect(h.models()).toEqual({});
	});

	it('Space 把选中行档位设为默认；Enter 在策略行打开选择器并切换策略', async () => {
		const h = makeHarness({ models: { general: ['fixture/a'], quick: ['fixture/b'] } });
		h.openConfig();
		for (let i = 0; i < 5; i += 1) h.component.handleInput('\x1b[B'); // fixture/b
		h.component.handleInput(' ');
		await tick();
		expect(h.calls).toEqual([{ kind: 'set-default', tier: 'quick' }]);
		expect(h.defaultTier()).toBe('quick');
		expect(h.component.render(80).join('\n')).toContain('[x] quick  1 个模型');

		for (let i = 0; i < 4; i += 1) h.component.handleInput('\x1b[A'); // 回到策略行（index 1）
		h.component.handleInput('\r');
		expect(h.component.render(80).join('\n')).toContain('选择路由策略');
		h.component.handleInput('\x1b[B'); // cheapest
		h.component.handleInput('\r');
		await tick();
		expect(h.calls[1]).toEqual({ kind: 'set-strategy', strategy: 'cheapest' });
		expect(h.strategy()).toBe('cheapest');
		expect(h.component.render(80).join('\n')).toContain('最便宜（cheapest）');
	});

	it('Enter 在默认档位行打开档位选择器；Esc 取消不关闭面板', async () => {
		const h = makeHarness({ models: { general: ['fixture/a'], quick: ['fixture/b'] } });
		h.openConfig();
		h.component.handleInput('\r');
		let screen = h.component.render(80).join('\n');
		expect(screen).toContain('选择默认档位');
		expect(screen).toContain('general  （当前）');
		h.component.handleInput('\x1b'); // Esc 取消选择器，面板仍在
		screen = h.component.render(80).join('\n');
		expect(screen).toContain('[配置]');
		expect(screen).toContain('默认档位  general');
		h.component.handleInput('\r');
		h.component.handleInput('\x1b[B'); // quick
		h.component.handleInput('\r');
		await tick();
		expect(h.calls).toEqual([{ kind: 'set-default', tier: 'quick' }]);
	});

	it('Pi 没有可用模型时模型选择器给提示；失败结果回显 footer 并在下次按键清除', async () => {
		const noCatalog = makeHarness({ models: { general: [] }, catalog: [] });
		noCatalog.openConfig();
		noCatalog.component.handleInput('\x1b[B');
		noCatalog.component.handleInput('\x1b[B'); // general 标题
		noCatalog.component.handleInput('a');
		expect(noCatalog.component.render(80).join('\n')).toContain('Pi 当前没有可用模型');
		noCatalog.component.handleInput('\x1b'); // 取消
		expect(noCatalog.component.render(80).join('\n')).toContain('[配置]');

		const failing = makeHarness({ fail: '保存被拒：bad config' });
		failing.openConfig();
		failing.component.handleInput('b');
		failing.component.handleInput('b');
		await tick();
		expect(failing.component.render(80)[12]).toContain('保存被拒：bad config');
		failing.component.handleInput('\x1b[B');
		expect(failing.component.render(80)[12]).not.toContain('保存被拒');
	});

	it('空池视图按 a 跳到配置视图：输入默认档位名 general 后直接进模型选择器', async () => {
		const h = makeHarness({ models: {}, catalog: ['fixture/a'] });
		h.component.handleInput('\t'); // 状态 → 池健康
		expect(h.component.render(80)[12]).toContain('a 加模型');
		h.component.handleInput('a');
		let screen = h.component.render(80).join('\n');
		expect(screen).toContain('[配置]');
		expect(screen).toContain('新建档位名：general_');
		h.component.handleInput('\r');
		await tick();
		expect(h.calls[0]).toEqual({ kind: 'create-tier', tier: 'general' });
		screen = h.component.render(80).join('\n');
		expect(screen).toContain('添加模型到 general');
	});
});
