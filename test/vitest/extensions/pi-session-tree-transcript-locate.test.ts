/**
 * pi-session-tree — `j` 定位（把全屏 transcript 滚到选中节点所属消息块）
 *
 * 两层：
 *   ① 纯逻辑：探针 / 块标记 / 序号对齐 / 正文兜底 / 滚过去的顺序
 *   ② 面板接线：成功与四种失败原因各给一行 header 提示，且**不改 context**
 *
 * 定位粒度是「消息块」（Pi 只给用户消息与无工具调用的 assistant 打 OSC 133 标记），
 * 所以断言用的是块首行号，不是节点精确行号。
 */
import { describe, it, expect, vi } from 'vitest';
import { createPanel } from '../../../extensions/meta/pi-session-tree/ui/panel.js';
import { createSessionTree } from '../../../extensions/meta/pi-session-tree/index.js';
import {
	applyLocate,
	isLandmarkEntry,
	markerRows,
	planLocate,
	probeTranscript,
	transcriptLines,
} from '../../../extensions/meta/pi-session-tree/ui/transcript-locate.js';
import { stripAnsi } from '../../../src/tui-testing/index.js';

// pi-coding-agent 的运行时导出在 headless 下不可用，只 mock 面板真正用到的两个
vi.mock('@earendil-works/pi-coding-agent', () => ({
	copyToClipboard: vi.fn(),
	rawKeyHint: (key: string, description: string) => `${key} ${description}`,
}));

const ZONE = '\x1b]133;A\x07';

// ═══ Fixtures ══════════════════════════════════════════════════════

/** 假 ScrollView：只暴露定位真正用到的那几项 */
function fakeView(lines: string[], overrides: Record<string, unknown> = {}) {
	const scrollTo = vi.fn();
	const updateLayout = vi.fn();
	const view = {
		primary: true,
		scrollTop: 0,
		viewportHeight: 20,
		render: () => lines,
		scrollTo,
		updateLayout,
		...overrides,
	};
	return { view, scrollTo, updateLayout };
}

function fakeFullscreenTui(view: unknown, columns = 100, rows = 40) {
	return {
		mode: 'fullscreen',
		terminal: { columns, rows },
		requestRender: () => {},
		getPrimaryScrollView: () => view,
	};
}

function mockTheme(): any {
	return {
		fg: (_c: string, text: string) => text,
		bg: (_c: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		inverse: (text: string) => text,
		strikethrough: (text: string) => text,
		getFgAnsi: () => '',
		getBgAnsi: () => '',
		getColorMode: () => 'truecolor' as const,
		getThinkingBorderColor: () => (s: string) => s,
		getBashModeBorderColor: () => (s: string) => s,
	};
}

const mockKeybindings = (): any => ({ matches: () => false, getDefinition: () => undefined });

/** 一条用户消息 + 带工具调用的 assistant + 工具结果 + 无工具调用的 assistant */
function fourNodeSession() {
	return [
		{
			id: 'u1',
			parentId: null,
			type: 'message',
			timestamp: 't0',
			message: { role: 'user', content: '读一下 a.ts' },
		},
		{
			id: 'a1',
			parentId: 'u1',
			type: 'message',
			timestamp: 't1',
			message: {
				role: 'assistant',
				content: [
					{ type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: 'a.ts' } },
				],
			},
		},
		{
			id: 't1',
			parentId: 'a1',
			type: 'message',
			timestamp: 't2',
			message: { role: 'toolResult', content: 'export const a = 1' },
			toolName: 'read',
			toolCallId: 'tc1',
		},
		{
			id: 'a2',
			parentId: 't1',
			type: 'message',
			timestamp: 't3',
			message: { role: 'assistant', content: 'a.ts 里只导出了一个常量' },
		},
	] as any[];
}

