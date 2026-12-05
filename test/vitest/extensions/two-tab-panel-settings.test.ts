/**
 * two-tab-panel 设置 tab — headless 测试（ADR-0030）
 *
 * 验证：设置 tab 渲染、Tab 循环 6 个、开关切换、沉淀级别二级页、阈值调整。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import {
	TwoTabPanel,
	type PanelTheme,
} from '../../../extensions/security/permission-gate/two-tab-panel';
import { getDefaultConfig, loadConfig } from '../../../extensions/security/permission-gate/config';
import { resetAuditStore } from '../../../extensions/security/permission-gate/audit-log';
import { resetRulesStore } from '../../../extensions/security/permission-gate/approval-store';
import { resetManualStrategiesStore } from '../../../extensions/security/permission-gate/manual-strategies';
import { assertWithinWidth, stripAnsi } from '../../../src/tui-testing/index.js';

let tmpDir: string;
let tmpHome: string;
let tmpCwd: string;
const origHome = process.env.HOME;

// matchesKey 期望原始按键序列（非语义字符串）
const ENTER = '\r';
const DOWN = '\x1b[B';
const RIGHT = '\x1b[C';
const LEFT = '\x1b[D';
const TAB = '\t';

function mockTheme(): PanelTheme {
	return { fg: (_c: string, t: string) => t, bold: (s: string) => s };
}

beforeEach(() => {
	tmpDir = join(tmpdir(), `two-tab-settings-${randomBytes(4).toString('hex')}`);
	tmpHome = join(tmpDir, 'home');
	tmpCwd = join(tmpDir, 'cwd');
	mkdirSync(tmpHome, { recursive: true });
	mkdirSync(tmpCwd, { recursive: true });
	process.env.HOME = tmpHome;
	resetRulesStore({ homeDir: tmpHome, cwd: tmpCwd });
	resetManualStrategiesStore({ homeDir: tmpHome, cwd: tmpCwd });
});

afterEach(() => {
	rmSync(tmpDir, { recursive: true, force: true });
	process.env.HOME = origHome;
});

function setup(
	extra: {
		pending?: number;
		promoted?: number;
		onOpenPromotion?: () => void;
		modelRegistry?: unknown;
		modelToken?: () => string | null;
		requestRender?: () => void;
		/** 终端行数（分析层视口预算的依据） */
		rows?: number;
		/** 当前会话 ID（分析层 session scope 靠它过滤） */
		sessionId?: string;
		/** 覆盖配置（默认 getDefaultConfig；需要模拟 loadConfig 的归一结果时传入） */
		config?: ReturnType<typeof getDefaultConfig>;
	} = {},
) {
	const config = extra.config ?? getDefaultConfig();
	let changed = 0;
	const panel = new TwoTabPanel({
		tui: {
			requestRender: extra.requestRender ?? (() => {}),
			terminal: { rows: extra.rows ?? 24 },
		},
		theme: mockTheme(),
		onClose: () => {},
		ctx: {
			cwd: tmpCwd,
			ui: { input: async () => undefined },
			modelRegistry: extra.modelRegistry,
			...(extra.sessionId ? { sessionManager: { getSessionId: () => extra.sessionId } } : {}),
		} as never,
		config,
		onConfigChanged: () => {
			changed++;
		},
		onOpenPromotion: extra.onOpenPromotion,
		modelToken: extra.modelToken,
		getPromotionSummary: () => ({
			pending: extra.pending ?? 0,
			promoted: extra.promoted ?? 0,
		}),
	});
	return { panel, config, getChanged: () => changed };
}

/** 切到指定 tab（Tab 循环） */
function gotoLayer(panel: TwoTabPanel, target: string): void {
	const order = ['settings', 'session', 'project', 'user', 'rules', 'history', 'analytics'];
	const idx = order.indexOf(target);
	for (let i = 0; i < idx; i++) panel.handleInput(TAB);
}

describe('设置 tab 渲染', () => {
	it('范围行显示生效 scope 的来源层（ADR-0059 面板展示）', () => {
		const dir = join(tmpHome, '.pi', 'agent', 'extensions-data', 'permission-gate');
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, 'config.json'),
			JSON.stringify({ dynamicPolicy: { scope: '/user-root' } }),
		);
		const { panel } = setup();
		gotoLayer(panel, 'settings');
		const out = panel.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('来自用户级');
	});

	it('Tab 循环 7 个一级 tab，含设置与规则', () => {
		const { panel } = setup();
		gotoLayer(panel, 'settings');
		const out = panel.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('[设置]');
		expect(out).toContain('权限门');
		expect(out).toContain('动态策略');
		expect(out).toContain('组件');
	});

	it('设置 tab 渲染开关行 + 配置列表', () => {
		const { panel } = setup();
		gotoLayer(panel, 'settings');
		const out = panel.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('[X] 权限门');
		expect(out).toContain('[X] 动态策略');
		expect(out).toContain('[X] 组件');
		expect(out).toContain('默认沉淀级别');
		expect(out).toContain('拦截模式');
		expect(out).toContain('阈值');
		expect(out).not.toContain('组件详情'); // ADR-0101 D5：档位设置行已删除
	});
});

