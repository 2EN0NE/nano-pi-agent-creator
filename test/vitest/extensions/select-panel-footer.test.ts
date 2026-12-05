/**
 * 共享 `selectPanel` 的页脚（ADR-0139 D2 / ADR-0145 D3）。
 *
 * 断言：主动作 `Enter 选择` 走 accent 且排在导航键之前；键位行是中文、只有一行、
 * 窄宽度下被截断而不是折行（行数恒定）。
 */
import { describe, it, expect } from 'vitest';
import { initTheme } from '@earendil-works/pi-coding-agent';
import { selectPanel } from '../../../extensions/meta/pi-tui-helpers/select-panel.js';
import { visibleWidth } from '@earendil-works/pi-tui';
import { stripAnsi } from '../../../src/tui-testing/index.js';

const ACCENT = '\x1b[35m';

const theme: any = {
	fg: (color: string, text: string) => (color === 'accent' ? `${ACCENT}${text}\x1b[0m` : text),
	bold: (text: string) => text,
};

function mount(options: string[]) {
	let component: any = null;
	const ctx: any = {
		ui: {
			custom: (cb: any) => {
				component = cb({ requestRender: () => {} }, theme, {}, () => {});
				return Promise.resolve(undefined);
			},
		},
	};
	void selectPanel(ctx, 'demo', options);
	return component;
}

describe('selectPanel 页脚', () => {
	it('主动作 accent、中文键位、排在导航键之前', () => {
		initTheme('dark');
		const lines: string[] = mount(['甲', '乙', '丙']).render(60);
		const footer = lines.find((l) => stripAnsi(l).includes('Enter 选择'))!;
		expect(footer).toContain(`${ACCENT}Enter 选择`);
		const plain = stripAnsi(footer);
		expect(plain.indexOf('Enter 选择')).toBeLessThan(plain.indexOf('↑↓ 导航'));
		expect(plain).toContain('Esc 取消');
		// 不出英文遗留
		expect(plain).not.toMatch(/navigate|enter select|esc cancel/);
	});

	it('窄宽度下截断而不折行：行数恒定', () => {
		initTheme('dark');
		const wide: string[] = mount(['甲', '乙', '丙']).render(80);
		const narrow: string[] = mount(['甲', '乙', '丙']).render(24);
		expect(narrow.length).toBe(wide.length);
		for (const line of narrow) expect(visibleWidth(line)).toBeLessThanOrEqual(24);
		// 只有一行承载键位提示
		expect(narrow.filter((l) => stripAnsi(l).includes('Enter 选择')).length).toBe(1);
	});
});
