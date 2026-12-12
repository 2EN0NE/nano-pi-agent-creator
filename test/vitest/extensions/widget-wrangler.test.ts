/**
 * widget-wrangler — status「|」前缀规范化的中间人补全测试
 *
 * 覆盖：
 *   - ensureStatusPrefix 纯函数：带色 / 纯文本 / 空串 / OSC 序列等输入的补 | 决策
 *   - factory 级：setStatus 被劫持后，originalSetStatus 收到补 | 的文本，且缺 | 时 log.warn 触发
 *
 * mock 边界：仅 mock 渲染组件（Container/SettingsList/Text，openPanel 才用到）与
 * pi-logger / pi-config / pi-coding-agent 外围；stripTerminalSequences 走真实 pi-tui 实现。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const logger = vi.hoisted(() => ({
	info: vi.fn(),
	debug: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
}));

vi.mock('@earendil-works/pi-coding-agent', () => ({
	getSettingsListTheme: () => ({}),
}));

vi.mock('@earendil-works/pi-tui', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@earendil-works/pi-tui')>();
	return {
		...actual,
		// 渲染组件仅 openPanel 触发，本测试不覆盖，mock 掉以隔离渲染逻辑
		Container: class {},
		SettingsList: class {},
		Text: class {},
	};
});

vi.mock('@zenone/pi-logger', () => ({ createLogger: () => logger }));

vi.mock('@zenone/pi-config', () => ({
	resolveConfigPaths: () => ({ userFile: '/tmp/widget-wrangler-test/config.json' }),
	readJsonFile: () => null,
	writeJsonAtomic: () => {},
}));

import widgetWranglerExtension, {
	ensureStatusPrefix,
	rowStatus,
} from '../../../extensions/meta/_widget-wrangler/src/index.js';

// ──────────────────────────────────────────────────────────────────────────────
// 纯函数测试
// ──────────────────────────────────────────────────────────────────────────────

describe('rowStatus（/wrangle 行内状态词）', () => {
	it('有内容：按显示/隐藏给「已启用 / 已停用」', () => {
		expect(rowStatus(true, true)).toBe('已启用');
		expect(rowStatus(false, true)).toBe('已停用');
	});

	it('无内容（idle）：仍要暴露 Space 切换的当前状态', () => {
		// 只写「不可用」会让用户按空格后看不出改没改到（Space 对 idle 行同样生效）
		expect(rowStatus(true, false)).toBe('不可用（已显示）');
		expect(rowStatus(false, false)).toBe('不可用（已隐藏）');
	});
});

describe('ensureStatusPrefix', () => {
	it('带 ANSI 颜色码且已带 | 时原样返回', () => {
		const colored = '\x1b[36m|gate:off\x1b[39m';
		expect(ensureStatusPrefix(colored)).toBe('\x1b[36m|gate:off\x1b[39m');
	});

	it('空串（清除/隐藏信号）原样返回', () => {
		expect(ensureStatusPrefix('')).toBe('');
	});

	it('仅竖线本身不重复补', () => {
		expect(ensureStatusPrefix('|')).toBe('|');
	});

	it('OSC 超链接序列开头且缺 | 时，| 补在最前', () => {
		const withLink = '\x1b]8;;http://example.com\x07foo';
		expect(ensureStatusPrefix(withLink)).toBe('|\x1b]8;;http://example.com\x07foo');
	});
});

// ──────────────────────────────────────────────────────────────────────────────
// factory 级：setStatus 劫持补 |
// ──────────────────────────────────────────────────────────────────────────────

type StatusCall = [key: string, text: string | undefined];

function makeFakePi() {
	const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
	const pi = {
		on: (event: string, handler: (e: unknown, ctx: unknown) => unknown) => {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event)!.push(handler);
		},
		registerCommand: vi.fn(),
		registerFlag: vi.fn(),
		registerShortcut: vi.fn(),
		getFlag: () => '',
	};
	return { pi, handlers };
}

function makeCtx(statusCalls: StatusCall[]) {
	const ui = {
		setWidget: vi.fn(),
		setStatus: (key: string, text: string | undefined) => {
			statusCalls.push([key, text]);
		},
		notify: vi.fn(),
	};
	return {
		hasUI: true,
		ui,
		sessionManager: { getBranch: () => [] },
		mode: 'tui',
	};
}

function runEvent(
	handlers: Map<string, Array<(e: unknown, ctx: unknown) => unknown>>,
	name: string,
	ctx: unknown,
) {
	for (const handler of handlers.get(name) ?? []) {
		(handler as (e: unknown, ctx: unknown) => unknown)({}, ctx);
	}
}

function bootAndPatch(statusCalls: StatusCall[]) {
	const { pi, handlers } = makeFakePi();
	widgetWranglerExtension(pi as never);
	const ctx = makeCtx(statusCalls);
	runEvent(handlers, 'session_start', ctx);
	return { ctx, handlers, statusCalls };
}

describe('widget-wrangler setStatus 劫持', () => {
	beforeEach(() => {
		logger.warn.mockClear();
	});

	it('缺 | 前缀的 status 被自动补齐，且触发 warn', () => {
		const { ctx, statusCalls } = bootAndPatch([]);
		ctx.ui.setStatus('foo', 'bar');
		expect(statusCalls).toEqual([['foo', '|bar']]);
		expect(logger.warn).toHaveBeenCalledWith('status 缺少 "|" 前缀，已自动补齐', {
			key: 'foo',
		});
	});

	it('带 ANSI 颜色码且缺 | 的 status，| 补在颜色码之前', () => {
		const { ctx, statusCalls } = bootAndPatch([]);
		ctx.ui.setStatus('foo', '\x1b[36mbar\x1b[39m');
		expect(statusCalls).toEqual([['foo', '|\x1b[36mbar\x1b[39m']]);
		expect(logger.warn).toHaveBeenCalledTimes(1);
	});

	it('已带 | 前缀的 status 原样转发，不触发 warn', () => {
		const { ctx, statusCalls } = bootAndPatch([]);
		ctx.ui.setStatus('foo', '|bar');
		expect(statusCalls).toEqual([['foo', '|bar']]);
		expect(logger.warn).not.toHaveBeenCalled();
	});

	it('undefined 是清除信号，原样转发且不补 |', () => {
		const { ctx, statusCalls } = bootAndPatch([]);
		ctx.ui.setStatus('foo', undefined);
		expect(statusCalls).toEqual([['foo', undefined]]);
		expect(logger.warn).not.toHaveBeenCalled();
	});

	it('空串是隐藏信号，原样转发且不补 |', () => {
		const { ctx, statusCalls } = bootAndPatch([]);
		ctx.ui.setStatus('foo', '');
		expect(statusCalls).toEqual([['foo', '']]);
		expect(logger.warn).not.toHaveBeenCalled();
	});
});

// ──────────────────────────────────────────────────────────────────────────────
// 同名 widget 与 status：状态栏回滚（2026-12-12 实测 bug）
// ──────────────────────────────────────────────────────────────────────────────
//
// 现象：/review 的分支修复循环跑到第 5 轮，状态栏却显示 `review:1/10`。
// 成因链（两层叠加，缺一不可）：
//   ① 扩展先用同一个 key 写 status（此刻还没有同名 widget）→ 进 statusRegistry，值 = 1/10；
//   ② 随后注册同名 widget → 之后每次 setStatus 都命中 `registry.has(key)` 的旁路，
//      **只转发不登记** → statusRegistry 永久停在 1/10；
//   ③ 分支模式每轮 `navigateTree` 触发 `session_tree` → 按 statusRegistry 重放 → 打回 1/10。
//
// 断言的是「用户看到的最后一项」：重放之后状态栏必须是当前值，不是历史值。

describe('同名 widget 与 status（review 循环状态栏）', () => {
	it('session_tree 重放不会把状态栏打回旧值', () => {
		const { ctx, handlers, statusCalls } = bootAndPatch([]);

		// ① 循环开始时写第一轮进度（此时扩展还没挂同名 widget）
		ctx.ui.setStatus('review', '| review:1/10 · 审查');
		// ② 挂上同名 widget（review 的「会话进行中」提示）
		ctx.ui.setWidget('review', () => ({ render: () => [], invalidate: () => {} }));
		// ③ 后续轮次更新到 5/10
		ctx.ui.setStatus('review', '| review:5/10 · 审查');
		expect(statusCalls.at(-1)).toEqual(['review', '| review:5/10 · 审查']);

		// ④ 分支导航后 wrangler 重放（branch 模式每轮都会导航）
		runEvent(handlers, 'session_tree', ctx);

		expect(statusCalls.at(-1)).toEqual(['review', '| review:5/10 · 审查']);
	});

	it('同名 widget 存在时清除 status 也要一并清掉登记，重放不得复活', () => {
		const { ctx, handlers, statusCalls } = bootAndPatch([]);
		ctx.ui.setStatus('review', '| review:1/10 · 审查');
		ctx.ui.setWidget('review', () => ({ render: () => [], invalidate: () => {} }));
		ctx.ui.setStatus('review', undefined);

		runEvent(handlers, 'session_tree', ctx);

		expect(statusCalls.at(-1)).toEqual(['review', undefined]);
	});
});
