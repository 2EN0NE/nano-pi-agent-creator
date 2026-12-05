/**
 * selector 页脚呈现层（ADR-0145 D2）：主动作 accent、导航键 dim 且排在其后。
 * 只断言呈现，不触碰任何按键语义。
 */
import { describe, it, expect } from 'vitest';
import { showSelect } from '../../../extensions/meta/selector/index.js';
import { stripAnsi, assertWithinWidth } from '../../../src/tui-testing/index.js';

const ACCENT = '\x1b[35m';

const theme: any = {
	fg: (color: string, text: string) => (color === 'accent' ? `${ACCENT}${text}\x1b[0m` : text),
	bold: (text: string) => text,
};

function mount(options: any[], opts?: any, width = 80) {
	let component: any = null;
	const ctx: any = {
		hasUI: true,
		mode: 'tui',
		ui: {
			custom: (cb: any) => {
				component = cb(
					{ requestRender: () => {}, terminal: { rows: 30, columns: 80 } },
					theme,
					{},
					() => {},
				);
				return Promise.resolve(null);
			},
		},
	};
	void showSelect(ctx, 'selector · 选择', options, opts);
	const lines: string[] = component.render(width);
	return { component, lines };
}

describe('selector 页脚（ADR-0145 D2）', () => {
	it('Enter 确认 为 accent，且排在导航键之前', () => {
		const { lines } = mount([
			{ value: 'a', label: '甲' },
			{ value: 'b', label: '乙' },
		]);
		const footerLine = lines.find((l) => stripAnsi(l).includes('Enter 确认'))!;
		expect(footerLine).toContain(`${ACCENT} Enter 确认`);
		expect(stripAnsi(footerLine).indexOf('Enter 确认')).toBeLessThan(
			stripAnsi(footerLine).indexOf('↑↓ 选择'),
		);
		assertWithinWidth(lines, 80);
	});

	it('换行态与普通态的提示都保留，且不超宽', () => {
		const { lines } = mount([
			{ value: 'a', label: '甲' },
			{ value: 'b', label: '乙' },
		]);
		const footer = stripAnsi(lines.find((l) => stripAnsi(l).includes('Enter 确认'))!);
		expect(footer).toContain('Ctrl+Shift+O 换行展开');
		expect(footer).toContain('Tab 补充');
		for (const width of [40, 60, 80])
			assertWithinWidth(mount([{ value: 'a', label: '甲' }], undefined, width).lines, width);
	});

	it('补充输入态同样是 accent 主动作', async () => {
		const { component } = mount([{ value: 'a', label: '甲' }], { allowOther: true });
		component.handleInput('\t'); // Tab 进入补充输入
		const lines: string[] = component.render(80);
		const footerLine = lines.find((l) => stripAnsi(l).includes('Enter 确认'))!;
		expect(stripAnsi(footerLine)).toContain('Esc 取消补充');
		expect(footerLine).toContain(`${ACCENT} Enter 确认`);
	});
});