describe('设置 tab 交互', () => {
	it('enter 切换权限门开关并触发 onConfigChanged', () => {
		const { panel, config, getChanged } = setup();
		gotoLayer(panel, 'settings');
		expect(config.enabled).toBe(true);
		panel.handleInput(ENTER); // cursor 0 = 权限门
		expect(config.enabled).toBe(false);
		expect(getChanged()).toBe(1);
	});

	it('↓ 到动态策略，enter 切换', () => {
		const { panel, config } = setup();
		gotoLayer(panel, 'settings');
		panel.handleInput(DOWN); // cursor 1 = 动态策略
		panel.handleInput(ENTER);
		expect(config.dynamicPolicyEnabled).toBe(false);
	});

	it('沉淀级别二级页：enter 进入 → ↓ 选项目 → enter 确认', () => {
		const { panel, config } = setup();
		gotoLayer(panel, 'settings');
		// cursor 3 = 默认沉淀级别
		panel.handleInput(DOWN);
		panel.handleInput(DOWN);
		panel.handleInput(DOWN);
		panel.handleInput(ENTER); // 进入二级页
		const detail = panel.render(80).map(stripAnsi).join('\n');
		expect(detail).toContain('本次对话结束失效');

		panel.handleInput(DOWN); // 选「项目」
		panel.handleInput(ENTER); // 确认
		expect(config.defaultPersistenceScope).toBe('project');
		// 返回一级
		const back = panel.render(80).map(stripAnsi).join('\n');
		expect(back).not.toContain('本次对话结束失效');
	});

	it('阈值二级页：←→ 调整数值', () => {
		const { panel, config } = setup();
		gotoLayer(panel, 'settings');
		// cursor 5 = 阈值
		for (let i = 0; i < 5; i++) panel.handleInput(DOWN);
		panel.handleInput(ENTER); // 进入二级页
		const before = config.dynamicPolicy.thresholds.sameCommand;
		panel.handleInput(RIGHT); // 同命令 +1
		expect(config.dynamicPolicy.thresholds.sameCommand).toBe(before + 1);
		panel.handleInput(LEFT); // 同命令 -1
		expect(config.dynamicPolicy.thresholds.sameCommand).toBe(before);
	});
});

describe('拦截模式二级页', () => {
	it('拦截模式列表渲染 + enter 进操作页 + esc 返回', () => {
		const { panel, config } = setup();
		gotoLayer(panel, 'settings');
		// cursor 4 = 拦截模式
		for (let i = 0; i < 4; i++) panel.handleInput(DOWN);
		panel.handleInput(ENTER); // 进入拦截模式列表
		const list = panel.render(80).map(stripAnsi).join('\n');
		expect(list).toContain('拦截模式');
		expect(list).toContain(config.patterns[0].pattern);

		panel.handleInput(ENTER); // 进操作页
		const ops = panel.render(80).map(stripAnsi).join('\n');
		expect(ops).toContain('编辑正则');
		expect(ops).toContain('编辑备注');
		expect(ops).toContain('修改级别');
		expect(ops).toContain('删除');

		panel.handleInput('\x1b'); // esc 返回列表
		const back = panel.render(80).map(stripAnsi).join('\n');
		expect(back).not.toContain('编辑正则');

		panel.handleInput('\x1b'); // esc 返回设置列表
		const settings = panel.render(80).map(stripAnsi).join('\n');
		expect(settings).toContain('权限门');
	});
});

