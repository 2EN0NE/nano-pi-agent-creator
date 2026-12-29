/**
 * preset 治理 / 锁定项底部主视图 — headless 测试（SPEC-0008 / ADR-0139 D2）。
 */
import { describe, expect, it } from 'vitest';
import { makeThemeColors } from '@zenone/pi-tui-helpers';
import { assertWithinWidth, makeMockTheme, stripAnsi } from '../../../src/tui-testing/index.js';
import {
	PresetConfirmPanel,
	PresetGovernancePanel,
	PresetListPanel,
	showPresetConfirmPanel,
	showPresetGovernancePanel,
	showPresetListPanel,
	type PresetGovernancePanelResult,
} from '../../../extensions/meta/preset/panel.js';

const DOWN = '\x1b[B';
const LEFT = '\x1b[D';
const RIGHT = '\x1b[C';
const TAB = '\t';
const ENTER = '\r';
const ESC = '\x1b';

const colors = () => makeThemeColors(makeMockTheme());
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
const plain = (panel: { render(width: number): string[] }, width = 80): string[] =>
	panel.render(width).map(stripAnsi);

describe('PresetListPanel', () => {
	it('多宽度不超宽、纯横线、无方角/emoji，列表+详情+页脚', () => {
		const panel = new PresetListPanel(
			{
				title: '预设治理：建议、漂移与撤销',
				items: [
					{
						value: 'pref:k1',
						label: '偏好建议：禁止 tools:bash',
						detail: ['3 个会话 · 最近 2026-12-20', 'Enter 查看证据并选择作用域'],
					},
					{ value: 'close', label: '关闭', detail: ['不改任何状态'] },
				],
				hint: '这里只展示证据与预览；所有配置写入都要你确认',
				keys: '↑↓ 选择 · Enter 打开 · Esc 关闭',
			},
			colors(),
			() => {},
			() => 24,
		);
		for (const width of [48, 80, 120]) assertWithinWidth(panel.render(width), width);
		const out = plain(panel).join('\n');
		for (const bad of ['│', '┌', '┐', '└', '┘', '✓', '✗', '📋', '✅']) {
			expect(out).not.toContain(bad);
		}
		expect(out).toContain('── preset ');
		expect(out).toContain('预设治理：建议、漂移与撤销（1/2）');
		expect(out).toContain('偏好建议：禁止 tools:bash');
		expect(out).toContain('Enter 查看证据并选择作用域');
		expect(out).toContain('↑↓ 选择 · Enter 打开 · Esc 关闭');
	});

	it('↑↓ 选择、初始选中项、Enter 返回值、Esc 返回 null，行数恒定', () => {
		const picked: Array<string | null> = [];
		const panel = new PresetListPanel(
			{
				title: '锁定项：bash',
				items: [
					{
						value: 'switch:other',
						label: '切换到预设「other」',
						detail: ['切换后 工具:不限制'],
					},
					{
						value: 'override',
						label: '在当前预设「plan」中临时突破',
						detail: ['仅本次激活生效，不写配置'],
					},
					{ value: 'cancel', label: '取消', detail: ['不改任何状态'] },
				],
				initialIndex: 1,
			},
			colors(),
			(v) => picked.push(v),
			() => 24,
		);
		const rows = plain(panel).length;
		expect(rows).toBeLessThanOrEqual(18);
		expect(plain(panel).join('\n')).toContain('（2/3）');
		panel.handleInput(DOWN);
		expect(plain(panel).join('\n')).toContain('（3/3）');
		panel.handleInput(ENTER);
		expect(picked).toEqual(['cancel']);

		const p2 = new PresetListPanel(
			{
				title: 't',
				items: [
					{ value: 'a', label: 'a' },
					{ value: 'b', label: 'b', detail: ['long detail'] },
				],
			},
			colors(),
			(v) => picked.push(v),
			() => 24,
		);
		p2.handleInput(DOWN);
		p2.handleInput(ENTER);
		expect(picked).toEqual(['cancel', 'b']);
		const p3 = new PresetListPanel(
			{ title: 't', items: [{ value: 'a', label: 'a' }] },
			colors(),
			(v) => picked.push(v),
			() => 24,
		);
		p3.handleInput(ESC);
		expect(picked).toEqual(['cancel', 'b', null]);
	});

	it('详情过长时末行显式提示截断，不静默丢行', () => {
		const long = Array.from({ length: 20 }, (_, i) => `详情行 ${i + 1}`);
		const panel = new PresetListPanel(
			{ title: '长详情', items: [{ value: 'a', label: 'a', detail: long }] },
			colors(),
			() => {},
			() => 24,
		);
		const out = plain(panel).join('\n');
		expect(out).toContain('详情行 1');
		expect(out).toContain('还有');
		expect(out).toContain('行详情未显示');
	});
});

