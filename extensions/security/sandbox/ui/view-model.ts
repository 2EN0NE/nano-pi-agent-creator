/**
 * `/sandbox` 视图模型：把「启用判定 + 生效策略 + 信任 + 拦截计数」压成一份**可渲染数据**。
 *
 * 两个消费者共用同一份模型，避免视图说的和实际判的分叉：
 *   - TUI：`SandboxPanel`（多级面板，分类 tab + 列表 + Enter 展开详情 + 增删条目）
 *   - 非 TUI：`viewModelToLines()`（纯文本，供 rpc/headless 的 notify 回退）
 *
 * 条目行带**来源**（`edit.file/level`）：内置（`default`）只读，配置文件里的条目可在面板里删除，
 * 删除按**原文**回写该文件（不能写规范化后的绝对路径，否则配置会越改越乱）。
 */
import { homedir } from 'node:os';

import { sandboxCommands } from '../commands.js';
import type { SandboxActivation } from '../policy/activation.js';
import type { DenialCounter, DenialRecord } from '../policy/denials.js';
import { KIND_LABEL } from '../policy/denials.js';
import { canonicalize, toAbsolute } from '../policy/paths.js';
import type { ResolvedPolicy } from '../policy/types.js';

export interface SandboxViewTrust {
	trusted: boolean;
	source: string;
}

export interface SandboxSourceRow {
	/** 规则维度，如 `filesystem.allowWrite`。 */
	key: string;
	/** 喂给内核的最终值（已规范化）。 */
	value: string;
	/** 配置里写的原文（仅规范化改写过的键有，面板删除按它回写）。 */
	raw?: string;
	file: string;
	level: string;
}

/** 可编辑的策略键（与配置文件里的字段名一一对应）。 */
export type EditableKey =
	'allowedDomains' | 'deniedDomains' | 'denyRead' | 'allowRead' | 'allowWrite' | 'denyWrite';

export const EDITABLE_KEY_LABEL: Record<EditableKey, string> = {
	allowedDomains: '允许域名',
	deniedDomains: '拒绝域名',
	denyRead: '读拒绝',
	allowRead: '读放行',
	allowWrite: '写允许',
	denyWrite: '写拒绝',
};

/** 一条条目在配置里**原来的样子**（删除要按原文回写）。 */
export interface SandboxRowEdit {
	key: EditableKey;
	/** 配置文件里的原始值。 */
	value: string;
	/** 该值所在文件；`default` = 内置（只读）。 */
	file: string;
	level: string;
	/** 内置规则不可删（凭据 deny / 缓存白名单 / 硬 deny）。 */
	locked: boolean;
}

export interface SandboxRow {
	label: string;
	/** Enter 展开的详情（`action` 行由 Space 触发动作，Enter 只展开详情）。 */
	detail?: string;
	/** Space 触发的动作；目前只有状态页第一行（开关）用。 */
	action?: 'toggle';
	/** 分组标题行：`a` 往这个键里加一条。 */
	groupKey?: EditableKey;
	/** 条目行：`d` 从这里删掉这一条（`locked` 时只提示不删）。 */
	edit?: SandboxRowEdit;
}

export interface SandboxViewDependencies {
	ok: boolean;
	ripgrepPath?: string;
}

export interface SandboxViewModel {
	state: SandboxActivation['state'];
	/** 非启用态的原因（启用态为空）。 */
	reason?: string;
	backend: string;
	dependencies?: SandboxViewDependencies;
	anchor: string;
	enabled: boolean;
	/** 启用判定来源（默认 / 用户级 enabled / 用户级 cwdOverrides）。 */
	enabledSource?: string;
	trust?: SandboxViewTrust;
	denials: { total: number; recent: DenialRecord[] };
	network: { mode: string; allowed: string[]; denied: string[] };
	filesystem: {
		denyRead: string[];
		allowRead: string[];
		allowWrite: string[];
		denyWrite: string[];
	};
	sources: SandboxSourceRow[];
	warnings: string[];
	/** `${policyKey}|${规范化值}` → 该值的来源文件与层级（面板增删用）。 */
	origins: Record<string, { file: string; level: string; raw: string }>;
}

export interface SandboxViewModelInput {
	activation: SandboxActivation;
	policy?: ResolvedPolicy;
	backend: string;
	dependencies?: SandboxViewDependencies;
	trust?: SandboxViewTrust;
	denials?: DenialCounter;
}