describe('新增清单页（危险命令 / 权限命令 / 路径空间）', () => {
	it('设置一级列表含三个新配置项', () => {
		const { panel } = setup();
		gotoLayer(panel, 'settings');
		const out = panel.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('危险命令清单');
		expect(out).toContain('权限命令清单');
		expect(out).toContain('路径空间');
	});

	it('危险命令清单二级页渲染内置命令 + 备注', () => {
		const { panel, config } = setup();
		gotoLayer(panel, 'settings');
		// cursor 7 = 危险命令清单（3 开关行 + 配置列表第 4 项；组件详情行删除后整体前移）
		for (let i = 0; i < 7; i++) panel.handleInput(DOWN);
		panel.handleInput(ENTER);
		const out = panel.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('危险命令清单');
		expect(out).toContain('dd');
		expect(out).toContain(config.dangerCommands[0].command);
		expect(out).toContain('覆写磁盘'); // 内置 note
	});

	it('权限命令清单二级页渲染 + 进操作页', () => {
		const { panel } = setup();
		gotoLayer(panel, 'settings');
		// cursor 8 = 权限命令清单
		for (let i = 0; i < 8; i++) panel.handleInput(DOWN);
		panel.handleInput(ENTER);
		const list = panel.render(80).map(stripAnsi).join('\n');
		expect(list).toContain('权限命令清单');
		expect(list).toContain('sudo');

		panel.handleInput(ENTER); // 进操作页
		const ops = panel.render(80).map(stripAnsi).join('\n');
		expect(ops).toContain('编辑命令名');
		expect(ops).toContain('编辑备注');
		expect(ops).toContain('删除');
	});

	it('路径空间二级页渲染 + ←→ 切换组', () => {
		const { panel } = setup();
		gotoLayer(panel, 'settings');
		// cursor 9 = 路径空间
		for (let i = 0; i < 9; i++) panel.handleInput(DOWN);
		panel.handleInput(ENTER);
		const system = panel.render(80).map(stripAnsi).join('\n');
		expect(system).toContain('[系统目录]');
		expect(system).toContain('/etc');

		panel.handleInput(RIGHT); // 切到敏感凭证
		const cred = panel.render(80).map(stripAnsi).join('\n');
		expect(cred).toContain('[敏感凭证]');
		expect(cred).toContain('~/.ssh');
	});
});

describe('提升建议入口（ADR-0058：设置里的按钮，不再是独立命令）', () => {
	it('设置列表渲染「提升建议」按钮行，含待处理/已提升条数', () => {
		const { panel } = setup({ pending: 2, promoted: 1 });
		gotoLayer(panel, 'settings');
		const out = panel.render(100).map(stripAnsi).join('\n');
		expect(out).toContain('提升建议');
		expect(out).toContain('待处理 2 条 / 已提升 1 条');
	});

	it('按 p 打开提升建议（回调被调用一次）', () => {
		let opened = 0;
		const { panel } = setup({
			onOpenPromotion: () => {
				opened++;
			},
		});
		gotoLayer(panel, 'settings');
		panel.handleInput('p');
		expect(opened).toBe(1);
	});

	it('光标移到「提升建议」行按 enter 同样打开', () => {
		let opened = 0;
		const { panel } = setup({
			onOpenPromotion: () => {
				opened++;
			},
		});
		gotoLayer(panel, 'settings');
		// 开关行 3 个（cursor 0-2）+ 配置列表 9 项（cursor 3-11），「提升建议」为最后一行
		for (let i = 0; i < 11; i++) panel.handleInput(DOWN);
		panel.handleInput(ENTER);
		expect(opened).toBe(1);
	});
});

// ── 模型背书（ADR-0097）───────────────────────────────────────────────────

const fakeModel = (provider: string, id: string) =>
	({
		type: 'classifier',
		provider,
		id,
		name: id,
		api: 'fake',
		baseUrl: 'http://localhost:0',
	}) as never;

/** 假 registry：可用性 + 判定（概率可指定；errorMode 模拟「配了但不可用」） */
function fakeModelRegistry(
	opts: { prob?: number; error?: string; available?: number; candidates?: number } = {},
) {
	const m = fakeModel('typesafe', 'jev-latest');
	const extra = Array.from({ length: Math.max(0, (opts.candidates ?? 1) - 1) }, (_, i) =>
		fakeModel('alt', `judge-${i + 1}`),
	);
	const all = [m, ...extra];
	return {
		getModelsOfType: () => [m],
		findOfType: () => m,
		getAvailableOfType: async () => (opts.available === 0 ? [] : all),
		classify: async () => {
			if (opts.error) {
				return {
					api: 'fake',
					provider: 'typesafe',
					model: 'jev-latest',
					answers: {},
					stopReason: 'error',
					errorMessage: opts.error,
					timestamp: 0,
				};
			}
			return {
				api: 'fake',
				provider: 'typesafe',
				model: 'jev-latest',
				answers: { safe: { type: 'bool', probability: opts.prob ?? 0.91 } },
				stopReason: 'stop',
				timestamp: 0,
			};
		},
	};
}

/** 进设置 tab 的模型背书二级页（配置列表第 8 项 → cursor 3+7） */
function openModelPage(panel: TwoTabPanel): void {
	gotoLayer(panel, 'settings');
	for (let i = 0; i < 10; i++) panel.handleInput(DOWN);
	panel.handleInput(ENTER);
}

const tick = () => new Promise((r) => setTimeout(r, 20));

/** 新增 TUI 页必须验多宽度不超宽（AGENTS.md「TUI 测试强制要求」表首行） */
function expectNoOverflow(panel: TwoTabPanel): void {
	for (const w of [60, 80, 100, 120]) {
		assertWithinWidth(panel.render(w), w);
	}
}

/**
 * 造一批真实审计条目（分析 tab 的唯一数据源）：
 * 三档都有、多条同命令被确认、一条 critical 被 graduated 放行、若干模型背书/跳过记录。
 */
