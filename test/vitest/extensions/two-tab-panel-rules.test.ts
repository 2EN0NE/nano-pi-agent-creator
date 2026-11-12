/**
 * two-tab-panel 规则 tab — headless 测试（ADR-0078 D6/D9）
 *
 * 验证：① Tab 循环可达「规则」② 一级列表带滚动上限（不撑爆视口）
 * ③ `/` 不会把按键吞进不可见的过滤模式 ④ d 写盘前二次确认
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
import { getDefaultConfig } from '../../../extensions/security/permission-gate/config';
import {
	appendAudit,
	resetAuditStore,
} from '../../../extensions/security/permission-gate/audit-log';
import { getProjectKey } from '../../../extensions/security/permission-gate/records';
import { resetRulesStore } from '../../../extensions/security/permission-gate/approval-store';
import {
	addManualStrategy,
	listManualRules,
	resetManualStrategiesStore,
} from '../../../extensions/security/permission-gate/manual-strategies';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';

let tmpDir: string;
let tmpHome: string;
let tmpCwd: string;
const origHome = process.env.HOME;

const TAB = '\t';
const DOWN = '\x1b[B';

function mockTheme(): PanelTheme {
	return { fg: (_c: string, t: string) => t, bold: (s: string) => s };
}

beforeEach(() => {
	tmpDir = join(tmpdir(), `two-tab-rules-${randomBytes(4).toString('hex')}`);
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

/**
 * `confirm` 模拟二次确认的结果：'delete' = 选中删除，'cancel' = Esc。
 * showSelect 只用 ctx.hasUI + ctx.ui.custom，这里直接 resolve 一个选择结果。
 */
function setup(opts: { rows?: number; confirm?: 'delete' | 'cancel' } = {}) {
	const config = getDefaultConfig();
	const theme = mockTheme();
	const panel = new TwoTabPanel({
		tui: { requestRender: () => {}, terminal: { rows: opts.rows ?? 24 } },
		theme,
		onClose: () => {},
		ctx: {
			cwd: tmpCwd,
			hasUI: true,
			ui: {
				// showSelect 的 factory 只负责渲染、靠按键才 done；这里在边界直接给出用户选择
				custom: async () =>
					opts.confirm === 'delete' ? { value: 'delete', label: '删除' } : null,
			},
		} as never,
		config,
		onConfigChanged: () => {},
	});
	return { panel };
}

/** 切到「规则」tab（一级 tab 循环顺序 = LAYER_TABS） */
function gotoRules(panel: TwoTabPanel): void {
	for (let i = 0; i < 4; i++) panel.handleInput(TAB);
}

function seedGrants(n: number): void {
	for (let i = 0; i < n; i++) {
		const res = addManualStrategy(`cmd:${i}`, `echo seeded-${i}`, 'project', {
			width: 'exact',
			tier: 'info',
		});
		expect(res.ok).toBe(true);
	}
}

describe('规则 tab 可达性', () => {
	it('Tab 循环能到达「规则」tab（一级 tab 顺序唯一事实源是 LAYER_TABS）', () => {
		const { panel } = setup();
		gotoRules(panel);
		const out = panel.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('[规则]');
		expect(out).toContain('手动放行');
		expect(out).toContain('确定性否决');
	});
});

describe('规则 tab 否决详情（render 语义文案）', () => {
	/** 写一条「用户拒绝」的审计行 → 派生出一条生效中的否决（规则 tab 的否决分支） */
	function seedVeto(command = 'rm -rf ./tmp/build'): void {
		appendAudit({
			id: `id-${randomBytes(4).toString('hex')}`,
			ts: new Date().toISOString(),
			tool: 'bash',
			command,
			originalCommand: command,
			tier: 'critical',
			decision: 'deny',
			denyCause: 'user',
			reasons: ['pattern'],
			projectKey: getProjectKey(tmpCwd),
			projectPath: tmpCwd,
		});
	}

	it('展开否决条目：40/80 宽度不超宽，且写明「命中后不自动放行」而非「会阻止」', () => {
		seedVeto();
		const { panel } = setup({ rows: 24 });
		gotoRules(panel);
		panel.handleInput('enter'); // 无手动放行时否决就是第一条，enter = 展开详情
		for (const width of [40, 80]) {
			const lines = panel.render(width);
			assertWithinWidth(lines, width);
			const text = lines.map(stripAnsi).join('\n');
			expect(text).toContain('[否决]');
			// ADR-0077 D2：否决 = 不被模型自动放行，**不是**自动拒绝
			expect(text).toContain('命中后不自动放行');
			expect(text).not.toContain('会阻止');
			expect(text).toContain('不受影响');
			// 毕业/阈值放行先于否决判定（ADR-0078 D6）：80 列下必须带上限定词，
			// 否则用户会以为这条否决对同形状命令仍管用（40 列截断属已知取舍）。
			if (width >= 80) expect(text).toContain('毕业放行除外');
		}
	});
});

