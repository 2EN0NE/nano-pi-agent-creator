/**
 * 共享 `selectPanel` 的顶边框（ADR-0084「── 标题 ── 嵌名」/ ADR-0139 顶框规范）。
 *
 * 回归背景：commit b1b3cbe2（「统一页脚」那次重构）把 `TitleBar` 一并删掉了，
 * `title` 参数从此成为死参数——所有走 selectPanel 的面板（review / doc-review /
 * custom-compaction / btw / plannotator-tui / cloud-sessions …）一律缺上横线。
 * cloud-sessions 的内联副本 `src/select-panel.ts` 一直保留 titleBar，是唯一没变的对照物。
 *
 * 断言：首行是 `── <title> ──…` 且填满宽度、行数在窄终端不增（截断不折行）。
 */
import { describe, it, expect } from 'vitest';
import { initTheme } from '@earendil-works/pi-coding-agent';
import { selectPanel } from '../../../extensions/meta/pi-tui-helpers/select-panel.js';
import { visibleWidth } from '@earendil-works/pi-tui';
import { stripAnsi } from '../../../src/tui-testing/index.js';

const theme: any = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

function mount(title: string, options: string[]) {
	let component: any = null;
	const ctx: any = {
		ui: {
			custom: (cb: any) => {
				component = cb({ requestRender: () => {} }, theme, {}, () => {});
				return Promise.resolve(undefined);
			},
		},
	};
	void selectPanel(ctx, title, options);
	return component;
}

describe('selectPanel 顶边框', () => {
	it('首行是嵌名顶边框，横线填满整宽', () => {
		initTheme('dark');
		const lines: string[] = mount('review · 结束审查', ['甲', '乙']).render(60);
		const first = stripAnsi(lines[0]!);
		expect(first.startsWith('── review · 结束审查 ─')).toBe(true);
		expect(visibleWidth(first)).toBe(60);
	});

	it('窄宽度下截断而不是撑破（首行仍不超宽）', () => {
		initTheme('dark');
		const lines: string[] = mount('review · 结束审查', ['甲', '乙']).render(16);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(16);
		expect(stripAnsi(lines[0]!).startsWith('── ')).toBe(true);
	});
});