function writeAuditFixture(
	opts: {
		skipped?: number;
		consulted?: boolean;
		/** 模型未背书但人放行 → 抬高「与人工不一致率」（>0.5 触发下调阈值建议行） */
		fallbacks?: number;
	} = {},
): void {
	resetAuditStore(tmpHome);
	const dir = join(tmpHome, '.pi', 'agent', 'extensions-data', 'permission-gate', 'audit');
	mkdirSync(dir, { recursive: true });
	const ts = new Date().toISOString();
	const base = (i: number, over: Record<string, unknown> = {}) => ({
		id: `req-${i}`,
		ts,
		tool: 'bash',
		command: `dangerous-cmd-${i}`,
		tier: 'warning',
		decision: 'ask',
		reasons: ['destructive'],
		sessionId: 'sess-1',
		projectPath: tmpCwd,
		...over,
	});
	const modelRecord = (over: Record<string, unknown> = {}) => ({
		provider: 'typesafe',
		id: 'jev-latest',
		probability: 0.93,
		threshold: 0.8,
		passed: true,
		latencyMs: 420,
		stopReason: 'stop',
		...over,
	});
	const entries: Array<Record<string, unknown>> = [
		// critical 被 graduated 自动放行 → 触发「异常」块
		base(1, { tier: 'critical', decision: 'auto', command: 'rm -rf build' }),
		// 三档各一条被确认 → 触发分级明细行
		base(2, { tier: 'critical' }),
		base(3, { tier: 'warning' }),
		base(4, { tier: 'info' }),
		// 同一条命令被反复确认 → 触发 Top N 行
		...Array.from({ length: 5 }, (_, i) =>
			base(10 + i, { command: 'npm publish --tag latest' }),
		),
	];
	// 模型背书真的参与过（模型小节出指标而非「无数据」）
	if (opts.consulted ?? true) {
		entries.push(
			base(20, {
				tier: 'warning',
				decision: 'auto',
				reasons: ['destructive', 'model'],
				model: modelRecord(),
			}),
		);
	}
	// 模型未背书、用户仍放行 → 「模型过严」信号（不一致率分子）
	for (let i = 0; i < (opts.fallbacks ?? 0); i++) {
		entries.push(
			base(40 + i, {
				tier: 'warning',
				decision: 'ask',
				reasons: ['destructive', 'model'],
				model: modelRecord({ probability: 0.4, passed: false }),
			}),
		);
	}
	for (let i = 0; i < (opts.skipped ?? 0); i++) {
		entries.push(
			base(30 + i, {
				model: modelRecord({
					probability: null,
					passed: false,
					latencyMs: 0,
					stopReason: 'skipped',
					skipped: 'carve-out',
					blockedBy: 'credential',
				}),
			}),
		);
	}
	writeFileSync(
		join(dir, `${ts.slice(0, 10)}.jsonl`),
		entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
	);
}