function toSessionEntry(e: any): any {
	return {
		id: e.id,
		parentId: e.parentId,
		type: e.type,
		timestamp: e.timestamp,
		message: e.message ? { ...e.message } : undefined,
	};
}

function buildTree(entries: any[]): any[] {
	const children = new Map<string | null, any[]>();
	for (const e of entries) {
		const key = e.parentId ?? '__root__';
		if (!children.has(key)) children.set(key, []);
		children.get(key)!.push(e);
	}
	const buildNode = (e: any): any => ({
		entry: toSessionEntry(e),
		children: (children.get(e.id) || []).map(buildNode),
		label: e.label,
	});
	return (children.get('__root__') || []).map(buildNode);
}

function mockSm(entries: any[], options: { leafId?: string; contextEntries?: any[] } = {}) {
	return {
		getTree: () => buildTree(entries),
		getLeafId: () => options.leafId ?? entries[entries.length - 1].id,
		getCwd: () => '/fake',
		getSessionId: () => 'test',
		getSessionDir: () => '/fake',
		getSessionFile: () => '/fake',
		getLabel: () => undefined,
		getBranch: () => entries.map(toSessionEntry),
		buildContextEntries: () => (options.contextEntries ?? entries).map(toSessionEntry),
		getHeader: () => null,
		getEntries: () => entries.map(toSessionEntry),
		getLeafEntry: () => toSessionEntry(entries[entries.length - 1]),
		getSessionName: () => undefined,
		getEntry: (id: string) => entries.map(toSessionEntry).find((e) => e.id === id),
	};
}

/** 面板 + 假 transcript：cursor 默认落在 leaf（a2） */
function setupPanel(opts: {
	entries?: any[];
	leafId?: string;
	contextEntries?: any[];
	lines?: string[];
	tui?: any;
	view?: any;
}) {
	const entries = opts.entries ?? fourNodeSession();
	const sm = mockSm(entries, { leafId: opts.leafId, contextEntries: opts.contextEntries });
	const tree = createSessionTree(sm);
	const lines = opts.lines ?? ['line 0', 'line 1'];
	const view = opts.view ?? fakeView(lines).view;
	const tui = opts.tui ?? fakeFullscreenTui(view);
	const ctx = { sessionManager: sm, ui: {} } as any;
	const component = createPanel(
		tui as any,
		mockTheme(),
		mockKeybindings(),
		() => {},
		tree,
		'sid',
		ctx,
	);
	return { component, tui, view };
}

function panelText(component: any): string {
	return component.render(100).map(stripAnsi).join('\n');
}

// ═══ ① 纯逻辑 ══════════════════════════════════════════════════════

describe('transcript-locate — 探针', () => {
	it('非 fullscreen → not-fullscreen（regular 模式 transcript 在终端 scrollback，无法控制）', () => {
		expect(probeTranscript({ mode: 'main', terminal: { columns: 80 } })).toBe('not-fullscreen');
		expect(probeTranscript(undefined)).toBe('not-fullscreen');
	});

	it('fullscreen 但拿不到 ScrollView → no-transcript（不抛错）', () => {
		expect(probeTranscript({ mode: 'fullscreen', terminal: { columns: 80 } })).toBe(
			'no-transcript',
		);
	});

	it('优先用 getPrimaryScrollView()', () => {
		const { view } = fakeView(['x']);
		const handle = probeTranscript(fakeFullscreenTui(view, 90));
		expect(handle).not.toBe('not-fullscreen');
		expect(handle).not.toBe('no-transcript');
		expect((handle as any).view).toBe(view);
		expect((handle as any).columns).toBe(90);
	});

	it('getPrimaryScrollView 抛错 → 退回 currentLayout.primaryScrollView', () => {
		const { view } = fakeView(['x']);
		const handle = probeTranscript({
			mode: 'fullscreen',
			terminal: { columns: 80 },
			getPrimaryScrollView: () => {
				throw new Error('版本差异');
			},
			currentLayout: { primaryScrollView: view },
		});
		expect((handle as any).view).toBe(view);
	});

	it('两个私有入口都没有 → 退回遍历 layoutRoot 找 primary=true 的 ScrollView', () => {
		const { view } = fakeView(['x']);
		const handle = probeTranscript({
			mode: 'fullscreen',
			terminal: { columns: 80 },
			layoutRoot: { children: [{ children: [] }, { children: [view] }] },
		});
		expect((handle as any).view).toBe(view);
	});
});

