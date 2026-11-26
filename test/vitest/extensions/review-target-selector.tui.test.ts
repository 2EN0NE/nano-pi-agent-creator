/**
 * review — 目标选择器的视图状态契约（`docs/ui/template-ui/tui-interaction-patterns.md` §3.7 A）
 *
 * 这一屏是 `while (true)` + `ctx.ui.custom` 的结构：切「循环修复」开关或改自定义指令后会
 * **重建**组件。若新实例用默认选中项，用户按一下开关就被弹回第一行——体感等于界面重启。
 *
 * 本文件钉住组件侧的三件事：构造时落在 `initial` 上、离开时能报出当前位置、越界时夹紧。
 * 循环外 `showTargetSelector()` 的「保存 → 传回」由 `review-target-selector-loop.test.ts` 覆盖
 * （伪 `ui.custom` 跑真实循环）——**不是 e2e**：expect PTY 里方向键到不了应用（2026-11-22 实测
 * `\033`/`\r` 可达、`\x1b[B`/`\x1bOB` 不可达），而这条路径必须导航到第 9 行才能触发。
 * 仅看本文件的话，删掉 `if (panel) view = panel.getView()` 仍会全绿。
 *
 * 注意：同一次调用内条目数是恒定的（开关只改 label，条数只受 `supportsLoopFixing` 影响），
 * 所以「条目变少」只作为**防御性**夹紧来测，不代表生产会出现短列表重开。
 *
 * @see docs/ui/template-ui/tui-interaction-patterns.md §3.7
 */

import { describe, it, expect } from 'vitest';
import {
	MockTerminal,
	TuiMainScreen,
	renderToSnapshot,
	stripAnsi,
	makeMockTheme,
	assertWithinWidth,
	dispatchInput,
} from '../../../src/tui-testing/index.js';
import {
	createTargetSelectorComponent,
	normalizeTargetSelectorView,
	type TargetSelectorView,
} from '../../../extensions/verification/review/index.js';

/** 7 档目标（code-review 方案的顺序）。设置开关在 `buildSelectorItems()` 里追加，本文件不需要。 */
const ITEMS = [
	{ value: 'staged', label: '仅审查已暂存的代码变更', description: '(暂存区 vs 提交)' },
	{ value: 'uncommitted', label: '审查所有未提交的代码变更', description: '' },
	{ value: 'baseBranch', label: '对比基分支审查代码变更', description: '(本地)' },
	{ value: 'commit', label: '审查某个提交的代码变更', description: '' },
	{ value: 'sinceCommit', label: '审查某提交之后的代码变更', description: '(锚点提交 → 工作区)' },
	{ value: 'pullRequest', label: '审查 PR 的代码变更', description: '(GitHub PR)' },
	{ value: 'folder', label: '审查文件夹/文件的代码变更', description: '(快照模式，非差异对比)' },
];

function mount(opts: { items?: typeof ITEMS; initial?: TargetSelectorView; width?: number } = {}): {
	lines: () => string[];
	view: () => TargetSelectorView;
	picked: string[];
	cancelled: () => number;
	tui: TuiMainScreen;
} {
	const width = opts.width ?? 80;
	const picked: string[] = [];
	let cancelledCount = 0;
	const component = createTargetSelectorComponent({
		items: opts.items ?? ITEMS,
		title: '审查目标',
		...(opts.initial ? { initial: opts.initial } : {}),
		theme: makeMockTheme(),
		onSelect: (value) => picked.push(value),
		onCancel: () => {
			cancelledCount += 1;
		},
	});
	const tui = new TuiMainScreen(new MockTerminal(width, 40));
	tui.addChild(component);
	tui.setFocus(component);
	return {
		lines: () => renderToSnapshot(tui, width, 40),
		view: () => component.getView(),
		picked,
		cancelled: () => cancelledCount,
		tui,
	};
}

/** `SelectList` 用 `→ ` 标记当前选中行（不靠滚动信息——条目 ≤ 10 时不渲染滚动行）。 */
function selectedRow(lines: string[]): string {
	return (
		stripAnsi(lines.join('\n'))
			.split('\n')
			.find((line) => line.trimStart().startsWith('→')) ?? ''
	);
}

describe('normalizeTargetSelectorView', () => {
	it('未提供视图时从头开始', () => {
		expect(normalizeTargetSelectorView(undefined, 7)).toEqual({ selected: 0 });
	});

	it('条目数变少时夹紧到末项，不越界', () => {
		expect(normalizeTargetSelectorView({ selected: 6 }, 6)).toEqual({ selected: 5 });
		expect(normalizeTargetSelectorView({ selected: 4 }, 6)).toEqual({ selected: 4 });
	});

	it('空列表也不产生负下标', () => {
		expect(normalizeTargetSelectorView({ selected: 3 }, 0)).toEqual({ selected: 0 });
	});
});

describe('createTargetSelectorComponent 视图状态', () => {
	it('构造时落在 initial 上（渲染与 getView 一致）', () => {
		const mounted = mount({ initial: { selected: 4 } });
		expect(mounted.view()).toEqual({ selected: 4 });
		// 渲染到的选中行是一致的可观测证据
		expect(selectedRow(mounted.lines())).toContain('某提交之后');
	});

	it('越界 initial 被夹紧到末项', () => {
		const mounted = mount({ initial: { selected: 99 } });
		expect(mounted.view()).toEqual({ selected: ITEMS.length - 1 });
	});

	it('交互后 getView 跟上（切开关重开时靠它带位置）', () => {
		const mounted = mount({ initial: { selected: 2 } });
		expect(mounted.view()).toEqual({ selected: 2 });
		dispatchInput(mounted.tui, '\x1b[B');
		expect(mounted.view()).toEqual({ selected: 3 });
		dispatchInput(mounted.tui, '\x1b[A');
		expect(mounted.view()).toEqual({ selected: 2 });
	});

	it('视图来自更长的条目集时：夹紧后重开，位置不跳', () => {
		const before = mount({ initial: { selected: 4 } });
		expect(before.view()).toEqual({ selected: 4 });

		// 防御性场景（生产里同一次调用内条目恒定，这是「视图跨条目集复用」的安全性）：
		// 回收视图 → 条目集少了 sinceCommit → 用夹紧后的视图重开
		const carried = normalizeTargetSelectorView(before.view(), ITEMS.length - 1);
		const after = mount({
			items: ITEMS.filter((i) => i.value !== 'sinceCommit'),
			initial: carried,
		});
		expect(after.view()).toEqual({ selected: 4 });
		// 位置（下标）保住；因为少一条，下标 4 现在是 PR 那一档——这正是 §3.7 A 要的行为
		expect(selectedRow(after.lines())).toContain('审查 PR 的代码变更');
	});

	it('回车确认返回所选项的值', () => {
		const mounted = mount({ initial: { selected: 4 } });
		dispatchInput(mounted.tui, '\r');
		expect(mounted.picked).toEqual(['sinceCommit']);
	});

	it('ESC 取消', () => {
		const mounted = mount();
		dispatchInput(mounted.tui, '\x1b');
		expect(mounted.cancelled()).toBe(1);
		expect(mounted.picked).toEqual([]);
	});

	it('渲染不超宽（每行都过 truncateToWidth）', () => {
		for (const width of [40, 80, 120]) {
			const snapshot = mount({ width }).lines();
			assertWithinWidth(snapshot, width);
		}
	});
});
