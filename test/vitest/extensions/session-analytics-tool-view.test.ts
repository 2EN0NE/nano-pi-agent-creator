/**
 * session-analytics — tool 视图
 *
 * 覆盖三件容易出错的事：① 失败标记能否正确 join 回对应的工具；
 * ② 次数口径跨会话累加、会话口径（presence）不重复计数；③ 渲染在窄屏不超宽。
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TuiAltScreen, visibleWidth } from '@earendil-works/pi-tui';
import {
	dispatchInput,
	renderToSnapshot,
	MockTerminal,
	stripAnsi,
} from '../../../src/tui-testing/index.js';
import { selectedLabels, tableDataRows, tableFooter } from '../helpers/session-analytics.ts';

import {
	aggregateSessions,
	BreakdownComponent,
	parseSessionFile,
} from '../../../extensions/observability/session-analytics/index.ts';

/** 本地分量构造：渲染走本地时间，UTC 字面量会让时段桶随 runner 时区漂移（见 legacy-views 注释） */
const NOW = new Date(2026, 10, 3, 12, 0, 0);

/**
 * `aggregateSessions` 要求的 `scanStats` 描述的是扫描阶段的事实。这些用例直接构造
 * `ParsedSession`、不经过文件扫描，因此如实按「输入条数 = 扫描数 = 解析数」给出，
 * 而不是伪造一个解析失败数。
 */
function scanStatsOf(sessions: readonly unknown[]) {
	return { filesScanned: sessions.length, sessionsParsed: sessions.length };
}

function daysAgo(n: number): Date {
	return new Date(2026, 10, 3 - n, 12, 0, 0);
}

/** 会话文件名必须形如 `YYYY-MM-DDTHH-mm-ss-SSSZ_...`，startedAt 由文件名决定 */
function fileNameFor(d: Date): string {
	return `${d.toISOString().replace(/[:.]/g, '-')}_tool-test.jsonl`;
}

function toolCall(id: string, name: string) {
	return { type: 'toolCall', id, name, arguments: {} };
}

function assistantWith(...parts: unknown[]) {
	return { role: 'assistant', content: parts };
}

function toolResult(id: string, isError: boolean, toolName?: string) {
	return {
		role: 'toolResult',
		toolCallId: id,
		...(toolName ? { toolName } : {}),
		content: [{ type: 'text', text: 'ok' }],
		isError,
	};
}

function writeSession(at: Date, messages: unknown[]): { dir: string; file: string } {
	const dir = mkdtempSync(join(tmpdir(), 'session-analytics-tool-'));
	const file = join(dir, fileNameFor(at));
	const lines = [
		{ type: 'session', id: 's', timestamp: at.toISOString(), cwd: '/tmp/proj' },
		...messages.map((m, i) => ({
			type: 'message',
			id: `m${i}`,
			parentId: null,
			timestamp: at.toISOString(),
			message: m,
		})),
	];
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
	return { dir, file };
}

async function withSession<T>(
	at: Date,
	messages: unknown[],
	fn: (file: string) => Promise<T>,
): Promise<T> {
	const { dir, file } = writeSession(at, messages);
	try {
		return await fn(file);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe('session-analytics — tool 视图：解析', () => {
	it('按工具名累计调用次数', async () => {
		await withSession(
			daysAgo(1),
			[assistantWith(toolCall('t1', 'bash'), toolCall('t2', 'bash'), toolCall('t3', 'read'))],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.toolCalls.get('bash')).toBe(2);
				expect(parsed!.toolCalls.get('read')).toBe(1);
			},
		);
	});

	it('失败标记按 toolName 计入', async () => {
		await withSession(
			daysAgo(1),
			[
				assistantWith(toolCall('t1', 'bash'), toolCall('t2', 'bash')),
				toolResult('t1', true, 'bash'),
				toolResult('t2', false, 'bash'),
			],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.toolCalls.get('bash')).toBe(2);
				expect(parsed!.toolErrors.get('bash')).toBe(1);
			},
		);
	});

	it('toolResult 缺 toolName 时按 toolCallId 回溯到发起它的工具', async () => {
		await withSession(
			daysAgo(1),
			[assistantWith(toolCall('t1', 'lens_diagnostics')), toolResult('t1', true)],
			async (file) => {
				const parsed = await parseSessionFile(file);
				expect(parsed!.toolErrors.get('lens_diagnostics')).toBe(1);
				expect(parsed!.toolErrors.has('')).toBe(false);
			},
		);
	});

	it('没有工具调用的会话不产生 tool 计数', async () => {
		await withSession(daysAgo(1), [assistantWith()], async (file) => {
			const parsed = await parseSessionFile(file);
			expect(parsed!.toolCalls.size).toBe(0);
			expect(parsed!.toolErrors.size).toBe(0);
		});
	});
});

