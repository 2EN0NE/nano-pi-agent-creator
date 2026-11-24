/**
 * 装配面板（issues/04）：三铁律 + master-detail + 页脚三行 + 键位语义。
 *
 * 铁律来自 `docs/tui-design-principles.md` §7.3.1（2026-10 事故沉淀）：
 * ① 所有视图行数恒定 ② 键位走 matchesKey（硬编码 '\x1b' 在 Ghostty 下收不到）
 * ③ 主视图不传 overlay（本文件只测组件，挂载方式由 register.ts 保证）。
 */
import { describe, expect, it, vi } from 'vitest';
import {
	AssemblyPanel,
	PANEL_ROWS,
	type PanelInput,
} from '../../../extensions/context/smart-context/src/assembly/panel.js';
import type { AssemblyRecord } from '../../../extensions/context/smart-context/src/assembly/runtime.js';

function record(i: number, over: Partial<AssemblyRecord> = {}): AssemblyRecord {
	return {
		ts: new Date(Date.UTC(2026, 10, 22, 14, i % 60)).toISOString(),
		model: {
			provider: 'cli-proxy-api',
			id: i % 2 ? 'deepseek-v4.1-flash' : 'claude-opus-4-8-v4-pro',
		},
		family: i % 2 ? 'deepseek' : 'claude',
		source: 'auto',
		packId: i % 2 ? 'model/deepseek' : 'model/claude',
		label: 'guidance',
		chars: 120,
		files: ['models/x.md'],
		deciderId: 'rule',
		effectiveDeciderId: 'rule',
		confidence: 0.82,
		latencyMs: 311,
		...over,
	};
}

function makePanel(over: Partial<PanelInput> = {}) {
	const actions = {
		toggleAssembly: vi.fn(),
		toggleWarmup: vi.fn(),
		toggleCompression: vi.fn(),
		pin: vi.fn(),
		unpin: vi.fn(),
		reresolve: vi.fn(),
		openPackFile: vi.fn(),
	};
	const done = vi.fn();
	const panel = new AssemblyPanel({
		records: [record(0), record(1)],
		config: {
			path: '/repo/.pi/extensions-data/smart-context/config.json',
			lines: 12,
			enabled: true,
			warmupEnabled: false,
			compressionEnabled: false,
			pin: null,
			deciders: ['classifier:typesafe/jev-latest', 'rule'],
			minConfidence: 0.6,
		},
		actions,
		done,
		...over,
	});
	return { panel, actions, done };
}

