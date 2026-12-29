/**
 * pi-dynamic-pricing — 判定与缩放纯函数、规则编译、面板动作（ADR-0150）。
 *
 * 断言口径都从 ADR/官方规则独立取：边界时刻用手算的 UTC 毫秒，期望倍率按
 * 「高峰原价、其余半价」的白纸规则写死，不重算代码里的分类逻辑。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, readdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import {
	BUILTIN_RULES,
	NO_ID,
	compileRules,
	type RuleSpec,
} from '../../../extensions/auto/pi-dynamic-pricing/rules.js';
import {
	crossWindow,
	judge,
	zoneStamp,
} from '../../../extensions/auto/pi-dynamic-pricing/judge.js';
import { scaleCost } from '../../../extensions/auto/pi-dynamic-pricing/scale.js';
import { createPricingStore } from '../../../extensions/auto/pi-dynamic-pricing/config.js';
import {
	parsePricingArgs,
	tokenizeArgs,
} from '../../../extensions/auto/pi-dynamic-pricing/command-args.js';
import {
	addRule,
	deleteRule,
	editRule,
	toggleRule,
	type DialogUI,
} from '../../../extensions/auto/pi-dynamic-pricing/actions.js';

// 处理器级用例要观察日志与确认框：在模块顶层 mock（vi.mock 会被提升，工厂里只能引用 hoisted 变量）
const mockLogs = vi.hoisted(() => ({ info: [] as string[], warn: [] as string[] }));
// `?` 帮助是 ADR-0150 D10 的判据，面板在这里被无头化，参数必须被记下来才能断言
const mockHelp = vi.hoisted(() => ({
	options: null as null | {
		commands: ReadonlyArray<{ usage: string; description: string; draft?: string }>;
		bind?: (command: { usage: string; description: string }) => { draft?: string };
	},
}));

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({
		info: (message: string) => mockLogs.info.push(message),
		warn: (message: string) => mockLogs.warn.push(message),
		debug: () => {},
		trace: () => {},
		error: () => {},
	}),
}));
vi.mock('@zenone/pi-selector', () => ({
	showConfirmDestructive: vi.fn(async () => true),
	showSelect: vi.fn(),
}));
vi.mock('@zenone/pi-tui-helpers', async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	withPluginHelp: (panel: unknown, options: unknown) => {
		mockHelp.options = options as (typeof mockHelp)['options'];
		return panel;
	},
}));

const { default: dynamicPricing } =
	await import('../../../extensions/auto/pi-dynamic-pricing/index.js');
const { showConfirmDestructive } = await import('@zenone/pi-selector');

/** 北京时间 → epoch 毫秒（用例里全部按北京时间写，与规则的 Asia/Shanghai 同口径） */
const beijing = (y: number, m: number, d: number, h = 0, mi = 0): number =>
	Date.UTC(y, m - 1, d, h - 8, mi);

const subject = { model: 'deepseek-v4.1-flash', provider: 'cli-proxy-api' };

function compile(overrides: Parameters<typeof compileRules>[0] = {}) {
	return compileRules({ builtin: BUILTIN_RULES, ...overrides });
}

describe('judge — 时段边界（北京时间，左闭右开）', () => {
	const rules = compile().rules;

	it('11:59 属高峰原价', () => {
		const verdict = judge(beijing(2026, 12, 9, 11, 59), subject, rules);
		expect(verdict.matched).toBe(true);
		expect(verdict.matched && verdict.factor).toBe(1);
		expect(verdict.matched && verdict.reason).toBe('peak-window');
	});

	it('12:00 整已落入空闲（右开）', () => {
		const verdict = judge(beijing(2026, 12, 9, 12, 0), subject, rules);
		expect(verdict.matched && verdict.factor).toBe(0.5);
		expect(verdict.matched && verdict.reason).toBe('outside-window');
	});

	it('14:00 整回到高峰（左闭）', () => {
		const verdict = judge(beijing(2026, 12, 9, 14, 0), subject, rules);
		expect(verdict.matched && verdict.factor).toBe(1);
	});

	it('18:00 整已落入空闲（右开）', () => {
		const verdict = judge(beijing(2026, 12, 9, 18, 0), subject, rules);
		expect(verdict.matched && verdict.factor).toBe(0.5);
	});
});

describe('judge — 周末与节假日', () => {
	const rules = compile().rules;

	it('周六工作时段按空闲计', () => {
		const verdict = judge(beijing(2026, 12, 12, 10, 0), subject, rules);
		expect(verdict.matched && verdict.factor).toBe(0.5);
		expect(verdict.matched && verdict.reason).toBe('weekday-not-listed');
	});

	// 元旦 / 劳动节 / 国庆各取一天，都落在工作日 10:00（本来判高峰），命中 holidays 即整日空闲
	for (const [label, month, day] of [
		['元旦（01-01 周四）', 1, 1],
		['劳动节（05-01 周五）', 5, 1],
		['国庆（10-02 周五）', 10, 2],
	] as const) {
		it(`公历固定假日 ${label} 按空闲计`, () => {
			const verdict = judge(beijing(2026, month, day, 10, 0), subject, rules);
			expect(verdict.matched && verdict.factor).toBe(0.5);
			expect(verdict.matched && verdict.reason).toBe('holiday');
		});
	}

	it('显式日期数组可补农历节日', () => {
		const custom: RuleSpec = {
			id: 'promo-lunar',
			kind: 'time-window',
			match: { model: 'deepseek' },
			factor: 0.5,
			windows: [[9 * 60, 12 * 60]],
			weekdays: [1, 2, 3, 4, 5],
			holidays: ['2027-03-15'],
		};
		const compiled = compile({ builtin: [], custom: [custom] }).rules;
		const verdict = judge(beijing(2027, 3, 15, 10, 0), subject, compiled);
		expect(verdict.matched && verdict.factor).toBe(0.5);
		expect(verdict.matched && verdict.reason).toBe('holiday');
	});
});

describe('judge — 时区独立于进程 TZ', () => {
	it('规则声明的 UTC 与原价窗口 01:00-04:00 在 02:00Z 命中高峰', () => {
		const custom: RuleSpec = {
			id: 'utc-rule',
			kind: 'time-window',
			match: { model: 'any-model' },
			factor: 0.5,
			timeZone: 'UTC',
			windows: [[60, 240]],
			weekdays: [1, 2, 3, 4, 5],
			holidays: [],
		};
		const compiled = compile({ custom: [custom] }).rules;
		const twoAmUtc = Date.UTC(2026, 11, 9, 2, 0); // 周三
		const verdict = judge(twoAmUtc, { model: 'any-model' }, compiled);
		expect(verdict.matched && verdict.factor).toBe(1);
		// 同一时刻按北京时间（10:00）在同一个 UTC 规则下是窗外 → 空闲
		expect(zoneStamp(twoAmUtc, 'UTC').hour).toBe(2);
		expect(zoneStamp(twoAmUtc, 'Asia/Shanghai').hour).toBe(10);
	});
});

