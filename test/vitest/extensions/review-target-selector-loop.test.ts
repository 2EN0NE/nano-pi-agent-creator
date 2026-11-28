/**
 * review — 目标选择器的**循环层**：`showTargetSelector()` 必须携带视图状态（§3.7 A）
 *
 * 为什么单独测这一层：`review-target-selector.tui.test.ts` 只覆盖组件（构造 → 选中 → getView）。
 * 把 `if (panel) view = panel.getView();` 删掉，那些用例**仍然全绿**——它们看不到循环。
 * 而这一行才是「按一下开关就被弹回第一行」的修复点。
 *
 * 为什么不用 e2e：expect PTY 里方向键到不了应用（2026-11-22 实测：`\033`/`\r` 能进
 * `handleInput`，`\x1b[B` 与 `\x1bOB` 都进不来，探针日志确认），而这条用例必须导航到
 * 第 9 行（循环修复开关）。这里用伪 `ui.custom` 复刻 pi 的契约（工厂 → 组件 → done 回值），
 * 跑的是**真实的 `showTargetSelector`**，确定性且无需 PTY。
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

/** 每轮「打开面板」记录下来的选中行文本（`→ ` 标记行）。 */
interface Round {
	selected: string;
	tui: TuiMainScreen;
	handleInput: (data: string) => void;
}

function selectedLine(lines: string[]): string {
	return (
		stripAnsi(lines.join('\n'))
			.split('\n')
			.find((line) => line.trimStart().startsWith('→')) ?? ''
	);
}

describe('showTargetSelector 循环携带视图状态（§3.7 A）', () => {
	it('切开关后重开面板：选中行仍在开关上，且开关已生效', async () => {
		const rounds: Round[] = [];
		let navigated = false;
		let firstInitial = '';
		let modePanelOpened = false;
		let pickedMode = '';

		const custom = (factory: Factory): Promise<unknown> =>
			new Promise((resolve) => {
				const tui = new TuiMainScreen(new MockTerminal(80, 40));
				const wrapper = factory(tui, makeMockTheme(), {}, (value) => resolve(value));
				tui.addChild(wrapper);
				tui.setFocus(wrapper);

				const snapshot = (): string[] => renderToSnapshot(tui, 80, 40);
				const isTargetPanel = (): boolean =>
					stripAnsi(snapshot().join('\n')).includes('审查目标');

				// 子面板：三选「循环修复」（ADR-0136）。标题与目标面板不同，据此区分。
				if (!isTargetPanel()) {
					modePanelOpened = true;
					for (let i = 0; i < 10 && !selectedLine(snapshot()).includes('分支修复'); i++) {
						dispatchInput(tui, '\x1b[B');
					}
					pickedMode = selectedLine(snapshot());
					dispatchInput(tui, '\r'); // 确认「分支修复」
					return;
				}

				if (rounds.length === 0) {
					firstInitial = selectedLine(snapshot());
					// 第一轮：一直按 ↓ 直到选中行是「循环修复」项（不写死行号，档位增减不失效）
					for (let i = 0; i < 20 && !selectedLine(snapshot()).includes('循环修复'); i++) {
						dispatchInput(tui, '\x1b[B');
					}
					navigated = selectedLine(snapshot()).includes('循环修复');
					// 回车 = 进入该行的子选择器（Enter 只进入/编辑，不改值）
					rounds.push({
						selected: selectedLine(snapshot()),
						tui,
						handleInput: wrapper.handleInput,
					});
					dispatchInput(tui, '\r');
					return;
				}

				// 第二轮目标面板：新实例**构造即渲染**，此刻的选中行就是视图是否被携带的证据
				const selected = selectedLine(snapshot());
				rounds.push({ selected, tui, handleInput: wrapper.handleInput });
				dispatchInput(tui, '\x1b'); // 取消，退出循环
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

		const result = await showTargetSelector(pi, ctx, PROFILE);

		// 前提：第一轮确实导航到了开关（否则后面的断言就没意义）
		expect(navigated).toBe(true);
		// 首轮起点是 smartDefault（有未提交变更 → uncommitted）
		expect(firstInitial).toContain('审查工作区的全部代码变更');

		// 核心断言：回车进入三选子面板并选中「分支修复」→ 重开时选中行仍在同一项上，且已显示该模式
		expect(modePanelOpened).toBe(true);
		expect(pickedMode).toContain('分支修复');
		expect(rounds).toHaveLength(2);
		expect(rounds[1]!.selected).toContain('循环修复：分支修复');

		// ESC 取消 → 返回 null（不是伪造一个目标）
		expect(result).toBeNull();
	});
});
