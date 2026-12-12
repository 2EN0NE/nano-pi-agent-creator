/**
 * 计价规则：类型、内置规则、编译（原始声明 → 可判定形态）。
 *
 * `kind` 是闭集（ADR-0150 D3）：时间窗 / 日期区间 / 恒生效。新增第四种属新决策。
 * 编译期把用户写的字符串（正则、时区、日期）一次性验证掉，判定期只做纯计算 ——
 * 坏规则在编译期就被摘出并留 problem，判定路径因此不会因一条坏规则抛错（D8 fail-open）。
 */

export type RuleKind = 'time-window' | 'date-range' | 'always';

export interface RuleMatch {
	/** 必填，大小写不敏感正则（ADR-0150 D5：跨 provider 命中共模型是常态） */
	model: string;
	/** 可选，大小写不敏感正则；缺省不限 provider */
	provider?: string;
}

interface RuleBase {
	id: string;
	description?: string;
	/** 折扣系数：命中后对 `models.json` 原价的乘数，取值 (0, 1] */
	factor: number;
	match: RuleMatch;
}

export interface TimeWindowRule extends RuleBase {
	kind: 'time-window';
	/** 默认 Asia/Shanghai */
	timeZone?: string;
	/** 原价窗口（分钟数，左闭右开）；窗内 factor=1，窗外为 factor */
	windows: Array<[number, number]>;
	/** 1=周一 … 7=周日；默认工作日 */
	weekdays?: number[];
	/** `'cn-fixed'` = 内置公历假日；显式 `YYYY-MM-DD` 数组用于农历节日/调休；默认 `'cn-fixed'` */
	holidays?: 'cn-fixed' | string[];
}

export interface DateRangeRule extends RuleBase {
	kind: 'date-range';
	timeZone?: string;
	/** `YYYY-MM-DD` 或 `YYYY-MM-DD HH:mm`；纯日期按边界补齐（`from`→00:00、`to`→23:59，即含当日） */
	from: string;
	to: string;
}

export interface AlwaysRule extends RuleBase {
	kind: 'always';
}

export type RuleSpec = TimeWindowRule | DateRangeRule | AlwaysRule;

export const DEFAULT_TIME_ZONE = 'Asia/Shanghai';

/** 工作日默认原价窗口：09:00-12:00、14:00-18:00（DeepSeek 现行峰谷口径） */
export const DEFAULT_WINDOWS: Array<[number, number]> = [
	[9 * 60, 12 * 60],
	[14 * 60, 18 * 60],
];

/** 公历固定假日（农历节日与调休需要显式日期，见 ADR-0150 D6） */
export const CN_FIXED_HOLIDAYS: ReadonlyArray<{ month: number; day: number }> = [
	{ month: 1, day: 1 },
	{ month: 5, day: 1 },
	{ month: 5, day: 2 },
	{ month: 5, day: 3 },
	{ month: 5, day: 4 },
	{ month: 5, day: 5 },
	{ month: 10, day: 1 },
	{ month: 10, day: 2 },
	{ month: 10, day: 3 },
	{ month: 10, day: 4 },
	{ month: 10, day: 5 },
	{ month: 10, day: 6 },
	{ month: 10, day: 7 },
];

/**
 * 内置规则：跟代码走（官方调价随版本更新），用户只能禁用、不能删除或改倍率（D4）。
 * `models.json` 登记的是原价，因此这里只表达「什么时段不按原价」。
 */
export const BUILTIN_RULES: readonly TimeWindowRule[] = [
	{
		id: 'deepseek-time-of-day',
		kind: 'time-window',
		description: 'DeepSeek 峰谷计价：工作日 09:00-12:00 / 14:00-18:00 原价，其余半价',
		match: { model: 'deepseek' },
		factor: 0.5,
		timeZone: DEFAULT_TIME_ZONE,
		windows: DEFAULT_WINDOWS,
		weekdays: [1, 2, 3, 4, 5],
		holidays: 'cn-fixed',
	},
];