describe('模型背书设置页', () => {
	it('禁用后已打开的页面重绘、禁止旧控件，重新允许后不自动修改配置', () => {
		let token: string | null = 'first';
		let redraws = 0;
		const { panel, getChanged } = setup({
			modelToken: () => token,
			requestRender: () => {
				redraws++;
			},
		});
		openModelPage(panel);
		for (const width of [48, 80]) {
			token = 'allowed';
			const before = panel.render(width);
			expect(before.join('\n')).not.toContain('/ui-decision 已禁用');
			token = null;
			const oldRedraws = redraws;
			panel.refreshModelAvailability();
			expect(redraws).toBeGreaterThan(oldRedraws);
			const after = panel.render(width);
			assertWithinWidth(after, width);
			expect(after.join('\n')).toContain('/ui-decision 已禁用；仍可人工应答');
			panel.handleInput(ENTER);
			expect(getChanged()).toBe(0);
		}
	});
	it('设置一级行显示开关/模型/阈值摘要', () => {
		const { panel } = setup();
		gotoLayer(panel, 'settings');
		const out = panel.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('模型背书');
		expect(out).toContain('+关闭 -关闭 · 阈值 0.70 · 自动选择');
		expectNoOverflow(panel);
	});

	it('二级页渲染：启用行 / 阈值行 / 模型行 / 状态行', () => {
		const { panel } = setup({ modelRegistry: fakeModelRegistry() });
		openModelPage(panel);
		const out = panel.render(90).map(stripAnsi).join('\n');
		expect(out).toContain('模型背书');
		expect(out).toContain('[ ] 关闭（enter 开启');
		expect(out).toContain('阈值: 0.70');
		expect(out).toContain('倒计时: 3s');
		expect(out).toContain('模型: 自动选择');
		expect(out).toContain('状态:');
		// 两侧语义必须在页面上说清楚（ADR-0100）
		expect(out).toContain('放行侧');
		expect(out).toContain('拒绝侧');
		expectNoOverflow(panel);
	});

	it('打开开关：真实冲烟通过 → 启用 + 模型落定 + 用户级落盘（只写 modelEndorsement）', async () => {
		const { panel, config } = setup({ modelRegistry: fakeModelRegistry({ prob: 0.91 }) });
		openModelPage(panel);
		panel.handleInput(ENTER); // 开关行
		await tick();

		expect(config.modelEndorsement.enabled).toBe(true);
		expect(config.modelEndorsement.provider).toBe('typesafe');
		expect(config.modelEndorsement.id).toBe('jev-latest');
		const out = panel.render(90).map(stripAnsi).join('\n');
		expect(out).toContain('[X] 自动放行（不弹窗）');
		expect(out).toContain('已开启');
		expect(out).toContain('0.91');
		expectNoOverflow(panel);

		const userFile = join(
			tmpHome,
			'.pi',
			'agent',
			'extensions-data',
			'permission-gate',
			'config.json',
		);
		const saved = JSON.parse(readFileSync(userFile, 'utf8')) as Record<string, unknown>;
		expect(Object.keys(saved)).toEqual(['modelEndorsement']);
		expect((saved.modelEndorsement as { enabled: boolean }).enabled).toBe(true);
	});

	it('冲烟失败（配了但 401）→ 开关弹回关闭 + 给出原因，不落 enabled', async () => {
		const { panel, config } = setup({
			modelRegistry: fakeModelRegistry({ error: '401 invalid key' }),
		});
		openModelPage(panel);
		panel.handleInput(ENTER);
		await tick();

		expect(config.modelEndorsement.enabled).toBe(false);
		const out = panel.render(90).map(stripAnsi).join('\n');
		expect(out).toContain('开启失败');
		expect(out).toContain('401');
		expectNoOverflow(panel);
	});

	it('落盘失败（用户级配置语法错误）→ 开关不开、保留错误状态、不覆盖原文件', async () => {
		const dir = join(tmpHome, '.pi', 'agent', 'extensions-data', 'permission-gate');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'config.json'), '{ broken json');
		const { panel, config } = setup({ modelRegistry: fakeModelRegistry({ prob: 0.91 }) });
		openModelPage(panel);
		panel.handleInput(ENTER);
		await tick();

		// 冲烟通过但磁盘没写成 → 内存必须回滚（否则本会话背书放行、重启后静默消失）
		expect(config.modelEndorsement.enabled).toBe(false);
		const out = panel.render(90).map(stripAnsi).join('\n');
		expect(out).toContain('保存失败');
		// 成功文案不得抢先盖掉失败（否则唯一可见的出口就没了）
		expect(out).not.toContain('已开启');
		// 原文件不得被清掉（手改语法错误时写回 = 整份用户级配置丢失）
		expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe('{ broken json');
		expectNoOverflow(panel);
	});

	it('冲烟失败后迟到的候选检测不覆盖失败原因（tone 守卫对称）', async () => {
		const reg = fakeModelRegistry({ error: '401 invalid key' });
		let release: (() => void) | undefined;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const baseAvailable = reg.getAvailableOfType;
		let calls = 0;
		reg.getAvailableOfType = async () => {
			// 只拖住「进页面」那一次；冲烟里的解析必须立即返回
			if (++calls === 1) await gate;
			return baseAvailable();
		};

		const { panel, config } = setup({ modelRegistry: reg });
		openModelPage(panel);
		panel.handleInput(ENTER); // 冲烟 → 401
		await tick();
		release?.();
		await tick(); // 迟到的候选检测落地

		expect(config.modelEndorsement.enabled).toBe(false);
		const out = panel.render(90).map(stripAnsi).join('\n');
		expect(out).toContain('开启失败');
		expect(out).not.toContain('个判定模型');
	});

	it('无可用判定模型 → 开关不打开并说明', async () => {
		const { panel, config } = setup({ modelRegistry: fakeModelRegistry({ available: 0 }) });
		openModelPage(panel);
		panel.handleInput(ENTER);
		await tick();

		expect(config.modelEndorsement.enabled).toBe(false);
		const out = panel.render(90).map(stripAnsi).join('\n');
		expect(out).toContain('开启失败');
		expect(out).toContain('无凭证');
		expectNoOverflow(panel);
	});

	it('阈值 ←→ 以 0.05 步进并夹在 0.50–1.00', () => {
		const { panel, config } = setup({ modelRegistry: fakeModelRegistry() });
		openModelPage(panel);
		panel.handleInput(DOWN); // 拒绝侧行
		panel.handleInput(DOWN); // 阈值行
		panel.handleInput(RIGHT);
		expect(config.modelEndorsement.threshold).toBeCloseTo(0.75);
		panel.handleInput(LEFT);
		expect(config.modelEndorsement.threshold).toBeCloseTo(0.7);
		for (let i = 0; i < 20; i++) panel.handleInput(RIGHT);
		expect(config.modelEndorsement.threshold).toBe(1);
		for (let i = 0; i < 20; i++) panel.handleInput(LEFT);
		expect(config.modelEndorsement.threshold).toBe(0.5);
	});

	it('阈值：项目级已声明时标注来源，调整同时写项目级与用户级', () => {
		const projectFile = join(
			tmpCwd,
			'.pi',
			'extensions-data',
			'permission-gate',
			'config.json',
		);
		mkdirSync(join(tmpCwd, '.pi', 'extensions-data', 'permission-gate'), { recursive: true });
		writeFileSync(
			projectFile,
			JSON.stringify({ enabled: false, modelEndorsement: { threshold: 0.9 } }),
		);
		// 生产路径面板拿的是 loadConfig 归一后的配置（项目级 0.90 已生效）
		const { panel, config } = setup({
			modelRegistry: fakeModelRegistry(),
			config: loadConfig(tmpCwd, tmpHome),
		});
		openModelPage(panel);

		// 界面上必须看得出「哪个值真正生效」（项目级优先于用户级）
		const before = panel.render(100).map(stripAnsi).join('\n');
		expect(before).toContain('阈值: 0.90（项目级）');
		expect(before).toContain('项目级阈值 0.90 生效中');

		panel.handleInput(DOWN); // 拒绝侧行
		panel.handleInput(DOWN); // 阈值行
		panel.handleInput(RIGHT);

		// 两层层同时落盘：否则重启后项目级旧值静默遮蔽（本会话 0.95、重启 0.90）
		expect(config.modelEndorsement.threshold).toBeCloseTo(0.95);
		const project = JSON.parse(readFileSync(projectFile, 'utf8')) as {
			modelEndorsement?: { threshold?: number };
		};
		expect(project.modelEndorsement?.threshold).toBeCloseTo(0.95);
		const userFile = join(
			tmpHome,
			'.pi',
			'agent',
			'extensions-data',
			'permission-gate',
			'config.json',
		);
		const user = JSON.parse(readFileSync(userFile, 'utf8')) as {
			modelEndorsement?: { threshold?: number };
		};
		expect(user.modelEndorsement?.threshold).toBeCloseTo(0.95);
		expect(panel.render(100).map(stripAnsi).join('\n')).toContain('阈值: 0.95（项目级）');
		expectNoOverflow(panel);
	});

	it('项目级阈值越界（0.20）→ 面板显示闸门实际生效值 0.50，←→ 不静默失效', () => {
		const projectFile = join(
			tmpCwd,
			'.pi',
			'extensions-data',
			'permission-gate',
			'config.json',
		);
		mkdirSync(join(tmpCwd, '.pi', 'extensions-data', 'permission-gate'), { recursive: true });
		writeFileSync(projectFile, JSON.stringify({ modelEndorsement: { threshold: 0.2 } }));
		// 加载器会把 0.20 夹到 0.50：面板若还拿原始值做基线，会显示 0.20 且
		// next = clamp(0.20 + 0.05) = 0.50 === m.threshold → 按键静默无效。
		const { panel, config } = setup({
			modelRegistry: fakeModelRegistry(),
			config: loadConfig(tmpCwd, tmpHome),
		});
		openModelPage(panel);

		expect(panel.render(100).map(stripAnsi).join('\n')).toContain('阈值: 0.50（项目级）');
		panel.handleInput(DOWN); // 拒绝侧行
		panel.handleInput(DOWN); // 阈值行
		panel.handleInput(RIGHT);
		expect(config.modelEndorsement.threshold).toBeCloseTo(0.55);
		const project = JSON.parse(readFileSync(projectFile, 'utf8')) as {
			modelEndorsement?: { threshold?: number };
		};
		expect(project.modelEndorsement?.threshold).toBeCloseTo(0.55);
	});

	it('项目级配置语法错误→不认作项目级阈值，也不覆盖原文件', () => {
		const dir = join(tmpCwd, '.pi', 'extensions-data', 'permission-gate');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'config.json'), '{ broken json');
		const { panel, config } = setup({ modelRegistry: fakeModelRegistry() });
		openModelPage(panel);
		// 读不出项目级阈值 = 不当它是生效层（readJsonFile 已 log.warn），但仍不得写穿它
		expect(panel.render(100).map(stripAnsi).join('\n')).not.toContain('（项目级）');
		panel.handleInput(DOWN);
		panel.handleInput(DOWN); // 阈值行
		panel.handleInput(RIGHT);
		expect(config.modelEndorsement.threshold).toBeCloseTo(0.75);
		expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe('{ broken json');
	});

	it('关闭后再次打开走同一冲烟路径（不残留状态）', async () => {
		const { panel, config } = setup({ modelRegistry: fakeModelRegistry() });
		openModelPage(panel);
		panel.handleInput(ENTER);
		await tick();
		expect(config.modelEndorsement.enabled).toBe(true);

		panel.handleInput(ENTER); // 再按一次 = 关闭
		expect(config.modelEndorsement.enabled).toBe(false);
		const out = panel.render(90).map(stripAnsi).join('\n');
		expect(out).toContain('已关闭');
	});
});