describe('judge — first-match 与规则种类', () => {
	it('内置优先于自定义：都匹配 deepseek 时取内置的 0.5', () => {
		const custom: RuleSpec = {
			id: 'custom-082',
			kind: 'always',
			match: { model: 'deepseek' },
			factor: 0.8,
		};
		const compiled = compile({ custom: [custom] }).rules;
		const verdict = judge(beijing(2026, 12, 9, 10, 0), subject, compiled);
		expect(verdict.matched && verdict.ruleId).toBe('deepseek-time-of-day');
		expect(verdict.matched && verdict.factor).toBe(1);
	});

	it('date-range 区间外不表态，让给下一条 always', () => {
		const range: RuleSpec = {
			id: 'promo',
			kind: 'date-range',
			match: { model: 'promo-model' },
			factor: 0.6,
			from: '2026-12-01',
			to: '2026-12-05',
		};
		const always: RuleSpec = {
			id: 'batch',
			kind: 'always',
			match: { model: 'promo-model' },
			factor: 0.8,
		};
		const compiled = compile({ custom: [range, always] }).rules;
		const subjectOf = { model: 'promo-model' };

		const inRange = judge(beijing(2026, 12, 3, 10, 0), subjectOf, compiled);
		expect(inRange.matched && inRange.ruleId).toBe('promo');
		expect(inRange.matched && inRange.factor).toBe(0.6);

		const outOfRange = judge(beijing(2026, 12, 9, 10, 0), subjectOf, compiled);
		expect(outOfRange.matched && outOfRange.ruleId).toBe('batch');
		expect(outOfRange.matched && outOfRange.factor).toBe(0.8);
	});

	it('provider 过滤生效；未命中返回 matched:false', () => {
		const custom: RuleSpec = {
			id: 'only-proxy',
			kind: 'always',
			match: { model: 'gpt-x', provider: 'cli-proxy-api' },
			factor: 0.5,
		};
		const compiled = compile({ builtin: [], custom: [custom] }).rules;
		expect(
			judge(beijing(2026, 12, 9, 10, 0), { model: 'gpt-x', provider: 'openai' }, compiled),
		).toEqual({
			matched: false,
		});
		expect(
			judge(
				beijing(2026, 12, 9, 10, 0),
				{ model: 'gpt-x', provider: 'cli-proxy-api' },
				compiled,
			).matched,
		).toBe(true);
	});
});

describe('compileRules — 坏规则 fail-open', () => {
	it('factor 越界、非法正则、未知时区、from>to 都被剔除并留 problem', () => {
		const bad: RuleSpec[] = [
			{ id: 'f2', kind: 'always', match: { model: 'm' }, factor: 2 },
			{ id: 'f0', kind: 'always', match: { model: 'm' }, factor: 0 },
			{ id: 're', kind: 'always', match: { model: '(' }, factor: 0.5 },
			{
				id: 'tz',
				kind: 'time-window',
				match: { model: 'm' },
				factor: 0.5,
				timeZone: 'Mars/Olympus',
				windows: [[0, 60]],
			},
			{
				id: 'range',
				kind: 'date-range',
				match: { model: 'm' },
				factor: 0.5,
				from: '2026-12-10',
				to: '2026-12-01',
			},
		];
		const { rules, problems } = compile({ builtin: [], custom: bad });
		expect(rules).toHaveLength(0);
		expect(problems.map((p) => p.id).sort()).toEqual(['f0', 'f2', 'range', 're', 'tz']);
	});

	it('disabled 列表同时作用于内置与自定义规则', () => {
		const custom: RuleSpec = { id: 'mine', kind: 'always', match: { model: 'x' }, factor: 0.5 };
		const { rules } = compile({ custom: [custom], disabled: ['deepseek-time-of-day', 'mine'] });
		expect(rules.map((r) => r.id)).toEqual([]);
	});

	it('重复 id 只保留第一条', () => {
		const a: RuleSpec = { id: 'dup', kind: 'always', match: { model: 'a' }, factor: 0.5 };
		const b: RuleSpec = { id: 'dup', kind: 'always', match: { model: 'b' }, factor: 0.9 };
		const { rules, problems } = compile({ builtin: [], custom: [a, b] });
		expect(rules).toHaveLength(1);
		expect(rules[0]?.factor).toBe(0.5);
		expect(problems.some((p) => p.id === 'dup')).toBe(true);
	});
});

describe('scaleCost — 分项与 total 自洽', () => {
	it('折半后 total 等于分项之和', () => {
		const cost = { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0, total: 1.506 };
		const scaled = scaleCost(cost, 0.5);
		expect(scaled.input).toBe(0.15);
		expect(scaled.output).toBe(0.6);
		expect(scaled.cacheRead).toBe(0.003);
		expect(scaled.cacheWrite).toBe(0);
		expect(scaled.total).toBe(0.753);
	});

	it('factor=1 原样返回（不返回替换的依据）', () => {
		const cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 };
		expect(scaleCost(cost, 1)).toBe(cost);
	});

	it('重算 total 后不再声称「服务商实报」（totalFromProvider 是布尔标志，不是金额）', () => {
		const cost = {
			input: 0.3,
			output: 1.2,
			cacheRead: 0.006,
			cacheWrite: 0,
			total: 1.51,
			totalFromProvider: true,
		};
		const scaled = scaleCost(cost, 0.5);
		expect(scaled.total).toBe(0.753);
		// 折后 total 已按分项重算 = 目录估算，标志必须消失（豁免“缺席即估算”）
		expect('totalFromProvider' in scaled).toBe(false);
	});

	it('分项缺失时缺失项按 0 计入求和，total 仍等于四分项之和（C3 恒真）', () => {
		// 手写/非目录来源的 cost 可能缺分项。回落到 `total × factor` 会让 total
		// 与自己声称的成本构成互相矛盾——C3 要求恒等于分项之和，因此缺失项按 0 计。
		const cost = { input: 2, output: 4, total: 100 };
		const scaled = scaleCost(cost, 0.5);
		expect(scaled.input).toBe(1);
		expect(scaled.output).toBe(2);
		expect(scaled.total).toBe(3);
	});
});

