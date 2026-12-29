/**
 * two-tab-panel 底边收口 — headless 测试（SPEC-0003 C8 / ADR-0084 纯横线范式）
 *
 * 验证：① 每个层级最后两行都是「footer + 底横线」，footer 贴住面板底部
 * ② 补白插在 footer 上方的分隔线之前（`────` 不飘在空白中间）
 * ③ 24 行档也不把面板顶出 editor dock（总高 ≤ panelRows）
 * ④ `?` 在文字输入态（过滤 / 命令编辑页）让位
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import {
	TwoTabPanel,
	type PanelTheme,
} from '../../../extensions/security/permission-gate/two-tab-panel';
import { panelRows } from '../../../extensions/security/permission-gate/panel-layout';
import { getDefaultConfig } from '../../../extensions/security/permission-gate/config';
import { resetAuditStore } from '../../../extensions/security/permission-gate/audit-log';
import { resetRulesStore } from '../../../extensions/security/permission-gate/approval-store';
import { resetManualStrategiesStore } from '../../../extensions/security/permission-gate/manual-strategies';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';

const TAB = '\t';
const WIDTH = 80;
const LAYERS = ['设置', '会话', '项目', '用户', '规则', '历史', '分析'];

let tmpDir = '';
let tmpHome = '';
let tmpCwd = '';
const origHome = process.env.HOME;

const mockTheme = (): PanelTheme => ({ fg: (_c: string, t: string) => t, bold: (s: string) => s });

beforeEach(() => {
	tmpDir = join(tmpdir(), `two-tab-footer-${randomBytes(4).toString('hex')}`);
	tmpHome = join(tmpDir, 'home');
	tmpCwd = join(tmpDir, 'cwd');
	mkdirSync(tmpHome, { recursive: true });
	mkdirSync(tmpCwd, { recursive: true });
	process.env.HOME = tmpHome;
	resetAuditStore(tmpHome);
	resetRulesStore({ homeDir: tmpHome, cwd: tmpCwd });
	resetManualStrategiesStore({ homeDir: tmpHome, cwd: tmpCwd });
});

afterEach(() => {
	rmSync(tmpDir, { recursive: true, force: true });
	process.env.HOME = origHome;
});

function setup(rows: number) {
	return new TwoTabPanel({
		tui: { requestRender: () => {}, terminal: { rows } },
		theme: mockTheme(),
		onClose: () => {},
		ctx: { cwd: tmpCwd, hasUI: true, ui: { custom: async () => null } } as never,
		config: getDefaultConfig(),
		onConfigChanged: () => {},
	} as never);
}

const lines = (panel: TwoTabPanel) => panel.render(WIDTH).map(stripAnsi);

describe.each([40, 24])('%i 行终端：底边收口', (rows) => {
	it('每个层级都是 footer + 底横线收口，且不超出面板可用行', () => {
		const panel = setup(rows);
		for (const [i, layer] of LAYERS.entries()) {
			if (i > 0) panel.handleInput(TAB);
			const out = panel.render(WIDTH);
			assertWithinWidth(out, WIDTH);
			const text = out.map(stripAnsi);
			expect(text.join('\n')).toContain(`[${layer}]`);
			expect(text.length).toBeLessThanOrEqual(panelRows(rows));
			// 最后一行是底横线时，footer 必须紧贴在它上面；内容占满预算时按规范不硬加边框
			if (/^─+$/.test(text.at(-1) ?? '')) expect(text.at(-2)).toContain('Esc 关闭');
			else expect(text.at(-1)).toContain('Esc 关闭');
		}
	});

	it('补白紧贴 footer 上方的分隔线，不把分隔线拎到空白中间', () => {
		const panel = setup(rows);
		for (let i = 0; i < 5; i++) panel.handleInput(TAB); // → 历史（空列表，必然补白）
		const text = lines(panel);
		const blanks = text.filter((l) => l === '').length;
		if (blanks === 0) return; // 该档内容占满预算时按规范不补白
		// 空白全部落在 footer 之前，且 footer 上方紧邻的是一行横线
		const footerAt = text.length - 2;
		expect(text.slice(footerAt).some((l) => l === '')).toBe(false);
		expect(text[footerAt - 1]).toMatch(/^─+$/);
		// 空白连续且左邻（更上面一行）不是空白
		const firstBlank = text.indexOf('');
		expect(text.slice(firstBlank, firstBlank + blanks).every((l) => l === '')).toBe(true);
		expect(firstBlank + blanks).toBe(footerAt - 1);
	});
});

describe('scope 层：tier 提示在 footer 之上', () => {
	it('底边框紧跟 footer——tier 提示不得夹在两者之间', () => {
		const panel = setup(40);
		panel.handleInput(TAB); // → 会话层（scope 层，带 critical→会话 提示）
		const text = lines(panel);
		const tierAt = text.findIndex((l) => l.includes('critical→会话'));
		const footerAt = text.findIndex((l) => l.includes('Esc 关闭'));
		expect(tierAt).toBeGreaterThan(-1);
		expect(tierAt).toBeLessThan(footerAt);
		// footer 与底边框之间不允许再有内容行
		if (/^─+$/.test(text.at(-1) ?? '')) expect(footerAt).toBe(text.length - 2);
		else expect(footerAt).toBe(text.length - 1);
	});
});

describe('helpAvailable：文字输入态让出 `?`', () => {
	it('过滤输入中不可打开帮助；Esc 退出后恢复', () => {
		const panel = setup(24);
		panel.handleInput(TAB); // → 会话层（有 `/` 过滤）
		expect(panel.helpAvailable()).toBe(true);
		panel.handleInput('/');
		expect(panel.helpAvailable()).toBe(false);
		panel.handleInput('\x1b');
		expect(panel.helpAvailable()).toBe(true);
	});
});

describe('一级页签方向（口径 C）', () => {
	it('Tab 正向、Shift+Tab 反向并首尾循环', () => {
		const panel = setup(40);
		expect(lines(panel).join('\n')).toContain('[设置]');
		panel.handleInput(TAB);
		expect(lines(panel).join('\n')).toContain('[会话]');
		panel.handleInput('\x1b[Z'); // Shift+Tab
		expect(lines(panel).join('\n')).toContain('[设置]');
		panel.handleInput('\x1b[Z'); // 从第一个反向回到最后一个（分析）
		expect(lines(panel).join('\n')).toContain('[分析]');
	});

	it('过滤输入态 Tab/Shift+Tab 不切层，Esc 退出过滤后恢复', () => {
		const panel = setup(24);
		panel.handleInput(TAB); // → 会话层
		panel.handleInput('/');
		expect(panel.helpAvailable()).toBe(false);
		panel.handleInput(TAB);
		panel.handleInput('\x1b[Z');
		expect(lines(panel).join('\n')).toContain('[会话]');
		expect(panel.helpAvailable()).toBe(false);
		panel.handleInput('\x1b');
		expect(panel.helpAvailable()).toBe(true);
		panel.handleInput('\x1b[Z');
		expect(lines(panel).join('\n')).toContain('[设置]');
	});
});