export interface CompiledRule {
	id: string;
	kind: RuleKind;
	factor: number;
	description?: string;
	builtin: boolean;
	model: RegExp;
	provider?: RegExp;
	timeZone: string;
	windows: Array<[number, number]>;
	weekdays: number[];
	holidayDays: Array<{ month: number; day: number }>;
	holidayDates: string[];
	from?: string;
	to?: string;
}

export interface CompileProblem {
	id: string;
	message: string;
	/** 出问题的清单（内置 / 自定义）与该规则在该清单里的下标 */
	builtin: boolean;
	listIndex: number;
}

/** 连 `id` 都读不出来时用的占位 id（面板与编译共用一个值，动作层据此拒绝写操作） */
export const NO_ID = '(no-id)';

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_KEY = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})$/;

/** 真实日历校验（不只查格式）：`2027-02-30` 这类写法必须被拒（面板与编译共用这一份） */
export function isValidDateKey(value: string): boolean {
	if (!DATE_KEY.test(value)) return false;
	const [y, m, d] = value.split('-').map(Number);
	const dt = new Date(Date.UTC(y, m - 1, d));
	return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** `date-range` 的 `from`/`to`：纯日期，或带可选时分（`YYYY-MM-DD HH:mm`，ADR-0150 D3） */
export function isValidRangeBound(value: string): boolean {
	if (isValidDateKey(value)) return true;
	const at = DATE_TIME_KEY.exec(value);
	if (!at) return false;
	if (!isValidDateKey(at[1] as string)) return false;
	const hour = Number(at[2]);
	const minute = Number(at[3]);
	return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}

/**
 * 把边界归一化成 `YYYY-MM-DD HH:mm` 再比较：纯日期按该边界补齐（`from`→`00:00`、
 * `to`→`23:59`，即「含当日」），这样纯日期与带时分混用时口径一致。
 */
export function rangeBoundKey(value: string, edge: 'from' | 'to'): string {
	const at = DATE_TIME_KEY.exec(value);
	if (at) return `${at[1]} ${at[2]}:${at[3]}`;
	return `${value} ${edge === 'from' ? '00:00' : '23:59'}`;
}

export function isKnownTimeZone(timeZone: string): boolean {
	try {
		new Intl.DateTimeFormat('en-US', { timeZone });
		return true;
	} catch {
		return false;
	}
}

function compileOne(
	spec: RuleSpec,
	builtin: boolean,
	listIndex: number,
	problems: CompileProblem[],
): CompiledRule | null {
	const fail = (message: string): null => {
		problems.push({
			id: typeof spec?.id === 'string' ? spec.id : NO_ID,
			message,
			builtin,
			listIndex,
		});
		return null;
	};

	if (!spec || typeof spec.id !== 'string' || spec.id.trim() === '') return fail('缺少 id');
	if (!spec.match || typeof spec.match.model !== 'string' || spec.match.model === '') {
		return fail('缺少 match.model');
	}
	if (typeof spec.factor !== 'number' || !(spec.factor > 0 && spec.factor <= 1)) {
		return fail(`factor 必须落在 (0,1]：${String(spec.factor)}`);
	}

	let model: RegExp;
	try {
		model = new RegExp(spec.match.model, 'i');
	} catch (err) {
		return fail(`match.model 不是合法正则：${String(err)}`);
	}

	let provider: RegExp | undefined;
	if (spec.match.provider !== undefined) {
		try {
			provider = new RegExp(spec.match.provider, 'i');
		} catch (err) {
			return fail(`match.provider 不是合法正则：${String(err)}`);
		}
	}

	const timeZone =
		spec.kind === 'always' ? DEFAULT_TIME_ZONE : (spec.timeZone ?? DEFAULT_TIME_ZONE);
	if (!isKnownTimeZone(timeZone)) return fail(`未知时区：${timeZone}`);

	const base: CompiledRule = {
		id: spec.id,
		kind: spec.kind,
		factor: spec.factor,
		description: spec.description,
		builtin,
		model,
		provider,
		timeZone,
		windows: [],
		weekdays: [],
		holidayDays: [],
		holidayDates: [],
	};

	switch (spec.kind) {
		case 'time-window': {
			const windows = spec.windows ?? DEFAULT_WINDOWS;
			if (!Array.isArray(windows) || windows.length === 0) {
				return fail('windows 必须是非空数组（要全时段折扣请改用 always 规则）');
			}
			for (const win of windows) {
				if (!Array.isArray(win) || win.length !== 2)
					return fail('windows 每一项必须是 [from, to]');
				const [from, to] = win;
				if (
					typeof from !== 'number' ||
					typeof to !== 'number' ||
					!(from >= 0 && to <= 1440 && from < to)
				) {
					return fail(`窗口非法：${JSON.stringify(win)}（需要 0 <= from < to <= 1440）`);
				}
			}
			const weekdays = spec.weekdays ?? [1, 2, 3, 4, 5];
			if (!Array.isArray(weekdays) || weekdays.length === 0) {
				return fail('weekdays 必须是非空数组（1=周一 … 7=周日）');
			}
			if (weekdays.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) {
				return fail(`weekdays 取值必须是 1..7：${JSON.stringify(weekdays)}`);
			}
			const holidays = spec.holidays ?? 'cn-fixed';
			let holidayDays: Array<{ month: number; day: number }> = [];
			let holidayDates: string[] = [];
			if (holidays === 'cn-fixed') {
				holidayDays = [...CN_FIXED_HOLIDAYS];
			} else if (Array.isArray(holidays)) {
				const bad = holidays.find((d) => typeof d !== 'string' || !isValidDateKey(d));
				if (bad !== undefined) return fail(`holidays 含非法日期：${String(bad)}`);
				holidayDates = [...holidays];
			} else {
				return fail(`holidays 只接受 "cn-fixed" 或 YYYY-MM-DD 数组：${String(holidays)}`);
			}
			return {
				...base,
				windows: windows.map(([from, to]) => [from, to] as [number, number]),
				weekdays: [...weekdays],
				holidayDays,
				holidayDates,
			};
		}
		case 'date-range': {
			if (typeof spec.from !== 'string' || !isValidRangeBound(spec.from)) {
				return fail(`from 必须是 YYYY-MM-DD 或 YYYY-MM-DD HH:mm：${String(spec.from)}`);
			}
			if (typeof spec.to !== 'string' || !isValidRangeBound(spec.to)) {
				return fail(`to 必须是 YYYY-MM-DD 或 YYYY-MM-DD HH:mm：${String(spec.to)}`);
			}
			const from = rangeBoundKey(spec.from, 'from');
			const to = rangeBoundKey(spec.to, 'to');
			if (from > to) return fail(`from 晚于 to：${spec.from} > ${spec.to}`);
			return { ...base, from, to };
		}
		case 'always':
			return base;
		default:
			return fail(`未知 kind：${String((spec as { kind?: unknown }).kind)}`);
	}
}

/**
 * 编译「内置 + 自定义」两份清单，剔除被禁用的条目。
 * 内置在前、自定义在后 —— 顺序即 first-match 的优先级（D4）。
 */
export function compileRules(options: {
	builtin?: readonly RuleSpec[];
	custom?: readonly RuleSpec[];
	disabled?: readonly string[];
}): { rules: CompiledRule[]; problems: CompileProblem[] } {
	const disabled = new Set(options.disabled ?? []);
	const problems: CompileProblem[] = [];
	const rules: CompiledRule[] = [];
	const seen = new Set<string>();

	for (const [list, builtin] of [
		[options.builtin ?? BUILTIN_RULES, true],
		[options.custom ?? [], false],
	] as const) {
		for (const [listIndex, spec] of list.entries()) {
			// 配置是手写 JSON：数组里可能是 null / 数字这类不是规则的东西，先摘出来再谈字段
			if (!spec || typeof spec !== 'object') {
				problems.push({ id: NO_ID, message: '规则不是对象', builtin, listIndex });
				continue;
			}
			if (disabled.has(spec.id)) continue;
			if (seen.has(spec.id)) {
				problems.push({
					id: spec.id,
					message: 'id 重复，后出现的这条被忽略',
					builtin,
					listIndex,
				});
				continue;
			}
			const compiled = compileOne(spec, builtin, listIndex, problems);
			if (compiled) {
				seen.add(compiled.id);
				rules.push(compiled);
			}
		}
	}

	return { rules, problems };
}