describe('session-analytics — tool 视图：聚合', () => {
	it('次数跨会话累加，会话口径每个会话只计 1 次', async () => {
		const a = await withSession(
			daysAgo(1),
			[assistantWith(toolCall('t1', 'bash'), toolCall('t2', 'bash'))],
			async (file) => parseSessionFile(file),
		);
		const b = await withSession(
			daysAgo(2),
			[assistantWith(toolCall('t3', 'bash'))],
			async (file) => parseSessionFile(file),
		);

		const data = aggregateSessions([a!, b!], NOW, scanStatsOf([a!, b!]));
		const range30 = data.ranges.get(30)!;

		expect(range30.toolCalls.get('bash')).toBe(3);
		// 两个会话各用过一次 bash —— presence 不得因为会话内多次调用而膨胀
		expect(range30.toolSessions.get('bash')).toBe(2);
		expect(range30.totalCalls).toBe(3);
		// 日历 sess 亮度用的按日计数：每天 1 个用过工具的会话
		expect(range30.days.reduce((n, d) => n + d.sessionsWithToolCalls, 0)).toBe(2);
	});

	it('失败次数跨会话累加', async () => {
		const a = await withSession(
			daysAgo(1),
			[assistantWith(toolCall('t1', 'edit')), toolResult('t1', true, 'edit')],
			async (file) => parseSessionFile(file),
		);
		const b = await withSession(
			daysAgo(2),
			[assistantWith(toolCall('t2', 'edit')), toolResult('t2', true, 'edit')],
			async (file) => parseSessionFile(file),
		);

		const range30 = aggregateSessions([a!, b!], NOW, scanStatsOf([a!, b!])).ranges.get(30)!;
		expect(range30.toolErrors.get('edit')).toBe(2);
	});

	it('记录窗口内每个工具最早出现的日期', async () => {
		const old = await withSession(
			daysAgo(40),
			[assistantWith(toolCall('t1', 'git'))],
			async (f) => parseSessionFile(f),
		);
		const recent = await withSession(
			daysAgo(1),
			[assistantWith(toolCall('t2', 'git'))],
			async (f) => parseSessionFile(f),
		);

		const data = aggregateSessions([old!, recent!], NOW, scanStatsOf([old!, recent!]));
		expect(data.toolFirstDay.get('git')).toBe(
			old!.dayKeyLocal < recent!.dayKeyLocal ? old!.dayKeyLocal : recent!.dayKeyLocal,
		);
	});

	it('早于窗口的会话不进入窗口聚合', async () => {
		const ancient = await withSession(
			daysAgo(200),
			[assistantWith(toolCall('t0', 'ancient_tool'))],
			async (f) => parseSessionFile(f),
		);
		const data = aggregateSessions([ancient!], NOW, scanStatsOf([ancient!]));
		expect(data.ranges.get(90)!.toolCalls.has('ancient_tool')).toBe(false);
	});
});

function makeComponent(sessions: NonNullable<Awaited<ReturnType<typeof parseSessionFile>>>[]) {
	const data = aggregateSessions(sessions, NOW, scanStatsOf(sessions));
	// render(width) 不碰 tui，只需要一个能满足 requestRender 的桩
	const tui = { requestRender: () => {} } as never;
	return new BreakdownComponent(data, tui, () => {});
}

