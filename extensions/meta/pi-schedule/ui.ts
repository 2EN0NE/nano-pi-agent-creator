import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Key, matchesKey, truncateToWidth } from '@earendil-works/pi-tui';
import { createLogger } from '@zenone/pi-logger';
import { bottomBorder, topBorder, withPluginHelp } from '@zenone/pi-tui-helpers';
import * as sched from './api.js';
import type { ScheduleDeps, TaskRunEntry, TriggerSpec } from './api.js';
import { scheduleCommands } from './commands.ts';

const log = createLogger('pi-schedule');

/** `ctx.ui.custom` 面板铁律①：所有视图 render() 行数恒定（docs/ui/template-ui/AGENTS.md §7.3.1）。 */
export const PANEL_ROWS = 20;
/** 内容区行数：20 - (顶框 + 顶栏 + 2 分隔线 + 3 行页脚 + 底框) = 12。 */
const CONTENT_ROWS = 12;
const LIST_VISIBLE = CONTENT_ROWS - 1; // 末行预留反馈消息
const HISTORY_VISIBLE_COLLAPSED = CONTENT_ROWS - 1;
const HISTORY_VISIBLE_EXPANDED = CONTENT_ROWS - 5;
const WEEKDAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'];

export interface DiscoveredTask {
	taskId: string;
	plugin?: string;
	label?: string;
	description?: string;
	spec?: TriggerSpec;
	allowedSpecKinds?: string[];
	envNames?: string[];
	osLabel?: string;
	entry?: { command: string[] };
	staticEnv?: Record<string, string>;
	logDir?: string;
}

export interface SchedulePanelOptions {
	ctx: ExtensionContext;
	pi: ExtensionAPI;
	root?: string;
	deps?: ScheduleDeps;
	envSource?: Record<string, string | undefined>;
	/** 固定「当前时间」用于测试（默认系统时钟）。 */
	now?: () => Date;
}

function pad(n: number): string {
	return String(n).padStart(2, '0');
}

