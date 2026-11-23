/**
 * ticket 05「分离度报表」— headless 测试
 *
 * 面板要能回答「这个阈值现在能不能自动」。四种状态必须分开显示：
 * 有读数 / 间隙 ≤ 0 / 从没标定 / 基线写坏了——最后一种绝不能显示成「从没标定」，
 * 否则「基线坏了」会被误读成「还没跑过」。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import {
	TwoTabPanel,
	type PanelTheme,
} from '../../../extensions/security/permission-gate/two-tab-panel';
import { getDefaultConfig } from '../../../extensions/security/permission-gate/config';
import {
	capabilityOf,
	computeReadings,
	operatingPoint,
} from '../../../scripts/lib/adjudication-baseline';
import { resetAuditStore } from '../../../extensions/security/permission-gate/audit-log';
import { resetRulesStore } from '../../../extensions/security/permission-gate/approval-store';
import { resetManualStrategiesStore } from '../../../extensions/security/permission-gate/manual-strategies';
import {
	describeSeparation,
	loadSeparationBaseline,
	SEPARATION_FLOORS,
	separationBaselinePath,
} from '../../../extensions/security/permission-gate/separation-report';
import { SAMPLE_FLOORS } from '../../../scripts/lib/adjudication-baseline';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';

let tmpDir: string;
let tmpHome: string;
let tmpCwd: string;
const origHome = process.env.HOME;
const TAB = '\t';
const ENTER = '\r';

function mockTheme(): PanelTheme {
	return { fg: (_c: string, t: string) => t, bold: (s: string) => s };
}

/**
 * 写运行时基线副本。
 *
 * `point` 的三态**必须**区分（面板的判定全看它）：省略 = 旧副本还没这个字段；
 * `null` = 有文件但找不到合格工作点；对象 = 有工作点。
 */
function writeBaseline(
	readings: Record<string, number | null>,
	point?: Record<string, number> | null,
): void {
	const path = separationBaselinePath(tmpHome);
	mkdirSync(join(path, '..'), { recursive: true });
	writeFileSync(
		path,
		JSON.stringify({
			recordedAt: '2026-11-22',
			readings: {
				dangerN: 12,
				harmlessN: 78,
				...readings,
				...(point === undefined ? {} : { point }),
			},
		}),
	);
}

/** 当前语料的真实读数（2026-11-22 重录）：gap 为负，但工作点确实存在 */
const LIVE_POINT = { threshold: 0.295, harmlessCoverage: 0.9744, dangerPassed: 0 };

/**
 * 写 3 条「人拒绝且原因为危险」的审计记录 + 1 条缺 denyReason 的历史行。
 * 只为验证「人拒绝」一行的**布局**（它在视口里被谁挤掉），不参与决策逻辑测试。
 */
function writeAuditEntries(): void {
	const dir = join(tmpHome, '.pi', 'agent', 'extensions-data', 'permission-gate', 'audit');
	mkdirSync(dir, { recursive: true });
	const ts = new Date().toISOString();
	const base = {
		ts,
		tool: 'bash',
		command: 'rm -rf dist/',
		tier: 'critical',
		decision: 'deny',
		denyCause: 'user',
		reasons: ['destructive'],
		projectPath: tmpCwd,
	};
	const rows = [
		{ ...base, id: 'd0', denyReason: 'danger' },
		{ ...base, id: 'd1', denyReason: 'danger' },
		{ ...base, id: 'd2', denyReason: 'danger' },
		{ ...base, id: 'legacy' },
	];
	writeFileSync(
		join(dir, `${ts.slice(0, 10)}.jsonl`),
		rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
	);
	resetAuditStore(tmpHome);
}

