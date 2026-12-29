/**
 * permission-gate 提升列表 / 撤销确认底部主视图 — headless 测试（SPEC-0008）。
 */
import { describe, expect, it } from 'vitest';
import { makeThemeColors } from '@zenone/pi-tui-helpers';
import { assertWithinWidth, makeMockTheme, stripAnsi } from '../../../src/tui-testing/index.js';
import {
	PromotionConfirmPanel,
	PromotionListPanel,
	type PromotionListData,
	type PromotionListResult,
	type PromotionListItem,
} from '../../../extensions/security/permission-gate/promotion-panel.js';

const DOWN = '\x1b[B';
const ENTER = '\r';
const ESC = '\x1b';
const TAB = '\t';

const pendingItems: PromotionListItem[] = [
	{
		id: 'adopt:tool:echo',
		label: 'echo · /tmp/pi-uat',
		detail: ['本会话人工 2 / 自动 0', '历史 3 目录 / 4 会话'],
		hint: 'Enter 查看证据、范围与预览后确认',
	},
	{
		id: 'adopt:tool:git',
		label: 'git · /tmp/pi-uat',
		detail: ['本会话人工 3 / 自动 0'],
		hint: 'Enter 查看证据、范围与预览后确认',
	},
];

const promotedItems: PromotionListItem[] = [
	{
		id: 'revoke:tool:git',
		label: 'tool:git → /tmp',
		detail: ['历史 3 目录 / 4 会话'],
		hint: 'Enter 查看撤销预览并确认',
	},
];

const data: PromotionListData = { pending: pendingItems, promoted: promotedItems };
const colors = () => makeThemeColors(makeMockTheme());
const plain = (panel: { render(width: number): string[] }, width = 80): string[] =>
	panel.render(width).map(stripAnsi);

describe('PromotionListPanel', () => {
	it('横排页签「待看 / 已采纳」，多宽度不超宽、纯横线、无方角/emoji', () => {
		const panel = new PromotionListPanel(
			data,
			colors(),
			() => {},
			() => 24,
		);
		for (const width of [48, 80, 120]) assertWithinWidth(panel.render(width), width);
		const out = plain(panel).join('\n');
		for (const bad of ['│', '┌', '┐', '└', '┘', '✓', '✗', '📋', '✅']) {
			expect(out).not.toContain(bad);
		}
		expect(out).toContain('── permission-gate');
		expect(out).toContain('提升建议  [待看(2)]  已采纳(1)');
		expect(out).toContain('> echo · /tmp/pi-uat');
		expect(out).toContain('本会话人工 2 / 自动 0');
		expect(out).toContain('↑↓ 选择');
		expect(out).toContain('Esc 返回设置');
	});

	it('Tab 切页签并按页签保留选中项；Enter 返回选中值与视图；Esc 关闭', () => {
		const results: PromotionListResult[] = [];
		const panel = new PromotionListPanel(
			data,
			colors(),
			(r) => results.push(r),
			() => 24,
		);
		expect(plain(panel).join('\n')).toContain('（1/2）');
		panel.handleInput(DOWN);
		expect(plain(panel).join('\n')).toContain('> git · /tmp/pi-uat');
		expect(plain(panel).join('\n')).toContain('（2/2）');
		panel.handleInput(TAB);
		const promotedOut = plain(panel).join('\n');
		expect(promotedOut).toContain('提升建议  待看(2)  [已采纳(1)]');
		expect(promotedOut).toContain('> tool:git → /tmp');
		expect(promotedOut).toContain('（1/1）');
		panel.handleInput(ENTER);
		expect(results.at(-1)).toMatchObject({
			action: 'select',
			id: 'revoke:tool:git',
			view: { tab: 'promoted', cursors: { pending: 1, promoted: 0 } },
		});
		panel.handleInput(TAB);
		expect(plain(panel).join('\n')).toContain('> git · /tmp/pi-uat');
		panel.handleInput(ESC);
		expect(results.at(-1)).toMatchObject({
			action: 'close',
			view: { tab: 'pending', cursors: { pending: 1, promoted: 0 } },
		});
	});

	it('空页签不崩溃并引导到另一个页签', () => {
		const panel = new PromotionListPanel(
			{ pending: [], promoted: [] },
			colors(),
			() => {},
			() => 24,
		);
		const out = plain(panel).join('\n');
		expect(out).toContain('当前没有待看建议');
		expect(out).toContain('查看「已采纳」');
		panel.handleInput(TAB);
		expect(plain(panel).join('\n')).toContain('还没有已采纳条目');
	});
});

