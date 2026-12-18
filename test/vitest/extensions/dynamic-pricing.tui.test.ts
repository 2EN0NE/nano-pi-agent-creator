/**
 * `/pricing` 面板 —— headless snapshot 测试（票 03/04 的渲染与键位契约）。
 *
 * 断言的是"用户看到什么、按键后谁被调用"：行宽不超宽、纯横线、内置/自定义与启用态
 * 可区分、空规则表有明确状态、方向键移动选中项、字母键派发到对应动作。
 */
import { describe, it, expect, vi } from 'vitest';
import {
	MockTerminal,
	TuiMainScreen,
	assertWithinWidth,
	renderToSnapshot,
	stripAnsi,
} from '../../../src/tui-testing/index.js';
import {
	PricingPanel,
	type PricingPanelDeps,
	type PricingView,
	type Styler,
} from '../../../extensions/auto/pi-dynamic-pricing/panel.js';

const styler: Styler = {
	accent: (text) => text,
	dim: (text) => text,
	muted: (text) => text,
	bold: (text) => text,
};

function view(overrides: Partial<PricingView> = {}): PricingView {
	return {
		local: '2026-12-11 20:15 Fri (Asia/Shanghai)',
		verdict: '折后 ×0.5',
		detail: 'deepseek-time-of-day · outside-window',
		counters: { rewritten: 9, missed: 37, crossed: 2 },
		lastCross: '11:58 ×1 → 12:30 ×0.5',
		rules: [
			{
				id: 'deepseek-time-of-day',
				builtin: true,
				factor: 0.5,
				match: '/deepseek/',
				disabled: false,
			},
			{
				id: 'my-promo',
				builtin: false,
				factor: 0.4,
				match: '/gpt-5/ @cli-proxy-api',
				disabled: true,
			},
		],
		configPath: '/Users/me/.pi/agent/extensions-data/pi-dynamic-pricing/config.json',
		...overrides,
	};
}

function mount(overrides: Partial<PricingPanelDeps> = {}, width = 100) {
	const deps: PricingPanelDeps = {
		view: () => view(),
		onEdit: vi.fn(async () => {}),
		onToggle: vi.fn(async () => {}),
		onDelete: vi.fn(async () => {}),
		onAdd: vi.fn(async () => {}),
		onClose: vi.fn(),
		refresh: vi.fn(),
		styler,
		...overrides,
	};
	const panel = new PricingPanel(deps);
	const term = new MockTerminal(width, 24);
	const tui = new TuiMainScreen(term);
	tui.addChild(panel);
	const render = () => renderToSnapshot(tui, width, 24).map(stripAnsi);
	return { panel, tui, deps, render };
}