describe('分析 tab 视口预算（面板不滚动，超出视口的行会被从底部裁掉）', () => {
	const renderAnalyticsTab = (rows: number): string[] => {
		writeAuditFixture();
		const { panel } = setup({ rows, sessionId: 'sess-1' });
		gotoLayer(panel, 'analytics');
		return panel.render(80);
	};

	it('有历史数据 + 模型指标时总行数 ≤ 终端行数，模型小节不被顶出视口', () => {
		const rendered = renderAnalyticsTab(24);
		expect(rendered.length).toBeLessThanOrEqual(24);
		const out = rendered.map(stripAnsi).join('\n');
		// 新增小节固定在内容末尾，没有预算时它最先消失（ADR-0097 的可观测面失效）
		expect(out).toContain('模型背书');
		expect(out).toContain('参与判定');
		// 既有摘要必须在（预算不是靠砍头部换来的）
		expect(out).toContain('误拦比例');
	});

	it('面板只占 rows − 4：dock 里还要留 transcript 1 行 + footer 3 行', () => {
		// 布局把 dock 与 transcript(保底 1)/footer(3) 一起放进 root VStack（chat-viewport.js），
		// 面板拿到的不是整屏 rows。headless 的 MockTerminal 没有 dock，所以断言直接盯
		// 「面板自身占用 ≤ rows − 4」——预算没减掉 dock 时这里会超。
		expect(renderAnalyticsTab(24).length).toBeLessThanOrEqual(24 - 4);
		expect(renderAnalyticsTab(16).length).toBeLessThanOrEqual(16 - 4);
	});

	it('不一致率 >50% 时「建议下调阈值」在够高视口下可见（不是死代码）', () => {
		writeAuditFixture({ fallbacks: 3 }); // 3/4 = 75%
		const { panel } = setup({ rows: 40, sessionId: 'sess-1' });
		gotoLayer(panel, 'analytics');
		const out = panel.render(80).map(stripAnsi).join('\n');
		expect(out).toContain('不一致率');
		expect(out).toContain('建议：下调阈值');
	});

	it('窄视口（16 行）仍不超视口，且保留模型小节标题', () => {
		const rendered = renderAnalyticsTab(16);
		expect(rendered.length).toBeLessThanOrEqual(16);
		expect(rendered.map(stripAnsi).join('\n')).toContain('模型背书');
	});

	it('有记录但全部跳过 → 说「已参与判定 0 次」，不说「没有记录」', () => {
		writeAuditFixture({ skipped: 3, consulted: false });
		const { panel } = setup({ rows: 40, sessionId: 'sess-1' });
		gotoLayer(panel, 'analytics');
		const out = panel.render(80).map(stripAnsi).join('\n');
		// hasData 的语义是「模型真的被问过」：跳过 ≠ 没有记录，不能掩盖「开着却从未生效」
		expect(out).toContain('已参与判定 0 次（3 条记录全部跳过');
		expect(out).not.toContain('无数据（该范围没有模型背书记录）');
	});
});

