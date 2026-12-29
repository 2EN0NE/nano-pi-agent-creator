/**
 * 模型规则组面板（ADR-0133 / ADR-0134）headless 快照与交互测试。
 *
 * 覆盖 AGENTS「TUI 测试强制要求」要求的最小集合：
 *   - 2+ 种宽度下渲染不超宽、行数恒定（面板三铁律①）
 *   - 选中移动与按键归一（`groupedKeyAction` / `moveSelection`）
 *   - 首页状态标记：预览命中 / 方法不可用 / 条件未满足 / 证据未知 / 旧条件
 *   - Pi 保底档三态（关闭 / 未到线 / 已到线）
 *   - 面板间焦点交接（`panel-focus`）一次性消费
 */
import { describe, expect, it } from 'vitest';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';
import {
	GROUPED_VIEWPORT,
	buildGroupedLines,
	groupedKeyAction,
	hostLine,
	methodPickable,
	moveSelection,
	renderGroupedPanel,
} from '../../../extensions/context/custom-compaction/model-policy-ui.js';
import {
	createDefaultPolicyConfig,
	normalizePolicy,
	type PolicyConfig,
} from '../../../extensions/context/custom-compaction/policy.js';
import {
	setGroupedFocus,
	takeGroupedFocus,
} from '../../../extensions/context/custom-compaction/panel-focus.js';
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';

function config(): PolicyConfig {
	const cfg = createDefaultPolicyConfig();
	return normalizePolicy({
		...cfg,
		v: 2,
		policy: {
			...cfg.policy,
			modelGroups: [
				{
					model: 'a/sonnet',
					rows: [
						{ when: { minPercent: 55 }, use: 'default' },
						{ when: { minPercent: 20 }, use: 'default' },
						{ use: 'wait' },
					],
				},
				{ rows: [{ when: { minPercent: 35 }, use: 'default' }] },
			],
		},
	});
}

const previewWith = (
	skipped: Array<{ index: number; reason: string }>,
	rowIndex?: number,
	maskedRows: number[] = [],
): ReturnType<
	typeof import('../../../extensions/context/custom-compaction/model-policy-runtime.js').previewModelPolicy
> => ({
	decision: {
		kind: 'compact',
		plan: ['default'],
		reason: 'row:default',
		maskedRows,
		...(rowIndex === undefined ? {} : { rowIndex }),
		skipped,
	},
	waitingForPi: false,
});

function state(over: Partial<Parameters<typeof renderGroupedPanel>[0]> = {}) {
	const cfg = config();
	const lines = buildGroupedLines({
		cfg,
		group: cfg.policy.modelGroups![0],
		hasCommonGroup: true,
		hostLine: hostLine(true, false),
		...over,
	});
	return {
		model: 'a/sonnet',
		common: false,
		simulated: false,
		percent: 60,
		groupLabel: 'a/sonnet',
		lines,
		selected: 0,
		...over,
	};
}

