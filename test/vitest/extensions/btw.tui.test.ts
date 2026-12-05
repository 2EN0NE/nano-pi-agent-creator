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
		// 短窄屏也必须至少露出一行正文：否则侧聊面板只剩边框/状态/输入，读不到任何回答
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