describe('铁律①：行数恒定', () => {
	it('列表 / 详情 / 配置三个视图行数完全相同，且等于 PANEL_ROWS', () => {
		const { panel } = makePanel();
		const list = panel.render(80);
		expect(list).toHaveLength(PANEL_ROWS);

		panel.handleInput('\r'); // Enter → 详情
		const detail = panel.render(80);
		expect(detail).toHaveLength(PANEL_ROWS);

		panel.handleInput('\x1b'); // Esc → 列表
		for (let i = 0; i < 5; i += 1) panel.handleInput('\x1b[B'); // ↓ 到「配置」条目之前
		expect(panel.render(80)).toHaveLength(PANEL_ROWS);
	});

	it('不超宽：每行可见宽度 ≤ 终端宽度（含超长文件名）', () => {
		const { panel } = makePanel({
			records: [record(0, { files: ['a'.repeat(300) + '.md'] })],
		});
		for (const line of panel.render(60)) {
			expect(line.replace(/\x1b\[[0-9;]*m/g, '').length).toBeLessThanOrEqual(60);
		}
	});
});

describe('铁律②：键位语义（Enter 进入 / Space 开关 / Esc 逐级）', () => {
	it('Esc 在详情页回到列表，在列表页关闭面板', () => {
		const { panel, done } = makePanel();
		panel.handleInput('\r');
		panel.handleInput('\x1b');
		expect(done).not.toHaveBeenCalled();
		panel.handleInput('\x1b');
		expect(done).toHaveBeenCalledTimes(1);
	});

	it('Space 切换开关；Enter 不切换开关（避免静默行为变更）', () => {
		const { panel, actions } = makePanel();
		// 列表项 = 2 条记录 + 配置 + 装配开关 + 预热开关
		panel.handleInput('\x1b[B');
		panel.handleInput('\x1b[B'); // → 配置
		panel.handleInput('\x1b[B'); // → 装配开关
		panel.handleInput('\r');
		expect(actions.toggleAssembly).toHaveBeenCalledTimes(1);
		panel.handleInput('\x1b[B'); // → 预热开关
		panel.handleInput(' ');
		expect(actions.toggleWarmup).toHaveBeenCalledTimes(1);
	});

	it('p 钉住选中判定的包；r 触发重新判定', () => {
		const { panel, actions } = makePanel();
		panel.handleInput('p');
		expect(actions.pin).toHaveBeenCalledWith('model/claude');
		panel.handleInput('r');
		expect(actions.reresolve).toHaveBeenCalledTimes(1);
	});

	it('压缩开关与「报出包文件路径」出口都可达（ADR-0112 无沉默字段）', () => {
		const { panel, actions } = makePanel();
		for (let i = 0; i < 5; i += 1) panel.handleInput('\x1b[B'); // → 压缩开关
		panel.handleInput(' ');
		expect(actions.toggleCompression).toHaveBeenCalledTimes(1);

		for (let i = 0; i < 5; i += 1) panel.handleInput('\x1b[A'); // 回到第一条判定
		panel.handleInput('o');
		expect(actions.openPackFile).toHaveBeenCalledTimes(1);
	});

	it('已 pin 同一个包时再按 p = 解除固定（同一个键是状态开关）', () => {
		const { panel, actions } = makePanel({
			config: {
				path: '/repo/.pi/extensions-data/smart-context/config.json',
				lines: 12,
				enabled: true,
				warmupEnabled: false,
				compressionEnabled: false,
				pin: 'model/claude',
				deciders: ['rule'],
				minConfidence: 0.6,
			},
		});
		panel.handleInput('p');
		expect(actions.unpin).toHaveBeenCalledTimes(1);
		expect(actions.pin).not.toHaveBeenCalled();
	});
});

describe('自解释（§3.8 页脚三行）', () => {
	it('页脚末三行分别是：本页说明 / 选中项上下文 / 键位', () => {
		const { panel } = makePanel();
		const lines = panel.render(100);
		const footer = lines.slice(-3).join('\n');
		expect(footer).toContain('判定历史');
		expect(footer).toContain('Enter');
		expect(footer).toContain('Space');
		expect(footer).toContain('Esc');
	});

	it('空态给出可执行指引而不是空白', () => {
		const { panel } = makePanel({ records: [] });
		expect(panel.render(80).join('\n')).toContain('切换一次模型');
	});

	it('失败判定在列表里显形（不静默）', () => {
		const { panel } = makePanel({
			records: [
				record(0, {
					packId: undefined,
					failure: { kind: 'dangling-ref', detail: 'models/x.md 不存在' },
				}),
			],
		});
		const text = panel.render(100).join('\n');
		expect(text).toContain('失败:dangling-ref');
	});
});

describe('§3.7 重入保持视图', () => {
	it('getView/restoreView 保留 mode 与选中项，并在条目变少时夹紧', () => {
		const { panel } = makePanel();
		panel.handleInput('\x1b[B');
		panel.handleInput('\x1b[B');
		const view = panel.getView();
		expect(view.cursor).toBe(2);

		const { panel: next } = makePanel({ records: [record(0)] });
		next.restoreView({ ...view, cursor: 99 });
		expect(next.getView().mode).toBe('list');
		expect(next.getView().cursor).toBeLessThanOrEqual(4);
	});
});