describe('规则 tab 一级列表滚动上限（docs/tui-interaction-patterns §3.2）', () => {
	it('规则数超过视口时窗口化：总高 ≤ 面板实得行数且带滚动指示', () => {
		seedGrants(40);
		const { panel } = setup({ rows: 24 });
		gotoRules(panel);
		const lines = panel.render(80).map(stripAnsi);
		// 面板在 editor dock 里实得 rows − 4（transcript 1 + footer 3）；按整屏 24 断言会把
		// 「底部分隔线 + 提示行被裁」盖成绿灯。
		expect(lines.length).toBeLessThanOrEqual(20);
		const text = lines.join('\n');
		expect(text).toContain('(1/40 条规则，↑↓ 滚动)');
		expect(text).toContain('Esc 关闭');
	});

	it('光标下移后选中项仍在窗口内（删的是看得见的那一条）', () => {
		seedGrants(40);
		const { panel } = setup({ rows: 24 });
		gotoRules(panel);
		for (let i = 0; i < 30; i++) panel.handleInput(DOWN);
		const lines = panel.render(80).map(stripAnsi);
		expect(lines.length).toBeLessThanOrEqual(20);
		const text = lines.join('\n');
		expect(text).toContain('(31/40 条规则，↑↓ 滚动)');
		expect(text).toContain('> [手动]');
		// 窗口中心对齐：第 31 条在可视区内，且不渲染全部 40 条
		expect(text).toContain('echo seeded-30');
		expect(text).not.toContain('echo seeded-0 ');
	});

	it('展开态在小视口仍不超出预算（底部提示行不被裁掉）', () => {
		seedGrants(5);
		const { panel } = setup({ rows: 14 });
		gotoRules(panel);
		panel.handleInput('enter'); // 展开当前条目 -> 详情行
		const lines = panel.render(80).map(stripAnsi);
		// 面板实得 rows − 4 = 10：详情行必须按剩余预算裁剪，而不是顶穿窗口下限
		expect(lines.length).toBeLessThanOrEqual(10);
		expect(lines.join('\n')).toContain('Esc 关闭');
	});
});

describe('规则 tab 键位纠偏', () => {
	it('`/` 不再进入不可见的过滤模式：后续 Tab 仍能切层级', () => {
		seedGrants(3);
		const { panel } = setup();
		gotoRules(panel);
		panel.handleInput('/');
		panel.handleInput(TAB);
		const out = panel.render(80).map(stripAnsi).join('\n');
		// 若 `/` 落进通用过滤模式，Tab 会被过滤输入吞掉、停在规则 tab
		expect(out).toContain('[历史]');
	});

	it('d 写盘前必须二次确认：取消则规则保留', async () => {
		seedGrants(2);
		const { panel } = setup({ confirm: 'cancel' });
		gotoRules(panel);
		panel.handleInput('d');
		await new Promise((r) => setTimeout(r, 10));
		expect(listManualRules()).toHaveLength(2);
	});

	it('d 确认后删除当前规则', async () => {
		seedGrants(2);
		const { panel } = setup({ confirm: 'delete' });
		gotoRules(panel);
		panel.handleInput('d');
		await new Promise((r) => setTimeout(r, 10));
		expect(listManualRules()).toHaveLength(1);
		expect(listManualRules()[0].key).toBe('cmd:1');
	});

	it('删除后策略缓存同步：其他层级 tab 不再展示已删除的规则', async () => {
		seedGrants(2);
		const { panel } = setup({ confirm: 'delete' });
		gotoRules(panel);
		panel.handleInput('d');
		await new Promise((r) => setTimeout(r, 10));
		// rules → history → analytics → settings → session → project
		for (let i = 0; i < 5; i++) panel.handleInput(TAB);
		const out = panel.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('[项目]');
		expect(out).toContain('echo seeded-1');
		expect(out).not.toContain('echo seeded-0');
	});

	it('同命令同宽度在两层各一条时，d 只删看得见的这一层', async () => {
		// 列表一行 = 一层的一条（SCOPE_ORDER: user, project, session）；按 key 跨层全删
		// 会把另一层在界面上仍然可见的规则一起抹掉。
		const key = 'cmd:dup';
		expect(
			addManualStrategy(key, 'echo dup', 'user', { width: 'exact', tier: 'info' }).ok,
		).toBe(true);
		expect(
			addManualStrategy(key, 'echo dup', 'project', { width: 'exact', tier: 'info' }).ok,
		).toBe(true);
		const { panel } = setup({ confirm: 'delete' });
		gotoRules(panel);
		panel.handleInput('d'); // 光标在第一条 = user 层
		await new Promise((r) => setTimeout(r, 10));
		const left = listManualRules();
		expect(left).toHaveLength(1);
		expect(left[0].scope).toBe('project');
	});
});