describe('PresetConfirmPanel', () => {
	it('默认焦点在返回修改，明确下移后 Enter 才确认；Esc 取消；行数恒定且不超宽', () => {
		const results: boolean[] = [];
		const options = {
			title: '确认提升：禁止 tools:bash',
			details: [
				'目标文件：/tmp/project/.pi/extensions-data/preset/config.json',
				'只修改 plan 的 tools 维度',
				'作用域：项目级',
			],
			hint: '确认后写入选定作用域；目标规则变化会拒绝',
			confirmLabel: '确认提升',
		};
		const panel = new PresetConfirmPanel(
			options,
			colors(),
			(ok) => results.push(ok),
			() => 24,
		);
		for (const width of [48, 80, 120]) assertWithinWidth(panel.render(width), width);
		const out = plain(panel).join('\n');
		expect(out).toContain('── preset ');
		expect(out).toContain('确认提升：禁止 tools:bash');
		expect(out).toContain('目标文件');
		expect(out).toContain('> 返回修改');
		expect(out).toContain('确认提升');
		panel.handleInput(ENTER);
		expect(results).toEqual([false]);

		const p2 = new PresetConfirmPanel(
			options,
			colors(),
			(ok) => results.push(ok),
			() => 24,
		);
		p2.handleInput(DOWN);
		expect(plain(p2).join('\n')).toContain('> 确认提升');
		p2.handleInput(ENTER);
		expect(results).toEqual([false, true]);

		const p3 = new PresetConfirmPanel(
			options,
			colors(),
			(ok) => results.push(ok),
			() => 24,
		);
		p3.handleInput(ESC);
		expect(results).toEqual([false, true, false]);
	});
});