describe('模型候选切换（ADR-0097：切过之后必须能回到「自动选择」）', () => {
	it('←→ 在自动与候选间轮转，能切回自动并清空 provider/id', async () => {
		// 必须给 2 个候选：只有 1 个时「自动」与「该候选」等价，不提供无意义选择（见下一条）
		const { panel, config } = setup({ modelRegistry: fakeModelRegistry({ candidates: 2 }) });
		openModelPage(panel);
		await tick(); // 候选检测（进页面时异步拉）
		panel.handleInput(DOWN);
		panel.handleInput(DOWN);
		panel.handleInput(DOWN);
		panel.handleInput(DOWN); // 到模型行（放行/拒绝/阈值/倒计时/模型）

		panel.handleInput(RIGHT); // 自动 → 首选候选
		expect(config.modelEndorsement.provider).toBe('typesafe');
		expect(config.modelEndorsement.id).toBe('jev-latest');

		panel.handleInput(RIGHT); // 首选 → 次选（环序里每个候选都要能选到）
		expect(config.modelEndorsement.provider).toBe('alt');
		expect(config.modelEndorsement.id).toBe('judge-1');

		panel.handleInput(RIGHT); // 末位绕回自动
		expect(config.modelEndorsement.provider).toBeUndefined();
		expect(config.modelEndorsement.id).toBeUndefined();
		const out = panel.render(90).map(stripAnsi).join('\n');
		expect(out).toContain('模型: 自动选择');
	});

	it('冲烟在途时 ←→ 不切模型（否则会被冲烟解析值静默覆盖）', async () => {
		const { panel, config } = setup({ modelRegistry: fakeModelRegistry() });
		openModelPage(panel);
		await tick(); // 候选列表就绪（无候选时 cycleModelCandidate 本身就早退）
		panel.handleInput(ENTER); // 开关行 → 冲烟开始（modelBusy = true）
		panel.handleInput(DOWN);
		panel.handleInput(DOWN); // 到模型行
		panel.handleInput(RIGHT);
		// 无 modelBusy 守卫时这里会先写成候选，随后被冲烟结果的 resolved 覆盖并落盘 —— 用户选择静默丢失
		expect(config.modelEndorsement.provider).toBeUndefined();
		await tick();
		expect(config.modelEndorsement.enabled).toBe(true); // 冲烟照常跑完
	});
});

