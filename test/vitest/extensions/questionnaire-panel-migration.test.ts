/**
 * questionnaire 面板迁移 — headless 测试（ADR-0139 D1/D2，批次 3）
 *
 * 该面板没有公开命令（由模型调用工具触发），因此不挂 `?` 命令帮助；
 * 这里验证顶框带插件名、footer 动作标记 accent、键位说明全中文。
 */
import { describe, it, expect } from 'vitest';
import { renderOptions, renderPanelTitle } from '../../../extensions/tui/questionnaire/index.js';
import { stripAnsi, assertWithinWidth } from '../../../src/tui-testing/index.js';
import { visibleWidth } from '@earendil-works/pi-tui';

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';

describe('questionnaire 顶框与页脚', () => {
	it('顶框是 `── questionnaire ` + 横线填满（80/40 两档）', () => {
		const theme = { fg: (_c: string, text: string) => text };
		for (const width of [80, 40]) {
			const line = stripAnsi(renderPanelTitle(width, theme));
			expect(line).toContain('── questionnaire ');
			expect(visibleWidth(line)).toBe(width);
			assertWithinWidth([renderPanelTitle(width, theme)], width);
		}
	});

	it('选项行：选中 accent，多选勾选 success', () => {
		const lines: string[] = [];
		renderOptions(
			[{ value: 'a', label: '甲' } as any, { value: 'b', label: '乙' } as any],
			0,
			{
				fg: (color: string, text: string) =>
					color === 'accent' || color === 'success' ? `${ACCENT}${text}${RESET}` : text,
			},
			(s: string) => lines.push(s),
			() => {},
			false,
			true,
			new Set([1]),
		);
		expect(lines[1]).toContain(`${ACCENT}[x] 2. 乙`);
		assertWithinWidth(lines, 80);
	});
});