describe('transcript-locate — 行与块', () => {
	it('transcriptLines 用 render(width) 取全量行（不是视口那几十行）', () => {
		const lines = Array.from({ length: 500 }, (_, i) => `line ${i}`);
		const { view } = fakeView(lines);
		expect(transcriptLines({ view, columns: 80 })).toHaveLength(500);
	});

	it('render 抛错 → 空数组（调用方按「无位置」处理，不崩）', () => {
		const { view } = fakeView([], {
			render: () => {
				throw new Error('boom');
			},
		});
		expect(transcriptLines({ view: view as any, columns: 80 })).toEqual([]);
	});

	it('markerRows 只认行首 OSC 133;A', () => {
		const lines = ['plain', `${ZONE}用户消息`, '  \x1b]133;A\x07缩进后不算', `${ZONE}正文`];
		expect(markerRows(lines)).toEqual([1, 3]);
	});

	it('isLandmarkEntry：用户 / 无工具调用的 assistant 才有块，工具结果与设置类没有', () => {
		const entries = fourNodeSession();
		expect(entries.map(isLandmarkEntry)).toEqual([true, false, false, true]);
		expect(isLandmarkEntry({ type: 'compaction', summary: 'x' })).toBe(false);
		expect(isLandmarkEntry({ type: 'model_change', modelId: 'x' })).toBe(false);
		expect(
			isLandmarkEntry({ type: 'message', message: { role: 'user', content: '   ' } }),
		).toBe(false);
	});
});

describe('transcript-locate — 节点 → 块（向上取整）', () => {
	const lines = [
		`${ZONE}读一下 a.ts`,
		'',
		'export const a = 1',
		'',
		'...',
		'...',
		'...',
		'...',
		'...',
		`${ZONE}a.ts 里只导出了一个常量`,
		'',
	];
	const markers = markerRows(lines);
	const contextEntries = fourNodeSession();

	it('工具结果节点落到它所属那轮的消息块开头（不是跳到下一轮）', () => {
		const plan = planLocate({ lines, markers, contextEntries, entryIndex: 2 });
		expect(plan).toMatchObject({ row: 0, via: 'block', blockIndex: 0 });
	});

	it('用户消息落在自己的块', () => {
		expect(planLocate({ lines, markers, contextEntries, entryIndex: 0 })).toMatchObject({
			row: 0,
			blockIndex: 0,
		});
	});

	it('无工具调用的 assistant 落在自己的块', () => {
		expect(planLocate({ lines, markers, contextEntries, entryIndex: 3 })).toMatchObject({
			row: 9,
			blockIndex: 1,
		});
	});

	it('带工具调用的 assistant 也落到它前面那块（自身无标记）', () => {
		expect(planLocate({ lines, markers, contextEntries, entryIndex: 1 })).toMatchObject({
			row: 0,
			blockIndex: 0,
		});
	});

	it('块数对不上 → 按正文兜底，向上取整到最近的块', () => {
		// 会话侧有 2 个块、渲染侧只有 1 个（模拟流式中/技能块/别的扩展改了渲染）
		const plan = planLocate({
			lines,
			markers: [0],
			contextEntries,
			entryIndex: 3,
			fallbackText: 'a.ts 里只导出了一个常量',
		});
		expect(plan).toMatchObject({ row: 0, via: 'text', blockIndex: 0 });
	});

	it('正文也找不到 → undefined（面板给「该节点无视图位置」）', () => {
		expect(
			planLocate({
				lines,
				markers: [],
				contextEntries,
				entryIndex: 3,
				fallbackText: '不存在的正文',
			}),
		).toBeUndefined();
	});

	it('压缩前节点（不在上下文条目里）→ undefined', () => {
		expect(planLocate({ lines, markers, contextEntries, entryIndex: -1 })).toBeUndefined();
	});
});

