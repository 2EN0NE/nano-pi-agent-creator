/**
 * btw BtwOverlay — headless tests
 *
 * 验证（T07）：纯横线边框（无竖线、无角字符）、2+ 宽度下不超宽。
 */
import { describe, it, expect } from 'vitest';
import {
	MockTerminal,
	TuiMainScreen,
	assertWithinWidth,
	stripAnsi,
	makeMockTheme,
	renderToSnapshot,
	diffSnapshots,
} from '../../../src/tui-testing/index.js';
import { BtwOverlay, BTW_OVERLAY_OPTIONS } from '../../../extensions/tui/btw/index.js';

const mockTheme: any = makeMockTheme();

function makeOverlay(tui = new TuiMainScreen(new MockTerminal(80, 30))): BtwOverlay {
	return new BtwOverlay(
		tui as any,
		mockTheme,
		{ matches: () => false } as any,
		() => ['You: hi', '', 'assistant answer'],
		() => 'idle',
		() => {},
		() => {},
	);
}

describe('btw BtwOverlay', () => {
	it('纯横线边框：无竖线、无角字符', () => {
		const overlay = makeOverlay();
		const text = overlay.render(80).map(stripAnsi).join('\n');
		expect(text).not.toContain('│');
		expect(text).not.toContain('┌');
		expect(text).not.toContain('┐');
		expect(text).not.toContain('├');
		expect(text).not.toContain('└');
		expect(text).not.toContain('┘');
		expect(text).toContain('── btw');
	});

	it.each([
		[80, 24],
		[48, 12],
	])('%i×%i 贴底、保留主对话和输入提示', (width, height) => {
		const tui = new TuiMainScreen(new MockTerminal(width, height));
		const base = {
			render: () => Array.from({ length: height }, () => 'main transcript'),
			invalidate() {},
		};
		tui.addChild(base);
		tui.setFocus(base);
		const before = renderToSnapshot(tui);
		const overlay = makeOverlay(tui);
		overlay.setDraft('draft');
		const handle = tui.showOverlay(overlay, BTW_OVERLAY_OPTIONS);
		const snapshot = renderToSnapshot(tui);
		assertWithinWidth(snapshot, width);
		const text = snapshot.map(stripAnsi);
		expect(diffSnapshots(before, snapshot).changed).toBe(true);
		expect(text[0]).toContain('main transcript');
		// 面板按内容收缩且不挤掉主对话（ADR-0139 D2）：正常屏保底留 8 行；
		// 窄屏（12 行）装不下 8 行 + 最小面板 6 行，退到屏幕允许的最大值。
		const conversation = text.filter((line) => line.includes('main transcript')).length;
		expect(conversation).toBeGreaterThanOrEqual(Math.min(8, height - 6));
		// 短窄屏也必须至少露出一行正文：否则 btw 面板只剩边框/状态/输入，读不到任何回答
		expect(text.some((line) => line.includes('assistant answer'))).toBe(true);
		expect(text.at(-1)).toBe('─'.repeat(width));
		expect(text.at(-2)).toContain('Esc 返回 · Enter 发送');
		expect(text.at(-3)).toContain('draft');
		handle.hide();
		expect(renderToSnapshot(tui)).toEqual(before);
		expect(handle.isFocused()).toBe(false);
	});

	it('2+ 宽度下渲染不超宽', () => {
		for (const w of [60, 80, 120]) {
			const overlay = makeOverlay();
			assertWithinWidth(overlay.render(w), w);
		}
	});
});

describe('btw 面板滚动（ADR-0160）', () => {
	const ROWS = Array.from({ length: 60 }, (_, i) => `L${String(i).padStart(2, '0')}`);

	function makeScrollOverlay(getLines: () => string[]): BtwOverlay {
		const tui = new TuiMainScreen(new MockTerminal(80, 24));
		const overlay = new BtwOverlay(
			tui as any,
			mockTheme,
			{ matches: () => false } as any,
			() => getLines(),
			() => 'idle',
			() => {},
			() => {},
		);
		// 真实路径：面板先渲染一帧再收按键（滚动上界来自渲染）
		overlay.render(80);
		return overlay;
	}

	const renderText = (overlay: BtwOverlay): string =>
		overlay.render(80).map(stripAnsi).join('\n');

	const PAGE_UP = '\x1b[5~';
	const PAGE_DOWN = '\x1b[6~';
	const SHIFT_PAGE_UP = '\x1b[5;2~';

	it('未上翻时仍显示尾部（不改变默认行为）', () => {
		const overlay = makeScrollOverlay(() => ROWS);
		const text = renderText(overlay);
		expect(text).toContain('L59');
		expect(text).not.toContain('L00');
		expect(text).toContain('PgUp/PgDn 翻页');
	});

	it('PgUp 上翻一页能看到被截掉的前文', () => {
		const overlay = makeScrollOverlay(() => ROWS);
		overlay.handleInput(PAGE_UP);
		const text = renderText(overlay);
		expect(text).not.toContain('L59');
		expect(text).toContain('L47');
	});

	it('上翻到顶后夹紧，并在 footer 显示当前区段', () => {
		const overlay = makeScrollOverlay(() => ROWS);
		for (let i = 0; i < 30; i++) overlay.handleInput(PAGE_UP);
		const text = renderText(overlay);
		expect(text).toContain('L00');
		expect(text).toMatch(/1-\d+\/60/);
	});

	it('PgDn 回到底部后继续下翻不越界', () => {
		const overlay = makeScrollOverlay(() => ROWS);
		overlay.handleInput(PAGE_UP);
		overlay.handleInput(PAGE_DOWN);
		expect(renderText(overlay)).toContain('L59');
		overlay.handleInput(PAGE_DOWN);
		expect(renderText(overlay)).toContain('L59');
	});

	it('Shift+PgUp 与 Alt+↑ 等价可用', () => {
		const overlay = makeScrollOverlay(() => ROWS);
		overlay.handleInput(SHIFT_PAGE_UP);
		const afterShift = renderText(overlay);
		expect(afterShift).not.toContain('L59');

		// Alt+↑ 单行：从当前偏移再上移一行
		const beforeAlt = afterShift;
		overlay.handleInput('\x1b[1;3A');
		expect(renderText(overlay)).not.toEqual(beforeAlt);
	});

	it('内容不溢出时不吞按键', () => {
		const overlay = makeScrollOverlay(() => ['只有一行']);
		overlay.handleInput(PAGE_UP);
		overlay.handleInput('abc');
		expect(renderText(overlay)).toContain('只有一行');
		expect(overlay.getDraft()).toBe('abc');
	});

	it('上翻期间来新内容：正在看的行不跳', () => {
		let rows = [...ROWS];
		const overlay = makeScrollOverlay(() => rows);
		overlay.handleInput(PAGE_UP);
		const before = renderText(overlay);
		const firstVisible = before.split('\n').find((line) => /L\d\d/.test(line));

		rows = [...rows, 'L60', 'L61', 'L62'];
		const after = renderText(overlay);
		const firstVisibleAfter = after.split('\n').find((line) => /L\d\d/.test(line));

		expect(firstVisibleAfter).toBe(firstVisible);
	});
});