export function buildSandboxViewModel(input: SandboxViewModelInput): SandboxViewModel {
	const { activation, policy, backend, dependencies, trust, denials } = input;
	return {
		state: activation.state,
		reason: activation.state === 'active' ? undefined : activation.reason,
		backend,
		dependencies,
		anchor: policy?.anchor ?? '（未解析）',
		enabled: policy?.enabled ?? false,
		enabledSource: policy?.enabledSource,
		trust,
		denials: {
			total: denials?.count ?? 0,
			recent: denials?.recent(5) ?? [],
		},
		network: {
			mode: policy?.network.mode ?? '—',
			allowed: policy?.network.allowedDomains ?? [],
			denied: policy?.network.deniedDomains ?? [],
		},
		filesystem: {
			denyRead: policy?.filesystem.denyRead ?? [],
			allowRead: policy?.filesystem.allowRead ?? [],
			allowWrite: policy?.filesystem.allowWrite ?? [],
			denyWrite: policy?.filesystem.denyWrite ?? [],
		},
		sources: (policy?.sources ?? []).map((source) => ({
			key: source.key,
			value: source.value,
			raw: source.raw,
			file: source.file,
			level: source.level,
		})),
		warnings: policy?.warnings ?? [],
		origins: buildOrigins(policy),
	};
}

/**
 * 建立「规范化值 → 来源文件」索引。
 *
 * 为什么不能直接比对字符串：配置里写的是 `~/.ssh`、`.`、`/var/...`，模型里是 canonicalize 后的绝对路径；
 * 只有用与解析时**同一套** `toAbsolute + canonicalize` 才能对上（否则删除会写错文件或删不到）。
 */
function buildOrigins(policy?: ResolvedPolicy): SandboxViewModel['origins'] {
	if (!policy) return {};
	const home = process.env.HOME ?? homedir();
	const origins: SandboxViewModel['origins'] = {};
	for (const source of policy.sources) {
		const [scope, key] = source.key.split('.');
		const name = key as EditableKey;
		const normalized =
			scope === 'network'
				? source.value.trim().toLowerCase()
				: canonicalize(toAbsolute(source.value, policy.anchor, home));
		origins[`${name}|${normalized}`] = {
			file: source.file,
			level: source.level,
			// 删除按原文回写：`source.value` 是喂内核的绝对路径，不等于配置里的 `.` / `~/x`。
			raw: source.raw ?? source.value,
		};
	}
	return origins;
}

/** 非 TUI 回退：与面板同源的一份纯文本。 */
export function viewModelToLines(model: SandboxViewModel): string[] {
	const lines = [`沙箱状态：${model.state}`, `后端：${model.backend}`];
	if (model.dependencies) lines.push(`依赖探测：${describeDependencies(model.dependencies)}`);
	const denialHeader =
		model.state === 'failed'
			? `拒绝：${describeDenialTotal(model)}（含 fail-closed 连带拒绝）`
			: `拦截：${describeDenialTotal(model)}`;
	lines.push(denialHeader);
	for (const record of model.denials.recent) {
		const tag = denialTag(record);
		const note = record.failClosed ? '（非策略违规，属 fail-closed 连带拒绝）' : '';
		lines.push(`  [${formatLocalTime(record.at)}] ${tag} ${singleLine(record.detail)}${note}`);
	}
	if (model.reason) lines.push(`原因：${model.reason}`);
	if (model.trust) lines.push(`信任：${model.trust.source}`);
	lines.push(
		'',
		`锚点（cwd）：${model.anchor}`,
		`配置启用：${model.enabled ? '是' : '否'}${
			model.enabledSource ? `（来源：${model.enabledSource}）` : ''
		}`,
		'',
		`读拒绝：${model.filesystem.denyRead.length} 条`,
		`读放行：${model.filesystem.allowRead.join(', ') || '（无）'}`,
		`写允许：${model.filesystem.allowWrite.length} 条`,
		`写拒绝：${model.filesystem.denyWrite.join(', ') || '（无）'}`,
		'',
		`网络档位：${model.network.mode}`,
		`  允许域名：${model.network.allowed.join(', ') || '（无）'}`,
		`  拒绝域名：${model.network.denied.join(', ') || '（无）'}`,
		'',
		'规则来源：',
	);
	for (const source of model.sources) {
		lines.push(
			`  ${source.key}：${source.raw ?? source.value} ← ${source.file}（${source.level}）`,
		);
	}
	if (model.warnings.length > 0) {
		lines.push('', '告警：', ...model.warnings.map((warning) => `  ${warning}`));
	}
	return lines;
}