describe('transcript-locate — 滚过去', () => {
	it('先补布局状态再顶对齐滚动（disableFollow 保持脱离末尾）', () => {
		const { view, scrollTo, updateLayout } = fakeView(['x']);
		const handle = { view: view as any, columns: 80 };
		applyLocate(
			handle,
			{ row: 42, via: 'block', blockIndex: 3 },
			{
				contentHeight: 120,
				requestRender: () => {},
			},
		);
		expect(updateLayout).toHaveBeenCalledWith(120, 20, expect.any(Function));
		expect(scrollTo.mock.calls[0]).toEqual([42, { disableFollow: true }]);
		expect(updateLayout.mock.invocationCallOrder[0]).toBeLessThan(
			scrollTo.mock.invocationCallOrder[0],
		);
	});

	it('viewportHeight 未知（未布局）→ 跳过 updateLayout，照常滚', () => {
		const { view, scrollTo, updateLayout } = fakeView(['x'], { viewportHeight: 0 });
		applyLocate(
			{ view: view as any, columns: 80 },
			{ row: 5, via: 'block', blockIndex: 0 },
			{
				contentHeight: 10,
				requestRender: () => {},
			},
		);
		expect(updateLayout).not.toHaveBeenCalled();
		expect(scrollTo).toHaveBeenCalledWith(5, { disableFollow: true });
	});
});

// ═══ ② 面板接线 ════════════════════════════════════════════════════

describe('panel — j 定位接线', () => {
	it('footer 提示 j 定位', () => {
		const { component } = setupPanel({});
		expect(panelText(component)).toContain('j 定位');
	});

	it('非全屏 → header 提示「仅全屏视图支持定位」，不滚动', () => {
		const { view, scrollTo } = fakeView([`${ZONE}x`]);
		const { component } = setupPanel({
			tui: { mode: 'main', terminal: { columns: 100, rows: 40 }, requestRender: () => {} },
			view,
		});
		component.handleInput('j');
		expect(panelText(component)).toContain('仅全屏视图支持定位');
		expect(scrollTo).not.toHaveBeenCalled();
	});

	it('leaf 是最后一个块 → 定位到它的块首行（不改 context：不触发任何写操作）', () => {
		const lines = [`${ZONE}读一下 a.ts`, 'x', `${ZONE}a.ts 里只导出了一个常量`, 'y'];
		const { view, scrollTo } = fakeView(lines);
		const { component } = setupPanel({ lines, view });
		component.handleInput('j');
		expect(scrollTo).toHaveBeenCalledWith(2, { disableFollow: true });
		const text = panelText(component);
		expect(text).toContain('已定位');
		expect(text).not.toContain('近似');
	});

	it('工具结果节点（↑ 移到 t1）落到所属轮次的块首行', () => {
		const lines = [`${ZONE}读一下 a.ts`, 'x', 'export const a = 1', `${ZONE}正文`];
		const { view, scrollTo } = fakeView(lines);
		const { component } = setupPanel({ lines, view });
		component.handleInput('\x1b[A'); // ↑ ← a2 到 t1
		component.handleInput('j');
		expect(scrollTo).toHaveBeenCalledWith(0, { disableFollow: true });
	});

	it('off-branch 节点（leaf 停在分叉点）→ 「该节点不在当前分支」', () => {
		const forked = [
			{
				id: 'u1',
				parentId: null,
				type: 'message',
				timestamp: 't0',
				message: { role: 'user', content: '问题' },
			},
			{
				id: 'a1',
				parentId: 'u1',
				type: 'message',
				timestamp: 't1',
				message: { role: 'assistant', content: '分支A' },
			},
			{
				id: 'a2',
				parentId: 'a1',
				type: 'message',
				timestamp: 't2',
				message: { role: 'user', content: '追问' },
			},
		];
		const { view, scrollTo } = fakeView([`${ZONE}问题`, 'x', `${ZONE}分支A`]);
		// leaf 停在 u1：两个子分支都不在活跃路径上
		const { component } = setupPanel({ entries: forked, leafId: 'u1', view });
		component.handleInput('\x1b[B'); // ↓ → a1（非活跃分支）
		component.handleInput('j');
		expect(panelText(component)).toContain('该节点不在当前分支');
		expect(scrollTo).not.toHaveBeenCalled();
	});

	it('在分支上但没进当前上下文（压缩前）→ 「该节点无视图位置」', () => {
		const { view, scrollTo } = fakeView([`${ZONE}x`]);
		const { component } = setupPanel({ contextEntries: [], view });
		component.handleInput('j');
		expect(panelText(component)).toContain('该节点无视图位置');
		expect(scrollTo).not.toHaveBeenCalled();
	});

	it('块数对不上时用正文兜底，提示「已定位（近似）」', () => {
		const lines = [`${ZONE}读一下 a.ts`, 'x', 'a.ts 里只导出了一个常量'];
		const { view, scrollTo } = fakeView(lines);
		const { component } = setupPanel({ lines, view });
		component.handleInput('j');
		expect(scrollTo).toHaveBeenCalledWith(0, { disableFollow: true });
		expect(panelText(component)).toContain('已定位（近似）');
	});
});