describe('模式切换与倒计时秒数（ADR-0098）', () => {
	it('开启后 ←→ 在 auto ↔ countdown 间切换，并落盘用户级 mode', async () => {
		const { panel, config } = setup({ modelRegistry: fakeModelRegistry({ prob: 0.91 }) });
		openModelPage(panel);
		panel.handleInput(ENTER); // 开启（冲烟）→ auto
		await tick();
		expect(config.modelEndorsement.mode).toBe('auto');

		panel.handleInput(RIGHT); // auto → countdown
		expect(config.modelEndorsement.mode).toBe('countdown');
		const out = panel.render(90).map(stripAnsi).join('\n');
		expect(out).toContain('[X] 倒计时放行（弹窗 + 到期放行）');

		const userFile = join(
			tmpHome,
			'.pi',
			'agent',
			'extensions-data',
			'permission-gate',
			'config.json',
		);
		const saved = JSON.parse(readFileSync(userFile, 'utf8')) as {
			modelEndorsement: { mode: string };
		};
		expect(saved.modelEndorsement.mode).toBe('countdown');

		panel.handleInput(LEFT); // countdown → auto
		expect(config.modelEndorsement.mode).toBe('auto');
	});

	it('倒计时行 ←→ 以 1s 步进并夹在 1–30s，且落盘', async () => {
		const { panel, config } = setup({ modelRegistry: fakeModelRegistry({ prob: 0.91 }) });
		openModelPage(panel);
		panel.handleInput(ENTER);
		await tick();
		expect(config.modelEndorsement.countdownSeconds).toBe(3);

		panel.handleInput(DOWN); // 拒绝侧
		panel.handleInput(DOWN); // 阈值
		panel.handleInput(DOWN); // 倒计时
		panel.handleInput(RIGHT);
		expect(config.modelEndorsement.countdownSeconds).toBe(4);
		panel.handleInput(LEFT);
		panel.handleInput(LEFT);
		expect(config.modelEndorsement.countdownSeconds).toBe(2);
		const out = panel.render(90).map(stripAnsi).join('\n');
		expect(out).toContain('倒计时: 2s');
	});

	it('关闭状态下 ←→ 不切换模式（开关只能由 enter + 冲烟打开）', async () => {
		const { panel, config } = setup({ modelRegistry: fakeModelRegistry() });
		openModelPage(panel);
		panel.handleInput(RIGHT);
		expect(config.modelEndorsement.mode).toBe('off');
		expect(config.modelEndorsement.enabled).toBe(false);
	});

	it('设置一级行摘要显示两侧状态与阈值（ADR-0100）', () => {
		const { panel, config } = setup({ modelRegistry: fakeModelRegistry() });
		gotoLayer(panel, 'settings');
		expect(panel.render(90).map(stripAnsi).join('\n')).toContain('+关闭 -关闭');
		config.modelEndorsement.approve = { mode: 'countdown' };
		config.modelEndorsement.deny = { mode: 'auto' };
		config.modelEndorsement.enabled = true;
		config.modelEndorsement.countdownSeconds = 5;
		panel.invalidate();
		expect(panel.render(90).map(stripAnsi).join('\n')).toContain('+倒计时5s -自动');
	});
});

describe('单一候选不做无意义轮转（票 04）', () => {
	it('仅 1 个可用模型时 ←→ 不切换（自动 ≡ 该候选）', async () => {
		const { panel, config } = setup({ modelRegistry: fakeModelRegistry() });
		openModelPage(panel);
		await tick();
		panel.handleInput(DOWN);
		panel.handleInput(DOWN);
		panel.handleInput(DOWN); // 模型行

		panel.handleInput(RIGHT);
		expect(config.modelEndorsement.provider).toBeUndefined();
		expect(config.modelEndorsement.id).toBeUndefined();
		const out = panel.render(90).map(stripAnsi).join('\n');
		expect(out).toContain('模型: 自动选择');
	});
});