describe('面板动作 — 写用户级配置', () => {
	let tmpDir: string;
	let store: ReturnType<typeof createPricingStore>;
	let notices: Array<{ message: string; type?: string }>;
	let answers: Array<string | undefined>;
	let confirms: boolean[];

	const fakeUI = (): DialogUI => ({
		async input() {
			return answers.shift();
		},
		async confirmDestructive() {
			return confirms.shift() ?? false;
		},
		async select(_title, options) {
			answers.shift();
			return options[0];
		},
		notify(message, type) {
			notices.push({ message, type });
		},
	});

	const userFile = () =>
		join(
			tmpDir,
			'home',
			'.pi',
			'agent',
			'extensions-data',
			'pi-dynamic-pricing',
			'config.json',
		);

	/** 项目级层（逐仓库覆盖）：与用户级同名数组会被「整份替换」规则遮住用户级 */
	const projectFile = () =>
		join(tmpDir, 'cwd', '.pi', 'extensions-data', 'pi-dynamic-pricing', 'config.json');

	const writeJson = (file: string, value: unknown): void => {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify(value), 'utf8');
		store.reload();
	};

	const userRules = (): Array<{ id?: string; factor?: number }> =>
		JSON.parse(readFileSync(userFile(), 'utf8')).rules ?? [];

	beforeEach(() => {
		tmpDir = join(tmpdir(), `dynamic-pricing-${randomBytes(4).toString('hex')}`);
		mkdirSync(join(tmpDir, 'home'), { recursive: true });
		mkdirSync(join(tmpDir, 'cwd'), { recursive: true });
		store = createPricingStore({ homeDir: join(tmpDir, 'home'), cwd: join(tmpDir, 'cwd') });
		notices = [];
		answers = [];
		confirms = [];
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it('启停把 id 写进 disabled，再切回则移除', async () => {
		const ui = fakeUI();
		const row = {
			id: 'deepseek-time-of-day',
			builtin: true,
			factor: 0.5,
			match: '/deepseek/',
			disabled: false,
		};
		await toggleRule({ ui, store }, row);
		expect(store.get().disabled).toEqual(['deepseek-time-of-day']);
		await toggleRule({ ui, store }, { ...row, disabled: true });
		expect(store.get().disabled).toEqual([]);
	});

	it('写入只动本次字段，用户自己加的其它键原样保留', async () => {
		writeJson(userFile(), { enabled: true, disabled: [], rules: [], note: 'keep me' });
		await toggleRule(
			{ ui: fakeUI(), store },
			{
				id: 'deepseek-time-of-day',
				builtin: true,
				factor: 0.5,
				match: '/deepseek/',
				disabled: false,
			},
		);
		const written = JSON.parse(readFileSync(userFile(), 'utf8'));
		expect(written.disabled).toEqual(['deepseek-time-of-day']);
		expect(written.note).toBe('keep me');
	});

	it('内置规则拒绝编辑与删除（只提示替代路径）', async () => {
		const ui = fakeUI();
		const row = {
			id: 'deepseek-time-of-day',
			builtin: true,
			factor: 0.5,
			match: '/deepseek/',
			disabled: false,
		};
		await editRule({ ui, store }, row);
		await deleteRule({ ui, store }, row);
		expect(notices.every((n) => n.message.includes('内置规则'))).toBe(true);
		expect(store.get().rules).toEqual([]);
	});

	it('新增规则写入配置，倍率非法则不写', async () => {
		const ui = fakeUI();
		// select→time-window / id / model / factor
		answers = ['ignored-select', 'my-promo', 'deepseek', '0.4'];
		await addRule({ ui, store });
		expect(store.get().rules.map((r) => r.id)).toEqual(['my-promo']);
		expect(JSON.parse(readFileSync(userFile(), 'utf8')).rules[0].factor).toBe(0.4);

		answers = ['ignored-select', 'bad-factor', 'deepseek', '0'];
		await addRule({ ui, store });
		expect(store.get().rules.map((r) => r.id)).toEqual(['my-promo']);
	});

	it('编辑自定义规则的倍率后配置更新', async () => {
		const ui = fakeUI();
		answers = ['ignored-select', 'editable', 'deepseek', '0.5'];
		await addRule({ ui, store });

		const row = {
			id: 'editable',
			builtin: false,
			factor: 0.5,
			match: '/deepseek/',
			disabled: false,
		};
		answers = ['ignored-select', '0.25'];
		await editRule({ ui, store }, row);
		expect(store.get().rules[0]?.factor).toBe(0.25);
	});

	it('删除自定义规则需确认', async () => {
		const ui = fakeUI();
		answers = ['ignored-select', 'gone', 'deepseek', '0.5'];
		await addRule({ ui, store });

		const row = {
			id: 'gone',
			builtin: false,
			factor: 0.5,
			match: '/deepseek/',
			disabled: false,
		};
		confirms = [false];
		await deleteRule({ ui, store }, row);
		expect(store.get().rules).toHaveLength(1);

		confirms = [true];
		await deleteRule({ ui, store }, row);
		expect(store.get().rules).toEqual([]);
	});

	it('删除规则时把它从 disabled 里一并清掉（否则同名新建一出生就停用）', async () => {
		const ui = fakeUI();
		answers = ['ignored-select', 'toggled', 'deepseek', '0.5'];
		await addRule({ ui, store });
		const row = {
			id: 'toggled',
			builtin: false,
			factor: 0.5,
			match: '/deepseek/',
			disabled: false,
		};
		await toggleRule({ ui, store }, row);
		expect(store.get().disabled).toEqual(['toggled']);

		confirms = [true];
		await deleteRule({ ui, store }, row);
		expect(store.get().disabled).toEqual([]);
	});

	it('编辑缺 match 的坏规则不抛异常，且能把模型写回去', async () => {
		const ui = fakeUI();
		// 手写配置：整个 match 缺失（面板会把这一行标成「配置有误」，编辑入口就是从这里进来的）
		store.save(
			{
				enabled: true,
				disabled: [],
				rules: [{ id: 'broken', kind: 'always', factor: 0.5 } as unknown as RuleSpec],
			},
			'user',
		);
		answers = ['deepseek'];
		const selectFn = vi.spyOn(ui, 'select').mockResolvedValue('匹配模型 match.model');
		// 修复前这里会抛 TypeError: Cannot read properties of undefined (reading 'model')
		await editRule(
			{ ui, store },
			{ id: 'broken', builtin: false, factor: 0.5, match: '/(缺失)/', disabled: false },
		);
		selectFn.mockRestore();
		expect((store.get().rules[0] as { match?: { model?: string } }).match?.model).toBe(
			'deepseek',
		);
	});

	it(`读不出 id 的行（${NO_ID}）拒绝启停与删除，不污染配置`, async () => {
		const ui = fakeUI();
		store.save(
			{
				enabled: true,
				disabled: [],
				rules: [{ kind: 'always', match: { model: 'deepseek' }, factor: 0.5 } as RuleSpec],
			},
			'user',
		);
		const row = {
			id: NO_ID,
			builtin: false,
			factor: 0.5,
			match: '/deepseek/',
			disabled: false,
			broken: true,
		};

		await toggleRule({ ui, store }, row);
		expect(store.get().disabled).toEqual([]);

		confirms = [true];
		await deleteRule({ ui, store }, row);
		expect(store.get().rules).toHaveLength(1);
		expect(notices.some((n) => n.message.includes('已删除'))).toBe(false);
		expect(notices.every((n) => n.type === 'error')).toBe(true);
	});

	it('存在项目级 rules 时，一次编辑不把项目规则物化进用户文件、不丢用户级规则', async () => {
		const ui = fakeUI();
		writeJson(userFile(), {
			rules: [{ id: 'user-rule', kind: 'always', match: { model: 'gpt' }, factor: 0.9 }],
		});
		writeJson(projectFile(), {
			rules: [
				{ id: 'repo-promo', kind: 'always', match: { model: 'deepseek' }, factor: 0.3 },
			],
		});

		await toggleRule(
			{ ui, store },
			{
				id: 'deepseek-time-of-day',
				builtin: true,
				factor: 0.5,
				match: '/deepseek/',
				disabled: false,
			},
		);

		// 修复前：用户文件被写进合并结果 —— user-rule 消失、repo-promo 变成全局规则
		expect(userRules().map((r) => r.id)).toEqual(['user-rule']);
		expect(JSON.parse(readFileSync(userFile(), 'utf8')).disabled).toEqual([
			'deepseek-time-of-day',
		]);
	});

	it('项目级声明了同名字段时拒绝写入，并指到项目文件（不谎报「已删除」）', async () => {
		const ui = fakeUI();
		writeJson(projectFile(), {
			rules: [
				{ id: 'repo-promo', kind: 'always', match: { model: 'deepseek' }, factor: 0.3 },
			],
		});
		const row = {
			id: 'repo-promo',
			builtin: false,
			factor: 0.3,
			match: '/deepseek/',
			disabled: false,
		};

		confirms = [true];
		await deleteRule({ ui, store }, row);
		expect(existsSync(userFile())).toBe(false);
		expect(notices.at(-1)?.type).toBe('error');
		expect(notices.at(-1)?.message).toContain('rules');
		expect(notices.at(-1)?.message).toContain(projectFile());

		answers = ['ignored-select', 'fresh', 'deepseek', '0.5'];
		await addRule({ ui, store });
		expect(existsSync(userFile())).toBe(false);

		answers = ['ignored-select', '0.25'];
		await editRule({ ui, store }, row);
		expect(existsSync(userFile())).toBe(false);

		// 启停写的是 `disabled`：项目级声明了它同样会被遮住，不得谎报「已停用」
		writeJson(projectFile(), { disabled: [], rules: [] });
		await toggleRule({ ui, store }, row);
		expect(existsSync(userFile())).toBe(false);
		expect(notices.at(-1)?.message).toContain('disabled');
	});

	it('rules 里有非对象条目时，编辑/删除/新增都不抛 TypeError', async () => {
		const ui = fakeUI();
		writeJson(userFile(), {
			rules: [null, { id: 'good', kind: 'always', match: { model: 'gpt' }, factor: 0.9 }],
		});
		const row = {
			id: 'good',
			builtin: false,
			factor: 0.9,
			match: '/gpt/',
			disabled: false,
		};

		// 编辑：findIndex 不再在 null 上读 id
		answers = ['ignored-select', '0.25'];
		await editRule({ ui, store }, row);
		expect(userRules()[1]?.factor).toBe(0.25);

		// 新增：some(...) 不再在 null 上读 id，且不会被那条 null 挡住
		answers = ['ignored-select', 'fresh', 'gpt', '0.5'];
		await addRule({ ui, store });
		expect(userRules().map((r) => r?.id)).toEqual([undefined, 'good', 'fresh']);

		// 删除：filter 保留看不懂的条目，不误删也不抛
		confirms = [true];
		await deleteRule({ ui, store }, row);
		expect(userRules()).toEqual([null, expect.objectContaining({ id: 'fresh' })]);
	});
});

describe('date-range — 边界含可选时分（ADR-0150 D3）', () => {
	const range = (from: string, to: string): RuleSpec => ({
		id: 'promo',
		kind: 'date-range',
		match: { model: 'deepseek' },
		factor: 0.3,
		from,
		to,
	});

	it('纯日期按「含当日」归一化：起始 00:00、结束 23:59', () => {
		const { rules } = compile({ builtin: [], custom: [range('2026-12-10', '2026-12-12')] });
		expect(rules[0]?.from).toBe('2026-12-10 00:00');
		expect(rules[0]?.to).toBe('2026-12-12 23:59');
	});

	it('带时分的边界精确到分钟', () => {
		const { rules } = compile({
			builtin: [],
			custom: [range('2026-12-10 09:00', '2026-12-12 18:00')],
		});
		const promo = rules[0];
		expect(promo).toBeDefined();
		if (!promo) return;
		expect(judge(beijing(2026, 12, 10, 8, 59), subject, rules).matched).toBe(false);
		expect(judge(beijing(2026, 12, 10, 9, 0), subject, rules).matched).toBe(true);
		expect(judge(beijing(2026, 12, 12, 18, 1), subject, rules).matched).toBe(false);
	});

	it('非法日历（2027-02-30）与非法时分在编译期被剔除', () => {
		const { rules, problems } = compile({
			builtin: [],
			custom: [range('2027-02-30', '2027-03-05'), range('2027-01-01 24:00', '2027-01-02')],
		});
		expect(rules).toHaveLength(0);
		expect(problems).toHaveLength(2);
	});
});

describe('面板动作 — 日期校验与编译校验同一份', () => {
	let tmpDir: string;
	let store: ReturnType<typeof createPricingStore>;
	let notices: Array<{ message: string; type?: string }>;
	let answers: Array<string | undefined>;

	const fakeUI = (): DialogUI => ({
		async input() {
			return answers.shift();
		},
		async confirmDestructive() {
			return true;
		},
		async select(_title, options) {
			answers.shift();
			return options[0];
		},
		notify(message, type) {
			notices.push({ message, type });
		},
	});

	beforeEach(() => {
		tmpDir = join(tmpdir(), `dynamic-pricing-date-${randomBytes(4).toString('hex')}`);
		mkdirSync(join(tmpDir, 'home'), { recursive: true });
		mkdirSync(join(tmpDir, 'cwd'), { recursive: true });
		store = createPricingStore({ homeDir: join(tmpDir, 'home'), cwd: join(tmpDir, 'cwd') });
		notices = [];
		answers = [];
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it('新增不接受不存在的日历日（2027-02-30）', async () => {
		const ui = fakeUI();
		// select→date-range（第二项）需要 select 返回值可控，这里直接按顺序喂：kind 取 options[0]，
		// 因此改用「编辑既有规则」的路径来覆盖 from 校验，新增路径下面单独用 select 桩。
		answers = ['promo', 'deepseek', '0.5', '2027-02-30', '2027-03-05'];
		const selectFn = vi
			.spyOn(ui, 'select')
			.mockResolvedValueOnce('date-range 促销期折扣')
			.mockResolvedValue('ignored-select');
		await addRule({ ui, store });
		selectFn.mockRestore();
		expect(store.get().rules).toEqual([]);
		expect(notices.some((n) => n.type === 'error')).toBe(true);
	});

	it('from 支持带时分，写进配置的是原样字符串', async () => {
		const ui = fakeUI();
		answers = ['promo', 'deepseek', '0.5', '2027-01-01 08:30', '2027-01-05'];
		const selectFn = vi
			.spyOn(ui, 'select')
			.mockResolvedValueOnce('date-range 促销期折扣')
			.mockResolvedValue('ignored-select');
		await addRule({ ui, store });
		selectFn.mockRestore();
		const saved = store.get().rules[0] as { from?: string; to?: string };
		expect(saved.from).toBe('2027-01-01 08:30');
		expect(saved.to).toBe('2027-01-05');
	});

	it('新增时起始晚于结束直接拦下，不写配置（也不报「已新增」）', async () => {
		const ui = fakeUI();
		answers = ['promo', 'deepseek', '0.5', '2027-03-05', '2027-03-01'];
		const selectFn = vi
			.spyOn(ui, 'select')
			.mockResolvedValueOnce('date-range 促销期折扣')
			.mockResolvedValue('ignored-select');
		await addRule({ ui, store });
		selectFn.mockRestore();
		expect(store.get().rules).toEqual([]);
		expect(notices.some((n) => n.type === 'error' && n.message.includes('起始晚于结束'))).toBe(
			true,
		);
		expect(notices.some((n) => n.message.startsWith('已新增'))).toBe(false);
	});

	it('编辑 to 改到起始之前时整笔不落盘', async () => {
		store.save(
			{
				enabled: true,
				disabled: [],
				rules: [
					{
						id: 'promo',
						kind: 'date-range',
						match: { model: 'deepseek' },
						factor: 0.5,
						from: '2027-01-01',
						to: '2027-01-05',
					},
				],
			},
			'user',
		);
		const ui = fakeUI();
		answers = ['2026-12-01'];
		const selectFn = vi.spyOn(ui, 'select').mockResolvedValue('结束日期 to');
		await editRule(
			{ ui, store },
			{
				id: 'promo',
				builtin: false,
				factor: 0.5,
				match: '/deepseek/',
				disabled: false,
			},
		);
		selectFn.mockRestore();
		const saved = store.get().rules[0] as { to?: string };
		expect(saved.to).toBe('2027-01-05');
		expect(notices.some((n) => n.type === 'error')).toBe(true);
	});
});

describe('message_end 处理 — 高峰不落日志、去重与 cost 缺失（D7/D8/D9）', () => {
	const logs = mockLogs;

	let home: string;
	let handler: (event: unknown, ctx: unknown) => Promise<unknown>;
	let command: (args: string, ctx: unknown) => Promise<void>;
	/** 状态行记录：跨时段提醒必须能落到 footer（ADR-0150 D13） */
	const statuses: Array<{ key: string; text: string | undefined }> = [];
	const runCtx = {
		mode: 'tui',
		hasUI: true,
		ui: {
			setStatus: (key: string, text?: string) => statuses.push({ key, text }),
		},
	};
	/** 处理器统一入口：需要 ctx 才能观察状态行 */
	const run = (event: unknown) => handler(event, runCtx);

	const originalHome = process.env.HOME;

	function boot(config: Record<string, unknown>): void {
		home = join(tmpdir(), `pdp-home-${randomBytes(4).toString('hex')}`);
		const dir = join(home, '.pi', 'agent', 'extensions-data', 'pi-dynamic-pricing');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'config.json'), JSON.stringify(config), 'utf8');
		process.env.HOME = home;
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
		let pricing: ((args: string, ctx: unknown) => Promise<void>) | null = null;
		dynamicPricing({
			on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) =>
				handlers.set(name, fn),
			registerCommand: (
				_name: string,
				options: { handler: (args: string, ctx: unknown) => Promise<void> },
			) => {
				pricing = options.handler;
			},
		} as unknown as Parameters<typeof dynamicPricing>[0]);
		const registered = handlers.get('message_end');
		if (!registered) throw new Error('message_end 未注册');
		if (!pricing) throw new Error('/pricing 未注册');
		handler = registered;
		command = pricing;
	}

	const cost = () => ({
		input: 0.0002,
		output: 0.0004,
		cacheRead: 0.0001,
		cacheWrite: 0,
		total: 0.0007,
	});

	const message = (timestamp: number, patch: Record<string, unknown> = {}) => ({
		message: {
			role: 'assistant',
			model: 'deepseek-v4.1-flash',
			provider: 'cli-proxy-api',
			responseId: 'r1',
			timestamp,
			usage: { totalTokens: 100, cost: cost() },
			...patch,
		},
	});

	beforeEach(() => {
		logs.info.length = 0;
		logs.warn.length = 0;
		statuses.length = 0;
	});

	afterEach(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		rmSync(home, { recursive: true, force: true });
	});

	it('空闲时段（20:00 北京）改写 cost 并落一行 rule=', async () => {
		boot({});
		const out = (await run(message(beijing(2026, 12, 9, 20, 0)))) as {
			message: { usage: { cost: { total: number } } };
		};
		expect(out.message.usage.cost.total).toBeCloseTo(0.00035, 12);
		expect(logs.info).toHaveLength(1);
		expect(logs.info[0]).toContain('rule=deepseek-time-of-day');
		expect(logs.info[0]).toContain('factor=0.5');
	});

	it('高峰（11:00 北京）返回 undefined 且不落任何日志', async () => {
		boot({});
		expect(await run(message(beijing(2026, 12, 9, 11, 0)))).toBeUndefined();
		expect(logs.info).toEqual([]);
		expect(logs.warn).toEqual([]);
	});

	it('同一响应重复触发 message_end 只折一次（D7 去重）', async () => {
		boot({});
		const event = message(beijing(2026, 12, 9, 20, 0));
		await run(event);
		expect(await run(event)).toBeUndefined();
		expect(logs.info).toHaveLength(1);
	});

	it('usage.cost 缺失只告警一次（D8）', async () => {
		boot({});
		const noCost = (ts: number) => ({
			message: { ...message(ts).message, usage: { totalTokens: 5 } },
		});
		await run(noCost(beijing(2026, 12, 9, 20, 0)));
		await run(noCost(beijing(2026, 12, 9, 20, 1)));
		expect(logs.warn).toHaveLength(1);
		expect(logs.warn[0]).toContain('usage.cost');
	});

	it('坏规则（非法正则 / 非法时区 / 未知 kind）不阻断消息，处理器返回 undefined 且不抛（C5）', async () => {
		boot({
			rules: [
				{ id: 'bad-regex', kind: 'always', match: { model: '(' }, factor: 0.5 },
				{
					id: 'bad-tz',
					kind: 'time-window',
					match: { model: 'gpt' },
					factor: 0.5,
					timeZone: 'Mars/Olympus',
				},
				{ id: 'bad-kind', kind: 'weekly', match: { model: 'gpt' }, factor: 0.5 },
			],
		});
		// 三条坏规则若有效本会折价（非内置模型，避开 deepseek 内置规则）：编译期全被摘掉，
		// 于是按「未命中」放过原价，消息照常落盘
		await expect(
			run(message(beijing(2026, 12, 9, 20, 0), { model: 'gpt-x' })),
		).resolves.toBeUndefined();
		expect(logs.warn.filter((line) => line.includes('规则被跳过'))).toHaveLength(3);
		expect(logs.info).toEqual([]);
	});

	it('零价目（total=0）不算改写：不落日志、不返回替换', async () => {
		boot({});
		const zero = (ts: number) => ({
			message: {
				...message(ts).message,
				usage: {
					totalTokens: 10,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		});
		expect(await run(zero(beijing(2026, 12, 9, 20, 0)))).toBeUndefined();
		expect(logs.info).toEqual([]);
	});
	it('跨时段：起峰 11:58 → 止谷 12:30，状态行提醒且计未命中（D13）', async () => {
		boot({});
		const event = message(beijing(2026, 12, 9, 11, 58), { durationMs: 32 * 60_000 });
		// 开始时刻是高峰（原价）→ 不改写；但这条消息实际跨了边界，必须被看见
		expect(await run(event)).toBeUndefined();
		expect(statuses).toHaveLength(1);
		expect(statuses[0]?.key).toBe('pi-dynamic-pricing');
		expect(statuses[0]?.text).toContain('跨时段');
		expect(statuses[0]?.text).toContain('11:58 ×1 → 12:30 ×0.5');
	});

	it('跨时段且改写：起谷 12:30 → 止峰 14:10，日志行带 cross=1', async () => {
		boot({});
		const out = await run(message(beijing(2026, 12, 9, 12, 30), { durationMs: 100 * 60_000 }));
		expect(out).not.toBeUndefined();
		expect(logs.info).toHaveLength(1);
		expect(logs.info[0]).toContain('cross=1');
		expect(statuses[0]?.text).toContain('12:30 ×0.5 → 14:10 ×1');
	});

	it('不跨时段的消息把上一条的状态行清掉（常驻但不累积）', async () => {
		boot({});
		await run(message(beijing(2026, 12, 9, 11, 58), { durationMs: 32 * 60_000 }));
		await run(
			message(beijing(2026, 12, 9, 20, 0), { durationMs: 10 * 60_000, responseId: 'r2' }),
		);
		expect(statuses).toHaveLength(2);
		expect(statuses[1]?.text).toBeUndefined();
	});

	it('durationMs 缺失：不判定，但照常清掉上一条的状态行（不判定≠不清除）', async () => {
		boot({});
		await run(message(beijing(2026, 12, 9, 11, 58), { durationMs: 32 * 60_000 }));
		await run(message(beijing(2026, 12, 9, 20, 0), { responseId: 'r2' }));
		// 缺 durationMs 只是不判定（不造跨时段摘要），状态行由这条消息照常清掉
		expect(statuses).toHaveLength(2);
		expect(statuses[1]?.text).toBeUndefined();
	});

	it('跨时段计数与最近摘要能在 /pricing 文本回显里查到（D13 留痕，面板与回显同口径）', async () => {
		boot({});
		await run(message(beijing(2026, 12, 9, 11, 58), { durationMs: 32 * 60_000 }));
		await run(
			message(beijing(2026, 12, 9, 12, 30), { durationMs: 100 * 60_000, responseId: 'r2' }),
		);
		// 再来一条不跨时段的：计数不涨，摘要保留「最近一条跨时段」而不是被清空
		await run(
			message(beijing(2026, 12, 9, 20, 0), { durationMs: 10 * 60_000, responseId: 'r3' }),
		);

		const notices: string[] = [];
		await command('', {
			mode: 'print',
			hasUI: false,
			ui: { notify: (text: string) => notices.push(text) },
		});
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain('跨时段 2');
		expect(notices[0]).toContain('12:30 ×0.5 → 14:10 ×1');
	});
});

describe('crossWindow — 跨时段判据（ADR-0150 D13）', () => {
	const MIN = 60_000;
	const at = (h: number, mi: number) => beijing(2026, 12, 9, h, mi);

	it('起峰止谷 / 起谷止峰都算跨时段，摘要给出两端 factor', () => {
		const rules = compile().rules;
		const down = crossWindow(at(11, 58), 32 * MIN, subject, rules);
		expect(down?.summary).toBe('11:58 ×1 → 12:30 ×0.5');
		const up = crossWindow(at(12, 30), 100 * MIN, subject, rules);
		expect(up?.summary).toBe('12:30 ×0.5 → 14:10 ×1');
	});

	it('两端同一段（峰→峰 / 谷→谷 / 同日跨日）不提示', () => {
		const rules = compile().rules;
		expect(crossWindow(at(10, 0), 60 * MIN, subject, rules)).toBeNull();
		expect(crossWindow(at(20, 0), 60 * MIN, subject, rules)).toBeNull();
		// 周五 18:30 → 周六 01:00：两端都 ×0.5，跨了「工作日→周末」但 factor 没变
		expect(crossWindow(at(18, 30), 390 * MIN, subject, rules)).toBeNull();
	});

	it('一端命中促销区间、另一端未命中 → 跨时段（未命中按 factor 1 比）', () => {
		const { rules } = compile({
			builtin: [],
			custom: [
				{
					id: 'promo',
					kind: 'date-range',
					match: { model: 'gpt' },
					factor: 0.3,
					from: '2026-12-09 11:00',
					to: '2026-12-09 12:00',
				},
			],
		});
		const cross = crossWindow(at(11, 30), 60 * MIN, { model: 'gpt-5' }, rules);
		expect(cross?.summary).toBe('11:30 ×0.3 → 12:30 ×1');
	});

	it('起点未命中时摘要按终点规则的时区渲染（不回落默认时区）', () => {
		// UTC 12:00-13:00 的促销：北京 19:58 发出（=11:58Z 未命中）、20:28 结束（=12:28Z 命中 ×0.3）。
		// 两端时刻必须按终点规则的 UTC 口径渲染，否则摘要里的时钟与规则边界对不上。
		const { rules } = compile({
			builtin: [],
			custom: [
				{
					id: 'promo-utc',
					kind: 'date-range',
					match: { model: 'gpt' },
					factor: 0.3,
					from: '2026-12-09 12:00',
					to: '2026-12-09 13:00',
					timeZone: 'UTC',
				},
			],
		});
		const cross = crossWindow(
			Date.UTC(2026, 11, 9, 11, 58),
			30 * MIN,
			{ model: 'gpt-5' },
			rules,
		);
		expect(cross?.summary).toBe('11:58 ×1 → 12:28 ×0.3');
	});

	it('durationMs 缺失 / 0 / 负数一律返回 null', () => {
		const rules = compile().rules;
		expect(crossWindow(at(11, 58), undefined, subject, rules)).toBeNull();
		expect(crossWindow(at(11, 58), 0, subject, rules)).toBeNull();
		expect(crossWindow(at(11, 58), -5, subject, rules)).toBeNull();
	});
});

describe('/pricing 命令入口 — 删除走 selector 的确认闸门（ADR-0150 D10）', () => {
	const originalHome = process.env.HOME;
	let home: string;
	let panel: { handleInput(data: string): void; render(width: number): string[] } | null;
	let notices: string[];

	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};
	const keybindings = { getResolvedBindings: () => ({}) };
	const goneRule = { id: 'gone', kind: 'always', match: { model: 'deepseek' }, factor: 0.5 };

	/** `rules` 可注入：坏规则不该顶掉面板（D8），需要用真实配置走一遍首屏渲染 */
	function boot(rules: unknown[] = [goneRule]): number {
		home = join(tmpdir(), `pdp-cmd-${randomBytes(4).toString('hex')}`);
		const dir = join(home, '.pi', 'agent', 'extensions-data', 'pi-dynamic-pricing');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'config.json'), JSON.stringify({ rules }), 'utf8');
		process.env.HOME = home;

		let commandHandler: ((args: string, ctx: unknown) => Promise<void>) | null = null;
		dynamicPricing({
			on: () => {},
			registerCommand: (
				_name: string,
				options: { handler: (args: string, ctx: unknown) => Promise<void> },
			) => {
				commandHandler = options.handler;
			},
		} as unknown as Parameters<typeof dynamicPricing>[0]);
		if (!commandHandler) throw new Error('commandHandler 未注册');
		handler = commandHandler;
		return 0;
	}

	let handler: ((args: string, ctx: unknown) => Promise<void>) | null = null;

	const ctx = {
		mode: 'tui',
		hasUI: true,
		ui: {
			input: async () => undefined,
			select: async () => undefined,
			notify: (message: string) => {
				notices.push(message);
			},
			confirm: async () => true,
			getEditorText: () => '',
			setEditorText: () => {},
			custom: async (
				factory: (tui: unknown, th: unknown, kb: unknown, done: () => void) => unknown,
			) => {
				const component = factory(
					{ requestRender: () => {}, terminal: { rows: 40 } },
					theme,
					keybindings,
					() => {},
				);
				panel = component as {
					handleInput(data: string): void;
					render(width: number): string[];
				};
				return component;
			},
		},
	};

	beforeEach(() => {
		panel = null;
		notices = [];
		vi.mocked(showConfirmDestructive).mockClear();
		vi.mocked(showConfirmDestructive).mockResolvedValue(true);
	});

	afterEach(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		rmSync(home, { recursive: true, force: true });
	});

	it('d 删除自定义规则时调 showConfirmDestructive，并显式传 noAgentDefault:false', async () => {
		boot();
		await handler?.('', ctx);
		if (!panel) throw new Error('面板未创建');
		panel.handleInput('\u001b[B'); // down → 自定义规则
		panel.handleInput('d');
		await vi.waitFor(() => expect(showConfirmDestructive).toHaveBeenCalledTimes(1));
		const [, title, message, options] = vi.mocked(showConfirmDestructive).mock.calls[0] as [
			unknown,
			string,
			string,
			{ noAgentDefault?: boolean },
		];
		expect(title).toBe('删除规则');
		expect(message).toContain('gone');
		expect(options).toEqual({ noAgentDefault: false });
	});

	it('确认返回 false 时不删配置（无人值守 = 取消）', async () => {
		vi.mocked(showConfirmDestructive).mockResolvedValue(false);
		boot();
		await handler?.('', ctx);
		if (!panel) throw new Error('面板未创建');
		panel.handleInput('\u001b[B');
		panel.handleInput('d');
		await vi.waitFor(() => expect(showConfirmDestructive).toHaveBeenCalledTimes(1));
		const configPath = join(
			home,
			'.pi',
			'agent',
			'extensions-data',
			'pi-dynamic-pricing',
			'config.json',
		);
		await vi.waitFor(() =>
			expect(JSON.parse(readFileSync(configPath, 'utf8')).rules).toHaveLength(1),
		);
	});

	it('? 帮助只列真实 /pricing 带参命令，回车按默认草稿回填', async () => {
		boot();
		await handler?.('', ctx);
		if (!mockHelp.options) throw new Error('withPluginHelp 未被调用');
		const usages = mockHelp.options.commands.map((command) => command.usage);
		expect(usages).toContain('/pricing');
		expect(usages.some((usage) => usage.startsWith('/pricing toggle '))).toBe(true);
		expect(usages.some((usage) => usage.startsWith('/pricing edit '))).toBe(true);
		expect(usages.some((usage) => usage.startsWith('/pricing add '))).toBe(true);
		expect(usages.some((usage) => usage.startsWith('/pricing delete '))).toBe(true);
		for (const usage of usages) expect(usage.startsWith('/')).toBe(true);
		expect(mockHelp.options.bind).toBeUndefined();
	});

	it('/pricing toggle 真正切启用态并写用户配置', async () => {
		boot();
		await handler?.('toggle gone', ctx);
		const configPath = join(
			home,
			'.pi',
			'agent',
			'extensions-data',
			'pi-dynamic-pricing',
			'config.json',
		);
		await vi.waitFor(() => {
			expect(JSON.parse(readFileSync(configPath, 'utf8')).disabled).toContain('gone');
		});
		expect(notices.at(-1)).toContain('已停用');
	});

	it('/pricing edit 改字段，非法值不写盘', async () => {
		boot();
		await handler?.('edit gone factor 0.4', ctx);
		const configPath = join(
			home,
			'.pi',
			'agent',
			'extensions-data',
			'pi-dynamic-pricing',
			'config.json',
		);
		expect(JSON.parse(readFileSync(configPath, 'utf8')).rules[0].factor).toBe(0.4);
		await handler?.('edit gone factor 2', ctx);
		expect(JSON.parse(readFileSync(configPath, 'utf8')).rules[0].factor).toBe(0.4);
		expect(notices.at(-1)).toContain('折扣系数');
	});

	it('/pricing add 新增真实规则，重复 id / 坏日期被拒', async () => {
		boot();
		await handler?.('add promo always deepseek 0.5', ctx);
		const configPath = join(
			home,
			'.pi',
			'agent',
			'extensions-data',
			'pi-dynamic-pricing',
			'config.json',
		);
		let saved = JSON.parse(readFileSync(configPath, 'utf8'));
		expect(saved.rules.some((rule: { id: string }) => rule.id === 'promo')).toBe(true);
		await handler?.('add promo always deepseek 0.5', ctx);
		expect(notices.at(-1)).toContain('id 已存在');
		await handler?.('add bad date-range deepseek 0.5 2027-01-02 2027-01-01', ctx);
		saved = JSON.parse(readFileSync(configPath, 'utf8'));
		expect(saved.rules.some((rule: { id: string }) => rule.id === 'bad')).toBe(false);
	});

	it('/pricing delete 走破坏性确认，非交互缺 UI 时不删除', async () => {
		boot();
		await handler?.('delete gone', ctx);
		expect(showConfirmDestructive).toHaveBeenCalledWith(
			ctx,
			'删除规则',
			expect.stringContaining('gone'),
			{ noAgentDefault: false },
		);
		const configPath = join(
			home,
			'.pi',
			'agent',
			'extensions-data',
			'pi-dynamic-pricing',
			'config.json',
		);
		await vi.waitFor(() =>
			expect(JSON.parse(readFileSync(configPath, 'utf8')).rules).toHaveLength(0),
		);
	});

	it('headless（无 UI）下 /pricing delete 明确告知已取消，且不写盘', async () => {
		boot();
		vi.mocked(showConfirmDestructive).mockClear();
		const headlessCtx = {
			mode: 'print',
			hasUI: false,
			ui: {
				notify: (message: string) => {
					notices.push(message);
				},
			},
		};
		await handler?.('delete gone', headlessCtx);
		expect(showConfirmDestructive).not.toHaveBeenCalled();
		expect(notices.at(-1)).toContain('已取消');
		const configPath = join(
			home,
			'.pi',
			'agent',
			'extensions-data',
			'pi-dynamic-pricing',
			'config.json',
		);
		expect(JSON.parse(readFileSync(configPath, 'utf8')).rules).toHaveLength(1);
	});

	it('/pricing 引号未闭合报错（不回退成帮助）', async () => {
		boot();
		await handler?.('edit gone from "2027-01-01', ctx);
		expect(notices.at(-1)).toContain('引号未闭合');
	});

	it('坏规则（缺 match / 不是对象）不顶掉面板，而是标成「配置有误」（D8）', async () => {
		boot([{ id: 'no-match', kind: 'always', factor: 0.5 }, null]);
		await handler?.('', ctx);
		if (!panel) throw new Error('面板未创建');
		const lines = panel.render(100).join('\n').split('\n');
		const brokenRow = lines.find((line) => line.includes('no-match')) ?? '';
		expect(brokenRow).toContain('配置有误');
		expect(brokenRow).not.toContain('已启用');

		// 非 TUI 回显与面板同一口径（docs/ui 的要求）
		await handler?.('', {
			mode: 'json',
			hasUI: true,
			ui: { notify: (message: string) => notices.push(message) },
		});
		const echo = notices.at(-1) ?? '';
		expect(echo).toContain('no-match');
		expect(echo).toContain('配置有误');
	});

	it('id 重复时只把被忽略的那一行标成「配置有误」，生效的第一条仍是已启用', async () => {
		boot([goneRule, goneRule]);
		await handler?.('', ctx);
		if (!panel) throw new Error('面板未创建');
		// 两行同 id，靠渲染顺序区分：第一条生效、第二条被编译期剔除
		const dupLines = panel.render(100).filter((line) => line.includes('[自定义] gone'));
		expect(dupLines).toHaveLength(2);
		expect(dupLines[0]).toContain('已启用');
		expect(dupLines[0]).not.toContain('配置有误');
		expect(dupLines[1]).toContain('配置有误');
	});
});

