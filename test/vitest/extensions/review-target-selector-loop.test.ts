/**
 * review — 目标选择器的**循环层**：设置是同一面板内的二级视图（ADR-0146 D5）
 *
 * 为什么单独测这一层：`review-target-selector.tui.test.ts` 只覆盖组件（构造 → 选中 → getView）。
 * 把「设置项不调 done()、就地切视图」改回「选中即关面板、重开子面板」，组件测试仍然全绿，
 * 但那正是本仓交互语言明确禁止的「第二层 `ui.custom`（浏览型内容）」。
 *
 * 为什么不用 e2e：expect PTY 里方向键到不了应用（2026-11-22 实测），而这条用例必须导航到设置项。
 * 这里用伪 `ui.custom` 复刻 pi 的契约（工厂 → 组件 → done 回值），跑的是**真实的
 * `showTargetSelector`**，确定性且无需 PTY。
 */

import { describe, it, expect } from 'vitest';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
	MockTerminal,
	TuiMainScreen,
	renderToSnapshot,
	stripAnsi,
	makeMockTheme,
	dispatchInput,
	assertWithinWidth,
} from '../../../src/tui-testing/index.js';
import {
	showTargetSelector,
	type ReviewProfile,
} from '../../../extensions/verification/review/index.js';

const PROFILE: ReviewProfile = {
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

/** 与 `adr-review` 同型：不提供循环修复（`supportsLoopFixing: false`） */
const NO_LOOP_PROFILE: ReviewProfile = {
	...PROFILE,
	id: 'adr-review',
	label: 'ADR 评审',
	verb: '评审',
	isDefault: false,
	supportsLoopFixing: false,
};

type Factory = (
	tui: TuiMainScreen,
	theme: ReturnType<typeof makeMockTheme>,
	kb: unknown,
	done: (value: unknown) => void,
) => {
	render(width: number): string[];
	invalidate(): void;
	handleInput(data: string): void;
};

function selectedLine(lines: string[]): string {
	return (
		stripAnsi(lines.join('\n'))
			.split('\n')
			.find((line) => line.trimStart().startsWith('→')) ?? ''
	);
}

describe('showTargetSelector：设置二级页（ADR-0146 D5）', () => {
	it('进入设置页不新开面板；Space 切模式；Esc 逐级返回；再 Esc 取消', async () => {
		let customCalls = 0;
		let screen: { tui: TuiMainScreen; snapshot: () => string[] } | undefined;

		const custom = (factory: Factory): Promise<unknown> =>
			new Promise((resolve) => {
				customCalls += 1;
				const tui = new TuiMainScreen(new MockTerminal(80, 40));
				const wrapper = factory(tui, makeMockTheme(), {}, (value) => resolve(value));
				tui.addChild(wrapper);
				tui.setFocus(wrapper);
				screen = { tui, snapshot: () => renderToSnapshot(tui, 80, 40) };
			});

		const pi = {
			exec: async () => ({ stdout: ' M a.txt\n', stderr: '', code: 0 }),
			appendEntry: () => {},
		} as unknown as ExtensionAPI;
		const ctx = {
			ui: {
				custom,
				notify: () => {},
				editor: async () => null,
			},
		} as unknown as ExtensionContext;

		const pending = showTargetSelector(pi, ctx, PROFILE);
		// 让 `showTargetSelector` 走到 `ctx.ui.custom`（它先 await getSmartDefault）
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(screen).toBeDefined();
		const { tui, snapshot } = screen!;

		// 导航到唯一的「设置」入口（不写死行号：档位增减不失效）
		for (let i = 0; i < 20 && !selectedLine(snapshot()).includes('设置 ·'); i++) {
			dispatchInput(tui, '\x1b[B');
		}
		expect(selectedLine(snapshot())).toContain('设置 ·');

		// Enter 进入设置页：仍是**同一个**面板（custom 只被调用一次）
		dispatchInput(tui, '\r');
		const settingsScreen = stripAnsi(snapshot().join('\n'));
		expect(settingsScreen).toContain('review · 设置');
		expect(settingsScreen).toContain('循环修复：不开');
		expect(customCalls).toBe(1);

		// Space 切到下一档（off → main），同一屏立刻反映
		dispatchInput(tui, ' ');
		expect(stripAnsi(snapshot().join('\n'))).toContain('循环修复：主线修复');

		// Esc 回到目标列表（面板未关闭），再 Esc 才取消
		dispatchInput(tui, '\x1b');
		expect(stripAnsi(snapshot().join('\n'))).toContain('审查目标');
		dispatchInput(tui, '\x1b');

		await expect(pending).resolves.toBeNull();
		expect(customCalls).toBe(1);
	});

	it('设置页显示上限与来源（改值有据可查）', async () => {
		let screen: { tui: TuiMainScreen; snapshot: () => string[] } | undefined;
		const custom = (factory: Factory): Promise<unknown> =>
			new Promise((resolve) => {
				const tui = new TuiMainScreen(new MockTerminal(80, 40));
				const wrapper = factory(tui, makeMockTheme(), {}, (value) => resolve(value));
				tui.addChild(wrapper);
				tui.setFocus(wrapper);
				screen = { tui, snapshot: () => renderToSnapshot(tui, 80, 40) };
			});
		const pi = {
			exec: async () => ({ stdout: ' M a.txt\n', stderr: '', code: 0 }),
			appendEntry: () => {},
		} as unknown as ExtensionAPI;
		const ctx = {
			ui: { custom, notify: () => {}, editor: async () => null },
		} as unknown as ExtensionContext;

		void showTargetSelector(pi, ctx, PROFILE);
		await new Promise((resolve) => setTimeout(resolve, 0));
		const { tui, snapshot } = screen!;
		for (let i = 0; i < 20 && !selectedLine(snapshot()).includes('设置 ·'); i++) {
			dispatchInput(tui, '\x1b[B');
		}
		dispatchInput(tui, '\r');

		// 说明行只跟着选中项渲染：移到「轮次上限」一行才看得到来源
		dispatchInput(tui, '\x1b[B');
		const text = stripAnsi(snapshot().join('\n'));
		expect(text).toMatch(/轮次上限：\d+/);
		expect(text).toContain('来源');
		// 窄屏：设置页每一行仍不超宽（ADR-0084）
		assertWithinWidth(snapshot(), 80);
	});

	it('设置页在 40 列下不超宽', async () => {
		let screen: { tui: TuiMainScreen; snapshot: () => string[] } | undefined;
		const custom = (factory: Factory): Promise<unknown> =>
			new Promise((resolve) => {
				const tui = new TuiMainScreen(new MockTerminal(40, 24));
				const wrapper = factory(tui, makeMockTheme(), {}, (value) => resolve(value));
				tui.addChild(wrapper);
				tui.setFocus(wrapper);
				screen = { tui, snapshot: () => renderToSnapshot(tui, 40, 24) };
			});
		const pi = {
			exec: async () => ({ stdout: ' M a.txt\n', stderr: '', code: 0 }),
			appendEntry: () => {},
		} as unknown as ExtensionAPI;
		const ctx = {
			ui: { custom, notify: () => {}, editor: async () => null },
		} as unknown as ExtensionContext;

		void showTargetSelector(pi, ctx, PROFILE);
		await new Promise((resolve) => setTimeout(resolve, 0));
		const { tui, snapshot } = screen!;
		for (let i = 0; i < 20 && !selectedLine(snapshot()).includes('设置 ·'); i++) {
			dispatchInput(tui, '\x1b[B');
		}
		dispatchInput(tui, '\r');
		assertWithinWidth(snapshot(), 40);
		expect(stripAnsi(snapshot().join('\n'))).toContain('review · 设置');
	});

	/**
	 * 回归（审查发现 P1）：`supportsLoopFixing: false` 的方案（`adr-review`）里，
	 * 「设置」入口曾走 `onSelect('openReviewSettings')` → `switch` 的 `default: return null`，
	 * 把整个审查静默取消，且该方案的自定义审查指令从此不可达。
	 */
	it('不支持循环的方案：进入设置页只列自定义指令，且不取消审查', async () => {
		let screen: { tui: TuiMainScreen; snapshot: () => string[] } | undefined;
		let customCalls = 0;
		const edits: string[] = [];
		const custom = (factory: Factory): Promise<unknown> =>
			new Promise((resolve) => {
				customCalls += 1;
				const tui = new TuiMainScreen(new MockTerminal(80, 40));
				const wrapper = factory(tui, makeMockTheme(), {}, (value) => resolve(value));
				tui.addChild(wrapper);
				tui.setFocus(wrapper);
				screen = { tui, snapshot: () => renderToSnapshot(tui, 80, 40) };
			});
		const pi = {
			exec: async () => ({ stdout: ' M a.txt\n', stderr: '', code: 0 }),
			appendEntry: () => {},
		} as unknown as ExtensionAPI;
		const ctx = {
			ui: {
				custom,
				notify: () => {},
				editor: async () => {
					edits.push('opened');
					return '只评审 ADR 之间的依赖方向';
				},
			},
		} as unknown as ExtensionContext;

		const pending = showTargetSelector(pi, ctx, NO_LOOP_PROFILE);
		await new Promise((resolve) => setTimeout(resolve, 0));
		const { tui, snapshot } = screen!;
		for (let i = 0; i < 20 && !selectedLine(snapshot()).includes('设置 ·'); i++) {
			dispatchInput(tui, '\x1b[B');
		}
		expect(selectedLine(snapshot())).toContain('设置 · 自定义审查指令');

		// Enter 进入设置页：仍是同一个面板，且只列自定义指令一行
		dispatchInput(tui, '\r');
		const text = stripAnsi(snapshot().join('\n'));
		expect(text).toContain('review · 设置');
		expect(text).toContain('自定义审查指令：未设置');
		expect(text).not.toContain('循环修复：');
		expect(text).not.toContain('轮次上限：');
		// 三个循环行同属一个 `supportsLoopFixing` 分支：漏断言一行，把它挪出该分支就不会被发现
		expect(text).not.toContain('收敛判定等级：');
		expect(customCalls).toBe(1);

		// 面板没被关掉（旧实现会把审查整单取消：pending 立刻 resolve 成 null）
		const resolved = await Promise.race([
			pending,
			new Promise((resolve) => setTimeout(() => resolve('still-open'), 50)),
		]);
		expect(resolved).toBe('still-open');

		// 自定义指令仍可达：Enter 请求打开编辑器（写回走 appendEntry，
		// 这里用桩 pi 不可回读，故只断「编辑器被请求」）
		dispatchInput(tui, '\r');
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(edits).toHaveLength(1);
	});
});
