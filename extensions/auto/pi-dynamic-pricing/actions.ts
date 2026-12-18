/**
 * 面板内编辑动作：改折扣系数/匹配、启停、增删规则（ADR-0150 D10）。
 *
 * 与 UI 解耦：只依赖四个对话框（`input` / `confirmDestructive` / `select` / `notify`），
 * 因此可以在 vitest 里用假 UI 验证"点了之后配置变成什么"，不需要真实终端。
 * 写入一律落**用户级**配置 —— 插件跨项目生效，项目级只用于逐仓库覆盖。
 *
 * 删除走 `confirmDestructive`、**不用 `confirm`**：后者绕开 selector 的无人值守闸门，
 * 删除这种不可逆动作因此拿不到「未声明默认值即取消」的语义（ADR-0150 D10、ADR-0145 D5）。
 */

import { readJsonFile } from '@zenone/pi-config';
import type { DynamicPricingConfig, PricingStore } from './config.js';
import {
	BUILTIN_RULES,
	DEFAULT_WINDOWS,
	NO_ID,
	compileRules,
	isValidRangeBound,
	rangeBoundKey,
	type RuleSpec,
} from './rules.js';
import type { RuleRow } from './panel.js';

export type DialogType = 'info' | 'warning' | 'error';

export interface DialogUI {
	input(title: string, placeholder?: string): Promise<string | undefined>;
	/** 不可逆动作的确认：实现方必须传 `noAgentDefault: false`（ADR-0150 D10） */
	confirmDestructive(title: string, message: string): Promise<boolean>;
	select(title: string, options: string[]): Promise<string | undefined>;
	notify(message: string, type?: DialogType): void;
}