describe('不变量 — 仓库内只有一个成本改写者（SPEC-0005 C9）', () => {
	const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');
	/**
	 * 「成本改写」的签名集合。**只匹配写 cost 的形态**——读 `usage.cost` 的
	 * （`tui/quit`、`observability/session-analytics`、`pi-time-journal`、`smart-context`）不算。
	 *
	 * 为什么是一组而不是一条：首版只认 `{ ...usage, cost`，换个写法（`{ cost, ...usage }`、
	 * `{ ...cost }`、原地赋值）就能溜过去；而违反本不变量的后果是「同一条消息折两次，
	 * 静默、无从察觉」，是全仓唯一没有日志兜底的错账形态。门禁因此宁可宽一点，
	 * 误报由下面的「只有本插件命中」用例当场暴露。
	 *
	 * 仍是**启发式**：它证明不了「不存在第二个改写者」（例如经变量中转后再写），
	 * 只是把「换个常见写法就漏检」这条退路堵掉。口径同步记在 SPEC-0005 C9。
	 */
	const REWRITE_SHAPES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
		{ name: 'usage 展开后写 cost', pattern: /usage:\s*\{\s*\.\.\.usage,\s*cost/ },
		{ name: 'usage 字面量里出现 cost 属性', pattern: /usage:\s*\{[^{}]*\bcost\b\s*[:,}]/ },
		{ name: 'cost 对象展开重建', pattern: /\{\s*\.\.\.cost\b/ },
		{ name: '原地改 usage.cost', pattern: /\.usage\.cost\s*=[^=]/ },
		{ name: '原地改 cost.<分项>', pattern: /\.cost\.[A-Za-z]+\s*=[^=]/ },
	];

	function sourceFiles(dir: string): string[] {
		const out: string[] = [];
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) out.push(...sourceFiles(full));
			else if (/\.(ts|tsx|mts|js|mjs)$/.test(entry.name)) out.push(full);
		}
		return out;
	}

	/** 命中的文件与命中的写法名（写法名进失败信息，省得再去猜「为什么它算改写者」） */
	function rewriteOffenders(): Array<{ file: string; shapes: string[] }> {
		// 逐字节上游快照（pi-model-router/upstream）自带成本视图与夹具，不是本仓的改写者；
		// 本不变量约束的是「本插件之外谁在写 usage.cost」，见 SPEC-0005 C9 / ADR-0170 D1。
		const VENDORED = join(repoRoot, 'extensions', 'auto', 'pi-model-router', 'upstream') + sep;
		return sourceFiles(join(repoRoot, 'extensions'))
			.filter((file) => !file.startsWith(VENDORED))
			.map((file) => {
				const text = readFileSync(file, 'utf8');
				return {
					file: relative(repoRoot, file),
					shapes: REWRITE_SHAPES.filter((shape) => shape.pattern.test(text)).map(
						(shape) => shape.name,
					),
				};
			})
			.filter((entry) => entry.shapes.length > 0);
	}

	it('/extensions 里只有本插件写 usage.cost（两个改写者同装会折两次，静默）', () => {
		const offenders = rewriteOffenders();
		// 按「单元目录」聚合：插件内部拆几个文件都算同一个改写者
		const units = [...new Set(offenders.map((entry) => entry.file.replace(/\/[^/]+$/, '')))];
		expect(
			units,
			`写 cost 的位置：${offenders.map((entry) => `${entry.file} [${entry.shapes.join(' / ')}]`).join('; ') || '(无)'}`,
		).toEqual(['extensions/auto/pi-dynamic-pricing']);
	});

	it('门禁自身有效：换一种常见改写写法同样会被抓到（防「正则只认一种形态」）', () => {
		const samples = [
			'return { message: { ...m, usage: { ...usage, cost: scaled } } };',
			'return { message: { ...m, usage: { cost, ...usage } } };',
			'usage: { ...usage, totalTokens, cost },',
			'const next = { ...cost, total: 0 };',
			'event.message.usage.cost = scaled;',
			'usage.cost.total = 0;',
		];
		for (const sample of samples) {
			expect(
				REWRITE_SHAPES.some((shape) => shape.pattern.test(sample)),
				`未被门禁覆盖的改写写法：${sample}`,
			).toBe(true);
		}
	});

	it('被取代的全局单文件扩展登记在退役清单里（否则 sync 不会清掉旧文件）', () => {
		const profiles = readFileSync(join(repoRoot, 'scripts/sync-profiles.yaml'), 'utf8');
		expect(profiles).toMatch(/retiredAssets:[\s\S]*deepseek-peak-pricing/);
	});
});