describe('panel — footer 宽度回归', () => {
	it('80 列下 footer 同时容纳 j 定位 与 Esc（新增键位不得挤掉退出键）', () => {
		const { component } = setupPanel({});
		const lines = component.render(80).map(stripAnsi);
		const footer = lines.find((l: string) => l.includes('ID '));
		expect(footer).toBeDefined();
		expect(footer).toContain('j 定位');
		expect(footer).toContain('Esc');
	});
});

describe('panel — 边框范式（ADR-0084 / TUI 规范 §7.1）', () => {
	it('顶框嵌名、底框纯横线、footer 在底框上一行', () => {
		const { component } = setupPanel({});
		const lines = component.render(100).map(stripAnsi);
		// 顶框：── Session Tree · 会话树 ────...（名字从第 3 格起）
		expect(lines[0]).toMatch(/^── Session Tree · 会话树 ─+$/);
		// 底框：纯横线填满
		expect(lines[lines.length - 1]).toMatch(/^─+$/);
		expect(lines[lines.length - 1].length).toBe(100);
		// footer 是底框上一行（ADR-0139 D2：有底框时提示放底框上一行）
		expect(lines[lines.length - 2]).toContain('ID ');
		expect(lines[lines.length - 2]).toContain('j 定位');
	});

	it('标签编辑态（子面板）也套同一套边框', () => {
		const { component } = setupPanel({});
		component.handleInput('L'); // shift+l → tag 面板
		const lines = component.render(100).map(stripAnsi);
		expect(lines[0]).toMatch(/^── Session Tree · 会话树 ─+$/);
		expect(lines[lines.length - 1]).toMatch(/^─+$/);
	});

	it('无方角/圆角，且内容行不带左右竖线（树形 gutter 除外）', () => {
		const { component } = setupPanel({});
		const lines = component.render(100).map(stripAnsi);
		expect(lines.join('\n')).not.toMatch(/[┌┐└┘╭╮╰╯]/);
		// 顶框/底框/信息行/jumpbar 均不得出现左右竖线
		for (const line of [lines[0], lines[1], lines[2], lines[3]]) {
			expect(line).not.toMatch(/^│|│$/);
		}
	});
});