export interface ActionDeps {
	ui: DialogUI;
	store: PricingStore;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** `rules` 是手写 JSON 数组：可能要跳过 `null` / 数字这类不是规则的东西 */
const isRuleObject = (rule: unknown): rule is RuleSpec => typeof rule === 'object' && rule !== null;

/** 面板能改的数组字段（都是「整份替换」语义） */
const WRITABLE_KEYS = ['rules', 'disabled'] as const;
type WritableKey = (typeof WRITABLE_KEYS)[number];

/**
 * 读取**用户层**配置作为编辑基线。
 *
 * 不能用 `store.get()`：那是「默认 → 用户 → 项目」的**合并结果**，写回用户文件会把项目级规则
 * 物化进用户配置（从此对所有仓库生效），并覆盖掉被数组替换遮住的用户级规则（永久丢失）。
 * ADR-0150 D10 的「写入用户级」说的是"写哪一层"，不是"拿合并结果当初值"。
 *
 * `strict: true`：坏 JSON 当场抛，由面板边界（`onError` → notify）报出来；否则会拿空对象
 * 当基线，把这半份配置整个覆盖掉。
 *
 * `...raw` 不能省：写回是整份覆盖（`writeJsonAtomic`），只重建三个已知字段会把用户自己加的
 * 备忘键、或更新版本写入的字段在「按一次 Space」之后静默抹掉。
 */
function readConfig(deps: ActionDeps): DynamicPricingConfig {
	const raw = (readJsonFile(deps.store.getPaths().userFile, { strict: true }) ??
		{}) as Partial<DynamicPricingConfig>;
	return {
		...raw,
		enabled: raw.enabled !== false,
		disabled: Array.isArray(raw.disabled) ? [...raw.disabled] : [],
		rules: Array.isArray(raw.rules) ? [...raw.rules] : [],
	};
}

/**
 * 项目级层声明了哪些数组字段。合并语义是「数组替换」：项目级一旦声明 `rules` / `disabled`，
 * 用户级同名字段就被整份遮住——写进用户文件不会生效。与其让用户看到「已新增 / 已删除」
 * 却没有任何变化，不如在写之前就指到那个文件去。
 */
function projectOverrides(deps: ActionDeps): Set<WritableKey> {
	const raw = (readJsonFile(deps.store.getPaths().projectFile, { strict: true }) ?? {}) as Record<
		string,
		unknown
	>;
	return new Set(WRITABLE_KEYS.filter((key) => raw[key] !== undefined));
}

function ensureWritable(deps: ActionDeps, keys: readonly WritableKey[]): boolean {
	const overridden = projectOverrides(deps);
	const blocked = keys.filter((key) => overridden.has(key));
	if (blocked.length === 0) return true;
	deps.ui.notify(
		`项目级配置已声明 ${blocked.join(' / ')}（数组替换会整份遮住用户级），面板只写用户级：请直接编辑 ${deps.store.getPaths().projectFile}`,
		'error',
	);
	return false;
}

function persist(deps: ActionDeps, config: DynamicPricingConfig): boolean {
	const ok = deps.store.save(config, 'user');
	if (!ok) {
		deps.ui.notify('配置写入失败，规则未生效', 'error');
		return false;
	}
	// `save` 会把缓存设成「刚写进去的那一层」，而运行时读的是合并结果：不 reload 的话，
	// 这次编辑之后面板与判定会一直把用户层当全量（项目级规则凭空消失），直到配置文件再变。
	deps.store.reload();
	return true;
}

/**
 * 读不出 `id` 的行不能当真实规则操作：启停会往 `disabled` 里写一个 `(no-id)` 哨兵，
 * 删除则是空操作却会报「已删除」。两个都是污染配置 / 谎报成功，故在动作入口统一拒绝。
 */
function ensureIdentified(deps: ActionDeps, row: RuleRow): boolean {
	if (row.id !== NO_ID) return true;
	deps.ui.notify(
		`这条规则读不出 id（面板里显示为 ${NO_ID}）：请在 config.json 的 rules 里补上 id 再操作`,
		'error',
	);
	return false;
}

function builtinIds(): Set<string> {
	return new Set(BUILTIN_RULES.map((rule) => rule.id));
}

/**
 * 内置规则的编辑入口统一走这条提示：倍率跟代码走，用户要改只能"禁用 + 自建一条"
 * （ADR-0150 D4 的刻意取舍，READM 里有同一条路径）。
 */
function explainBuiltin(deps: ActionDeps, id: string): void {
	deps.ui.notify(
		`${id} 是内置规则：只能停用、不能改折扣系数。\n要按自己的折扣系数计，先停用它，再新增一条自定义规则。`,
		'info',
	);
}

export async function toggleRule(deps: ActionDeps, row: RuleRow): Promise<void> {
	if (!ensureIdentified(deps, row)) return;
	if (!ensureWritable(deps, ['disabled'])) return;
	const config = readConfig(deps);
	const disabled = new Set(config.disabled);
	if (disabled.has(row.id)) disabled.delete(row.id);
	else disabled.add(row.id);
	config.disabled = [...disabled];
	if (persist(deps, config)) {
		deps.ui.notify(`${row.id} ${disabled.has(row.id) ? '已停用' : '已启用'}`, 'info');
	}
}

export async function deleteRule(deps: ActionDeps, row: RuleRow): Promise<void> {
	if (!ensureIdentified(deps, row)) return;
	if (row.builtin || builtinIds().has(row.id)) {
		explainBuiltin(deps, row.id);
		return;
	}
	if (!ensureWritable(deps, ['rules', 'disabled'])) return;
	const ok = await deps.ui.confirmDestructive('删除规则', `确定删除自定义规则 ${row.id}？`);
	if (!ok) return;
	const config = readConfig(deps);
	// 认不出的条目（`null` / 数字）原样留着：删一条规则不该顺手销毁看不懂的数据
	config.rules = config.rules.filter((rule) => !isRuleObject(rule) || rule.id !== row.id);
	// 禁用列表也清掉这个 id：留着会让「同名新建」一出生就是停用状态
	config.disabled = config.disabled.filter((id) => id !== row.id);
	if (persist(deps, config)) deps.ui.notify(`${row.id} 已删除`, 'info');
}

/**
 * 起止顺序能在写入前判死：写进配置也只会被编译期当成坏规则剔除（面板显示「配置有误」），
 * 但用户已经收到「已新增」——所以必须在持久化前拦下来（同一个归一化口径）。
 */
function rangeOrderInvalid(from: string, to: string): boolean {
	return rangeBoundKey(from, 'from') > rangeBoundKey(to, 'to');
}

function parseFactor(raw: string): number | null {
	const value = Number(raw.trim());
	if (!Number.isFinite(value) || !(value > 0 && value <= 1)) return null;
	return value;
}

function parseRegex(raw: string): string | null {
	const value = raw.trim();
	if (value === '') return null;
	try {
		new RegExp(value, 'i');
		return value;
	} catch {
		return null;
	}
}

export async function editRule(deps: ActionDeps, row: RuleRow): Promise<void> {
	if (!ensureIdentified(deps, row)) return;
	if (row.builtin || builtinIds().has(row.id)) {
		explainBuiltin(deps, row.id);
		return;
	}

	if (!ensureWritable(deps, ['rules'])) return;
	const config = readConfig(deps);
	const index = config.rules.findIndex((rule) => isRuleObject(rule) && rule.id === row.id);
	if (index < 0) {
		deps.ui.notify(`找不到规则 ${row.id}`, 'warning');
		return;
	}
	const rule = { ...config.rules[index] } as RuleSpec & Record<string, unknown>;
	// 配置是手写 JSON：`match` 可能整个缺失（面板会把这类行标成「配置有误」，而编辑入口
	// 正是从这类行进来的）。先补成对象，下面的字段读取才不会抛 TypeError。
	if (typeof rule.match !== 'object' || rule.match === null) rule.match = { model: '' };

	const fields = ['折扣系数 factor', '匹配模型 match.model', '匹配 provider'];
	if (rule.kind === 'date-range') fields.push('起始日期 from', '结束日期 to');

	const field = await deps.ui.select(`编辑 ${row.id}`, fields);
	if (!field) return;

	if (field === '折扣系数 factor') {
		const raw = await deps.ui.input('新折扣系数', `当前 ${rule.factor}，取值 (0, 1]`);
		if (raw === undefined) return;
		const factor = parseFactor(raw);
		if (factor === null) {
			deps.ui.notify('折扣系数必须是 (0, 1] 之间的数字', 'error');
			return;
		}
		rule.factor = factor;
	} else if (field === '匹配模型 match.model') {
		const raw = await deps.ui.input('新匹配正则', `当前 ${rule.match.model}`);
		if (raw === undefined) return;
		const model = parseRegex(raw);
		if (model === null) {
			deps.ui.notify('匹配模型必须是非空合法正则', 'error');
			return;
		}
		rule.match = { ...rule.match, model };
	} else if (field === '匹配 provider') {
		const raw = await deps.ui.input('新 provider 正则', '留空表示不限 provider');
		if (raw === undefined) return;
		const provider = parseRegex(raw);
		if (raw.trim() !== '' && provider === null) {
			deps.ui.notify('provider 不是合法正则', 'error');
			return;
		}
		rule.match = provider ? { ...rule.match, provider } : { model: rule.match.model };
	} else if (field === '起始日期 from') {
		const raw = await deps.ui.input(
			'from',
			`YYYY-MM-DD 或 YYYY-MM-DD HH:mm｜当前 ${String(rule.from ?? '')}`,
		);
		if (raw === undefined) return;
		if (!isValidRangeBound(raw.trim())) {
			deps.ui.notify('from 必须是 YYYY-MM-DD 或 YYYY-MM-DD HH:mm（且日期真实存在）', 'error');
			return;
		}
		rule.from = raw.trim();
	} else if (field === '结束日期 to') {
		const raw = await deps.ui.input(
			'to',
			`YYYY-MM-DD 或 YYYY-MM-DD HH:mm｜当前 ${String(rule.to ?? '')}`,
		);
		if (raw === undefined) return;
		if (!isValidRangeBound(raw.trim())) {
			deps.ui.notify('to 必须是 YYYY-MM-DD 或 YYYY-MM-DD HH:mm（且日期真实存在）', 'error');
			return;
		}
		rule.to = raw.trim();
	}

	const editedFrom = typeof rule.from === 'string' ? rule.from : undefined;
	const editedTo = typeof rule.to === 'string' ? rule.to : undefined;
	if (editedFrom && editedTo && rangeOrderInvalid(editedFrom, editedTo)) {
		deps.ui.notify(`起始晚于结束（${editedFrom} > ${editedTo}），未写入`, 'error');
		return;
	}

	config.rules[index] = rule as RuleSpec;
	if (persist(deps, config)) deps.ui.notify(`${row.id} 已更新`, 'info');
}

/**
 * `/pricing edit <id> <field> <value>` 的确定性单字段更新。
 *
 * 与面板里的 `editRule` 共用同一套校验/写入基线/项目级覆盖拒绝；交互入口只是多了对话框，
 * 不应出现「面板能拦住的非法值，命令行能写进去」的分叉。
 */
export async function editRuleField(
	deps: ActionDeps,
	row: RuleRow,
	field: string,
	raw: string,
): Promise<void> {
	if (!ensureIdentified(deps, row)) return;
	if (row.builtin || builtinIds().has(row.id)) {
		explainBuiltin(deps, row.id);
		return;
	}
	if (!ensureWritable(deps, ['rules'])) return;
	const config = readConfig(deps);
	const index = config.rules.findIndex((rule) => isRuleObject(rule) && rule.id === row.id);
	if (index < 0) {
		deps.ui.notify(`找不到规则 ${row.id}`, 'warning');
		return;
	}
	const rule = { ...config.rules[index] } as RuleSpec & Record<string, unknown>;
	if (typeof rule.match !== 'object' || rule.match === null) rule.match = { model: '' };

	switch (field.trim().toLowerCase()) {
		case 'factor': {
			const factor = parseFactor(raw);
			if (factor === null) {
				deps.ui.notify('折扣系数必须是 (0, 1] 之间的数字', 'error');
				return;
			}
			rule.factor = factor;
			break;
		}
		case 'model':
		case 'match.model': {
			const model = parseRegex(raw);
			if (model === null) {
				deps.ui.notify('匹配模型必须是非空合法正则', 'error');
				return;
			}
			rule.match = { ...rule.match, model };
			break;
		}
		case 'provider':
		case 'match.provider': {
			const trimmed = raw.trim();
			const provider =
				trimmed === '' || trimmed.toLowerCase() === 'none' ? null : parseRegex(trimmed);
			if (trimmed !== '' && trimmed.toLowerCase() !== 'none' && provider === null) {
				deps.ui.notify('provider 不是合法正则', 'error');
				return;
			}
			rule.match = provider ? { ...rule.match, provider } : { model: rule.match.model };
			break;
		}
		case 'from': {
			const value = raw.trim();
			if (!isValidRangeBound(value)) {
				deps.ui.notify(
					'from 必须是 YYYY-MM-DD 或 YYYY-MM-DD HH:mm（且日期真实存在）',
					'error',
				);
				return;
			}
			if (rule.kind !== 'date-range') {
				deps.ui.notify(`${row.id} 不是 date-range 规则，不能设置 from`, 'error');
				return;
			}
			rule.from = value;
			break;
		}
		case 'to': {
			const value = raw.trim();
			if (!isValidRangeBound(value)) {
				deps.ui.notify(
					'to 必须是 YYYY-MM-DD 或 YYYY-MM-DD HH:mm（且日期真实存在）',
					'error',
				);
				return;
			}
			if (rule.kind !== 'date-range') {
				deps.ui.notify(`${row.id} 不是 date-range 规则，不能设置 to`, 'error');
				return;
			}
			rule.to = value;
			break;
		}
		default:
			deps.ui.notify(`未知字段：${field}（支持 factor/model/provider/from/to）`, 'error');
			return;
	}

	const editedFrom = typeof rule.from === 'string' ? rule.from : undefined;
	const editedTo = typeof rule.to === 'string' ? rule.to : undefined;
	if (editedFrom && editedTo && rangeOrderInvalid(editedFrom, editedTo)) {
		deps.ui.notify(`起始晚于结束（${editedFrom} > ${editedTo}），未写入`, 'error');
		return;
	}
	const checked = compileRules({ builtin: [], custom: [rule as RuleSpec] });
	if (checked.problems.length > 0) {
		deps.ui.notify(`规则无效：${checked.problems[0]?.message ?? '未知错误'}`, 'error');
		return;
	}
	config.rules[index] = rule as RuleSpec;
	if (persist(deps, config)) deps.ui.notify(`${row.id} 已更新`, 'info');
}

/** `/pricing add ...`：由调用方构造 RuleSpec，写入前用与运行时相同的编译校验拦错。 */
export async function addRuleSpec(deps: ActionDeps, rule: RuleSpec): Promise<void> {
	if (!ensureWritable(deps, ['rules'])) return;
	const config = readConfig(deps);
	if (!ID_PATTERN.test(rule.id)) {
		deps.ui.notify('id 只允许小写字母/数字/连字符', 'error');
		return;
	}
	if (
		builtinIds().has(rule.id) ||
		config.rules.some((existing) => isRuleObject(existing) && existing.id === rule.id)
	) {
		deps.ui.notify(`id 已存在：${rule.id}`, 'error');
		return;
	}
	const checked = compileRules({ builtin: [], custom: [rule] });
	if (checked.problems.length > 0) {
		deps.ui.notify(`规则无效：${checked.problems[0]?.message ?? '未知错误'}`, 'error');
		return;
	}
	config.rules.push(rule);
	if (persist(deps, config)) deps.ui.notify(`已新增 ${rule.id}`, 'info');
}

const KIND_OPTIONS = ['time-window 时段折扣', 'date-range 促销期折扣', 'always 常驻折扣'];

export async function addRule(deps: ActionDeps): Promise<void> {
	if (!ensureWritable(deps, ['rules'])) return;
	const config = readConfig(deps);

	const kindLabel = await deps.ui.select('新增规则', KIND_OPTIONS);
	if (!kindLabel) return;
	const kind = KIND_OPTIONS.indexOf(kindLabel);
	if (kind < 0) return;

	const idRaw = await deps.ui.input('规则 id', '小写字母/数字/连字符，如 my-promo');
	if (idRaw === undefined) return;
	const id = idRaw.trim();
	if (!ID_PATTERN.test(id)) {
		deps.ui.notify('id 只允许小写字母/数字/连字符', 'error');
		return;
	}
	if (builtinIds().has(id) || config.rules.some((rule) => isRuleObject(rule) && rule.id === id)) {
		deps.ui.notify(`id 已存在：${id}`, 'error');
		return;
	}

	const modelRaw = await deps.ui.input('匹配模型正则', '不区分大小写，如 deepseek');
	if (modelRaw === undefined) return;
	const model = parseRegex(modelRaw);
	if (model === null) {
		deps.ui.notify('匹配模型必须是非空合法正则', 'error');
		return;
	}

	const factorRaw = await deps.ui.input('折扣系数 factor', '取值 (0, 1]，如 0.5');
	if (factorRaw === undefined) return;
	const factor = parseFactor(factorRaw);
	if (factor === null) {
		deps.ui.notify('折扣系数必须是 (0, 1] 之间的数字', 'error');
		return;
	}

	let rule: RuleSpec;
	if (kind === 0) {
		rule = {
			id,
			kind: 'time-window',
			match: { model },
			factor,
			windows: DEFAULT_WINDOWS,
			weekdays: [1, 2, 3, 4, 5],
			holidays: 'cn-fixed',
		};
		deps.ui.notify('时段沿用默认 09:00-12:00 / 14:00-18:00（可在配置里改）', 'info');
	} else if (kind === 1) {
		const from = await deps.ui.input('from', '促销开始，YYYY-MM-DD 或 YYYY-MM-DD HH:mm');
		if (from === undefined || !isValidRangeBound(from.trim())) {
			deps.ui.notify(
				'起始日期必须是 YYYY-MM-DD 或 YYYY-MM-DD HH:mm（且日期真实存在）',
				'error',
			);
			return;
		}
		const to = await deps.ui.input('to', '促销结束（含当日），YYYY-MM-DD 或 YYYY-MM-DD HH:mm');
		if (to === undefined || !isValidRangeBound(to.trim())) {
			deps.ui.notify(
				'结束日期必须是 YYYY-MM-DD 或 YYYY-MM-DD HH:mm（且日期真实存在）',
				'error',
			);
			return;
		}
		if (rangeOrderInvalid(from.trim(), to.trim())) {
			deps.ui.notify(`起始晚于结束（${from.trim()} > ${to.trim()}），未新增`, 'error');
			return;
		}
		rule = {
			id,
			kind: 'date-range',
			match: { model },
			factor,
			from: from.trim(),
			to: to.trim(),
		};
	} else {
		rule = { id, kind: 'always', match: { model }, factor };
	}

	config.rules.push(rule);
	if (persist(deps, config)) deps.ui.notify(`已新增 ${id}`, 'info');
}