export function describeDenialTotal(model: SandboxViewModel): string {
	if (model.denials.total === 0) return '0 次';
	const last = model.denials.recent[0];
	return last
		? `${model.denials.total} 次（最近：${denialTag(last)} ${singleLine(last.detail)}）`
		: `${model.denials.total} 次`;
}

function denialTag(record: DenialRecord): string {
	return record.failClosed ? '连带拒绝' : KIND_LABEL[record.kind];
}

/** 面板分类 tab：每类都是「若干行 + 详情」，行内容由模型算，面板只管排版。 */
export type SandboxTabId = 'status' | 'network' | 'filesystem' | 'sources' | 'help';

export interface SandboxTab {
	id: SandboxTabId;
	label: string;
	rows: SandboxRow[];
}

export const SANDBOX_TABS: readonly { id: SandboxTabId; label: string }[] = [
	{ id: 'status', label: '状态' },
	{ id: 'network', label: '网络' },
	{ id: 'filesystem', label: '文件' },
	{ id: 'sources', label: '来源' },
	{ id: 'help', label: '帮助' },
];

/** 该 tab 的主编辑键（`a` 在没有选中分组行时用它）。 */
const TAB_PRIMARY_KEY: Partial<Record<SandboxTabId, EditableKey>> = {
	network: 'allowedDomains',
	filesystem: 'allowWrite',
};

export function buildTabRows(model: SandboxViewModel, tab: SandboxTabId): SandboxRow[] {
	switch (tab) {
		case 'status':
			return statusRows(model);
		case 'network':
			return networkRows(model);
		case 'filesystem':
			return filesystemRows(model);
		case 'sources':
			return model.sources.map((source) => ({
				label: `${source.key}：${source.raw ?? source.value}`,
				detail: `${source.file}（${source.level}）`,
			}));
		case 'help':
			return sandboxCommands.map((command) => ({
				label: command.usage,
				detail: command.description,
			}));
	}
}

/** 面板按 `a` 时该往哪个键加：选中行的分组键优先，否则该 tab 的主键。 */
export function addKeyFor(tab: SandboxTabId, row?: SandboxRow): EditableKey | undefined {
	return row?.groupKey ?? row?.edit?.key ?? TAB_PRIMARY_KEY[tab];
}

function statusRows(model: SandboxViewModel): SandboxRow[] {
	const toggleDetail =
		model.state === 'active'
			? 'Space 关闭（本次会话）'
			: model.state === 'failed'
				? 'Space 重试初始化（若依赖/目录仍不满足会再次失败）；/sandbox off 可临时关闭'
				: 'Space 开启（本次会话）';
	const rows: SandboxRow[] = [
		{
			label: `启用状态：${model.state === 'active' ? '[x]' : '[ ]'} ${stateLabel(model.state)}`,
			detail: toggleDetail,
			action: 'toggle',
		},
	];
	// failed 态把失败原因直接放在首屏可见 label 里，不藏进折叠 detail；
	// 不在这里按 .length 预截断——宽度裁剪统一由 SandboxPanel.render(width) 按 visibleWidth 动态完成。
	if (model.reason) {
		const inlineReason = singleLine(model.reason);
		if (model.state === 'failed') {
			rows.push({
				label: `失败原因：${inlineReason}`,
				detail: `${model.reason}；处理：检查依赖（rg / bwrap）或用 /sandbox off 临时停用`,
			});
		} else {
			rows.push({
				label: `未启用原因：${inlineReason}`,
				detail: model.reason,
			});
		}
	}
	rows.push({ label: `后端：${model.backend}` });
	if (model.dependencies) {
		rows.push({
			label: `依赖探测：${describeDependencies(model.dependencies)}`,
			detail: model.dependencies.ripgrepPath
				? `rg 路径：${model.dependencies.ripgrepPath}`
				: '未检测到 rg（请安装 ripgrep 或确认 ~/.pi/agent/bin/rg 可执行）',
		});
	}
	rows.push({
		label:
			model.state === 'failed'
				? `拒绝次数：${model.denials.total} 次（含 fail-closed 连带拒绝，本次会话）`
				: `拦截次数：${model.denials.total} 次（本次会话）`,
	});
	if (model.trust) rows.push({ label: `信任：${model.trust.source}` });
	rows.push({ label: '锚点（cwd）', detail: model.anchor });
	const configNote =
		model.state === 'failed' && model.enabled ? '（配置位为开启，但实际初始化失败）' : '';
	rows.push({
		label: `配置启用：${model.enabled ? '是' : '否'}${configNote}`,
		detail: model.enabledSource
			? `来源：${model.enabledSource}（仅表示配置期望，最终以启用状态为准）`
			: '仅表示配置期望，最终以启用状态为准',
	});
	for (const record of model.denials.recent) {
		const tag = denialTag(record);
		const time = formatLocalTime(record.at);
		rows.push({
			label: `拦截记录：${time} ${tag} · ${singleLine(record.detail)}`,
			detail: record.failClosed
				? `${record.detail}（非策略违规，属 fail-closed 连带拒绝）`
				: record.detail,
		});
	}
	for (const warning of model.warnings) {
		rows.push({ label: '告警', detail: warning });
	}
	return rows;
}