describe('/pricing 面板 — 渲染', () => {
	it('在 100 / 60 / 40 列下都不超宽，且是纯横线边框', () => {
		for (const width of [100, 60, 40]) {
			const { tui } = mount({}, width);
			const lines = renderToSnapshot(tui, width, 24);
			assertWithinWidth(lines, width);
			const plain = lines.map(stripAnsi);
			expect(plain[0]).toContain('动态定价');
			expect(plain[0]).not.toContain('│');
			expect(plain[plain.length - 1]).toMatch(/^─+$/);
		}
	});

	it('显示当前判定、三类计数、内置/自定义与启用态', () => {
		const { render } = mount();
		const text = render().join('\n');
		expect(text).toContain('折后 ×0.5');
		expect(text).toContain('deepseek-time-of-day · outside-window');
		expect(text).toContain('改写 9 / 未命中 37 / 跨时段 2');
		// 跨时段提醒要能查到最近一条的摘要（ADR-0150 D13），不只看计数
		expect(text).toContain('11:58 ×1 → 12:30 ×0.5');
		expect(text).toContain('[内置] deepseek-time-of-day');
		expect(text).toContain('[自定义] my-promo');
		expect(text).toContain('已停用');
		expect(text).toContain('已启用');
	});

	it('编译失败的规则标成「配置有误」，不假装已启用', () => {
		const { render } = mount({
			view: () =>
				view({
					rules: [
						{
							id: 'bad-date',
							builtin: false,
							factor: 0.5,
							match: '/deepseek/',
							disabled: false,
							broken: true,
						},
					],
				}),
		});
		const text = render().join('\n');
		expect(text).toContain('bad-date');
		expect(text).toContain('配置有误');
		expect(text).not.toContain('已启用');
	});

	it('规则表为空时给明确状态，而不是空白', () => {
		const { render } = mount({ view: () => view({ rules: [] }) });
		expect(render().join('\n')).toContain('没有规则');
	});

	it('规则装不下时收成可视窗口，并在提示行说明「共几条」', () => {
		const rules = Array.from({ length: 30 }, (_, index) => ({
			id: `rule-${index}`,
			builtin: false,
			factor: 0.5,
			match: '/deepseek/',
			disabled: false,
		}));
		// 24 行终端：固定 9 行 + 1 行提示 → 窗口 14 行，首先显示 1-14 条
		const { render } = mount({ view: () => view({ rules }), maxRows: () => 24 });
		const lines = render();
		expect(lines.length).toBeLessThanOrEqual(24);
		const text = lines.join('\n');
		expect(text).toContain('第 1-14 条 / 共 30 条');
		// 顶部信息不能被规则行挤掉
		expect(text).toContain('折后 ×0.5');
		expect(text).toContain('改写 9 / 未命中 37');
		expect(text).toContain('动态定价');
	});

	it('光标走到最后一条时窗口跟随，选中行仍可见', () => {
		const rules = Array.from({ length: 30 }, (_, index) => ({
			id: `rule-${index}`,
			builtin: false,
			factor: 0.5,
			match: '/deepseek/',
			disabled: false,
		}));
		const { panel, render } = mount({ view: () => view({ rules }), maxRows: () => 24 });
		for (let index = 0; index < 29; index += 1) panel.handleInput('\u001b[B'); // down
		const lines = render();
		expect(lines.length).toBeLessThanOrEqual(24);
		expect(lines.find((line) => line.includes('>'))).toContain('rule-29');
		expect(lines.join('\n')).toContain('第 17-30 条 / 共 30 条');
	});
});

describe('/pricing 面板 — 键位', () => {
	it('↑↓ 移动选中项，选中行带 > 光标', () => {
		const { panel, render } = mount();
		expect(render().find((line) => line.includes('>'))).toContain('deepseek-time-of-day');
		panel.handleInput('\u001b[B'); // down
		expect(render().find((line) => line.includes('>'))).toContain('my-promo');
		panel.handleInput('\u001b[A'); // up
		expect(render().find((line) => line.includes('>'))).toContain('deepseek-time-of-day');
	});

	it('Space / d / Enter / n 派发到对应动作，t 不再切启停，Esc 关闭', async () => {
		const { panel, deps } = mount();
		panel.handleInput('t');
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(deps.onToggle).not.toHaveBeenCalled();
		panel.handleInput(' ');
		await vi.waitFor(() =>
			expect(deps.onToggle).toHaveBeenCalledWith(
				expect.objectContaining({ id: 'deepseek-time-of-day' }),
			),
		);

		panel.handleInput('d');
		await vi.waitFor(() => expect(deps.onDelete).toHaveBeenCalled());

		panel.handleInput('n');
		await vi.waitFor(() => expect(deps.onAdd).toHaveBeenCalled());

		panel.handleInput('\r');
		await vi.waitFor(() => expect(deps.onEdit).toHaveBeenCalled());

		panel.handleInput('\u001b');
		expect(deps.onClose).toHaveBeenCalled();
	});

	it('动作完成后刷新一次（面板要反映新状态）', async () => {
		const { panel, deps } = mount();
		panel.handleInput(' ');
		await vi.waitFor(() => expect(deps.refresh).toHaveBeenCalled());
	});

	it('动作抛异常时走 onError，不冒泡成未捕获 rejection', async () => {
		const onError = vi.fn();
		const { panel, deps } = mount({
			onError,
			onEdit: vi.fn(async () => {
				throw new Error('boom');
			}),
		});
		panel.handleInput('\r');
		await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
		expect((onError.mock.calls[0]?.[0] as Error).message).toBe('boom');
		// 出错后仍要重绘并把 busy 放掉（否则后续按键全被吞）
		expect(deps.refresh).toHaveBeenCalled();
		deps.onEdit = vi.fn(async () => {});
		panel.handleInput('\r');
		await vi.waitFor(() => expect(deps.onEdit).toHaveBeenCalled());
	});
});