describe('PresetGovernancePanel', () => {
	const data = {
		prefs: [
			{
				value: 'pref:a',
				label: '偏好建议：禁止 tools:bash',
				detail: ['3 个会话 · 最近 2026-12-20'],
				hint: 'Enter 查看证据并选择作用域',
			},
			{
				value: 'pref:b',
				label: '偏好建议：允许 skills:foo',
				detail: ['4 个会话'],
				hint: 'Enter 查看证据并选择作用域',
			},
		],
		drifts: [
			{
				value: 'drift:a',
				label: '漂移报告：tools:codemode 多出 ×41',
				detail: ['2 个会话 · unattributed · 仅报告'],
				hint: 'Enter 查看报告与其允许的后续动作',
			},
			{
				value: 'drift:b',
				label: '漂移报告：tools:bash 缺失 ×2',
				detail: ['2 个会话 · 可停用扩展'],
				hint: 'Enter 查看报告与其允许的后续动作',
			},
		],
		undos: [
			{
				value: 'undo:a',
				label: '撤销：禁止 tools:bash',
				detail: ['/tmp/a'],
				hint: 'Enter 查看撤销影响并确认',
			},
		],
	};

	it('顶部「预设 / 治理」页签下用 ←→ 切三个分类，并按分类保留选中项', () => {
		const results: PresetGovernancePanelResult[] = [];
		const panel = new PresetGovernancePanel(
			data,
			colors(),
			(r) => results.push(r),
			() => 24,
		);
		for (const width of [48, 80, 120]) assertWithinWidth(panel.render(width), width);
		const rows = plain(panel).length;
		expect(rows).toBeLessThanOrEqual(18);
		const out = plain(panel).join('\n');
		expect(out).toContain('预设  [治理 · 建议 2 / 漂移 2]');
		expect(out).toContain('[建议(2)]');
		expect(out).toContain('漂移(2)');
		expect(out).toContain('撤销(1)');
		expect(out).toContain('预设治理 · 偏好建议');
		expect(out).toContain('Enter 查看证据并选择作用域');
		expect(out).toContain('←→ 分类');
		expect(out).toContain('Tab 主页面');
		expect(out).not.toContain('o 打开预设面板');

		panel.handleInput(RIGHT);
		expect(plain(panel).join('\n')).toContain('预设治理 · 漂移报告');
		expect(plain(panel).join('\n')).toContain('（1/2）');
		panel.handleInput(DOWN);
		expect(plain(panel).join('\n')).toContain('（2/2）');
		panel.handleInput(RIGHT);
		expect(plain(panel).join('\n')).toContain('预设治理 · 撤销');
		panel.handleInput(LEFT);
		expect(plain(panel).join('\n')).toContain('（2/2）');
		expect(plain(panel).join('\n')).toContain('漂移报告：tools:bash 缺失');
		panel.handleInput(TAB);
		expect(results.at(-1)).toMatchObject({
			action: 'open-preset',
			view: { tab: 'drifts', cursors: { prefs: 0, drifts: 1, undos: 0 } },
		});
	});

	it('Enter 返回选中值与视图；Esc 关闭；可从 initialView 恢复并夹紧越界光标', () => {
		const results: PresetGovernancePanelResult[] = [];
		const panel = new PresetGovernancePanel(
			data,
			colors(),
			(r) => results.push(r),
			() => 24,
			{ tab: 'drifts', cursors: { prefs: 99, drifts: 99, undos: 99 } },
		);
		const out = plain(panel).join('\n');
		expect(out).toContain('预设治理 · 漂移报告');
		expect(out).toContain('（2/2）');
		panel.handleInput(ENTER);
		expect(results.at(-1)).toMatchObject({
			action: 'select',
			value: 'drift:b',
			view: { tab: 'drifts', cursors: { drifts: 1 } },
		});
		panel.handleInput(ESC);
		expect(results.at(-1)).toMatchObject({
			action: 'close',
			view: { tab: 'drifts', cursors: { drifts: 1 } },
		});
	});

	it('顶边框/当前 tab/选中项/上下文使用 accent，分隔线与说明使用 dim', () => {
		const panel = new PresetGovernancePanel(
			data,
			ansiColors(),
			() => {},
			() => 24,
		);
		const raw = panel.render(80);
		expect(raw[0]).toContain('\x1b[36m');
		expect(raw[1]).toContain('\x1b[36m');
		const selected = raw.find((line) =>
			stripAnsi(line).includes('> 偏好建议：禁止 tools:bash'),
		);
		expect(selected).toContain('\x1b[36m');
		expect(selected).toContain('\x1b[1m');
		expect(raw.some((line) => line.includes('\x1b[2m'))).toBe(true);
	});
});

describe('底部主视图接线', () => {
	it('列表、确认与治理页都只传一个 factory 参数（不传 overlay）', async () => {
		const args: unknown[][] = [];
		const ctx = {
			hasUI: true,
			ui: {
				custom: async (...a: unknown[]) => {
					args.push(a);
					return 'ok';
				},
			},
		};
		expect(
			await showPresetListPanel(ctx as never, {
				title: 't',
				items: [{ value: 'ok', label: 'ok' }],
			}),
		).toBe('ok');
		expect(
			await showPresetConfirmPanel(ctx as never, { title: 't', details: [], hint: 'h' }),
		).toBe(false);
		await showPresetGovernancePanel(ctx as never, {
			prefs: [{ value: 'ok', label: 'ok' }],
			drifts: [],
			undos: [],
		});
		expect(args).toHaveLength(3);
		expect(args.every((a) => a.length === 1)).toBe(true);
	});
});
