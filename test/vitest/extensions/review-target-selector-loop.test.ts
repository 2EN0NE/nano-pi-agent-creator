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
import reviewExtension from '../../../extensions/verification/review/index.js';
import { isLoopModeExplicit } from '../../../extensions/verification/review/state.js';
import { showTargetSelector } from '../../../extensions/verification/review/selectors.js';
import type { ReviewProfile } from '../../../extensions/verification/review/profiles.js';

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

/** 不提供循环修复的方案（合成样本；`supportsLoopFixing: false` 机制现留待将来新增方案，ADR-0153 D1） */
const NO_LOOP_PROFILE: ReviewProfile = {
	...PROFILE,
	id: 'future-no-loop',
	label: '文稿审阅',
	verb: '审阅',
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
		expect(settingsScreen).toContain('循环修复：分支修复');
		expect(customCalls).toBe(1);

		// Space 切到下一档（branch → main，ADR-0153 D3 的次序），同一屏立刻反映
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
	 * 回归（审查发现 P1）：`supportsLoopFixing: false` 的方案里，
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

/**
 * 「审查某个提交」× 循环模式的默认值（ADR-0153 D4 修订）
 *
 * 为什么盯这一处：`branch` 成了默认值后，若把默认值当成「用户选择」看，这一档在开箱状态就被拦死
 * （循环不收敛 → 只弹一条错误并弹回列表，用户必须先自己进设置关掉）。判据：
 *   - 默认值（没显式设过）→ 放行，进提交列表，**不报错**（本次按不循环审查）；
 *   - 用户显式开着循环 → 仍然拦，并给出恢复路径。
 *
 * 两个用例各用一个专属的方案 id：`explicitLoopModes` 是模块级集合，同文件的其它用例点过
 * `Space` 会把同一个 id 标记成「显式」，共用一个 id 就会让「默认值」那支永远测不到。
 */
describe('showTargetSelector：单条提交 × 循环模式的默认值', () => {
	const COMMIT_LOG = [
		['abc1234deadbeef', '2026-12-12T10:00:00+08:00', 'chore: 锚点提交'].join('\u001f'),
	].join('\n');

	type Harness = {
		pi: ExtensionAPI;
		ctx: ExtensionContext;
		errors: string[];
		calls: () => number;
		current: () => { tui: TuiMainScreen; snapshot: () => string[] };
	};

	function makeHarness(): Harness {
		const errors: string[] = [];
		let calls = 0;
		let screen: { tui: TuiMainScreen; snapshot: () => string[] } | undefined;

		const custom = (factory: Factory): Promise<unknown> =>
			new Promise((resolve) => {
				calls += 1;
				const tui = new TuiMainScreen(new MockTerminal(80, 40));
				// 提交列表会 `withPluginHelp`（读 keybindings.getResolvedBindings），目标列表不读，
				// 故桩必须给全——缺一个方法就会在第二个面板里抛错
				const keybindings = { matches: () => false, getResolvedBindings: () => ({}) };
				const wrapper = factory(tui, makeMockTheme(), keybindings, (value) =>
					resolve(value),
				);
				tui.addChild(wrapper);
				tui.setFocus(wrapper);
				screen = { tui, snapshot: () => renderToSnapshot(tui, 80, 40) };
			});

		const pi = {
			exec: async (_cmd: string, args: string[]) =>
				args[0] === 'log'
					? { stdout: COMMIT_LOG, stderr: '', code: 0 }
					: { stdout: ' M a.txt\n', stderr: '', code: 0 },
			appendEntry: () => {},
		} as unknown as ExtensionAPI;
		const ctx = {
			ui: {
				custom,
				notify: (message: string, level?: string) => {
					if (level === 'error') errors.push(message);
				},
				editor: async () => null,
			},
		} as unknown as ExtensionContext;

		return { pi, ctx, errors, calls: () => calls, current: () => screen! };
	}

	/** 按文案导航（不写死行号）：方向键会环绕，最多绕一圈 */
	async function selectRow(
		h: Harness,
		needle: string,
	): Promise<{ tui: TuiMainScreen; snapshot: () => string[] }> {
		const screen = h.current();
		for (let i = 0; i < 12 && !selectedLine(screen.snapshot()).includes(needle); i++) {
			dispatchInput(screen.tui, '\x1b[B');
		}
		expect(selectedLine(screen.snapshot())).toContain(needle);
		return screen;
	}

	it('默认值不拦：回车进提交列表，且不报「单条提交不能循环修复」', async () => {
		const h = makeHarness();
		const profile: ReviewProfile = { ...PROFILE, id: 'loop-default-probe', isDefault: false };

		const pending = showTargetSelector(h.pi, h.ctx, profile);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const { tui } = await selectRow(h, '某个提交');
		dispatchInput(tui, '\r');
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(h.errors.join('\n')).not.toContain('单条提交不能循环修复');
		// 第二个面板 = 提交列表（而不是只弹错误就弹回目标列表）
		expect(h.calls()).toBeGreaterThanOrEqual(2);
		expect(stripAnsi(h.current().snapshot().join('\n'))).toContain('选择提交');

		void pending; // 面板仍停在提交列表；不 await，用例只断到这一步
	});

	it('用户显式开着循环时仍然拦，并给出恢复路径', async () => {
		const h = makeHarness();
		const profile: ReviewProfile = { ...PROFILE, id: 'loop-explicit-probe', isDefault: false };

		const pending = showTargetSelector(h.pi, h.ctx, profile);
		await new Promise((resolve) => setTimeout(resolve, 0));

		// 进设置页按 Space 切一档 = 显式选择（默认 branch → main），Esc 回列表
		const listScreen = await selectRow(h, '设置 ·');
		dispatchInput(listScreen.tui, '\r');
		dispatchInput(listScreen.tui, ' ');
		dispatchInput(listScreen.tui, '\x1b');

		const again = await selectRow(h, '某个提交');
		dispatchInput(again.tui, '\r');
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(h.errors.join('\n')).toContain('单条提交不能循环修复');
		expect(h.errors.join('\n')).toContain('设置');

		void pending;
	});
});

/**
 * 设置重放：`loopFixingModeExplicit` 的落盘往返（ADR-0153 D4 修订）
 *
 * 为什么必须有这条：这个标记决定「某个提交」档是**拦**还是**降级**，而它由两处代码共同负责——
 * 写入侧 `buildSettingsPayload()`（只是默认值时写 `undefined`）与重放侧 `applyReviewSettings()`
 * （`=== true` 或旧字段存在才认）。任一处漂移都**静默**：显式选过的人重开会话后被当成默认值，
 * 拦截变成降级，没有报错也没有日志。上面两个 probe 用例只在同一进程内构造显式态，覆盖不到这一层。
 */
describe('设置重放：显式标记的落盘往返', () => {
	type SettingsPayload = {
		lastProfileId: string;
		profiles: Record<string, { loopFixingMode?: string; loopFixingModeExplicit?: boolean }>;
	};

	/** 挂起真实扩展入口，拿回它注册的 handler / 命令 / 写入的会话条目 */
	function makeExtension(): {
		handlers: Map<string, (event: unknown, ctx: ExtensionContext) => void>;
		commands: Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>;
		appended: { customType: string; data: SettingsPayload }[];
	} {
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
		const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
		const appended: { customType: string; data: SettingsPayload }[] = [];
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => {
				handlers.set(event, handler);
			},
			registerCommand: (
				name: string,
				options: { handler: (args: string, ctx: ExtensionContext) => Promise<void> },
			) => {
				commands.set(name, options.handler);
			},
			registerEntryRenderer: () => {},
			appendEntry: (customType: string, data: SettingsPayload) => {
				appended.push({ customType, data });
			},
		} as unknown as ExtensionAPI;
		reviewExtension(pi);
		return { handlers, commands, appended };
	}

	/** 假 ctx：只喂需要的两条会话查询（设置条目 + 空分支），重放不碰状态栏/widget */
	function makeCtx(entryData: unknown): ExtensionContext {
		return {
			hasUI: false,
			sessionManager: {
				getEntries: () => [
					{ type: 'custom', customType: 'review-settings', data: entryData },
				],
				getBranch: () => [],
			},
		} as unknown as ExtensionContext;
	}

	/** 跑一次真实的 `session_start`（扩展入口注册的 handler），只喂一份 review-settings 条目 */
	function replay(entryData: unknown): void {
		const { handlers } = makeExtension();
		const handler = handlers.get('session_start');
		expect(handler, '扩展入口必须注册 session_start').toBeDefined();
		handler!({}, makeCtx(entryData));
	}

	it('条目带 loopFixingModeExplicit: true → 重放后仍是「显式设置」', () => {
		replay({
			lastProfileId: PROFILE.id,
			profiles: { [PROFILE.id]: { loopFixingMode: 'branch', loopFixingModeExplicit: true } },
		});
		expect(isLoopModeExplicit(PROFILE.id)).toBe(true);
	});

	it('条目只有模式（无该标记）→ 重放后是「默认值」', () => {
		replay({
			lastProfileId: PROFILE.id,
			profiles: { [PROFILE.id]: { loopFixingMode: 'branch' } },
		});
		expect(isLoopModeExplicit(PROFILE.id)).toBe(false);
	});

	it('旧字段 loopFixingEnabled 仍按「显式」认（旧版每次都写，宁可当显式）', () => {
		replay({
			lastProfileId: PROFILE.id,
			profiles: { [PROFILE.id]: { loopFixingEnabled: true } },
		});
		expect(isLoopModeExplicit(PROFILE.id)).toBe(true);
	});

	// 非布尔的历史值 = 条目损坏：既不算用户选择（否则单条提交档被硬拦），也按 off 读（不吃默认 branch）
	it('旧字段是非布尔值 → 既不算显式，也不落到默认分支修复', () => {
		replay({
			lastProfileId: PROFILE.id,
			profiles: { [PROFILE.id]: { loopFixingEnabled: 'true' } },
		});
		expect(isLoopModeExplicit(PROFILE.id)).toBe(false);
	});

	/**
	 * 写入侧与重放侧同一条往返：`/review setting mode` 写出的条目再喂回重放。
	 *
	 * 只测重放侧抓不到「写入侧把默认值也写成 true」这类漂移（那会让所有默认值都变成显式），
	 * 所以这里取命令**实际 append 的 payload**，而不是手写一份格式正确的条目。
	 */
	it('命令写出的条目再重放：显式标记不丢（两侧同一份契约）', async () => {
		const { commands, appended } = makeExtension();
		const runReview = commands.get('review');
		expect(runReview, '扩展入口必须注册 /review').toBeDefined();
		const notes: string[] = [];

		// 起点 = 「不开且未显式」：既避开模块级去重（同值不 append），也钉住「默认值不写显式」
		replay({
			lastProfileId: PROFILE.id,
			profiles: { [PROFILE.id]: { loopFixingMode: 'off' } },
		});
		expect(isLoopModeExplicit(PROFILE.id)).toBe(false);

		await runReview!('setting mode branch', {
			...makeCtx(undefined),
			hasUI: true,
			ui: { notify: (message: string) => void notes.push(message) },
		} as unknown as ExtensionContext);

		// 命令被拒时要立刻失败（否则「没写条目」会被下一条断言读成契约漂移，掩盖真正原因）
		expect(notes.join('\n')).not.toContain('用法：');
		expect(notes.join('\n')).toContain('分支修复');

		const written = appended.at(-1);
		expect(written?.customType).toBe('review-settings');
		expect(written?.data.profiles[PROFILE.id]).toMatchObject({
			loopFixingMode: 'branch',
			loopFixingModeExplicit: true,
		});

		// 把写出的那份原样重放：显式选择必须仍是「显式」（否则「某个提交」从拦变降级）
		replay(written!.data);
		expect(isLoopModeExplicit(PROFILE.id)).toBe(true);
	});
});