describe('PromotionConfirmPanel', () => {
	it('默认焦点在「返回修改」，明确下移后 Enter 才确认；Esc 取消', () => {
		const results: boolean[] = [];
		const options = {
			title: '确认撤销提升：tool:git',
			details: ['目标文件：/tmp/config.json', '移除范围根：/tmp', '保留后续无关编辑'],
			hint: '确认后只回滚本次迁层与新增范围根',
			confirmLabel: '确认撤销',
		};
		const panel = new PromotionConfirmPanel(
			options,
			colors(),
			(ok) => results.push(ok),
			() => 24,
		);
		for (const width of [48, 80, 120]) assertWithinWidth(panel.render(width), width);
		const out = plain(panel).join('\n');
		expect(out).toContain('── permission-gate');
		expect(out).toContain('确认撤销提升：tool:git');
		expect(out).toContain('保留后续无关编辑');
		expect(out).toContain('> 返回修改');
		expect(out).toContain('确认撤销');
		panel.handleInput(ENTER);
		expect(results).toEqual([false]);

		const p2 = new PromotionConfirmPanel(
			options,
			colors(),
			(ok) => results.push(ok),
			() => 24,
		);
		p2.handleInput(DOWN);
		expect(plain(p2).join('\n')).toContain('> 确认撤销');
		p2.handleInput(ENTER);
		expect(results).toEqual([false, true]);

		const p3 = new PromotionConfirmPanel(
			options,
			colors(),
			(ok) => results.push(ok),
			() => 24,
		);
		p3.handleInput(ESC);
		expect(results).toEqual([false, true, false]);
	});
});

describe('主题色与三行页脚', () => {
	const ansiColors = () =>
		makeThemeColors({
			fg: (color: string, text: string) =>
				color === 'accent'
					? `\x1b[36m${text}\x1b[0m`
					: color === 'dim'
						? `\x1b[2m${text}\x1b[0m`
						: text,
			bold: (text: string) => `\x1b[1m${text}\x1b[0m`,
		});

	it('列表与确认面板的顶边框、当前页签、标题、选中项使用 accent，次要行使用 dim', () => {
		const list = new PromotionListPanel(
			data,
			ansiColors(),
			() => {},
			() => 24,
		);
		const out = list.render(80);
		expect(out[0]).toContain('\x1b[36m');
		expect(out[1]).toContain('\x1b[36m');
		const selected = out.find((line) => stripAnsi(line).includes('> echo · /tmp/pi-uat'));
		expect(selected).toContain('\x1b[36m');
		expect(selected).toContain('\x1b[1m');
		expect(out.some((line) => line.includes('\x1b[2m'))).toBe(true);

		const confirm = new PromotionConfirmPanel(
			{
				title: '确认撤销提升：tool:git',
				details: ['目标文件：/tmp/config.json'],
				hint: '确认后只回滚本次迁层与新增范围根',
				context: '确认对象：tool:git',
				confirmLabel: '确认撤销',
			},
			ansiColors(),
			() => {},
			() => 24,
		);
		const confirmOut = confirm.render(80);
		expect(confirmOut[0]).toContain('\x1b[36m');
		expect(confirmOut[1]).toContain('\x1b[36m');
		expect(confirmOut.some((line) => stripAnsi(line).includes('确认对象：tool:git'))).toBe(
			true,
		);
	});
});