describe('模型规则组首页', () => {
	it('三种宽度都不超宽，且行数恒定', () => {
		const counts = new Set<number>();
		for (const width of [120, 80, 40]) {
			const lines = renderGroupedPanel(state(), width).map(stripAnsi);
			assertWithinWidth(lines, width);
			counts.add(lines.length);
		}
		// 铁律①：不同宽度下高度不变（否则 fullscreen 会挤出输入 dock）
		expect(counts.size).toBe(1);
	});

	it('视口恒定：规则行数与内容无关时仍返回 GROUPED_VIEWPORT 行', () => {
		const lines = renderGroupedPanel(state({ lines: ['只有一行'] }), 80).map(stripAnsi);
		const rows = lines.slice(4, 4 + GROUPED_VIEWPORT);
		expect(rows).toHaveLength(GROUPED_VIEWPORT);
		expect(rows[0]).toContain('只有一行');
		expect(rows.slice(1).join('').trim()).toBe('');
	});

	it('按真实顺序展示，并区分命中 / 不可用 / 未满足 / 未知 / 旧条件', () => {
		const lines = buildGroupedLines({
			cfg: config(),
			group: config().policy.modelGroups![0],
			hasCommonGroup: true,
			hostLine: hostLine(true, true),
			preview: previewWith(
				[
					{ index: 1, reason: 'condition-unmet' },
					{ index: 2, reason: 'condition-unknown' },
				],
				0,
			),
		});
		expect(lines[0]).toContain('1. 用量 ≥ 55%');
		expect(lines[0]).toContain('[预览命中]');
		expect(lines[1]).toContain('[条件未满足]');
		expect(lines[2]).toContain('[证据未知]');
		expect(lines.some((line) => line.includes('[方法不可用]'))).toBe(false);
		const unavailable = buildGroupedLines({
			cfg: config(),
			group: config().policy.modelGroups![0],
			hasCommonGroup: true,
			hostLine: hostLine(true, true),
			preview: previewWith([{ index: 0, reason: 'method-unavailable' }]),
		});
		expect(unavailable[0]).toContain('[方法不可用]');
		const notEnabled = buildGroupedLines({
			cfg: config(),
			group: config().policy.modelGroups![0],
			hasCommonGroup: true,
			hostLine: hostLine(true, true),
			preview: previewWith([{ index: 0, reason: 'method-not-enabled' }]),
		});
		// 「没进候选集」与「执行体不可用」是两件事：前者用户按 Space 就能修
		expect(notEnabled[0]).toContain('[方法库未启用]');
		const legacy = buildGroupedLines({
			cfg: config(),
			group: config().policy.modelGroups![0],
			hasCommonGroup: true,
			hostLine: hostLine(true, true),
			preview: previewWith([{ index: 0, reason: 'legacy-condition' }]),
		});
		expect(legacy[0]).toContain('[旧条件不适用]');
	});

	it('组内被无条件行遮蔽的后继行在首页标出来，而不是只在日志里', () => {
		const masked = buildGroupedLines({
			cfg: config(),
			group: config().policy.modelGroups![0],
			hasCommonGroup: true,
			hostLine: hostLine(true, false),
			preview: previewWith([], 0, [1, 2]),
		});
		expect(masked[0]).not.toContain('[被遮蔽]');
		expect(masked[1]).toContain('[被遮蔽]');
		expect(masked[2]).toContain('[被遮蔽]');
	});

	it('Pi 保底档四态，不再无条件宣称“等待 Pi”，也不用「达到」冒充未知', () => {
		expect(hostLine(false, undefined)).toContain('已关闭');
		expect(hostLine(true, false)).toContain('未到 Pi 保底线');
		expect(hostLine(true, true)).toContain('等待 Pi 发起');
		// 没有本轮用量 = 无法判断，不能渲染成「达到条件」
		const unknown = hostLine(true, undefined);
		expect(unknown).toContain('未知');
		expect(unknown).not.toContain('达到');
		expect(unknown).not.toContain('已到');

		const disabled = buildGroupedLines({
			cfg: config(),
			group: config().policy.modelGroups![0],
			hasCommonGroup: true,
			hostLine: hostLine(false, undefined),
		});
		expect(disabled.some((line) => line.includes('等待 Pi 发起'))).toBe(false);
		expect(disabled.some((line) => line.includes('已关闭'))).toBe(true);
	});

	it('选中标记跟随 selected，且上下移动会夹紧', () => {
		const view = state();
		const marked = renderGroupedPanel({ ...view, selected: 1 }, 80).map(stripAnsi);
		expect(marked.some((line) => line.startsWith(' > 2.'))).toBe(true);
		expect(marked.some((line) => line.startsWith('   1.'))).toBe(true);
		expect(moveSelection(0, 3, -1)).toBe(0);
		expect(moveSelection(2, 3, 1)).toBe(2);
		expect(moveSelection(1, 3, 1)).toBe(2);
	});

	it('按键归一走 matchesKey（含 Ghostty 的 Esc 变体）', () => {
		expect(groupedKeyAction('\x1b')).toEqual({ type: 'close' });
		expect(groupedKeyAction('\t')).toEqual({ type: 'model' });
		expect(groupedKeyAction('\x1b[C')).toEqual({ type: 'methods' });
		expect(groupedKeyAction('\x1b[D')).toEqual({ type: 'history' });
		expect(groupedKeyAction('\r')).toEqual({ type: 'select' });
		expect(groupedKeyAction('\x1b[A')).toEqual({ type: 'move', delta: -1 });
		expect(groupedKeyAction('\x1b[B')).toEqual({ type: 'move', delta: 1 });
		expect(groupedKeyAction('m')).toBeUndefined();
	});

	it('规则页有可进入的「规则反馈与提升 · 待看 N 条」入口', () => {
		const lines = buildGroupedLines({
			cfg: config(),
			group: config().policy.modelGroups![0],
			hasCommonGroup: true,
			hostLine: hostLine(true, false),
			promotionCount: 2,
		});
		expect(lines.at(-1)).toBe('规则反馈与提升 · 待看 2 条');
		expect(lines.at(-2)).toBe('管理模型组与规则顺序');
	});
});

describe('面板焦点交接', () => {
	const ctx = {} as ExtensionCommandContext;

	it('规则组焦点是一次性的', () => {
		setGroupedFocus(ctx, { model: 'a/sonnet', rowIndex: 2 });
		expect(takeGroupedFocus(ctx)).toEqual({ model: 'a/sonnet', rowIndex: 2 });
		expect(takeGroupedFocus(ctx)).toBeUndefined();
	});
});

describe('规则动作选择器只接受已启用方法', () => {
	it('未启用方法不可选，wait 与候选方法可选', () => {
		const cfg = config();
		cfg.methods['draft'] = { ...cfg.methods.default, id: 'draft', label: '草稿' };
		cfg.policy.candidates = ['default'];
		expect(methodPickable(cfg, 'default')).toBe(true);
		expect(methodPickable(cfg, 'wait')).toBe(true);
		// 方法存在但没进候选集 → 建这种规则只会得到一条永远不会命中的哑弹
		expect(methodPickable(cfg, 'draft')).toBe(false);
		expect(methodPickable(cfg, 'missing')).toBe(false);
	});
});
