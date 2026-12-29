/**
 * pi-rate-limiter `/rate-limit` 面板外壳 — headless 测试（ADR-0139 D1/D2/D6，批次 1）
 *
 * 验证：
 * ① 顶框英文插件名 + footer（倒数第二行）+ 纯横线底框，80/60 列不超宽
 * ② 动作标记 `Enter/Space 编辑/切换`（SettingsList 例外）是 accent + 显式文字，排在导航键之前
 * ③ `?` 帮助列出 `/rate-limit` 与 `/rate-limit-retry`；`Enter` 只回填；`Esc` 回面板
 * ④ 取消兜底（beforeInput）消费 Esc/q 时不再传给列表
 */
import { describe, it, expect } from 'vitest';
import type { Component } from '@earendil-works/pi-tui';
import { createRateLimitPanel } from '../../../extensions/auto/pi-rate-limiter/panel.js';
import { rateLimitCommands } from '../../../extensions/auto/pi-rate-limiter/commands.js';
import { stripAnsi, assertWithinWidth } from '../../../src/tui-testing/index.js';

const ACCENT = '\x1b[35m';
const RESET = '\x1b[0m';

function theme() {
	return {
		fg: (color: string, text: string) =>
			color === 'accent' ? `${ACCENT}${text}${RESET}` : text,
		bold: (text: string) => text,
	};
}

/** 假列表：固定 3 行，记录收到的输入 */
function fakeList(): { list: Component; keys: string[] } {
	const keys: string[] = [];
	const list: Component = {
		render: () => ['  每分钟最大请求数   60', '  自适应算法   贝叶斯', '  [OK] 完成'],
		invalidate: () => {},
		handleInput: (data: string) => {
			keys.push(data);
		},
	};
	return { list, keys };
}

const press = (panel: { handleInput?: (data: string) => void }, data: string) =>
	panel.handleInput?.(data);

function mount(opts: { beforeInput?: (d: string) => boolean } = {}) {
	const { list, keys } = fakeList();
	let closed = 0;
	let editorText = '';
	const panel = createRateLimitPanel({
		tui: { requestRender: () => {}, terminal: { rows: 30 } },
		theme: theme(),
		list: () => list,
		onClose: () => {
			closed++;
		},
		ui: {
			getEditorText: () => editorText,
			setEditorText: (t: string) => {
				editorText = t;
			},
			confirm: async () => true,
		} as never,
		beforeInput: opts.beforeInput,
	});
	return { panel, keys, closed: () => closed, editorText: () => editorText };
}

describe.each([80, 60])('%i 列：外壳收口', (width) => {
	it('顶框 + footer + 底框，每行不超宽', () => {
		const { panel } = mount();
		const out = [...panel.render(width)];
		assertWithinWidth(out, width);
		const lines = out.map(stripAnsi);
		expect(lines[0]).toContain('Rate Limiter');
		expect(lines.at(-2)).toContain('Esc 关闭');
		expect(/^─+$/.test(lines.at(-1) ?? '')).toBe(true);
	});

	it('动作标记 accent + 显式文字，排在导航键之前', () => {
		const { panel } = mount();
		const footer = panel.render(width).at(-2) ?? '';
		expect(footer).toContain(`${ACCENT}Enter/Space 编辑/切换`);
		expect(footer.indexOf('Enter/Space 编辑/切换')).toBeLessThan(footer.indexOf('Esc 关闭'));
	});
});

describe('共享 SettingsList 例外', () => {
	it('Enter 与 Space 都交给列表，footer 同时标出实际键位', () => {
		const { panel, keys } = mount();
		press(panel, '\r');
		press(panel, ' ');
		expect(keys).toEqual(['\r', ' ']);
		expect(stripAnsi(panel.render(80).at(-2) ?? '')).toContain('Enter/Space 编辑/切换');
	});
});

describe('列表实例是取值器（重建后必须跟着换）', () => {
	it('重建 SettingsList 后，渲染与按键都走新实例', () => {
		const keys: string[] = [];
		const make = (label: string, tag: string): Component => ({
			render: () => [`  ${label}`],
			invalidate: () => {},
			handleInput: (data: string) => keys.push(`${tag}:${data}`),
		});
		let current = make('旧列表', 'old');
		const panel = createRateLimitPanel({
			tui: { requestRender: () => {}, terminal: { rows: 30 } },
			theme: theme(),
			// 生产接线同型：`list: () => settingsList`，onChange 里会重建 SettingsList
			list: () => current,
			onClose: () => {},
			ui: {
				getEditorText: () => '',
				setEditorText: () => {},
				confirm: async () => true,
			} as never,
		});

		expect(stripAnsi(panel.render(80).join('\n'))).toContain('旧列表');
		current = make('新列表', 'new');
		// 按值捕获时这里仍是「旧列表」——「添加模型配置」后新增项永远不出现
		expect(stripAnsi(panel.render(80).join('\n'))).toContain('新列表');
		press(panel, 'x');
		expect(keys).toEqual(['new:x']);
	});
});

describe('? 帮助（ADR-0139 D6）', () => {
	it('列出 /rate-limit 与 /rate-limit-retry；提示与 footer 同色', () => {
		const { panel } = mount();
		const footer = stripAnsi(panel.render(80).at(-2) ?? '');
		expect(footer).toContain('? 帮助');

		press(panel, '?');
		const help = stripAnsi(panel.render(80).join('\n'));
		expect(help).toContain('pi-rate-limiter · 帮助');
		expect(help).toContain('/rate-limit');
		expect(help).toContain('/rate-limit-retry <entryId>');
	});

	it('Enter 只回填命令，不触发列表', () => {
		const { panel, keys, editorText } = mount();
		press(panel, '?');
		press(panel, '\r');
		expect(editorText()).toBe('/rate-limit');
		expect(keys).toEqual([]);
	});

	it('Esc 从帮助回面板（不关闭）', () => {
		const { panel, closed } = mount();
		press(panel, '?');
		press(panel, '\x1b');
		expect(closed()).toBe(0);
		expect(stripAnsi(panel.render(80).join('\n'))).toContain('每分钟最大请求数');
	});
});

describe('取消兜底', () => {
	it('beforeInput 返回 true 时消费输入，列表收不到', () => {
		const { panel, keys, closed } = mount({
			beforeInput: (d) => {
				if (d === 'q') {
					return true;
				}
				return false;
			},
		});
		press(panel, 'q');
		expect(keys).toEqual([]);
		expect(closed()).toBe(0); // 关闭由调用方的 beforeInput 自己决定
	});

	it('beforeInput 返回 false 时列表照常收到', () => {
		const { panel, keys } = mount({ beforeInput: () => false });
		press(panel, '\x1b[B');
		expect(keys).toEqual(['\x1b[B']);
	});
});
