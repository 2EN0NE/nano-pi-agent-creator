/**
 * review — 循环修复模式（三态）的契约测试（ADR-0136）
 *
 * ## 为什么要有这层
 *
 * 三态（`off` / `main` / `branch`）与旧的两态开关（`loopFixingEnabled: boolean`）**语义不同**：
 * 旧字段只表达"循环开不开"，新模式还表达"修复落在哪条分支"。历史会话里存的是旧字段，
 * 迁移错了不会报错，只会让用户下次 `/review` 时修复悄悄落在另一条分支上——所以迁移必须被钉住。
 *
 * ## 断言口径
 *
 *   - 迁移矩阵：`true → main`（保持既有行为）、`false/缺失 → off`、三态原样、未知值 → off（fail-safe）；
 *   - 选择器条目：三种模式都渲染同一行（切换入口不随模式增减），文案能区分当前模式；
 *   - 不支持循环的方案：不渲染该行。
 *
 * @see docs/adr/0136-review-loop-fixing-mode-three-way.md
 */

import { describe, it, expect } from 'vitest';
import {
	LOOP_FIXING_MODE_HINTS,
	LOOP_FIXING_MODE_LABELS,
	LOOP_FIXING_MODES,
	buildSelectorItems,
	createTargetSelectorComponent,
	migrateLoopFixingMode,
	planInstructionsEdit,
	type ReviewProfile,
} from '../../../extensions/verification/review/index.js';
import {
	nextBlockingLevels,
	nextLoopMode,
} from '../../../extensions/verification/review/settings.js';
import { makeMockTheme } from '../../../src/tui-testing/index.js';

const LOOP_PROFILE: ReviewProfile = {
	id: 'code-review',
	label: '代码审查',
	verb: '审查',
	object: '代码变更',
	snapshotObject: '代码',
	description: '',
	isDefault: true,
	supportsLoopFixing: true,
	prompts: new Map(),
};

describe('循环修复模式：旧字段迁移（不改变既有用户行为）', () => {
	it('loopFixingEnabled: true → main（既有用户仍修在主线）', () => {
		expect(migrateLoopFixingMode({ loopFixingEnabled: true })).toBe('main');
	});

	it('loopFixingEnabled: false → off', () => {
		expect(migrateLoopFixingMode({ loopFixingEnabled: false })).toBe('off');
	});

	it('两个字段都没有 → off（新用户默认不开循环）', () => {
		expect(migrateLoopFixingMode({})).toBe('off');
	});

	it('已经是三态时原样读回（branch 不被旧字段覆盖）', () => {
		expect(migrateLoopFixingMode({ loopFixingMode: 'branch' })).toBe('branch');
		expect(migrateLoopFixingMode({ loopFixingMode: 'main', loopFixingEnabled: false })).toBe(
			'main',
		);
	});

	it('未知值 fail-safe 到 off（不猜成 main）', () => {
		expect(migrateLoopFixingMode({ loopFixingMode: 'BRANCH' })).toBe('off');
		expect(migrateLoopFixingMode({ loopFixingMode: 1 })).toBe('off');
	});
});

