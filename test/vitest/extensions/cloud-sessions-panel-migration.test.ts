/**
 * cloud-sessions 面板迁移 — headless 测试（ADR-0139 D1/D2/D6，批次 3）
 *
 * 验证：
 * ① 配置面板顶框是纯横线 `── cloud-sessions · 配置 `，footer 的 `Enter 开关/编辑` 是 accent
 * ② 共享 select-panel 的 footer 是中文 + accent 动作标记
 * ③ 命令表与文本帮助同源
 */
import { describe, it, expect } from 'vitest';
import { selectPanel } from '../../../extensions/auto/cloud-sessions/src/select-panel.js';
import {
	cloudSessionsCommands,
	renderCloudSessionsHelpText,
} from '../../../extensions/auto/cloud-sessions/src/commands.js';
import {
	configFooter,
	configHeader,
} from '../../../extensions/auto/cloud-sessions/src/panel-chrome.js';
import { stripAnsi, assertWithinWidth } from '../../../src/tui-testing/index.js';
import { visibleWidth } from '@earendil-works/pi-tui';

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';

const theme: any = {
	fg: (color: string, text: string) => (color === 'accent' ? `${ACCENT}${text}${RESET}` : text),
	bold: (text: string) => text,
};

describe('配置面板 chrome', () => {
	it('顶框：插件名 + 纯横线填满，80/40 都不超宽', () => {
		for (const width of [80, 40]) {
			const line = stripAnsi(configHeader(width, theme));
			expect(line).toContain('── cloud-sessions · 配置 ');
			expect(visibleWidth(line)).toBe(width);
			assertWithinWidth([configHeader(width, theme)], width);
		}
	});

	it('footer 的 `Enter 开关/编辑` 是 accent + 显式文字，排在导航键之前', () => {
		const footer = configFooter(theme);
		expect(footer).toContain(`${ACCENT}Enter 开关/编辑`);
		expect(footer.indexOf('Enter 开关/编辑')).toBeLessThan(footer.indexOf('Esc 关闭'));
	});
});

describe('共享 select-panel', () => {
	it('footer 是中文 + accent 动作标记', () => {
		let component: any = null;
		const ctx: any = {
			ui: {
				custom: (cb: any) => {
					component = cb(
						{ requestRender: () => {}, terminal: { rows: 30, columns: 80 } },
						theme,
						{},
						() => {},
					);
				},
			},
		};
		void selectPanel(ctx, '云会话后端', ['git', 'icloud']);
		const lines = component.render(80);
		const footer = lines.find((l: string) => stripAnsi(l).includes('Esc 取消'));
		expect(footer).toContain(`${ACCENT}Enter 选择`);
		expect(stripAnsi(lines.join('\n'))).not.toContain('navigate');
	});
});

describe('命令声明表同源', () => {
	it('文本帮助覆盖全部命令', () => {
		const text = renderCloudSessionsHelpText();
		for (const command of cloudSessionsCommands) expect(text).toContain(command.usage);
	});
});