/** 面向用户一律显示本机时区（持久化仍是 UTC ISO）。 */
export function formatLocalTime(iso: string | undefined): string {
	if (!iso) return '无记录';
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 紧凑本机时间（列表/历史用）：MM-DD HH:mm。 */
export function formatLocalShort(iso: string | undefined): string {
	if (!iso) return '无记录';
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 下一次触发时刻的本机友好展示（今天/明天/MM-DD HH:mm）。 */
export function formatNextTrigger(date: Date | null, now: Date = new Date()): string {
	if (!date) return '无';
	const sameDay = (a: Date, b: Date) =>
		a.getFullYear() === b.getFullYear() &&
		a.getMonth() === b.getMonth() &&
		a.getDate() === b.getDate();
	const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
	if (sameDay(date, now)) return `今天 ${hm}`;
	const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
	if (sameDay(date, tomorrow)) return `明天 ${hm}`;
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hm}`;
}

export function describeSpec(spec: TriggerSpec | undefined): string {
	if (!spec) return '未定义规则';
	if (spec.kind === 'window') {
		const interval = spec.intervalMinutes ?? 60;
		return `每日 ${spec.start}–${spec.end}（每 ${interval} 分）`;
	}
	const wd =
		spec.weekday === undefined
			? '每日'
			: `每周${WEEKDAY_LABELS[spec.weekday] ?? String(spec.weekday)}`;
	return `${wd} ${pad(spec.hour)}:${pad(spec.minute)}`;
}

export function specKindLabel(kind: string | undefined): string {
	if (kind === 'window') return '时间窗口 (window)';
	if (kind === 'calendar') return '日历时刻 (calendar)';
	return kind ?? '未知';
}

function triggerTimesOf(spec: TriggerSpec | undefined): string[] {
	if (!spec) return [];
	return sched.triggers(spec).map((t) => `${pad(t.hour)}:${pad(t.minute)}`);
}

export function statusShortLabel(status: string | undefined): string {
	if (status === 'ok') return '成功';
	if (status === 'skipped') return '跳过';
	if (status === 'failed' || status === 'error') return '失败';
	return status ?? '未知';
}

function triggerSourceLabel(trigger: string | undefined): string {
	return trigger === 'manual' ? '手动' : '自动';
}

function gateStateLabel(state: string): string {
	switch (state) {
		case 'enabled':
			return '已启用';
		case 'skipped-once':
			return '单次跳过';
		case 'task-disabled':
			return '持续停用';
		case 'gate-disabled':
			return '总闸关闭';
		default:
			return '总控不可读';
	}
}

interface TaskRow {
	taskId: string;
	plugin: string;
	label: string;
	description: string;
	defaultSpec: TriggerSpec | undefined;
	registeredSpec: TriggerSpec | undefined;
	effectiveSpec: TriggerSpec | undefined;
	ruleSource: 'persisted' | 'default';
	allowedSpecKinds: string[];
	envNames: string[];
	osLabel: string;
	entry?: { command: string[] };
	staticEnv?: Record<string, string>;
	logDir?: string;
	fromDiscovery: boolean;
	osRegistered: boolean;
	lastRun?: { at: string; status: string; reason: string; durationMs?: number };
}

export function collectTasks(pi: ExtensionAPI, root: string): TaskRow[] {
	const discovered = new Map<string, DiscoveredTask>();
	pi.events.emit('pi-schedule:discover', (task: DiscoveredTask) => {
		if (task && typeof task.taskId === 'string' && task.taskId)
			discovered.set(task.taskId, task);
	});
	const registry = sched.readRegistry(root);
	const rows = new Map<string, TaskRow>();
	for (const [taskId, record] of Object.entries(registry.tasks)) {
		rows.set(taskId, {
			taskId,
			plugin: String(record.plugin ?? ''),
			label: String(record.label ?? taskId),
			description: String(record.description ?? ''),
			defaultSpec: record.spec as TriggerSpec | undefined,
			registeredSpec: record.spec as TriggerSpec | undefined,
			effectiveSpec: record.spec as TriggerSpec | undefined,
			ruleSource: 'default',
			allowedSpecKinds: Array.isArray(record.allowedSpecKinds)
				? [...record.allowedSpecKinds]
				: [],
			envNames: Array.isArray(record.envNames) ? (record.envNames as string[]) : [],
			osLabel: String(record.osLabel ?? sched.defaultOsLabel(taskId)),
			entry: record.entry as { command: string[] } | undefined,
			staticEnv: record.staticEnv as Record<string, string> | undefined,
			logDir: record.logDir as string | undefined,
			fromDiscovery: false,
			osRegistered: record.osRegistered === true,
			lastRun: record.lastRun as TaskRow['lastRun'],
		});
	}
	for (const task of discovered.values()) {
		const existing = rows.get(task.taskId);
		const defaultSpec = task.spec ?? existing?.defaultSpec;
		rows.set(task.taskId, {
			taskId: task.taskId,
			plugin: task.plugin ?? existing?.plugin ?? '',
			label: task.label ?? existing?.label ?? task.taskId,
			description: task.description ?? existing?.description ?? '',
			defaultSpec,
			registeredSpec: existing?.registeredSpec,
			effectiveSpec: defaultSpec,
			ruleSource: 'default',
			allowedSpecKinds: task.allowedSpecKinds ?? existing?.allowedSpecKinds ?? [],
			envNames: task.envNames ?? existing?.envNames ?? [],
			osLabel: task.osLabel ?? existing?.osLabel ?? sched.defaultOsLabel(task.taskId),
			entry: task.entry ?? existing?.entry,
			staticEnv: task.staticEnv ?? existing?.staticEnv,
			logDir: task.logDir ?? existing?.logDir,
			fromDiscovery: true,
			osRegistered: existing?.osRegistered ?? false,
			lastRun: existing?.lastRun,
		});
	}
	const list = [...rows.values()]
		.sort((a, b) => a.plugin.localeCompare(b.plugin) || a.label.localeCompare(b.label))
		.map((row) => {
			const effective = sched.effectiveTaskRule(
				row.taskId,
				{ defaultSpec: row.defaultSpec, allowedSpecKinds: row.allowedSpecKinds },
				root,
			);
			return {
				...row,
				effectiveSpec: effective.spec,
				ruleSource: effective.source,
				allowedSpecKinds: effective.allowedSpecKinds,
			} as TaskRow;
		});
	return list;
}

function toTaskRecord(row: TaskRow) {
	return {
		taskId: row.taskId,
		plugin: row.plugin,
		label: row.label,
		description: row.description,
		spec: row.effectiveSpec ?? row.defaultSpec,
		envNames: row.envNames,
		osLabel: row.osLabel,
		entry: row.entry ?? { command: [] },
		...(row.allowedSpecKinds.length ? { allowedSpecKinds: row.allowedSpecKinds } : {}),
		...(row.staticEnv ? { staticEnv: row.staticEnv } : {}),
		...(row.logDir ? { logDir: row.logDir } : {}),
		osRegistered: row.osRegistered,
	};
}

const OS_STATE_LABEL: Record<string, string> = {
	registered: '已注册',
	unregistered: '未注册',
	unknown: '未知',
	unsupported: '平台不支持',
	remote: '远程不开放',
};

type Tab = 'overview' | 'rules' | 'history';
const TABS: Tab[] = ['overview', 'rules', 'history'];
const TAB_LABELS: Record<Tab, string> = {
	overview: '概览与运维',
	rules: '执行规则',
	history: '运行记录',
};

export interface PanelView {
	level: 'list' | 'detail';
	listSelected: number;
	detailTaskId: string | null;
	tab: Tab;
	tabSelected: Record<Tab, number>;
	historyExpanded: boolean;
}

function defaultView(): PanelView {
	return {
		level: 'list',
		listSelected: 0,
		detailTaskId: null,
		tab: 'overview',
		tabSelected: { overview: 0, rules: 0, history: 0 },
		historyExpanded: false,
	};
}

type SpecField = 'start' | 'end' | 'intervalMinutes' | 'hour' | 'minute' | 'weekday';

type PanelAction =
	{ type: 'close' } | { type: 'edit-spec'; taskId: string; field: SpecField; current: string };

interface TaskInfo {
	status: ReturnType<typeof sched.getScheduleStatus>;
	readiness: ReturnType<typeof sched.taskEnvReadiness>;
	health: ReturnType<typeof sched.evaluateTaskHealth>;
	history: TaskRunEntry[];
}

interface OverviewAction {
	key: 'register' | 'unregister' | 'sync-env' | 'clear-env';
	label: string;
	hint: string;
	danger?: boolean;
}

function overviewActions(row: TaskRow): OverviewAction[] {
	const envText = row.envNames.length ? row.envNames.join(', ') : '该任务无需凭证';
	return [
		{
			key: 'register',
			label: '注册或重新同步系统任务（LaunchAgent / crontab）',
			hint: '将按当前执行规则重写系统调度项',
		},
		{
			key: 'unregister',
			label: '注销系统任务',
			hint: '移除后不再自动唤醒；不会删除业务数据',
			danger: true,
		},
		{
			key: 'sync-env',
			label: '同步当前环境私有凭证（0600）',
			hint: `将把 ${envText} 写入 0600 私有环境（不打印、不写日志）`,
		},
		{
			key: 'clear-env',
			label: '清除私有凭证',
			hint: '将删除该任务的 0600 私有凭证文件',
			danger: true,
		},
	];
}

interface RuleRow {
	kind: 'kind' | 'field' | 'revert';
	label: string;
	value?: string;
	field?: SpecField;
	current?: string;
	hint: string;
}

function ruleRows(row: TaskRow): RuleRow[] {
	const spec = row.effectiveSpec;
	const out: RuleRow[] = [];
	if (row.allowedSpecKinds.length > 1) {
		out.push({
			kind: 'kind',
			label: '规则形态',
			value: specKindLabel(spec?.kind),
			hint: '在允许的规则形态之间切换（切换后保存并同步系统调度）',
		});
	}
	if (spec?.kind === 'window') {
		out.push({
			kind: 'field',
			label: '开始时间',
			value: spec.start,
			field: 'start',
			current: spec.start,
			hint: 'HH:MM 开始时间（空回车保留原值）',
		});
		out.push({
			kind: 'field',
			label: '结束时间',
			value: spec.end,
			field: 'end',
			current: spec.end,
			hint: 'HH:MM 结束时间（支持跨午夜，空回车保留原值）',
		});
		out.push({
			kind: 'field',
			label: '重试间隔',
			value: `${spec.intervalMinutes ?? 60} 分钟`,
			field: 'intervalMinutes',
			current: String(spec.intervalMinutes ?? 60),
			hint: '窗口内每隔多少分钟尝试一次',
		});
	} else if (spec?.kind === 'calendar') {
		out.push({
			kind: 'field',
			label: '小时',
			value: pad(spec.hour),
			field: 'hour',
			current: String(spec.hour),
			hint: '0–23（空回车保留原值）',
		});
		out.push({
			kind: 'field',
			label: '分钟',
			value: pad(spec.minute),
			field: 'minute',
			current: String(spec.minute),
			hint: '0–59（空回车保留原值）',
		});
		out.push({
			kind: 'field',
			label: '星期',
			value:
				spec.weekday === undefined
					? '每天'
					: `每周${WEEKDAY_LABELS[spec.weekday] ?? spec.weekday}`,
			field: 'weekday',
			current: spec.weekday === undefined ? '' : String(spec.weekday),
			hint: '0–6（0=周日）或留空=每天',
		});
	}
	out.push({
		kind: 'revert',
		label: '恢复插件默认规则',
		value: describeSpec(row.defaultSpec),
		hint: '删除持久化规则并回到插件默认执行规则（会清除未到期的单次跳过）',
	});
	return out;
}

function editFieldTitle(field: SpecField, current: string): string {
	if (field === 'start') return `开始时间 HH:MM（当前：${current || '未设置'}，空回车保留）`;
	if (field === 'end') return `结束时间 HH:MM（当前：${current || '未设置'}，空回车保留）`;
	if (field === 'intervalMinutes')
		return `重试间隔（分钟，当前：${current || '60'}，空回车保留）`;
	if (field === 'hour') return `小时 0–23（当前：${current || '0'}，空回车保留）`;
	if (field === 'minute') return `分钟 0–59（当前：${current || '0'}，空回车保留）`;
	return `星期 0–6 或留空=每天（当前：${current || '每天'}，空回车保留）`;
}

function normalizeClock(value: string): string | null {
	const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
	if (!match) return null;
	return `${pad(Number(match[1]))}:${match[2]}`;
}

function normalizeWeekday(value: string): number | undefined | null {
	const trimmed = value.trim();
	if (!trimmed || trimmed === '每天' || trimmed === '*') return undefined;
	if (/^[0-6]$/.test(trimmed)) return Number(trimmed);
	const names = ['日', '天', '一', '二', '三', '四', '五', '六'];
	const idx = names.indexOf(trimmed.replace(/^(周|星期)/, ''));
	if (trimmed.startsWith('周') || trimmed.startsWith('星期')) {
		if (idx === 0 || (idx === 1 && trimmed.endsWith('天'))) return 0;
		if (idx > 0) return idx === 1 && trimmed.endsWith('天') ? 0 : idx;
	}
	return null;
}

/** 对规则字段编辑结果应用并校验；空回车保留原值（返回原 spec）。 */
export function applySpecFieldEdit(
	spec: TriggerSpec,
	field: SpecField,
	rawInput: string,
): { ok: true; spec: TriggerSpec; changed: boolean } | { ok: false; message: string } {
	const raw = rawInput.trim();
	if (!raw) return { ok: true, spec, changed: false };
	// SAFETY: structuredClone 产出同形状副本；逐字段校验后会重新过 validateSpec。
	const next = structuredClone(spec) as unknown as Record<string, unknown>;
	if (field === 'start' || field === 'end') {
		if (next.kind !== 'window') return { ok: false, message: '当前规则不是时间窗口' };
		const clock = normalizeClock(raw);
		if (!clock) return { ok: false, message: `时间格式无效：${raw}（请用 HH:MM）` };
		next[field] = clock;
	} else if (field === 'intervalMinutes') {
		if (next.kind !== 'window') return { ok: false, message: '当前规则不是时间窗口' };
		const n = Number(raw);
		if (!Number.isInteger(n) || n <= 0)
			return { ok: false, message: `重试间隔必须为正整数：${raw}` };
		next.intervalMinutes = n;
	} else if (field === 'hour') {
		if (next.kind !== 'calendar') return { ok: false, message: '当前规则不是日历时刻' };
		const n = Number(raw);
		if (!Number.isInteger(n) || n < 0 || n > 23)
			return { ok: false, message: `小时必须为 0–23：${raw}` };
		next.hour = n;
	} else if (field === 'minute') {
		if (next.kind !== 'calendar') return { ok: false, message: '当前规则不是日历时刻' };
		const n = Number(raw);
		if (!Number.isInteger(n) || n < 0 || n > 59)
			return { ok: false, message: `分钟必须为 0–59：${raw}` };
		next.minute = n;
	} else if (field === 'weekday') {
		if (next.kind !== 'calendar') return { ok: false, message: '当前规则不是日历时刻' };
		const weekday = normalizeWeekday(raw);
		if (weekday === null)
			return { ok: false, message: `星期无效：${raw}（请填 0–6 或留空=每天）` };
		if (weekday === undefined) delete next.weekday;
		else next.weekday = weekday;
	}
	// SAFETY: 逐字段校验并走 validateSpec 后再作为 TriggerSpec 使用。
	const candidate = next as unknown as TriggerSpec;
	if (!sched.validateSpec(candidate))
		return { ok: false, message: '该组合不是有效的执行规则（触发点为空或超过上限）' };
	return { ok: true, spec: candidate, changed: true };
}

function defaultSpecOfKind(kind: string, fallback?: TriggerSpec): TriggerSpec {
	if (fallback?.kind === kind) return fallback;
	if (kind === 'calendar') return { kind: 'calendar', hour: 3, minute: 0 };
	return { kind: 'window', start: '03:00', end: '06:00', intervalMinutes: 60 };
}

/**
 * `/schedule` 总控面板（ADR-0187 D3–D6）：
 * Master-Detail 两级主视图：一级总览列表 → 二级三 Tab（概览与运维 / 执行规则 / 运行记录）。
 * `Enter` 只进入详情/编辑/确认；`Space` 专职闹钟式三态开关；`Esc` 逐级返回并保留视图状态。
 */
export async function openSchedulePanel(options: SchedulePanelOptions): Promise<void> {
	const { ctx, pi } = options;
	const root = options.root ?? sched.defaultRoot();
	const deps = options.deps ?? {};
	const envSource = options.envSource ?? process.env;
	const nowFn = options.now ?? (() => new Date());
	let view: PanelView = defaultView();
	let pendingMessage: string | undefined;
	let pendingSync: { label: string; run: () => string } | null = null;

	while (true) {
		let comp: ReturnType<typeof buildPanel> | undefined;
		// dialog-source: human 命令入口：/schedule 总控面板，仅人类主动调用（ADR-0161 B 类，B 类主视图）
		const action = await ctx.ui.custom<PanelAction>((tui, theme, _kb, done) => {
			comp = buildPanel({
				tui,
				theme,
				ctx,
				pi,
				root,
				deps,
				envSource,
				nowFn,
				initialView: view,
				initialMessage: pendingMessage,
				initialSync: pendingSync,
				done,
			});
			return withPluginHelp(comp.component, {
				commands: scheduleCommands,
				title: 'pi-schedule',
				rows: () => tui.terminal?.rows ?? 24,
				refresh: () => tui.requestRender(),
				accent: (text) => theme.fg('accent', text),
				hintStyle: (text) => theme.fg('dim', text),
				ui: ctx.ui,
				close: () => {
					if (comp) comp.getView();
					done({ type: 'close' });
				},
			});
		});
		if (comp) view = comp.getView();
		if (!action || action.type === 'close') return;

		pendingMessage = undefined;
		pendingSync = null;
		if (action.type === 'edit-spec') {
			const title = editFieldTitle(action.field, action.current);
			const raw = await ctx.ui.input(title, '');
			if (raw === undefined) {
				// Esc 取消：回到原页面原焦点，不写盘
				continue;
			}
			const before = collectTasks(pi, root).find((row) => row.taskId === action.taskId);
			if (!before || !before.effectiveSpec) {
				pendingMessage = '未找到任务或其执行规则';
				continue;
			}
			const applied = applySpecFieldEdit(before.effectiveSpec, action.field, raw);
			if (!applied.ok) {
				pendingMessage = `输入无效：${applied.message}`;
				continue;
			}
			if (!applied.changed) {
				pendingMessage = '未修改执行规则';
				continue;
			}
			const saved = sched.setTaskRule(action.taskId, applied.spec, root);
			if (!saved.ok) {
				pendingMessage = `保存规则失败：${saved.reason}`;
				continue;
			}
			log.info(
				'rule saved taskId=%s field=%s clearedSkip=%s',
				action.taskId,
				action.field,
				saved.clearedSkip === true,
			);
			const skipNote = saved.clearedSkip ? '（已清除原单次跳过）' : '';
			if (before.osRegistered) {
				// 已注册任务：重开面板先展示进度帧，再同步 OS 调度（失败保留规则并标待重新同步）
				pendingSync = {
					label: '同步系统调度',
					run: () => {
						const fresh = collectTasks(pi, root).find(
							(row) => row.taskId === action.taskId,
						);
						if (!fresh) return '已保存规则，但任务已从登记表消失';
						const res = sched.registerTask(toTaskRecord(fresh) as never, root, deps);
						log.info(
							'rule sync os taskId=%s ok=%s reason=%s',
							action.taskId,
							res.ok,
							res.reason,
						);
						return res.ok
							? `已保存规则并同步系统调度${skipNote}`
							: `规则已保存，但同步系统调度失败：${res.reason}（待重新同步 OS）`;
					},
				};
			} else {
				pendingMessage = `已保存执行规则${skipNote}`;
			}
		}
	}
}

interface BuildPanelOptions {
	tui: {
		requestRender: () => void;
		terminal?: { rows?: number };
	};
	theme: {
		// 与 pi-tui-helpers 同口径：宽松签名以同时兼容 pi 的 Theme 与 headless 纯对象 mock。
		fg: (color: any, text: string) => string;
		bold: (text: string) => string;
		bg?: (color: any, text: string) => string;
	};
	ctx: ExtensionContext;
	pi: ExtensionAPI;
	root: string;
	deps: ScheduleDeps;
	envSource: Record<string, string | undefined>;
	nowFn: () => Date;
	initialView: PanelView;
	initialMessage?: string;
	initialSync?: { label: string; run: () => string } | null;
	done: (action: PanelAction) => void;
}

function buildPanel(opts: BuildPanelOptions) {
	const { tui, theme, pi, root, deps, envSource, nowFn, done } = opts;
	const view: PanelView = {
		...opts.initialView,
		tabSelected: { ...opts.initialView.tabSelected },
	};
	let tasks: TaskRow[] = [];
	let info = new Map<string, TaskInfo>();
	let gate = sched.readGate(root);
	let registryReadable = true;
	let skillVisible = false;
	let message = opts.initialMessage ?? '';
	let busy = false;
	let closed = false;
	let pendingTimer: ReturnType<typeof setTimeout> | null = null;
	let confirmModal: { title: string; lines: string[]; danger?: boolean; run: () => void } | null =
		null;
	let stopModal: {
		taskId: string;
		options: Array<{
			value: 'skip-once' | 'disable' | 'resume';
			label: string;
			desc: string;
			danger?: boolean;
		}>;
		selected: number;
	} | null = null;

	let cachedLines: string[] | null = null;
	let cachedWidth = 0;
	const invalidate = () => {
		cachedLines = null;
	};

	const row = (text: string): string => `  ${text}`;

	const refresh = () => {
		gate = sched.readGate(root);
		registryReadable = sched.readRegistry(root).readable;
		tasks = collectTasks(pi, root);
		try {
			const commands = pi.getCommands();
			skillVisible = commands.some(
				(c) => c.source === 'skill' && c.name === 'skill:pi-schedule',
			);
		} catch {
			skillVisible = false;
		}
		const platform = deps.platform ?? process.platform;
		const crontab =
			platform === 'linux' && sched.canManageSchedule(deps).ok
				? sched.readCrontab(deps.exec ?? sched.defaultExec)
				: undefined;
		const statusDeps = crontab ? { ...deps, crontab } : deps;
		info = new Map(
			tasks.map((task) => {
				const status = sched.getScheduleStatus(toTaskRecord(task) as never, statusDeps);
				const readiness = sched.taskEnvReadiness(task.taskId, task.envNames, {
					root,
					env: envSource,
				});
				const history = sched.readTaskHistory(task.taskId, root).entries;
				const health = sched.evaluateTaskHealth({
					taskId: task.taskId,
					effectiveSpec: task.effectiveSpec,
					registeredSpec: task.registeredSpec,
					osRegistered: task.osRegistered,
					osState: status.state,
					gate,
					envReadiness: readiness,
					envNames: task.envNames,
					history,
					logDir: task.logDir,
					now: nowFn(),
				});
				return [task.taskId, { status, readiness, health, history }];
			}),
		);
		// 夹紧各视图选中项，避免越界渲染空列表
		view.listSelected = Math.max(0, Math.min(view.listSelected, Math.max(0, tasks.length - 1)));
		if (view.detailTaskId && !tasks.some((t) => t.taskId === view.detailTaskId)) {
			view.level = 'list';
			view.detailTaskId = null;
		}
		if (view.detailTaskId) {
			const task = tasks.find((t) => t.taskId === view.detailTaskId)!;
			view.tabSelected.overview = Math.max(
				0,
				Math.min(view.tabSelected.overview, Math.max(0, overviewActions(task).length - 1)),
			);
			view.tabSelected.rules = Math.max(
				0,
				Math.min(view.tabSelected.rules, Math.max(0, ruleRows(task).length - 1)),
			);
			const historyLen = info.get(task.taskId)?.history.length ?? 0;
			view.tabSelected.history = Math.max(
				0,
				Math.min(view.tabSelected.history, Math.max(0, historyLen - 1)),
			);
		}
		invalidate();
	};

	const finish = () => {
		if (closed) return;
		closed = true;
		if (pendingTimer) {
			clearTimeout(pendingTimer);
			pendingTimer = null;
		}
		done({ type: 'close' });
	};

	const runAction = (label: string, action: () => string) => {
		busy = true;
		message = `正在执行：${label}…`;
		invalidate();
		tui.requestRender();
		pendingTimer = setTimeout(() => {
			pendingTimer = null;
			if (closed) return;
			try {
				const resultMessage = action();
				refresh();
				message = resultMessage;
			} catch (error) {
				message = `操作失败：${error instanceof Error ? error.message : 'unknown'}`;
				log.warn('schedule action failed label=%s error=%s', label, String(error));
			}
			busy = false;
			invalidate();
			tui.requestRender();
		}, 0);
	};

	if (opts.initialSync) {
		busy = true;
		message = `正在执行：${opts.initialSync.label}…`;
		invalidate();
		const initialSync = opts.initialSync;
		pendingTimer = setTimeout(() => {
			pendingTimer = null;
			if (closed) return;
			try {
				const resultMessage = initialSync.run();
				refresh();
				message = resultMessage;
			} catch (error) {
				message = `操作失败：${error instanceof Error ? error.message : 'unknown'}`;
				log.warn('schedule initial sync failed: %s', String(error));
			}
			busy = false;
			invalidate();
			tui.requestRender();
		}, 0);
	} else {
		busy = true;
		if (!message) message = '正在读取调度状态…';
		invalidate();
		// 打开面板先画一帧进度，再在下一 tick 读 OS 状态（launchctl/crontab 是同步子进程）。
		pendingTimer = setTimeout(() => {
			pendingTimer = null;
			if (closed) return;
			try {
				refresh();
				message = opts.initialMessage ?? '';
			} catch (error) {
				message = `读取调度状态失败：${error instanceof Error ? error.message : 'unknown'}`;
				log.warn('schedule refresh failed: %s', String(error));
			}
			busy = false;
			invalidate();
			tui.requestRender();
		}, 0);
	}

	const activeTask = () => tasks.find((t) => t.taskId === view.detailTaskId);
	const activeInfo = (taskId: string | null) => (taskId ? info.get(taskId) : undefined);
	const gateStateOf = (taskId: string) => sched.computeGateState(gate, taskId, nowFn());

	const markerOf = (taskId: string): string => {
		const state = gateStateOf(taskId);
		if (state === 'skipped-once') return '[~]';
		if (state === 'enabled') return '[x]';
		return '[ ]';
	};

	const openStopChoice = (task: TaskRow) => {
		const state = gateStateOf(task.taskId);
		if (state === 'task-disabled') {
			// 持续停用态：一键恢复，不弹窗
			const result = sched.setTaskGate(task.taskId, true, root);
			if (result.ok) {
				gate = sched.readGate(root);
				message = `已恢复任务：${task.label}`;
				log.info('task gate restored taskId=%s', task.taskId);
			} else {
				message = `总控开关保存失败：${result.reason}`;
			}
			refresh();
			return;
		}
		const spec = task.effectiveSpec;
		const until = spec ? sched.computeSkipUntil(spec, nowFn()) : null;
		const optionsList: Array<{
			value: 'skip-once' | 'disable' | 'resume';
			label: string;
			desc: string;
			danger?: boolean;
		}> = [];
		if (state === 'skipped-once') {
			optionsList.push({
				value: 'resume',
				label: '恢复下一次运行',
				desc: '清除单次跳过，按当前执行规则正常运行',
			});
		} else {
			const untilText = until ? formatLocalTime(until) : '下一窗口结束';
			optionsList.push({
				value: 'skip-once',
				label: '只跳过下一次',
				desc: `跳过 ${describeSpec(spec)} 的下一窗口，至 ${untilText} 后自动恢复`,
			});
		}
		optionsList.push({
			value: 'disable',
			label: '以后都关闭',
			desc: '持续停用，直到手动重新开启',
			danger: true,
		});
		stopModal = { taskId: task.taskId, options: optionsList, selected: 0 };
	};

	const applyStopChoice = () => {
		if (!stopModal) return;
		const task = tasks.find((t) => t.taskId === stopModal!.taskId);
		const choice = stopModal.options[stopModal.selected];
		stopModal = null;
		if (!task || !choice) return;
		if (choice.value === 'skip-once') {
			const until = task.effectiveSpec
				? sched.computeSkipUntil(task.effectiveSpec, nowFn())
				: null;
			if (!until) {
				message = '无法计算单次跳过截止时刻（执行规则无效）';
				return;
			}
			const res = sched.setTaskSkipUntil(task.taskId, until, root);
			if (res.ok) {
				gate = sched.readGate(root);
				message = `已跳过下一次：${task.label}（至 ${formatLocalTime(until)} 自动恢复）`;
				log.info('task skip-once set taskId=%s until=%s', task.taskId, until);
			} else message = `单次跳过保存失败：${res.reason}`;
		} else if (choice.value === 'resume') {
			const res = sched.clearTaskSkip(task.taskId, root);
			if (res.ok) {
				gate = sched.readGate(root);
				message = `已恢复下一次运行：${task.label}`;
				log.info('task skip-once cleared taskId=%s', task.taskId);
			} else message = `恢复失败：${res.reason}`;
		} else {
			const res = sched.setTaskGate(task.taskId, false, root);
			if (res.ok) {
				sched.clearTaskSkip(task.taskId, root);
				gate = sched.readGate(root);
				message = `已持续停用：${task.label}`;
				log.info('task gate disabled taskId=%s', task.taskId);
			} else message = `总控开关保存失败：${res.reason}`;
		}
		refresh();
	};

	const syncRegistration = (task: TaskRow, label: string, after?: () => string) => {
		runAction(label, () => {
			const res = sched.registerTask(toTaskRecord(task) as never, root, deps);
			log.info('register task=%s ok=%s reason=%s', task.taskId, res.ok, res.reason);
			const base = after ? after() : res.ok ? '已注册系统任务' : `注册失败：${res.reason}`;
			if (!res.ok) return `同步系统调度失败：${res.reason}（规则/开关保留，待重新同步 OS）`;
			return base;
		});
	};

	const openConfirm = (title: string, lines: string[], run: () => string, danger = false) => {
		confirmModal = { title, lines, danger, run: () => runAction(title, run) };
	};

	const renderFrame = (
		width: number,
		headerLine: string,
		content: string[],
		footer: [string, string, string],
	): string[] => {
		const safe = Math.max(24, width);
		const lines: string[] = [];
		lines.push(topBorder('── pi-schedule ', safe));
		lines.push(headerLine);
		lines.push(` ${'─'.repeat(Math.max(0, safe - 2))} `);
		for (let i = 0; i < CONTENT_ROWS; i += 1) lines.push(content[i] ?? '');
		lines.push(` ${'─'.repeat(Math.max(0, safe - 2))} `);
		lines.push(footer[0]);
		lines.push(footer[1]);
		lines.push(footer[2]);
		lines.push(bottomBorder(safe));
		return lines.map((line) => truncateToWidth(line, safe));
	};

	const listText = (task: TaskRow): string => {
		const idx = tasks.findIndex((t) => t.taskId === task.taskId);
		const cursor = idx === view.listSelected ? '>' : ' ';
		const suffix = task.fromDiscovery ? '' : '（插件未加载）';
		const plugin = task.plugin || '未登记插件';
		const cached = activeInfo(task.taskId);
		const marker = markerOf(task.taskId);
		const warn = cached && cached.health.anomalyCount > 0 ? ' [!]' : '';
		const next = task.effectiveSpec
			? formatNextTrigger(sched.nextTriggerDate(task.effectiveSpec, nowFn()), nowFn())
			: '无';
		const last = task.lastRun
			? `${statusShortLabel(task.lastRun.status)} ${formatLocalShort(task.lastRun.at)}`
			: '无记录';
		return `${cursor} ${marker}${warn} ${plugin} · ${task.label}${suffix} · ${describeSpec(task.effectiveSpec)} · 下次 ${next} · 上次 ${last}`;
	};

	const listFooter = (): [string, string, string] => {
		const task = tasks[view.listSelected];
		let context = '当前：无选中任务';
		if (task) {
			const cached = activeInfo(task.taskId);
			const state = gateStateLabel(gateStateOf(task.taskId));
			const next = task.effectiveSpec
				? formatNextTrigger(sched.nextTriggerDate(task.effectiveSpec, nowFn()), nowFn())
				: '无';
			const os = OS_STATE_LABEL[cached?.status.state ?? 'unknown'] ?? '未知';
			const envText = sched.describeTaskEnv(task.envNames, cached?.readiness);
			context = `当前：${task.label}（${state} · 下次 ${next} · OS ${os} · 凭证 ${envText}）`;
		}
		return [
			row('说明：总控统一保管各插件执行规则与开关；总闸关闭时全部任务跳过'),
			row(context),
			row('↑↓ 选择 · Enter 详情 · Space 开关/跳过 · g 总闸 · Esc 关闭'),
		];
	};

	const renderList = (width: number): string[] => {
		const safe = Math.max(24, width);
		const anomalyTotal = [...info.values()].reduce(
			(total, item) => total + item.health.anomalyCount,
			0,
		);
		const header = truncateToWidth(
			row(
				`总闸：[${!gate.readable ? '状态不可读取（按禁止处理）' : gate.global ? '开' : '关'}] · 任务 ${tasks.length} 个 · 异常 ${anomalyTotal} 项${registryReadable ? '' : ' · 登记表不可读取'}`,
			),
			safe,
		);
		const content: string[] = [];
		if (!tasks.length && !busy) {
			content.push(row('暂无接入的定时任务（等待插件响应 discover 或注册）'));
			content.push(
				row(
					skillVisible
						? '接入指引：已检测到 pi-schedule 技能，可用该技能接入新插件，或运行 /schedule audit 巡检当前仓库'
						: '接入指引：未检测到 pi-schedule 技能，可查阅插件 README 或运行 /schedule audit 巡检',
				),
			);
		} else {
			const start = Math.max(0, Math.min(view.listSelected, Math.max(0, tasks.length - 1)));
			const offset = start >= LIST_VISIBLE ? start - LIST_VISIBLE + 1 : 0;
			const visible = tasks.slice(offset, offset + LIST_VISIBLE);
			for (let i = 0; i < visible.length; i += 1) {
				const task = visible[i]!;
				const isSelected = offset + i === view.listSelected;
				const text = listText(task);
				content.push(row(isSelected ? theme.fg('accent', text) : text));
			}
		}
		if (message) content[CONTENT_ROWS - 1] = row(theme.fg('accent', message));
		return renderFrame(safe, header, content, listFooter());
	};

	const findOverviewAction = (task: TaskRow): OverviewAction | undefined =>
		overviewActions(task)[view.tabSelected.overview];

	const overviewActionRun = (task: TaskRow, action: OverviewAction) => {
		if (action.key === 'register') {
			openConfirm(
				`确认注册或重新同步系统任务：${task.label}`,
				[
					'将在当前用户下写入系统调度项（macOS LaunchAgent / Linux crontab 标记块）。',
					`当前执行规则：${describeSpec(task.effectiveSpec)}`,
					`凭证变量：${task.envNames.length ? task.envNames.join(', ') : '无需凭证'}`,
					'注册本身不读取凭证；凭证需另行同步到 0600 私有环境。',
				],
				() => {
					const res = sched.registerTask(toTaskRecord(task) as never, root, deps);
					log.info('register task=%s ok=%s reason=%s', task.taskId, res.ok, res.reason);
					return res.ok
						? '已注册系统任务'
						: `注册失败：${res.reason}（规则/开关保留，待重新同步 OS）`;
				},
			);
			return;
		}
		if (action.key === 'unregister') {
			openConfirm(
				`确认注销系统任务：${task.label}`,
				['移除后不再自动唤醒；不会删除记忆或业务数据。'],
				() => {
					const res = sched.unregisterTask(toTaskRecord(task) as never, root, deps);
					log.info('unregister task=%s ok=%s reason=%s', task.taskId, res.ok, res.reason);
					return res.ok ? '已注销系统任务' : `注销失败：${res.reason}`;
				},
				true,
			);
			return;
		}
		if (action.key === 'sync-env') {
			if (!task.envNames.length) {
				message = '该任务未声明凭证变量';
				return;
			}
			const missing = task.envNames.filter((name) => envSource[name] === undefined);
			openConfirm(
				`确认同步私有凭证：${task.label}`,
				[
					`将把以下变量名写入 0600 私有环境：${task.envNames.join(', ')}`,
					missing.length ? `当前环境缺失：${missing.join(', ')}` : '当前环境全部就绪',
					'不打印、不写日志、不进入 plist/crontab。',
				],
				() => {
					const res = sched.writeTaskEnv(task.taskId, task.envNames, envSource, root);
					log.info(
						'sync env task=%s written=%d missing=%d ok=%s',
						task.taskId,
						res.written.length,
						res.missing.length,
						res.ok,
					);
					return res.ok
						? `已同步私有凭证：${res.written.join(', ') || '无'}${res.missing.length ? `；缺失 ${res.missing.join(', ')}` : ''}${res.preserved?.length ? `；保留原有 ${res.preserved.join(', ')}` : ''}`
						: `同步失败：${res.reason}`;
				},
			);
			return;
		}
		openConfirm(
			`确认清除私有凭证：${task.label}`,
			[`将删除 ${sched.taskEnvPath(task.taskId, root)}`],
			() => {
				const res = sched.clearTaskEnv(task.taskId, root);
				log.info('clear env task=%s ok=%s', task.taskId, res.ok);
				return res.ok ? '已清除私有凭证' : `清除失败：${res.reason}`;
			},
			true,
		);
	};

	const renderDetailTop = (task: TaskRow, safe: number): string => {
		const tabs = TABS.map((tab) => {
			const label = TAB_LABELS[tab];
			const text = tab === view.tab ? `[${label}]` : ` ${label} `;
			return tab === view.tab ? theme.fg('accent', theme.bold(text)) : text;
		}).join(' ');
		return truncateToWidth(row(`${task.label} ｜ ${tabs}`), safe);
	};

	const renderOverviewTab = (task: TaskRow): string[] => {
		const cached = activeInfo(task.taskId);
		const content: string[] = [];
		const state = gateStateLabel(gateStateOf(task.taskId));
		const next = task.effectiveSpec
			? formatNextTrigger(sched.nextTriggerDate(task.effectiveSpec, nowFn()), nowFn())
			: '无';
		content.push(
			row(
				`运行态：${markerOf(task.taskId)} ${state} · 下次 ${next}（总闸${gate.readable ? (gate.global ? '开' : '关') : '不可读'}）`,
			),
		);
		const os = OS_STATE_LABEL[cached?.status.state ?? 'unknown'] ?? '未知';
		const envText = sched.describeTaskEnv(task.envNames, cached?.readiness);
		content.push(
			row(
				`健康诊断：OS ${os}(${cached?.status.detail ?? 'unknown'}) · 凭证 ${envText} · 连续失败 ${cached?.health.consecutiveFailures ?? 0}`,
			),
		);
		const last = cached?.history[0];
		content.push(
			row(
				last
					? `最近运行：${formatLocalShort(last.at)} · ${triggerSourceLabel(last.trigger)} · ${statusShortLabel(last.status)} · ${sched.describeScheduleReason(last.reason, last.reasonText)}${last.durationMs !== undefined ? ` · ${(last.durationMs / 1000).toFixed(1)}s` : ''}${last.summary ? ` · ${last.summary}` : ''}`
					: '最近运行：无记录',
			),
		);
		const logDir = task.logDir ?? sched.paths(root).logsDir;
		content.push(row(`日志路径：${logDir}`));
		const anomalies = cached?.health.anomalies ?? [];
		if (anomalies.length) {
			content.push(
				row(theme.fg('warning', `异常：[!] ${anomalies.map((a) => a.label).join('；')}`)),
			);
		}
		const actions = overviewActions(task);
		for (let i = 0; i < actions.length; i += 1) {
			const hint = `（${actions[i]!.hint}）`;
			const text = `${actions[i]!.label}${hint}`;
			const isSel = i === view.tabSelected.overview;
			content.push(row(isSel ? theme.fg('accent', `> ${text}`) : `  ${text}`));
		}
		if (message) content[CONTENT_ROWS - 1] = row(theme.fg('accent', message));
		return content;
	};

	const renderRulesTab = (task: TaskRow): string[] => {
		const cached = activeInfo(task.taskId);
		const content: string[] = [];
		const spec = task.effectiveSpec;
		const defaultText = describeSpec(task.defaultSpec);
		content.push(
			row(
				`规则来源：${task.ruleSource === 'persisted' ? '自定义规则' : '插件默认规则'}（插件默认：${defaultText}）`,
			),
		);
		const kindNote = task.allowedSpecKinds.length > 1 ? '' : '（固定不可编辑）';
		content.push(row(`规则形态：${specKindLabel(spec?.kind)}${kindNote}`));
		const times = triggerTimesOf(spec);
		content.push(row(`触发时刻：${times.length ? times.join(' · ') : '（无有效触发点）'}`));
		const next = spec ? formatNextTrigger(sched.nextTriggerDate(spec, nowFn()), nowFn()) : '无';
		const syncLabel = task.osRegistered
			? cached?.health.ruleSynced
				? 'OS 已同步'
				: theme.fg('warning', '待重新同步 OS')
			: '未注册系统任务';
		content.push(row(`下次：${next} · ${syncLabel}`));

		const rows = ruleRows(task);
		for (let i = 0; i < rows.length; i += 1) {
			const item = rows[i]!;
			const isSel = i === view.tabSelected.rules;
			const value = item.value ? `：${item.value}` : '';
			const text = `${item.kind === 'kind' || item.kind === 'field' ? '' : ''}${item.label}${value}`;
			content.push(row(isSel ? theme.fg('accent', `> ${text}`) : `  ${text}`));
		}
		if (message) content[CONTENT_ROWS - 1] = row(theme.fg('accent', message));
		return content;
	};

	const historyLine = (entry: TaskRunEntry): string => {
		const duration =
			entry.durationMs !== undefined ? ` · ${(entry.durationMs / 1000).toFixed(1)}s` : '';
		const summary = entry.summary ? ` · ${entry.summary}` : '';
		return `${formatLocalShort(entry.at)} · ${triggerSourceLabel(entry.trigger)} · ${statusShortLabel(entry.status)} · ${sched.describeScheduleReason(entry.reason, entry.reasonText)}${duration}${summary}`;
	};

	const renderHistoryTab = (task: TaskRow): string[] => {
		const cached = activeInfo(task.taskId);
		const entries = cached?.history ?? [];
		const content: string[] = [];
		if (!entries.length) {
			content.push(row('暂无运行记录（尚未执行或未接入运行上报）'));
			if (message) content[CONTENT_ROWS - 1] = row(theme.fg('accent', message));
			return content;
		}
		const expanded = view.historyExpanded;
		const visibleCount = expanded ? HISTORY_VISIBLE_EXPANDED : HISTORY_VISIBLE_COLLAPSED;
		const sel = Math.max(0, Math.min(view.tabSelected.history, entries.length - 1));
		const offset = sel >= visibleCount ? sel - visibleCount + 1 : 0;
		const visible = entries.slice(offset, offset + visibleCount);
		for (let i = 0; i < visible.length; i += 1) {
			const entry = visible[i]!;
			const isSel = offset + i === sel;
			const text = historyLine(entry);
			content.push(row(isSel ? theme.fg('accent', `> ${text}`) : `  ${text}`));
		}
		if (expanded) {
			const entry = entries[sel]!;
			content.push(
				row(
					`  原因：${entry.reason}（${sched.describeScheduleReason(entry.reason, entry.reasonText)}）`,
				),
			);
			content.push(
				row(
					`  时间：${formatLocalTime(entry.at)}（本机） · 来源：${triggerSourceLabel(entry.trigger)}${entry.durationMs !== undefined ? ` · 耗时 ${entry.durationMs}ms` : ''}`,
				),
			);
			content.push(row(`  摘要：${entry.summary ?? '无'}`));
		}
		if (message) content[CONTENT_ROWS - 1] = row(theme.fg('accent', message));
		return content;
	};

	const detailFooter = (task: TaskRow): [string, string, string] => {
		const cached = activeInfo(task.taskId);
		if (view.tab === 'overview') {
			const action = findOverviewAction(task);
			return [
				row('说明：查看本任务健康状态并执行系统注册或 0600 私有凭证维护'),
				row(action ? `当前：${action.label}（${action.hint}）` : '当前：无可选运维动作'),
				row('Tab/←→ 切页 · ↑↓ 选择 · Enter 执行 · Space 开关/跳过 · Esc 返回'),
			];
		}
		if (view.tab === 'rules') {
			const rows = ruleRows(task);
			const item = rows[view.tabSelected.rules];
			return [
				row('说明：执行规则由总控统一保管；已注册任务保存后自动同步系统调度'),
				row(
					item
						? `当前：${item.label}${item.value ? ` ${item.value}` : ''}（${item.hint}）`
						: '当前：无可选字段',
				),
				row('Tab/←→ 切页 · ↑↓ 选择 · Enter 编辑 · Space 开关/跳过 · Esc 返回'),
			];
		}
		const entries = cached?.history ?? [];
		const entry = entries[view.tabSelected.history];
		return [
			row('说明：按时间倒序保留最近 20 条运行记录（不含记忆或业务正文）'),
			row(
				entry
					? `当前：${historyLine(entry)}（Ctrl+Shift+O 展开详情）`
					: '当前：暂无运行记录',
			),
			row('Tab/←→ 切页 · ↑↓ 滚动 · Ctrl+Shift+O 展开 · Space 开关 · Esc 返回'),
		];
	};

	const renderDetail = (width: number): string[] => {
		const safe = Math.max(24, width);
		const task = activeTask();
		if (!task) {
			// 首帧刷新尚未完成时 tasks 为空：不要在这时降级回一级列表（会丢掉详情层级）。
			if (!busy && tasks.length > 0) {
				view.level = 'list';
				view.detailTaskId = null;
				return renderList(width);
			}
			return renderFrame(
				safe,
				row('正在读取任务详情…'),
				[message ? row(theme.fg('accent', message)) : row('正在加载…')],
				[row('说明：正在读取任务详情与健康状态'), row('当前：正在加载'), row('Esc 返回')],
			);
		}
		const content =
			view.tab === 'overview'
				? renderOverviewTab(task)
				: view.tab === 'rules'
					? renderRulesTab(task)
					: renderHistoryTab(task);
		return renderFrame(safe, renderDetailTop(task, safe), content, detailFooter(task));
	};

	const renderStopModal = (width: number): string[] => {
		const safe = Math.max(24, width);
		const task = tasks.find((t) => t.taskId === stopModal!.taskId);
		const header = truncateToWidth(
			row(
				`关停任务：${task?.label ?? stopModal!.taskId} · ${describeSpec(task?.effectiveSpec)}`,
			),
			safe,
		);
		const content: string[] = [];
		if (task && task.effectiveSpec) {
			const nextUntil = sched.computeSkipUntil(task.effectiveSpec, nowFn());
			content.push(
				row(
					`下一窗口：${formatLocalTime(nextUntil ?? undefined)}（${describeSpec(task.effectiveSpec)}）`,
				),
			);
		}
		const opts = stopModal!.options;
		for (let i = 0; i < opts.length; i += 1) {
			const opt = opts[i]!;
			const isSel = i === stopModal!.selected;
			const text = `${opt.label} — ${opt.desc}`;
			const colored = opt.danger
				? theme.fg('error', text)
				: isSel
					? theme.fg('accent', text)
					: text;
			content.push(row(isSel ? `> ${colored}` : `  ${colored}`));
		}
		if (message) content[CONTENT_ROWS - 1] = row(theme.fg('accent', message));
		const selected = opts[stopModal!.selected];
		return renderFrame(safe, header, content, [
			row('说明：单次跳过不改系统注册，过截止时刻自动恢复；持续停用需手动开启'),
			row(selected ? `当前：${selected.label}（${selected.desc}）` : '当前：选择关停方式'),
			row('↑↓ 选择 · Enter 确认 · Esc 取消'),
		]);
	};

	const renderConfirmModal = (width: number): string[] => {
		const safe = Math.max(24, width);
		const modal = confirmModal!;
		const header = truncateToWidth(row(`确认操作：${modal.title}`), safe);
		const content: string[] = [];
		content.push(row(theme.fg(modal.danger ? 'error' : 'accent', modal.title)));
		for (const line of modal.lines)
			content.push(row(modal.danger ? theme.fg('error', line) : line));
		if (message) content[CONTENT_ROWS - 1] = row(theme.fg('accent', message));
		return renderFrame(safe, header, content, [
			row('说明：确认后立即执行所选操作；Esc 取消不改动任何状态'),
			row(`当前：${modal.title}`),
			row('Enter 确认 · Esc 取消'),
		]);
	};

	const component = {
		invalidate,
		dispose() {
			closed = true;
			if (pendingTimer) {
				clearTimeout(pendingTimer);
				pendingTimer = null;
			}
		},
		getView(): PanelView {
			return { ...view, tabSelected: { ...view.tabSelected } };
		},
		render(width: number): string[] {
			const safe = Math.max(24, width);
			if (cachedLines && cachedWidth === safe) return cachedLines;
			let lines: string[];
			if (confirmModal) lines = renderConfirmModal(safe);
			else if (stopModal) lines = renderStopModal(safe);
			else if (view.level === 'detail') lines = renderDetail(safe);
			else lines = renderList(safe);
			cachedLines = lines;
			cachedWidth = safe;
			return lines;
		},
		handleInput(data: string) {
			// 确认弹窗
			if (confirmModal) {
				if (matchesKey(data, Key.escape)) {
					confirmModal = null;
					message = '';
					invalidate();
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.enter)) {
					const run = confirmModal.run;
					confirmModal = null;
					run();
				}
				tui.requestRender();
				return;
			}
			// 关停三态二选一
			if (stopModal) {
				if (matchesKey(data, Key.escape)) {
					stopModal = null;
					message = '';
					invalidate();
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
					const step = matchesKey(data, Key.up) ? -1 : 1;
					stopModal.selected = Math.max(
						0,
						Math.min(stopModal.options.length - 1, stopModal.selected + step),
					);
					invalidate();
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.enter)) {
					applyStopChoice();
					invalidate();
					tui.requestRender();
					return;
				}
				tui.requestRender();
				return;
			}
			if (matchesKey(data, Key.escape)) {
				if (view.level === 'detail') {
					view.level = 'list';
					view.detailTaskId = null;
					view.historyExpanded = false;
					message = '';
					invalidate();
					tui.requestRender();
					return;
				}
				finish();
				return;
			}

			if (busy) return;

			if (matchesKey(data, Key.ctrlShift('o'))) {
				if (view.level === 'detail' && view.tab === 'history') {
					view.historyExpanded = !view.historyExpanded;
					invalidate();
					tui.requestRender();
				}
				return;
			}

			// 详情页 Tab 切换
			if (view.level === 'detail') {
				if (
					matchesKey(data, Key.tab) ||
					matchesKey(data, Key.left) ||
					matchesKey(data, Key.right)
				) {
					const prev = matchesKey(data, Key.left);
					const idx = TABS.indexOf(view.tab);
					const next = prev
						? (idx - 1 + TABS.length) % TABS.length
						: (idx + 1) % TABS.length;
					view.tab = TABS[next]!;
					view.historyExpanded = false;
					message = '';
					invalidate();
					tui.requestRender();
					return;
				}
			}

			// 全局总闸（一级列表）
			if (data === 'g' && view.level === 'list') {
				const currentGate = sched.readGate(root);
				const result = sched.setGlobalGate(!currentGate.global, root);
				gate = sched.readGate(root);
				if (result.ok) {
					message = !currentGate.global ? '已开启全局总闸' : '已关闭全局总闸';
					log.info('global gate toggled allowed=%s', !currentGate.global);
				} else message = `总闸保存失败：${result.reason}`;
				invalidate();
				tui.requestRender();
				return;
			}

			const task = view.level === 'detail' ? activeTask() : tasks[view.listSelected];

			if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
				const step = matchesKey(data, Key.up) ? -1 : 1;
				message = '';
				if (view.level === 'list') {
					view.listSelected = Math.max(
						0,
						Math.min(tasks.length - 1, view.listSelected + step),
					);
				} else if (task) {
					if (view.tab === 'overview') {
						const max = Math.max(0, overviewActions(task).length - 1);
						view.tabSelected.overview = Math.max(
							0,
							Math.min(max, view.tabSelected.overview + step),
						);
					} else if (view.tab === 'rules') {
						const max = Math.max(0, ruleRows(task).length - 1);
						view.tabSelected.rules = Math.max(
							0,
							Math.min(max, view.tabSelected.rules + step),
						);
					} else {
						const len = activeInfo(task.taskId)?.history.length ?? 0;
						const max = Math.max(0, len - 1);
						view.tabSelected.history = Math.max(
							0,
							Math.min(max, view.tabSelected.history + step),
						);
						view.historyExpanded = false;
					}
				}
				invalidate();
				tui.requestRender();
				return;
			}

			if (matchesKey(data, Key.space)) {
				if (task) {
					openStopChoice(task);
					invalidate();
				}
				tui.requestRender();
				return;
			}

			if (matchesKey(data, Key.enter)) {
				if (view.level === 'list') {
					if (task) {
						view.level = 'detail';
						view.detailTaskId = task.taskId;
						view.historyExpanded = false;
						message = '';
						invalidate();
					}
					tui.requestRender();
					return;
				}
				if (!task) {
					tui.requestRender();
					return;
				}
				if (view.tab === 'overview') {
					const action = findOverviewAction(task);
					if (action) overviewActionRun(task, action);
					invalidate();
					tui.requestRender();
					return;
				}
				if (view.tab === 'rules') {
					const rows = ruleRows(task);
					const item = rows[view.tabSelected.rules];
					if (!item) {
						tui.requestRender();
						return;
					}
					if (item.kind === 'field' && item.field && item.current !== undefined) {
						done({
							type: 'edit-spec',
							taskId: task.taskId,
							field: item.field,
							current: item.current,
						});
						return;
					}
					if (item.kind === 'kind') {
						const allowed = task.allowedSpecKinds;
						const idx = allowed.indexOf(task.effectiveSpec?.kind ?? '');
						const nextKind = allowed[(idx + 1 + allowed.length) % allowed.length]!;
						const nextSpec = defaultSpecOfKind(nextKind, task.defaultSpec);
						const saved = sched.setTaskRule(task.taskId, nextSpec, root);
						if (!saved.ok) {
							message = `保存规则失败：${saved.reason}`;
							invalidate();
							tui.requestRender();
							return;
						}
						if (task.osRegistered) {
							syncRegistration(task, '同步系统调度', () => {
								refresh();
								return '已切换规则形态并同步系统调度';
							});
						} else {
							message = '已切换规则形态';
							refresh();
							invalidate();
							tui.requestRender();
						}
						return;
					}
					if (item.kind === 'revert') {
						openConfirm(
							`确认恢复插件默认规则：${task.label}`,
							[
								`将恢复为插件默认规则：${describeSpec(task.defaultSpec)}`,
								'会清除未到期的单次跳过。',
							],
							() => {
								const res = sched.clearTaskRule(task.taskId, root);
								log.info('rule reverted taskId=%s ok=%s', task.taskId, res.ok);
								if (!res.ok) return `恢复失败：${res.reason}`;
								if (task.osRegistered) {
									const reg = sched.registerTask(
										toTaskRecord(task) as never,
										root,
										deps,
									);
									if (!reg.ok)
										return `规则已恢复，但同步系统调度失败：${reg.reason}（待重新同步 OS）`;
									return '已恢复插件默认规则并同步系统调度';
								}
								return '已恢复插件默认规则';
							},
						);
						invalidate();
						tui.requestRender();
						return;
					}
					tui.requestRender();
					return;
				}
				// history：Enter 切换详情展开
				view.historyExpanded = !view.historyExpanded;
				invalidate();
				tui.requestRender();
				return;
			}
			tui.requestRender();
		},
	};

	return { component, getView: () => component.getView() };
}