describe('session-analytics — tool 视图：渲染', () => {
	async function toolFixture() {
		const recent = await withSession(
			daysAgo(1),
			[
				assistantWith(
					toolCall('t1', 'bash'),
					toolCall('t2', 'bash'),
					toolCall('t3', 'read'),
				),
				toolResult('t1', true, 'bash'),
				toolResult('t2', false, 'bash'),
				toolResult('t3', false, 'read'),
			],
			async (f) => parseSessionFile(f),
		);
		const old = await withSession(
			daysAgo(20),
			[assistantWith(toolCall('t4', 'read'))],
			async (f) => parseSessionFile(f),
		);
		return [recent!, old!];
	}

	it('切到 tool 视图后表头稳定展示 calls / sess / err% / first，不会出现两个同名列', async () => {
		const component = makeComponent(await toolFixture());
		// model → cwd → dow → tod → tool
		for (let i = 0; i < 4; i++) component.handleInput('j');

		const header = component
			.render(120)
			.map((l) => l.replace(/\u001b\[[0-9;]*m/g, ''))
			.find((l) => l.startsWith('tool '));

		expect(header).toBeDefined();
		expect(header).toContain('calls');
		expect(header).toContain('sess');
		expect(header).toContain('err%');
		expect(header).toContain('first');
		// `sess` 不得因为 metric 也是 sess 就出现两次
		expect(header!.match(/sess/g)?.length).toBe(1);
	});

	it('表格列出真实工具名，并按 30d 调色板给出图例', async () => {
		const component = makeComponent(await toolFixture());
		for (let i = 0; i < 4; i++) component.handleInput('j');

		const lines = component.render(120).join('\n');
		expect(lines).toContain('bash');
		expect(lines).toContain('read');
		expect(lines).toContain('Top tools (30d palette):');
	});

	it('按 tab 在 calls / sess 之间切换口径，汇总行随之变化', async () => {
		const component = makeComponent(await toolFixture());
		for (let i = 0; i < 4; i++) component.handleInput('j');

		// 从 model 视图带过来的 `sess` 在 tool 视图合法，不会被夹走
		expect(component.render(120).join('\n')).not.toContain('tool calls');

		component.handleInput('\t');
		const calls = component.render(120).join('\n');
		expect(calls).toContain('tool calls');
		expect(calls).toMatch(/graph: calls\/day/);

		component.handleInput('\t');
		expect(component.render(120).join('\n')).not.toContain('tool calls');
	});

	it('窗口内零工具调用时 calls 口径如实报 0，不回退成会话亮度', async () => {
		const onlyChat = await withSession(daysAgo(1), [assistantWith()], async (f) =>
			parseSessionFile(f),
		);
		const component = makeComponent([onlyChat!]);
		for (let i = 0; i < 4; i++) component.handleInput('j');
		component.handleInput('\t'); // sess → calls

		const plain = component.render(120).map((l) => l.replace(/\u001b\[[0-9;]*m/g, ''));
		const summary = plain.find((l) => l.startsWith('Last 30 days:'));

		expect(summary).toBeDefined();
		expect(summary).toContain('0 tool calls');
		// 回退到 sessions 会把 descriptor 变成 `sessions/day`，亮度取自会话而色相为空
		expect(summary).toContain('graph: calls/day');
		expect(summary).not.toContain('graph: sessions/day');
	});

	it('calls / sess 两口径在 80 与 120 列下的完整渲染入 snapshot', async () => {
		const component = makeComponent(await toolFixture());
		// model → cwd → dow → tod → tool
		for (let i = 0; i < 4; i++) component.handleInput('j');

		const out: string[] = [];
		for (const metric of ['sess', 'calls'] as const) {
			for (const width of [80, 120]) {
				const raw = component.render(width);
				// 去 ANSI 会把选中态的粗体一起剥掉，先显式钉住“当前是哪个口径”
				expect(selectedLabels(raw), `${metric}/${width}`).toEqual(['30d', metric, 'tool']);
				out.push(`### tool / ${metric} / ${width}`);
				out.push(...raw.map(stripAnsi));
			}
			component.handleInput('\t');
		}

		expect(out.join('\n')).toMatchSnapshot();
	});

	it('窄屏走“图例放到图下方”分支时标题仍是 Top tools，不会错显成 Time of day', async () => {
		const component = makeComponent(await toolFixture());
		for (let i = 0; i < 4; i++) component.handleInput('j');

		// 图宽 23 + 分隔 2，40 列时 legendWidth = 15 < 22 → 走回退分支
		const plain = component.render(40).map(stripAnsi);
		expect(plain.join('\n')).toContain('Top tools (30d palette):');
		expect(plain.join('\n')).not.toContain('Time of day');
	});

	it('sess 口径下日历描述是 tool sessions/day，不是与摘要行同词的 sessions/day', async () => {
		const component = makeComponent(await toolFixture());
		for (let i = 0; i < 4; i++) component.handleInput('j');

		const summary = component
			.render(120)
			.map(stripAnsi)
			.find((l) => l.startsWith('Last 30 days:'));

		expect(summary).toBeDefined();
		expect(summary).toContain('graph: tool sessions/day');
		expect(summary).not.toContain('graph: sessions/day');
	});

	it('80 列与 120 列渲染都不超宽', async () => {
		const component = makeComponent(await toolFixture());
		for (let i = 0; i < 4; i++) component.handleInput('j');

		for (const width of [80, 120]) {
			for (const line of component.render(width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
	});

	it('窄屏下不超宽，且视图标签仍可辨识（图例被截断是已知限制）', async () => {
		const component = makeComponent(await toolFixture());
		for (let i = 0; i < 4; i++) component.handleInput('j');

		// 窄屏下 tabs 行本身会被截（与既有 model/cwd 视图共用同一段布局代码，非本视图引入），
		// 所以这里只钉住真实成立的两件事：不超宽、tabs 在能装下时仍能读出视图标签。
		// 「图例回退到图下方」分支由单独的用例锁定。
		for (let width = 30; width <= 120; width += 5) {
			for (const line of component.render(width)) {
				expect(visibleWidth(line), `width=${width}`).toBeLessThanOrEqual(width);
			}
		}

		// tabs 行的长度是固定的，≥ 72 列才装得下全部视图标签
		for (const width of [72, 80, 120]) {
			const plain = component.render(width).map((l) => l.replace(/\u001b\[[0-9;]*m/g, ''));
			const tabs = plain.find((l) => l.includes('7d') && l.includes('90d'));
			expect(tabs, `width=${width} 缺 tabs 行`).toBeDefined();
			expect(tabs, `width=${width} 缺 tool 标签`).toContain('tool');
			expect(tabs, `width=${width} 缺 skill 标签`).toContain('skill');
		}
	});

	it('比当前窗口更早出现的工具，首见列显示 ≥Nd 而不是伪造日期', async () => {
		const component = makeComponent(await toolFixture());
		for (let i = 0; i < 4; i++) component.handleInput('j');

		// 默认 30d 窗口：20 天前出现的 read 落在窗口内，显示 MM-DD
		const inWindow = component.render(120).join('\n');
		expect(inWindow).toMatch(/\d{2}-\d{2}/);

		// 切到 7d 窗口后，read 的首见（20 天前）早于窗口起点 → 「至少 7 天前」，即 ≥7d
		component.handleInput('1');
		const narrow = component.render(120).join('\n');
		expect(narrow).toContain('≥7d');
		expect(narrow).not.toContain('≤7d');
	});
});

describe('session-analytics — tool 视图：翻页与排序', () => {
	/**
	 * 13 个工具：bash 用 3 次（3 天前），tool00..tool11 各 1 次（1 天前）。
	 * 同时覆盖「按量排序」与「同量时按首见」两种差异。
	 */
	async function manyTools() {
		const recent = await withSession(
			daysAgo(1),
			[
				assistantWith(
					...Array.from({ length: 12 }, (_, i) =>
						toolCall(`a${i}`, `tool${String(i).padStart(2, '0')}`),
					),
				),
			],
			async (f) => parseSessionFile(f),
		);
		const busy = await withSession(
			daysAgo(3),
			[assistantWith(toolCall('b1', 'bash'), toolCall('b2', 'bash'), toolCall('b3', 'bash'))],
			async (f) => parseSessionFile(f),
		);
		return [recent!, busy!];
	}

	function openToolView(sessions: Parameters<typeof makeComponent>[0], metric: 'sess' | 'calls') {
		const component = makeComponent(sessions);
		for (let i = 0; i < 4; i++) component.handleInput('j'); // model → cwd → dow → tod → tool
		if (metric === 'calls') component.handleInput('\t'); // sess → calls
		return component;
	}

	const PAGE_DOWN = '\x1b[6~';
	const PAGE_UP = '\x1b[5~';

	it.each([
		[80, 24, 'rows 1-8 of 13'],
		[48, 12, 'rows 1-1 of 13'],
	] as const)('%i×%i 内嵌保留退出、口径与分页位置', async (width, height, firstPage) => {
		const sessions = await manyTools();
		const data = aggregateSessions(sessions, NOW, scanStatsOf(sessions));
		const tui = new TuiAltScreen(new MockTerminal(width, height));
		const component = new BreakdownComponent(data, tui, () => {});
		for (let i = 0; i < 4; i++) component.handleInput('j');
		tui.addChild(component);
		tui.setFocus(component);
		const lines = renderToSnapshot(tui, width, height);
		const text = lines.map(stripAnsi).join('\n');
		expect(text).toContain('Esc 返回');
		expect(text).toContain('Tab 口径');
		expect(text).toContain(firstPage);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		dispatchInput(tui, PAGE_DOWN);
		expect(renderToSnapshot(tui, width, height).map(stripAnsi).join('\n')).not.toContain(
			firstPage,
		);
	});

	it('默认多到少：用得最多的排在最前', async () => {
		const component = openToolView(await manyTools(), 'calls');
		expect(tableDataRows(component.render(120), 'tool')[0]).toBe('bash');
		expect(tableFooter(component.render(120))).toContain('sort: calls desc');
	});

	it('s 键倒过来：用得最少的排在最前', async () => {
		const component = openToolView(await manyTools(), 'calls');
		component.handleInput('s');

		const rows = tableDataRows(component.render(120), 'tool');
		// bash（3 次）属于头部；最前面的全是 1 次的小工具
		expect(rows[0]).not.toBe('bash');
		expect(tableFooter(component.render(120))).toContain('sort: calls asc');
	});

	it('升序时同量级按首见更晚优先，新东西自己浮上来', async () => {
		const component = openToolView(await manyTools(), 'calls');
		component.handleInput('s');

		const rows = tableDataRows(component.render(120), 'tool');
		// 12 个工具都是 1 次：1 天前出现的 tool00.. 必须排在建见更早的 bash（3 次）之外的前部
		expect(rows.indexOf('tool00')).toBeLessThan(8);
	});

	it('PgDn 翻到下一页，表尾如实报窗口；再翻夹取到末尾', async () => {
		const component = openToolView(await manyTools(), 'calls');
		expect(tableFooter(component.render(120))).toContain('rows 1-8 of 13');

		// 13 条时 maxOffset = 13 - 8 = 5，下一页直接夹到末页（与上一页重叠 3 行）
		component.handleInput(PAGE_DOWN);
		expect(tableFooter(component.render(120))).toContain('rows 6-13 of 13');

		// 再翻：已到底，不得继续偏移
		component.handleInput(PAGE_DOWN);
		expect(tableFooter(component.render(120))).toContain('rows 6-13 of 13');

		component.handleInput(PAGE_UP);
		expect(tableFooter(component.render(120))).toContain('rows 1-8 of 13');
	});

	it('首次按键就能翻页（不依赖「先渲染过一次」）', async () => {
		const component = openToolView(await manyTools(), 'calls');
		component.handleInput(PAGE_DOWN);
		expect(tableFooter(component.render(120))).toContain('rows 6-13 of 13');
	});

	it('翻页后切窗口/切口径会回到首页，不残留无效偏移', async () => {
		const component = openToolView(await manyTools(), 'calls');
		component.handleInput(PAGE_DOWN);
		expect(tableFooter(component.render(120))).toContain('rows 6-13 of 13');

		component.handleInput('1'); // 7d
		expect(tableFooter(component.render(120))).toContain('rows 1-');

		component.handleInput('3'); // 90d
		component.handleInput(PAGE_DOWN);
		component.handleInput('\t'); // 切口径
		expect(tableFooter(component.render(120))).toContain('rows 1-');
	});

	it('底部的翻页提示只有存在后续行时才出现', async () => {
		const component = openToolView(await manyTools(), 'calls');
		expect(tableFooter(component.render(120))).toContain('PgUp/PgDn scroll');

		// 切到只有 2 个工具的 7d 窗口（daysAgo(1) 与 daysAgo(3) 都在 7d 内，但只 13 个→ 仍在）
		// 改用零工具窗口验证提示消失
		const onlyChat = await withSession(daysAgo(1), [assistantWith()], async (f) =>
			parseSessionFile(f),
		);
		const empty = openToolView([onlyChat!], 'calls');
		expect(tableFooter(empty.render(120))).toBeUndefined();
	});

	/**
	 * 全屏是默认 `tuiMode`。`TuiAltScreen` 的 input listener 抢在焦点组件之前处理视口键：
	 * 焦点组件未声明 `capturesViewportInput` 时，PgUp/PgDn 会被吞掉去滚 transcript，
	 * 能力表就永远停在第一页。上面那些用例直调 `component.handleInput`，绕过了这条路由，
	 * 因此发现不了这个回归——本组必须走真实 `handleTerminalInput`。
	 */
	describe('全屏视口下的真实键路由', () => {
		function mountFullscreen(component: BreakdownComponent) {
			const tui = new TuiAltScreen(new MockTerminal(120, 40));
			tui.addChild(component);
			tui.setFocus(component);
			return tui;
		}

		it('fullscreen：PgDn 到达能力表并翻页，而不是滚 transcript', async () => {
			const component = openToolView(await manyTools(), 'calls');
			const tui = mountFullscreen(component);
			expect(tableFooter(renderToSnapshot(tui, 120, 40))).toContain('rows 1-8 of 13');

			dispatchInput(tui, PAGE_DOWN);
			expect(tableFooter(renderToSnapshot(tui, 120, 40))).toContain('rows 6-13 of 13');

			dispatchInput(tui, PAGE_UP);
			expect(tableFooter(renderToSnapshot(tui, 120, 40))).toContain('rows 1-8 of 13');
		});

		/**
		 * `capturesViewportInput` 必须**按视图生效**。
		 *
		 * 本组件挂在 editor slot 并持有焦点，声明后 `TuiAltScreen.shouldDeferViewportInput()`
		 * 会把 PgUp/PgDn 等视口键全部转进来；model/cwd/dow/tod 没有翻页需求、收到后什么也不做，
		 * 于是「面板打开期间 transcript 还能翻页」这件事被静默拿走了。
		 * 无条件 `capturesViewportInput = true` 会退回成死键，故这里用真实滚动位置锁住归属。
		 */
		describe('视口键归属：只有能力视图才捕获', () => {
			/** 100 行假 transcript：用来观测视口键到底滚了它，还是被面板收下 */
			function tallTranscript() {
				return {
					children: [],
					render: () => Array.from({ length: 100 }, (_, i) => `line ${i}`),
					invalidate: () => {},
				};
			}

			/**
			 * 挂「transcript + 面板」，并手动喂一次 `updateLayout`。
			 *
			 * headless 下布局引擎不会跑 `updateLayout`，`viewportHeight` 停在 0 会让
			 * `scrollBy` 永远夹回 0——断言会绿得没有意义。
			 */
			function mountWithTranscript(component: BreakdownComponent) {
				const tui = new TuiAltScreen(new MockTerminal(120, 40));
				tui.addChild(tallTranscript() as never);
				tui.addChild(component);
				tui.setFocus(component);
				tui.render(120);
				const scrollView = (
					tui as unknown as {
						getPrimaryScrollView(): {
							scrollTop: number;
							updateLayout(content: number, viewport: number, cb: () => void): void;
						};
					}
				).getPrimaryScrollView();
				scrollView.updateLayout(100, 20, () => {});
				return { tui, scrollView };
			}

			const LEGACY_JUMPS = [
				[0, 'model'],
				[1, 'cwd'],
				[2, 'dow'],
				[3, 'tod'],
			] as const;

			for (const [jumps, view] of LEGACY_JUMPS) {
				it(`fullscreen：${view} 视图不捕获视口键，PgUp 仍然滚 transcript`, async () => {
					const component = makeComponent(await manyTools());
					for (let i = 0; i < jumps; i++) component.handleInput('j');

					const { tui, scrollView } = mountWithTranscript(component);
					const before = scrollView.scrollTop;
					dispatchInput(tui, PAGE_UP);
					expect(scrollView.scrollTop).toBeLessThan(before);
				});
			}

			it.each([false, true])(
				'fullscreen：无需翻页的 tool 表交还 PgUp（空表=%s）',
				async (empty) => {
					const session = await withSession(
						daysAgo(1),
						[assistantWith(...(empty ? [] : [toolCall('one', 'read')]))],
						async (file) => parseSessionFile(file),
					);
					for (const metric of ['calls', 'sess'] as const) {
						const component = openToolView([session!], metric);
						const { tui, scrollView } = mountWithTranscript(component);
						const before = scrollView.scrollTop;
						dispatchInput(tui, PAGE_UP);
						expect(scrollView.scrollTop).toBeLessThan(before);
					}
				},
			);

			it('fullscreen：tool 视图捕获视口键，transcript 保持不动', async () => {
				const component = openToolView(await manyTools(), 'calls');
				const { tui, scrollView } = mountWithTranscript(component);
				const before = scrollView.scrollTop;

				dispatchInput(tui, PAGE_DOWN);

				expect(scrollView.scrollTop).toBe(before);
				expect(tableFooter(renderToSnapshot(tui, 120, 40))).toContain('rows 6-13 of 13');
			});
		});
	});
});