describe('tokenizeArgs — 正则反斜杠不被静默吃掉', () => {
	it('单引号按字面保留正则的 \\b / \\. / \\d', () => {
		expect(tokenizeArgs("edit r1 model '^deepseek\\b'")).toEqual([
			'edit',
			'r1',
			'model',
			'^deepseek\\b',
		]);
		expect(tokenizeArgs("edit r1 provider 'api\\.(com|cn)'")).toEqual([
			'edit',
			'r1',
			'provider',
			'api\\.(com|cn)',
		]);
		expect(tokenizeArgs("add p always 'gpt-\\d+' 0.5")).toEqual([
			'add',
			'p',
			'always',
			'gpt-\\d+',
			'0.5',
		]);
	});

	it('裸词与双引号只转义引号/空白/反斜杠，其余反斜杠保留；空白仍可转义', () => {
		expect(tokenizeArgs('edit r1 model ^deepseek\\.')).toEqual([
			'edit',
			'r1',
			'model',
			'^deepseek\\.',
		]);
		expect(tokenizeArgs('edit r1 model "a\\"b\\\\c\\d"')).toEqual([
			'edit',
			'r1',
			'model',
			'a"b\\c\\d',
		]);
		expect(tokenizeArgs('edit r1 from 2027-01-01\\ 10:00')).toEqual([
			'edit',
			'r1',
			'from',
			'2027-01-01 10:00',
		]);
		expect(tokenizeArgs("edit r1 model '未闭合")).toBeNull();
	});

	it('parsePricingArgs 把单引号正则原样送进规则', () => {
		const parsed = parsePricingArgs("edit r1 model '^deepseek\\b'");
		expect(parsed).toEqual({ kind: 'edit', id: 'r1', field: 'model', value: '^deepseek\\b' });
	});
});