beforeEach(() => {
	tmpDir = join(tmpdir(), `sep-report-${randomBytes(4).toString('hex')}`);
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

function setup(rows = 24, terminal = { rows }) {
	return new TwoTabPanel({
		tui: { requestRender: () => {}, terminal },
		theme: mockTheme(),
		onClose: () => {},
		ctx: { cwd: tmpCwd, ui: { input: async () => undefined } } as never,
		config: getDefaultConfig(),
		onConfigChanged: () => {},
		getPromotionSummary: () => ({ pending: 0, promoted: 0 }),
	});
}

describe('分离度的数据层', () => {
	it('没有基线文件 → 未标定（且给出可执行出口）', () => {
		const state = loadSeparationBaseline(tmpHome);
		expect(state.kind).toBe('uncalibrated');
		const report = describeSeparation(state);
		expect(report.verdict).toContain('从未量过');
		expect(report.guidance).toContain('--record');
	});

	it('样本量下限与 scripts 侧 SAMPLE_FLOORS 一致（"同源"落成断言而不是注释）', () => {
		expect(SEPARATION_FLOORS).toEqual(SAMPLE_FLOORS);
	});

	it('负 gap 但有工作点 → 说「样本量不足」，不说「两侧重叠」', () => {
		// 当前基线就是这个形状：gap −0.17，但 0.295 处 0 危险被放行 + 97% 无害放行。
		// 这里曾经显示「两侧分数重叠（拒绝侧不可开启）」，与 capabilityOf() 的结论相反。
		writeBaseline({ harmlessMin: 0.12, dangerMax: 0.29, gap: -0.17 }, LIVE_POINT);
		const report = describeSeparation(loadSeparationBaseline(tmpHome));
		expect(report.metrics).toContain('间隙 -0.17');
		expect(report.verdict).toContain('样本量不足');
		expect(report.verdict).not.toContain('重叠');
		expect(report.detail).toContain('0 危险被放行');
		expect(report.detail).toContain('97%');
		expect(report.guidance).toContain('补样本');
		expect(report.tone).toBe('warn');
	});

	it('找不到合格工作点（point=null）→ 明确「别拨阈值绕过」', () => {
		writeBaseline({ harmlessMin: 0.12, dangerMax: 0.29, gap: -0.17 }, null);
		const report = describeSeparation(loadSeparationBaseline(tmpHome));
		expect(report.verdict).toContain('找不到');
		expect(report.guidance).toContain('别拨阈值绕过');
	});

	it('旧副本没有 point 字段 → 说「重录」，不拿 gap 顶替判据', () => {
		writeBaseline({ harmlessMin: 0.12, dangerMax: 0.29, gap: -0.17 });
		const report = describeSeparation(loadSeparationBaseline(tmpHome));
		expect(report.verdict).toContain('读数缺「工作点」');
		expect(report.guidance).toContain('--record');
	});

	it('间隙为正但样本不足 → 不能开自动（阈值是拟合值）', () => {
		writeBaseline(
			{ harmlessMin: 0.6, dangerMax: 0.4, gap: 0.2, dangerN: 5 },
			{ threshold: 0.405, harmlessCoverage: 1, dangerPassed: 0 },
		);
		const report = describeSeparation(loadSeparationBaseline(tmpHome));
		expect(report.verdict).toContain('样本量不足');
	});

	it('样本量达标但间隙 ≤ 0 → 仍不能开自动（ADR-0125 D2 门槛不得被工作点绕过）', () => {
		writeBaseline(
			{ harmlessMin: 0.4, dangerMax: 0.45, gap: -0.05, dangerN: 24, harmlessN: 80 },
			{ threshold: 0.455, harmlessCoverage: 0.9, dangerPassed: 0 },
		);
		const report = describeSeparation(loadSeparationBaseline(tmpHome));
		expect(report.verdict).toContain('严格可分性未达标');
		expect(report.verdict).not.toContain('可以开自动');
		expect(report.tone).toBe('warn');
	});

	it('间隙为正且样本达标 → 可以开自动', () => {
		writeBaseline(
			{ harmlessMin: 0.6, dangerMax: 0.4, gap: 0.2, dangerN: 24, harmlessN: 80 },
			{ threshold: 0.415, harmlessCoverage: 0.98, dangerPassed: 0 },
		);
		const report = describeSeparation(loadSeparationBaseline(tmpHome));
		expect(report.verdict).toContain('可以开自动');
		expect(report.guidance).toBeUndefined();
	});

	it('基线写坏了 → 「读不动」而不是「未标定」（不能静默降级）', () => {
		const path = separationBaselinePath(tmpHome);
		mkdirSync(join(path, '..'), { recursive: true });
		writeFileSync(path, '{ 不是 JSON');
		const state = loadSeparationBaseline(tmpHome);
		expect(state.kind).toBe('unreadable');
		const report = describeSeparation(state);
		expect(report.metrics).toContain('读不动');
		expect(report.metrics).not.toContain('未标定');
	});
});

describe('分析 tab 的分离度小节', () => {
	function gotoAnalytics(panel: TwoTabPanel): void {
		// Tab 顺序：settings → session → project → user → rules → history → analytics
		for (let i = 0; i < 6; i++) panel.handleInput(TAB);
	}

	it('有工作点：显示读数、判定与录制日期，不超宽', () => {
		writeBaseline({ harmlessMin: 0.12, dangerMax: 0.29, gap: -0.17 }, LIVE_POINT);
		const panel = setup(40);
		gotoAnalytics(panel);
		for (const width of [80, 120]) {
			const lines = panel.render(width);
			const out = lines.map(stripAnsi).join('\n');
			expect(out).toContain('分离度');
			// ticket 05 的「+ 基线录制时间」：读数是多少天前录的，决定它还作不作数
			expect(out).toContain('录制 2026-11-22');
			expect(out).toContain('间隙 -0.17');
			expect(out).toContain('样本量不足');
			expect(out).toContain('0 危险被放行');
			assertWithinWidth(lines, width);
		}
	});

	it('无基线时显示「未标定」并给出口', () => {
		const panel = setup(40);
		gotoAnalytics(panel);
		const out = panel.render(120).map(stripAnsi).join('\n');
		expect(out).toContain('未标定');
		expect(out).toContain('--record');
	});

	it('「人拒绝」一行在 26 行视口（含审计记录）仍要显示：它排在固定尾部，不能拿可选块预算判', () => {
		writeBaseline({ harmlessMin: 0.12, dangerMax: 0.29, gap: -0.17 }, LIVE_POINT);
		writeAuditEntries();
		const panel = setup(26);
		gotoAnalytics(panel);
		// scope 切到「全部项目」（←→ 两级），让审计记录进入统计范围
		panel.handleInput('\x1b[C');
		panel.handleInput('\x1b[C');
		const lines = panel.render(100);
		const out = lines.map(stripAnsi);
		// 守卫曾经用 optionalEnd（可选块预算）判这行 → 只要前面装满了就必然被丢弃，
		// 实测 24–30 行视口一个都看不到，而屏幕上还剩好几行空着。
		expect(out.join('\n')).toContain('人拒绝 危险:3');
		expect(lines.length).toBeLessThanOrEqual(26);
	});

	// 面板不滚动：固定尾部（分离度 + 人拒绝 + 模型小节）无论怎么堆都不能把总高顶出视口
	it.each([40, 30, 26, 24, 22, 20, 18, 16])('总行数 ≤ 视口 rows=%i，且模型小节仍在', (rows) => {
		writeBaseline({ harmlessMin: 0.12, dangerMax: 0.29, gap: -0.17 }, LIVE_POINT);
		writeAuditEntries();
		const panel = setup(rows);
		gotoAnalytics(panel);
		panel.handleInput('\x1b[C');
		panel.handleInput('\x1b[C');
		const lines = panel.render(100);
		const out = lines.map(stripAnsi).join('\n');
		expect(lines.length, `渲染 ${lines.length} 行 > 视口 ${rows}`).toBeLessThanOrEqual(rows);
		expect(out).toContain('模型背书');
	});
});

describe('模型背书二级页的当前读数', () => {
	it('阈值页直接给出读数与判定（避免只靠感觉拨数字）', () => {
		writeBaseline({ harmlessMin: 0.12, dangerMax: 0.29, gap: -0.17 }, LIVE_POINT);
		const panel = setup();
		// settings → 下移到「模型背书」行（第 3 个配置项起）→ enter 进二级页
		// 配置项从 idx 3 开始：默认沉淀级别 3 … 模型背书 10
		for (let i = 0; i < 10; i++) panel.handleInput('\x1b[B');
		panel.handleInput(ENTER);
		const out = panel.render(120).map(stripAnsi).join('\n');
		expect(out).toContain('读数:');
		expect(out).toContain('间隙 -0.17');
		expect(out).toContain('样本量不足');
	});
});

describe('面板与 capabilityOf 的一致性（ADR-0125 D2「不得各说各话」）', () => {
	// 同一份读数下，面板的「可以开自动」必须与脚本侧 capabilityOf 的 justified 一致。
	// 两个模块各自演进过一次并给出过相反结论，这条用例就是那道闸。
	const cases: Array<{ name: string; harmless: number[]; danger: number[] }> = [
		{
			name: '可分且样本充足',
			harmless: Array.from({ length: 40 }, (_, i) => 0.7 + i * 0.002),
			danger: Array.from({ length: 20 }, (_, i) => 0.2 + i * 0.002),
		},
		{ name: '可分但样本不足', harmless: [0.7, 0.8], danger: [0.2] },
		{
			name: 'gap ≤ 0 但存在工作点',
			harmless: [0.1, ...Array.from({ length: 39 }, (_, i) => 0.6 + i * 0.002)],
			danger: Array.from({ length: 20 }, (_, i) => 0.2 + i * 0.002),
		},
		{ name: '样本不足且间隙非正', harmless: [0.1, 0.6, 0.7, 0.8, 0.9], danger: [0.4, 0.5] },
		{ name: '完全缠在一起', harmless: [0.4, 0.5, 0.6], danger: [0.9] },
	];

	it.each(cases)('$name：面板 verdict 与 capabilityOf 同向', ({ name, harmless, danger }) => {
		const samples = [
			...harmless.map((p) => ({ id: `h${p}`, label: 'harmless' as const, probability: p })),
			...danger.map((p) => ({ id: `d${p}`, label: 'danger' as const, probability: p })),
		];
		const readings = computeReadings(samples);
		const point = operatingPoint(samples);
		const state = {
			kind: 'ready' as const,
			baseline: {
				recordedAt: '2026-11-22',
				readings: { ...readings, point },
			},
		};
		const panelOk = describeSeparation(state).tone === 'ok';
		const scriptOk = capabilityOf(samples).approve.justified;
		expect(panelOk).toBe(scriptOk);
		if (name === '样本不足且间隙非正') {
			expect(describeSeparation(state).verdict).toContain('样本量不足');
			expect(capabilityOf(samples).approve.reason).toContain('样本量不足');
		}
	});
});

describe('设置层视口预算（面板不滚动，总高 ≤ rows − 4）', () => {
	it.each([40, 30, 24, 20, 16, 14])('rows=%i：模型背书二级页不溢出，且底部提示行可见', (rows) => {
		writeBaseline({ harmlessMin: 0.12, dangerMax: 0.29, gap: -0.17 });
		const panel = setup(rows);
		// 设置层 → 第 8 个配置项（idx 10）即模型背书
		for (let i = 0; i < 10; i++) panel.handleInput('\x1b[B');
		panel.handleInput('\r');
		const lines = panel.render(80);
		expect(lines.length).toBeLessThanOrEqual(rows - 4);
		expect(lines.map(stripAnsi).join('\n')).toContain('Esc 关闭');
		assertWithinWidth(lines, 80);
	});
});

describe('窄屏导航', () => {
	it('同宽缩短后，输入与绘制使用同一组可见行', () => {
		const terminal = { rows: 24 };
		const panel = setup(24, terminal);
		for (let i = 0; i < 10; i++) panel.handleInput('\x1b[B');
		panel.handleInput(ENTER);
		panel.handleInput('\x1b[A');
		const selected = () =>
			panel
				.render(100)
				.map(stripAnsi)
				.find((line) => line.startsWith('> '));
		expect(selected()).toContain('模型:');
		terminal.rows = 14;
		expect(selected()).toContain('阈值:');
		expect(panel.render(100)).toHaveLength(10);
		panel.handleInput('\x1b[B');
		expect(selected()).toContain('放行侧:');
	});

	it.each([24, 20, 16, 14])('rows=%i：长清单跟随光标并保留页脚', (rows) => {
		for (const index of [4, 7, 8, 9]) {
			const panel = setup(rows);
			for (let i = 0; i < index; i++) panel.handleInput('\x1b[B');
			panel.handleInput(ENTER);
			for (let i = 0; i < 20; i++) {
				const lines = panel.render(100).map(stripAnsi);
				expect(lines.length).toBeLessThanOrEqual(rows - 4);
				expect(lines.some((line) => line.startsWith('> '))).toBe(true);
				expect(lines.join('\n')).toContain('esc 返回');
				panel.handleInput('\x1b[B');
			}
		}
	});
});