function describeDependencies(dep: SandboxViewDependencies): string {
	if (dep.ok) return dep.ripgrepPath ? '就绪（rg 已检出）' : '就绪';
	return dep.ripgrepPath ? '缺失（Linux 另需 bwrap / socat）' : '缺失（未找到 rg）';
}

/** 本地时间 HH:MM（遵守本机时区约定，禁止打印带 Z 的 UTC 串）。 */
function formatLocalTime(at: number): string {
	const d = new Date(at);
	const h = String(d.getHours()).padStart(2, '0');
	const m = String(d.getMinutes()).padStart(2, '0');
	return `${h}:${m}`;
}

/** 单行化：消除换行与多余空白，避免 `\n` 透传到单行字段撑爆渲染树（宽度截断交由 render(width)）。 */
function singleLine(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

function networkRows(model: SandboxViewModel): SandboxRow[] {
	const rows: SandboxRow[] = [{ label: `档位：${model.network.mode}` }];
	rows.push(groupRow('allowedDomains', model.network.allowed.length));
	for (const domain of model.network.allowed)
		rows.push(entryRow(model, 'allowedDomains', domain));
	rows.push(groupRow('deniedDomains', model.network.denied.length));
	for (const domain of model.network.denied) rows.push(entryRow(model, 'deniedDomains', domain));
	if (model.network.mode === 'off') {
		rows.push({
			label: '提示',
			detail: 'off = 内核级全禁：追加域名**不会**生效，要把 network.mode 改成 allowlist 才会放行',
		});
	}
	return rows;
}

function filesystemRows(model: SandboxViewModel): SandboxRow[] {
	const groups: { key: EditableKey; values: string[] }[] = [
		{ key: 'denyRead', values: model.filesystem.denyRead },
		{ key: 'allowRead', values: model.filesystem.allowRead },
		{ key: 'allowWrite', values: model.filesystem.allowWrite },
		{ key: 'denyWrite', values: model.filesystem.denyWrite },
	];
	const rows: SandboxRow[] = [];
	for (const group of groups) {
		rows.push(groupRow(group.key, group.values.length));
		for (const value of group.values) rows.push(entryRow(model, group.key, value));
	}
	return rows;
}

function groupRow(key: EditableKey, count: number): SandboxRow {
	return {
		label: `${EDITABLE_KEY_LABEL[key]}：${count} 条`,
		groupKey: key,
	};
}

function entryRow(model: SandboxViewModel, key: EditableKey, value: string): SandboxRow {
	const normalized = normalizedValue(model, key, value);
	const origin = model.origins[`${key}|${normalized}`];
	const edit: SandboxRowEdit | undefined = origin
		? {
				key,
				value: origin.raw,
				file: origin.file,
				level: origin.level,
				locked: origin.file === 'default',
			}
		: undefined;
	return {
		label: `  ${value}`,
		detail: edit
			? `来源：${edit.file}（${edit.level}）${edit.locked ? ' · 内置，不可删' : ' · d 删除'}`
			: '来源：未记录（可能来自会话放行）',
		edit,
	};
}

/** 与 `buildOrigins` 同一套规范化，保证能查到来源。 */
function normalizedValue(model: SandboxViewModel, key: EditableKey, value: string): string {
	if (key === 'allowedDomains' || key === 'deniedDomains') return value.trim().toLowerCase();
	const home = process.env.HOME ?? homedir();
	return canonicalize(toAbsolute(value, model.anchor, home));
}

function stateLabel(state: SandboxActivation['state']): string {
	switch (state) {
		case 'active':
			return '已启用';
		case 'failed':
			return '失败（受控工具被拒绝）';
		case 'unsupported':
			return '平台不支持（未启用）';
		default:
			return '已停用';
	}
}