describe('循环修复模式：设置二级页', () => {
	function component(
		mode: 'off' | 'main' | 'branch',
		onCycle: (next: 'off' | 'main' | 'branch') => void = () => {},
		opts: {
			customInstructions?: string;
			onToggleInstructions?: () => void;
			blockingLevels?: readonly string[];
			onCycleBlockingLevels?: (next: readonly string[]) => void;
		} = {},
	) {
		let current = mode;
		let levels = [...(opts.blockingLevels ?? ['P0', 'P1'])];
		return createTargetSelectorComponent({
			items: buildSelectorItems(LOOP_PROFILE),
			title: '审查目标',
			theme: {
				fg: (_c: string, text: string) => text,
				bold: (text: string) => text,
			} as never,
			settings: {
				get: () => ({
					supportsLoopFixing: LOOP_PROFILE.supportsLoopFixing === true,
					loopFixingMode: current,
					customInstructions: opts.customInstructions,
					maxPasses: 10,
					maxPassesSource: 'default',
					blockingLevels: levels,
					blockingLevelsSource: 'default',
				}),
				cycleMode: () => {
					current = nextLoopMode(current);
					onCycle(current);
				},
				cycleMaxPasses: () => {},
				cycleBlockingLevels: () => {
					levels = nextBlockingLevels(levels);
					opts.onCycleBlockingLevels?.(levels);
				},
				toggleInstructions: () => opts.onToggleInstructions?.(),
			},
			onSelect: () => {},
			onCancel: () => {},
		});
	}

	it('设置页显示当前模式，Space 切到下一档', () => {
		const cycles: string[] = [];
		const panel = component('off', (next) => cycles.push(next));
		// 进入设置页：选中唯一的「设置」条目并按 Enter
		const items = buildSelectorItems(LOOP_PROFILE);
		const settingsIndex = items.findIndex((item) => item.value === 'openReviewSettings');
		// 直接把光标移到设置项（SelectList 的首个选中项是第一个目标）
		for (let i = 0; i < settingsIndex; i++) panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		expect(panel.getPanelState().mode).toBe('settings');
		expect(panel.render(80).join('\n')).toContain('循环修复：不开');

		panel.handleInput(' ');
		expect(cycles).toEqual(['main']);
		expect(panel.render(80).join('\n')).toContain('循环修复：主线修复');
	});

	it('每档都有一行说明（差异只讲修复落在哪，不讲审在哪）', () => {
		for (const mode of LOOP_FIXING_MODES) {
			expect(LOOP_FIXING_MODE_HINTS[mode].length).toBeGreaterThan(0);
			// 提示不应把「审查」当作可变项——三种模式的审查行为相同（ADR-0136 D1）
			expect(LOOP_FIXING_MODE_HINTS[mode]).not.toContain('审查在');
		}
		expect(LOOP_FIXING_MODE_LABELS.branch).toBe('分支修复');
	});

	it('Esc 从设置页回到目标列表（不关面板）', () => {
		const panel = component('branch');
		const items = buildSelectorItems(LOOP_PROFILE);
		const settingsIndex = items.findIndex((item) => item.value === 'openReviewSettings');
		for (let i = 0; i < settingsIndex; i++) panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		expect(panel.getPanelState().mode).toBe('settings');
		panel.handleInput('\x1b');
		expect(panel.getPanelState().mode).toBe('list');
	});

	/**
	 * 回归（审查发现 P2）：「收敛判定等级」是本次新增的第四行，也是唯一没有键位级用例的设置项。
	 * Space 落上去必须真的切档，**并且**行文案按新值重建（`SettingsViewCallbacks` 是回调式，
	 * 只断言回调被调用会漏掉「改了却显示旧值」——行文案在 `rebuild()` 时才重新取快照）。
	 */
	it('Space 落在「收敛判定等级」行：切到下一档并重建行文案', () => {
		const cycles: string[] = [];
		const panel = component('off', () => {}, {
			blockingLevels: ['P0', 'P1'],
			onCycleBlockingLevels: (next) => cycles.push(next.join('/')),
		});
		const items = buildSelectorItems(LOOP_PROFILE);
		const settingsIndex = items.findIndex((item) => item.value === 'openReviewSettings');
		for (let i = 0; i < settingsIndex; i++) panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		// 设置页四行：模式 / 上限 / 等级 / 自定义指令——移到等级行
		for (let i = 0; i < 2; i++) panel.handleInput('\x1b[B');
		expect(panel.getPanelState().settingsIndex).toBe(2);
		expect(panel.render(80).join('\n')).toContain('收敛判定等级：P0/P1');

		panel.handleInput(' ');
		expect(cycles).toEqual(['P0/P1/P2']);
		expect(panel.render(80).join('\n')).toContain('收敛判定等级：P0/P1/P2');
	});

	/**
	 * 回归（审查发现 P1）：§3.6【强制】要求「进入/编辑归 `Enter`、状态变更归 `Space`」，
	 * 同一行的两类动作不得都挂在 `Enter` 上。上一版为了避开「Space = 删掉整段指令」而把
	 * `Space` 解绑，结果让 `Enter` 同时承担了「打开编辑器」与「删除」——用户按屏幕提示的
	 * `Enter 编辑` 就会把已保存的指令删掉。故：`Space` = 移除已设置的内容（状态变更），
	 * `Enter` = 只请求打开编辑器（写入走 `takePendingEdit()`，不产生移除）。
	 */
	it('「自定义审查指令」行：Space 移除、Enter 只进编辑（不删）', () => {
		let toggled = 0;
		let mode = 'off' as 'off' | 'main' | 'branch';
		let instructions: string | undefined = '只报 P0';
		const panel = createTargetSelectorComponent({
			items: buildSelectorItems(LOOP_PROFILE),
			title: '审查目标',
			theme: makeMockTheme(),
			settings: {
				get: () => ({
					supportsLoopFixing: true,
					loopFixingMode: mode,
					customInstructions: instructions,
					maxPasses: 10,
					maxPassesSource: 'default',
					blockingLevels: ['P0', 'P1'],
					blockingLevelsSource: 'default',
				}),
				cycleMode: () => {},
				cycleMaxPasses: () => {},
				cycleBlockingLevels: () => {},
				toggleInstructions: () => {
					toggled += 1;
					instructions = undefined;
				},
			},
			onSelect: () => {},
			onCancel: () => {},
		});
		const items = buildSelectorItems(LOOP_PROFILE);
		const settingsIndex = items.findIndex((item) => item.value === 'openReviewSettings');
		for (let i = 0; i < settingsIndex; i++) panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		// 设置页四行：模式 / 上限 / 等级 / 自定义指令——移到末行
		for (let i = 0; i < 3; i++) panel.handleInput('\x1b[B');
		expect(panel.getPanelState().settingsIndex).toBe(3);

		// Enter = 只请求打开编辑器，绝不删内容
		panel.handleInput('\r');
		expect(toggled).toBe(0);
		expect(panel.takePendingEdit()).toBe(true);
		expect(panel.render(80).join('\n')).toContain('自定义审查指令：已设置');

		// Space = 状态变更（移除）
		panel.handleInput(' ');
		expect(toggled).toBe(1);
		expect(panel.render(80).join('\n')).toContain('自定义审查指令：未设置');
	});
});

/**
 * 编辑器结果的三态（`planInstructionsEdit`）：Enter 只负责编辑，但「清空后确认」
 * 必须等于移除——写成 `text?.trim() || 不改` 会让用户以为删掉了、实际旧值还在。
 */
describe('planInstructionsEdit', () => {
	it('取消（undefined）→ 不改', () => {
		expect(planInstructionsEdit('只报 P0', undefined)).toEqual({ kind: 'noop' });
	});

	it('非空 → 保存', () => {
		expect(planInstructionsEdit(undefined, '只看并发')).toEqual({
			kind: 'save',
			text: '只看并发',
		});
	});

	it('清空后确认 → 移除（不是「未更改」）', () => {
		expect(planInstructionsEdit('只报 P0', '')).toEqual({ kind: 'remove' });
		expect(planInstructionsEdit('只报 P0', '   ')).toEqual({ kind: 'remove' });
	});

	it('本来就没设置且提交空内容 → 不改', () => {
		expect(planInstructionsEdit(undefined, '')).toEqual({ kind: 'noop' });
	});
});
