import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
/**
 * Settings panel for /custom-compaction-setting command.
 *
 * 交互流程（answer 范式自定义边框组件 + 原生编辑对话框）：
 * 1. 主面板（SettingsComponent main）：配置信息 + profile 列表 + 实验状态
 * 2. Enter 选中 profile > 字段面板（fields）：字段列表 + 当前值
 * 3. Enter 选中字段 > 原生对话框（ctx.ui.input/select/editor/confirm）编辑
 * 4. 修改即时保存到当前活跃层（user/project/session），只更新目标层该 profile
 */

import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import {
	type CompactionProfile,
	type TriggerType,
	type MechanismType,
	TRIGGER_LABELS,
	MECHANISM_LABELS,
	TRIGGER_GRANULARITY_LABELS,
	type TriggerGranularity,
	type RoutingRule,
	type ComplexityLevel,
	describeTrigger,
	describeMechanism,
	validateTriggerThreshold,
	resolveTriggerThresholdAfterTypeChange,
	DEFAULT_AUTO_CONTINUE_MESSAGE,
	toModelSpec,
} from './types.js';
import {
	loadConfig,
	reloadConfig,
	getActiveConfigPath,
	getSessionId,
	getConfigLabel,
	getActiveScope,
	setProfileEnabled,
	getTriggerGranularity,
	setTriggerGranularity,
	addRoutingRule,
	deleteRoutingRule,
	upsertProfile,
	updateProfileFields,
	type SaveScope,
} from './config.js';
import { getLabStatus } from './lab.js';
import {
	SettingsComponent,
	type SettingsPanelData,
	type SettingsUIAction,
	type ProfileView,
	type ProfileFieldView,
} from './settings-ui.js';
import { getAllAdapters } from './mechanisms/index.js';
import { selectPanel } from '@zenone/pi-tui-helpers';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('custom-compaction:panel');

// ── Profile 字段编辑器（原生对话框） ────────────────────────────

export interface ProfileField {
	key: string;
	label: string;
	readValue: (p: CompactionProfile) => string;
	edit: (ctx: ExtensionCommandContext, p: CompactionProfile) => Promise<boolean>;
}

export const PROFILE_FIELDS: ProfileField[] = [
	{
		key: 'name',
		label: '名称',
		readValue: (p) => p.name,
		edit: async (ctx, p) => {
			const val = await ctx.ui.input('Profile 名称', p.name);
			if (val === undefined) return false;
			if (val.trim()) p.name = val.trim();
			return true;
		},
	},
	{
		key: 'model',
		label: '摘要模型',
		readValue: (p) => (p.model === 'current' ? '当前（Pi 的活动模型）' : p.model),
		edit: async (ctx, p) => {
			// Build list of available models (only those with configured API keys)
			const available = ctx.modelRegistry.getAvailable();
			const modelOptions = [
				`当前（使用 Pi 的活动模型）${p.model === 'current' ? ' [X]' : ''}`,
			];
			// Track model labels for reliable reverse-lookup
			const modelLabelToSpec = new Map<string, string>();
			for (const m of available) {
				const spec = `${m.provider}/${m.id}`;
				const label = `  ${spec}`;
				modelLabelToSpec.set(label, spec);
				modelOptions.push(`${label}${p.model === spec ? ' [X]' : ''}`);
			}

			const choice = await selectPanel(ctx, '摘要模型', modelOptions);
			if (choice === undefined) return false;
			if (choice.startsWith('当前')) {
				p.model = 'current';
			} else {
				// Look up by exact label match (no regex parsing needed)
				const trimmed = choice.replace(/ [X]$/, '');
				const spec = modelLabelToSpec.get(trimmed);
				if (spec) {
					p.model = spec as 'current' | `${string}/${string}`;
				}
				// If not found by label, fall back to nothing (keep current value)
			}
			return true;
		},
	},
	{
		key: 'matchModel',
		label: '匹配模型',
		readValue: (p) => p.matchModel || '(任意模型 - 通用兜底)',
		edit: async (ctx, p) => {
			// Build list of suggested model patterns
			const available = ctx.modelRegistry.getAvailable();
			const seen = new Set<string>();
			const suggestions: string[] = ['(清除 - 匹配任意模型)'];

			for (const m of available) {
				// Provider-level pattern
				const providerPat = `${m.provider}/`;
				if (!seen.has(providerPat)) {
					seen.add(providerPat);
					suggestions.push(providerPat);
				}
				// Full spec
				const fullSpec = `${m.provider}/${m.id}`;
				if (!seen.has(fullSpec)) {
					seen.add(fullSpec);
					suggestions.push(fullSpec);
				}
			}

			// Mark current value
			const currentVal = p.matchModel || '(任意)';
			// 选项字符串 → pattern 精确映射（choice 反查用）。不能子串匹配：
			// "openai/" 是 "openai/gpt-4o" 的前缀，子串匹配会把完整 spec 误判为 provider 前缀。
			const labelToPattern = new Map<string, string>();
			const suggestionOptions = suggestions.map((s) => {
				const label = s === '(清除 - 匹配任意模型)' ? '任意模型（通用）' : s;
				const isCurrent =
					s === '(清除 - 匹配任意模型)' ? !p.matchModel : s === p.matchModel;
				const option = `${isCurrent ? '[X] ' : '  '}${label}`;
				labelToPattern.set(option, s);
				return option;
			});
			suggestionOptions.push('---', '自定义输入...');

			const choice = await selectPanel(
				ctx,
				`匹配模型（当前：${currentVal}）`,
				suggestionOptions,
				{
					description:
						'This profile auto-activates when the current model matches this pattern.',
				},
			);
			if (choice === undefined) return false;

			if (choice === '---') return false;

			if (choice === '自定义输入...') {
				const val = await ctx.ui.input(
					'模型匹配模式（如 "openai/gpt-4o"、"openai/"，留空匹配任意模型）:',
					p.matchModel || '',
				);
				if (val === undefined) return false;
				p.matchModel = val.trim() || undefined;
				return true;
			}

			// 精确反查：choice 是完整选项字符串，用它直接查 pattern（杜绝子串误匹配）
			const pattern = labelToPattern.get(choice);
			if (pattern !== undefined) {
				p.matchModel = pattern === '(清除 - 匹配任意模型)' ? undefined : pattern;
				return true;
			}
			return false;
		},
	},
	{
		key: 'triggerType',
		label: '触发类型',
		readValue: (p) => {
			if (!p.trigger?.type) return '(未配置)';
			return TRIGGER_LABELS[p.trigger.type] || p.trigger.type;
		},
		edit: async (ctx, p) => {
			// Ensure trigger object exists (defensive - migration should handle this)
			if (!p.trigger) p.trigger = { type: 'context_percent', threshold: 20 };
			const options = (['context_percent', 'fixed', 'reserve'] as const).map((t) => {
				const label = TRIGGER_LABELS[t];
				const desc = describeTrigger({
					type: t,
					threshold: t === 'context_percent' ? 20 : t === 'fixed' ? 200000 : 10000,
				});
				const checked = t === p.trigger.type ? ' [X]' : '';
				return `${label}${checked} - ${desc}`;
			});
			const choice = await selectPanel(ctx, '触发类型', options);
			if (choice === undefined) return false;

			for (const t of ['context_percent', 'fixed', 'reserve'] as const) {
				if (choice.startsWith(TRIGGER_LABELS[t])) {
					const oldThreshold = p.trigger.threshold;
					p.trigger.type = t;
					// 尽量保留旧阈值；仅当旧值在新类型下非法时重置为默认并提示
					const { threshold, reset } = resolveTriggerThresholdAfterTypeChange(
						t,
						oldThreshold,
					);
					p.trigger.threshold = threshold;
					if (reset) {
						ctx.ui.notify(
							`阈值已重置为 ${TRIGGER_LABELS[t]} 默认值（原值 ${oldThreshold} 不合法）`,
							'info',
						);
					}
					return true;
				}
			}
			return false;
		},
	},
	{
		key: 'threshold',
		label: '触发阈值',
		readValue: (p) => {
			const t = p.trigger;
			if (!t?.type) return '(未配置)';
			switch (t.type) {
				case 'context_percent':
					return `${t.threshold}%`;
				case 'fixed':
					return `${t.threshold.toLocaleString()} tokens`;
				case 'reserve':
					return `保留 ${t.threshold.toLocaleString()} tokens`;
			}
		},
		edit: async (ctx, p) => {
			if (!p.trigger) p.trigger = { type: 'context_percent', threshold: 20 };
			const hints: Record<TriggerType, string> = {
				context_percent: '上下文窗口百分比（1-99）',
				fixed: '绝对 Token 数（至少 1,000）',
				reserve: '保持空闲的最小 Token 数（至少 100）',
			};
			const val = await ctx.ui.input(hints[p.trigger.type], String(p.trigger.threshold));
			if (val === undefined) return false;
			const n = parseInt(val, 10);
			if (isNaN(n)) {
				ctx.ui.notify('无效的数字', 'warning');
				return false;
			}
			const err = validateTriggerThreshold(p.trigger.type, n);
			if (err) {
				ctx.ui.notify(err, 'warning');
				return false;
			}
			p.trigger.threshold = n;
			return true;
		},
	},
	{
		key: 'mechanismType',
		label: '压缩机制',
		readValue: (p) => {
			if (!p.mechanism) return '(未配置)';
			return describeMechanism(p.mechanism);
		},
		edit: async (ctx, p) => {
			if (!p.mechanism) p.mechanism = { type: 'summarize' };
			const mechTypes: MechanismType[] = ['summarize', 'pass_through', 'adapter'];
			const baseOptions = mechTypes.map((t) => {
				const label = MECHANISM_LABELS[t];
				const checked = t === p.mechanism.type ? ' [X]' : '';
				return `${label}${checked}`;
			});
			const choice = await selectPanel(ctx, '压缩机制', baseOptions);
			if (choice === undefined) return false;

			for (const t of mechTypes) {
				if (choice.startsWith(MECHANISM_LABELS[t])) {
					p.mechanism.type = t;
					if (t === 'adapter') {
						const adapters = getAllAdapters();
						if (adapters.length > 0) {
							const adpOptions = adapters.map((a) =>
								a.id === p.mechanism.adapterId
									? `[X] ${a.name} - ${a.description}`
									: `  ${a.name} - ${a.description}`,
							);
							const adpChoice = await selectPanel(ctx, '适配器', adpOptions);
							if (adpChoice) {
								for (const a of adapters) {
									if (adpChoice.includes(a.name)) {
										p.mechanism.adapterId = a.id;
										break;
									}
								}
							}
						} else {
							ctx.ui.notify('未注册适配器。请安装兼容的压缩扩展。', 'warning');
						}
					} else {
						p.mechanism.adapterId = undefined;
					}
					return true;
				}
			}
			return false;
		},
	},
	{
		key: 'prompt',
		label: '自定义提示词',
		readValue: (p) =>
			p.prompt ? p.prompt.slice(0, 60) + (p.prompt.length > 60 ? '…' : '') : '(默认)',
		edit: async (ctx, p) => {
			const val = await ctx.ui.editor('自定义压缩提示词（留空使用默认）', p.prompt);
			if (val === undefined) return false;
			p.prompt = val.trim();
			return true;
		},
	},
	{
		key: 'autoContinue',
		label: '自动继续',
		readValue: (p) => (p.autoContinue ? '是' : '否'),
		edit: async (ctx, p) => {
			const val = await ctx.ui.confirm(
				'压缩完成后自动继续？',
				`当前: ${p.autoContinue ? '是' : '否'}`,
			);
			if (val === undefined) return false;
			p.autoContinue = val;
			return true;
		},
	},
	{
		key: 'injectContinueText',
		label: '注入继续文本',
		readValue: (p) =>
			p.autoContinue ? (p.injectContinueText ? '是' : '否（隐形继续）') : '(未启用)',
		edit: async (ctx, p) => {
			if (!p.autoContinue) return false;
			const val = await ctx.ui.confirm(
				'压缩后注入可见的继续文本？\n否 = 隐形继续（LLM 不看到新文本）',
				`当前: ${p.injectContinueText ? '是' : '否'}`,
			);
			if (val === undefined) return false;
			p.injectContinueText = val;
			return true;
		},
	},
	{
		key: 'autoContinueMessage',
		label: '继续消息',
		readValue: (p) =>
			p.autoContinue && p.injectContinueText ? `"${p.autoContinueMessage}"` : '(未启用)',
		edit: async (ctx, p) => {
			// 隐形继续（injectContinueText=false）时不读 autoContinueMessage，
			// 禁止编辑避免写入永不使用的死配置（与 injectContinueText 守卫一致）
			if (!p.autoContinue || !p.injectContinueText) return false;
			const val = await ctx.ui.input(
				'自动继续消息',
				p.autoContinueMessage || DEFAULT_AUTO_CONTINUE_MESSAGE,
			);
			if (val === undefined) return false;
			p.autoContinueMessage = val.trim() || DEFAULT_AUTO_CONTINUE_MESSAGE;
			return true;
		},
	},
];

// ── 数据组装 ────────────────────────────────────────────────────

/** 构造面板数据快照（SettingsComponent 纯渲染输入） */
async function buildPanelData(ctx: ExtensionCommandContext): Promise<SettingsPanelData> {
	const config = loadConfig();
	const activePath = getActiveConfigPath();
	const configLabel = getConfigLabel();
	const scope: SaveScope = getActiveScope();

	const modelSpec = toModelSpec(ctx.model);

	const profiles: ProfileView[] = Object.entries(config.profiles).map(([id, p]) => ({
		id,
		name: p.name,
		enabled: config.enabledProfileIds.includes(id),
		description: safeDescribe(p),
		fields: PROFILE_FIELDS.map((f): ProfileFieldView => ({
			key: f.key,
			label: f.label,
			value: f.readValue(p),
		})),
	}));

	const lab = await getLabStatus();

	return {
		configLabel,
		activePath,
		saveScope: scope,
		triggerGranularityLabel: TRIGGER_GRANULARITY_LABELS[getTriggerGranularity()],
		routingRules: config.routingRules.map((r) => describeRoutingRule(r, config.profiles)),
		modelLine: modelSpec
			? `当前模型: ${modelSpec} > 启用 ${config.enabledProfileIds.length} 个 profile`
			: '当前模型: (未知)',
		profiles,
		lab: {
			active: lab.active,
			experiments: lab.experiments.map((e) => ({
				key: e.key,
				name: e.name,
				currentArm: e.currentArm,
				totalCalls: e.totalCalls,
			})),
		},
	};
}

/** Safely describe a profile - handles partial/incomplete profiles */
function safeDescribe(p: CompactionProfile): string {
	const parts: string[] = [];
	if (p.matchModel) parts.push(`匹配: ${p.matchModel}`);
	parts.push(`模型: ${p.model === 'current' ? '当前' : p.model}`);
	if (p.trigger) {
		parts.push(`触发: ${describeTrigger(p.trigger)}`);
	} else {
		parts.push('触发: (未配置 - 编辑 profile 设置)');
	}
	if (p.mechanism) {
		parts.push(`机制: ${describeMechanism(p.mechanism)}`);
	} else {
		parts.push('机制: (未配置 - 编辑 profile 设置)');
	}
	parts.push(`自动继续: ${p.autoContinue ? '是' : '否'}`);
	return parts.join(' | ');
}

// ── 字段编辑（原生对话框） ──────────────────────────────────────

/** UI 字段 key → CompactionProfile 顶层字段（triggerType/threshold 都映射到 trigger，mechanismType 映射到 mechanism） */
export const FIELD_TO_PROFILE_KEY: Record<string, keyof CompactionProfile> = {
	name: 'name',
	model: 'model',
	matchModel: 'matchModel',
	triggerType: 'trigger',
	threshold: 'trigger',
	mechanismType: 'mechanism',
	prompt: 'prompt',
	autoContinue: 'autoContinue',
	injectContinueText: 'injectContinueText',
	autoContinueMessage: 'autoContinueMessage',
};

/**
 * 计算编辑前后变化的顶层字段（浅比较；trigger/mechanism 作为整体参与比较）。
 * 只返回变化的字段，供 updateProfileFields 做目标层差异写入——
 * 避免把合并视图中的完整 profile（含低层字段值）固化到活跃高层。
 */
function diffProfileFields(
	before: CompactionProfile,
	after: CompactionProfile,
): Partial<CompactionProfile> {
	const diff: Record<string, unknown> = {};
	for (const f of PROFILE_FIELDS) {
		const key = FIELD_TO_PROFILE_KEY[f.key];
		if (key === 'trigger' || key === 'mechanism') {
			// 复合字段：子字段级比较，只输出变化的子字段。
			// 否则整个 trigger/mechanism（含合并视图继承的低层字段值）
			// 会被 updateProfileFields 固化到活跃层，遮蔽低层配置。
			// SAFETY: trigger/mechanism 复合字段在配置中恒为对象或 undefined，
			// ?? {} 兜底后转 Record 仅用于 Object.keys 遍历与值比较，无运行时类型风险。
			const b = (before[key] ?? {}) as unknown as Record<string, unknown>;
			// SAFETY: 同上——复合字段兜底后转 Record 仅用于键遍历与值比较，无运行时类型风险。
			const a = (after[key] ?? {}) as unknown as Record<string, unknown>;
			const subDiff: Record<string, unknown> = {};
			for (const sk of Object.keys(a)) {
				if (JSON.stringify(b[sk]) !== JSON.stringify(a[sk])) subDiff[sk] = a[sk];
			}
			if (Object.keys(subDiff).length > 0) diff[key] = subDiff;
		} else if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
			diff[key] = after[key];
		}
	}
	return diff as Partial<CompactionProfile>;
}

/** 编辑单个字段：原生对话框 → 差异写入活跃层 → 激活 profile */
async function editFieldViaDialog(
	ctx: ExtensionCommandContext,
	profileId: string,
	fieldKey: string,
	scope: SaveScope,
): Promise<void> {
	const config = loadConfig();
	const profile = config.profiles[profileId];
	if (!profile) {
		ctx.ui.notify('Profile 不存在', 'warning');
		return;
	}

	const field = PROFILE_FIELDS.find((f) => f.key === fieldKey);
	if (!field) {
		ctx.ui.notify(`未知字段: ${fieldKey}`, 'warning');
		return;
	}

	// 深拷贝（编辑前后各一份），编辑后只把变化的字段写入目标层
	// （避免直接改 config 缓存对象，也避免整 profile 固化到目标层）
	let before: CompactionProfile;
	let workingProfile: CompactionProfile;
	try {
		before = JSON.parse(JSON.stringify(profile));
		workingProfile = JSON.parse(JSON.stringify(profile));
	} catch {
		ctx.ui.notify('克隆 profile 失败', 'error');
		return;
	}

	const changed = await field.edit(ctx, workingProfile);
	if (!changed) return;

	const diff = diffProfileFields(before, workingProfile);
	if (Object.keys(diff).length === 0) return;

	const ok = updateProfileFields(profileId, diff, scope);
	if (ok) {
		ctx.ui.notify(`"${field.label}" 已保存到 ${scope} 层`, 'info');
	} else {
		ctx.ui.notify(`"${field.label}" 保存失败`, 'error');
	}
}

// ── 新增 profile ────────────────────────────────────────────────

/** 名称 → 稳定 id（小写、非字母数字转连字符、去首尾连字符；纯非 ASCII 名称追加短哈希兜底） */
function slugifyProfileId(name: string): string {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
	if (slug) return slug;
	// 非 ASCII 名称（如中文）slug 坍缩为空 → 追加确定性短哈希，
	// 避免连续新增产生 profile / profile-2 / profile-3 这类不可区分的 id
	return `profile-${shortHash(name)}`;
}

/** 确定性短哈希（djb2，8 位十六进制），仅用于区分非 ASCII 名称的 slug */
function shortHash(input: string): string {
	let h = 5381;
	for (let i = 0; i < input.length; i++) {
		h = ((h << 5) + h + input.charCodeAt(i)) >>> 0;
	}
	return h.toString(16).padStart(8, '0').slice(0, 8);
}

/** 生成不与现有 profile 冲突的唯一 id */
function uniqueProfileId(name: string, profiles: Record<string, CompactionProfile>): string {
	const base = slugifyProfileId(name);
	if (!(base in profiles)) return base;
	let i = 2;
	while (`${base}-${i}` in profiles) i++;
	return `${base}-${i}`;
}

/**
 * 新增 profile：输入名称 → 生成唯一 id → 以默认配置落盘到当前活跃层 → 激活。
 * 返回是否成功（面板循环据此刷新）。
 */
async function addProfile(ctx: ExtensionCommandContext, scope: SaveScope): Promise<boolean> {
	const name = await ctx.ui.input('新 Profile 名称（如 "Code Review"）', '');
	if (name === undefined) return false;
	const trimmed = name.trim();
	if (!trimmed) {
		ctx.ui.notify('名称不能为空', 'warning');
		return false;
	}

	const config = loadConfig();
	const id = uniqueProfileId(trimmed, config.profiles);
	const profile: CompactionProfile = {
		id,
		name: trimmed,
		model: 'current',
		trigger: { type: 'context_percent', threshold: 20 },
		mechanism: { type: 'summarize' },
		prompt: '',
		autoContinue: true,
		injectContinueText: false,
		autoContinueMessage: DEFAULT_AUTO_CONTINUE_MESSAGE,
	};

	if (!upsertProfile(profile, scope)) {
		ctx.ui.notify(`新增 profile "${trimmed}" 失败`, 'error');
		return false;
	}
	// 新 profile 默认停用（ADR-0036：不加入启用集，需手动 Space 启用）
	ctx.ui.notify(`已新增 profile "${trimmed}"（id: ${id}），默认停用，按 Space 启用`, 'info');
	return true;
}

// ── 路由规则管理 ───────────────────────────────────────────────

export function describeRoutingRule(
	rule: RoutingRule,
	profiles: Record<string, CompactionProfile>,
): string {
	const target = profiles[rule.targetProfileId]?.name ?? rule.targetProfileId;
	const conds: string[] = [];
	if (rule.model !== undefined) conds.push(`模型 ${rule.model}`);
	if (rule.complexity !== undefined) conds.push(`复杂度 ${rule.complexity}`);
	return `${conds.join(' + ')} → ${target}`;
}

async function pickProfile(
	ctx: ExtensionCommandContext,
	config: { profiles: Record<string, CompactionProfile> },
	title: string,
): Promise<string | undefined> {
	const entries = Object.entries(config.profiles);
	if (entries.length === 0) return undefined;
	const options = entries.map(([id, p]) => `  ${p.name} (${id})`);
	const choice = await selectPanel(ctx, title, options);
	if (choice === undefined) return undefined;
	const idx = options.indexOf(choice);
	return entries[idx]?.[0];
}

async function addModelRule(
	ctx: ExtensionCommandContext,
	scope: SaveScope,
	config: { profiles: Record<string, CompactionProfile> },
): Promise<void> {
	const pattern = await ctx.ui.input('模型匹配（如 openai/，大小写不敏感、前缀/子串）', '');
	if (pattern === undefined || !pattern.trim()) return;
	const profileId = await pickProfile(ctx, config, '选择目标 profile');
	if (!profileId) return;
	if (addRoutingRule({ model: pattern.trim(), targetProfileId: profileId }, scope)) {
		ctx.ui.notify('已新增模型路由规则', 'info');
	}
}

async function addComplexityRule(
	ctx: ExtensionCommandContext,
	scope: SaveScope,
	config: { profiles: Record<string, CompactionProfile> },
): Promise<void> {
	const level = await selectPanel(ctx, '复杂度等级', ['low', 'medium', 'high']);
	if (level === undefined) return;
	const profileId = await pickProfile(ctx, config, '选择目标 profile');
	if (!profileId) return;
	if (
		addRoutingRule({ complexity: level as ComplexityLevel, targetProfileId: profileId }, scope)
	) {
		ctx.ui.notify('已新增复杂度路由规则', 'info');
	}
}

export async function manageRoutingRules(
	ctx: ExtensionCommandContext,
	scope: SaveScope,
): Promise<void> {
	while (true) {
		const config = loadConfig();
		const rules = config.routingRules;
		const options: string[] = [
			'+ 新增规则：模型匹配',
			'+ 新增规则：复杂度匹配',
			...rules.map((r) => `删除: ${describeRoutingRule(r, config.profiles)}`),
			'完成',
		];
		const choice = await selectPanel(ctx, 'custom-compaction 路由规则', options);
		if (choice === undefined || choice === '完成') return;
		if (choice === '+ 新增规则：模型匹配') {
			await addModelRule(ctx, scope, config);
			continue;
		}
		if (choice === '+ 新增规则：复杂度匹配') {
			await addComplexityRule(ctx, scope, config);
			continue;
		}
		const idx = options.indexOf(choice) - 2; // 前两项是新增入口
		if (idx >= 0 && idx < rules.length) {
			deleteRoutingRule(idx, scope);
			ctx.ui.notify('已删除路由规则', 'info');
		}
	}
}

// ── 主面板 ──────────────────────────────────────────────────────

/**
 * Open the custom-compaction settings panel.
 * 循环：主面板 → 字段面板 → 原生编辑 → 返回主面板（数据刷新）。
 *
 * ⚠️ **已不再注册到任何命令**（`/custom-compaction-setting` 现在打开策略面板
 * `openPolicyPanel`）。保留代码仅供历史对照：它的写路径是 legacy `config.json`
 * 结构，与策略结构（`{methods, policy}`）同址冲突——重新接线会把用户的策略写坏，
 * 需要先把它迁到策略结构上。
 */
/**
 * 旧面板的停电开关（显式标注 `boolean` 以免 TS 把它当字面量 `false` 而把下方分支判为不可达）。
 *
 * 保持 `false`：该路径写 legacy 结构，与策略结构同址。需要复活时先把写路径迁到
 * `{methods, policy}` 上，再改这里——不要直接接线。
 */
const LEGACY_SETTINGS_PANEL_ENABLED: boolean = false;

export async function openSettingsPanel(ctx: ExtensionCommandContext): Promise<void> {
	// 硬闸：这条路径写的是 legacy `{profiles, enabledProfileIds}` 结构，与策略结构同址。
	// 一旦有人重新接线，它会静默覆盖用户的 `{methods, policy}`——必须在入口就拦下并大声报错。
	if (!LEGACY_SETTINGS_PANEL_ENABLED) {
		log.error(
			'legacy settings panel invoked but no longer wired: it writes legacy config shape. Use policy panel instead.',
		);
		ctx.ui.notify('旧设置面板已停用，请使用 /custom-compaction-setting（策略面板）', 'warning');
		return;
	}
	/* c8 ignore start —— 停电闸之后的整段 legacy 实现：保留作历史对照，
	   不参与覆盖率统计（复活它必须先迁移写路径到 {methods, policy}）*/
	while (true) {
		reloadConfig();
		const data = await buildPanelData(ctx);

		// 主面板
		const action = await ctx.ui.custom<SettingsUIAction>(
			(_tui, theme, _kb, done) => new SettingsComponent(data, done, theme, 'main'),
		);
		if (!action || action.type === 'close') break;

		if (action.type === 'toggle-enable') {
			const p = data.profiles.find((x) => x.id === action.profileId);
			if (p) {
				const ok = setProfileEnabled(action.profileId, !p.enabled, data.saveScope);
				if (!ok) {
					ctx.ui.notify('至少启用一个 profile，不能全部停用', 'warning');
				}
			}
			continue; // 刷新主面板（启用状态变化后回到列表）
		}

		if (action.type === 'toggle-granularity') {
			const order: TriggerGranularity[] = ['user_turn', 'agent_turn', 'tool'];
			const cur = getTriggerGranularity();
			const next = order[(order.indexOf(cur) + 1) % order.length];
			setTriggerGranularity(next, data.saveScope);
			ctx.ui.notify(`触发粒度: ${TRIGGER_GRANULARITY_LABELS[next]}`, 'info');
			continue; // 刷新主面板（粒度变化后回到列表）
		}

		if (action.type === 'manage-rules') {
			await manageRoutingRules(ctx, data.saveScope);
			continue; // 刷新主面板（规则变化后回到列表）
		}

		if (action.type === 'add-profile') {
			await addProfile(ctx, data.saveScope);
			continue; // 刷新主面板（新增后回到 profile 列表）
		}

		if (action.type === 'edit-profile') {
			// 字段面板
			const fieldAction = await ctx.ui.custom<SettingsUIAction>(
				(_tui, theme, _kb, done) =>
					new SettingsComponent(data, done, theme, 'fields', action.profileId),
			);
			if (!fieldAction || fieldAction.type === 'close') continue; // 返回主面板

			if (fieldAction.type === 'edit-field') {
				await editFieldViaDialog(
					ctx,
					fieldAction.profileId,
					fieldAction.fieldKey,
					data.saveScope,
				);
			}
		}
	}
	/* c8 ignore stop */
}

// ── 策略面板（ADR-0109 D12）──────────────────────────────────────

import {
	PolicyPanelComponent,
	defaultPanelView,
	type PolicyAction,
	type PolicyPanelData,
	type ConditionDim,
	type PolicyRowView,
	formatDim,
} from './policy-ui.js';
import {
	activePolicyScope,
	computeUnreachableRows,
	loadPolicy,
	normalizePolicy,
	savePolicy,
	type PolicyConfig,
} from './policy.js';
import { recentDecisionRecords } from './gates.js';
import { describeRow, policyPaths } from './policy.js';
import { isMethodAvailable } from './mechanisms/index.js';
import { methodLabel } from './labels.js';

/** 决策链预览：用量 → 命中行 → base plan → 判定模型 → 门 */
/**
 * 方法的"这一句话说明"（面板里回答"Smart 压缩是啥"）：按执行体给结论，已知方法给具体说法。
 */
/** 引入外部压缩方法的技能名（ADR-0112 D8：内嵌技能 + 检测兜底） */
export const ADAPTER_SKILL = 'compaction-adapter';

/** 技能是否在当前进程可见（由调用方从 pi.getCommands() 过滤 source==='skill' 传进来） */
export function isSkillAvailable(name: string, skillNames?: ReadonlySet<string>): boolean {
	return Boolean(skillNames?.has(name));
}

function describeMethod(m: {
	id: string;
	executor: { kind: string; adapterId?: string };
	profile: { loss: string };
}): string {
	if (m.id === 'default') return '内置 LLM 摘要：把旧上下文压成摘要，pi 原生能力';
	if (m.id === 'passthrough') return '不真压缩，只推进读取位置（几乎免费）';
	if (m.executor.kind === 'external') {
		const adapter = m.executor.adapterId ?? '?';
		return `外部方法：交给 ${adapter} 适配器执行（需装对应扩展，否则压不了）`;
	}
	return '自建摘要：用当前模型生成摘要';
}

/**
 * 决策链预览（一行说清"现在会不会压、按哪条规则、用什么方法"）。
 * 旧的 `?% 无命中 base[-] -> wait  门 ok` 只有作者看得懂，UAT 反馈"看不懂"。
 */
function formatPreview(record: {
	usage?: { percent?: number | null; tokens?: number };
	rows?: Array<{ index?: number; text?: string }>;
	basePlan?: string[];
	finalPlan?: string[];
	gate?: string;
	advisor?: { used?: boolean; picked?: string; p?: number; error?: string };
}): string {
	const pct = record.usage?.percent;
	const usage = typeof pct === 'number' ? `用量 ${pct.toFixed(0)}%` : '用量 未知';
	const hitIndex = record.rows?.[0]?.index;
	// 不再把命中行原文塞进括号：命中行在决策表里已经高亮，预览只报"第几行"，否则 80 列必截断
	const hit = hitIndex === undefined ? '没命中任何条件行' : `命中第 ${hitIndex + 1} 行`;
	const plan = record.finalPlan ?? [];
	const planText =
		plan.length === 0 || (plan.length === 1 && plan[0] === 'wait')
			? '本轮不压缩'
			: `压缩 ${plan.map(methodLabel).join('→')}`;
	const advisorText = record.advisor?.used
		? record.advisor.error
			? `判定模型 未生效(${record.advisor.error})`
			: `判定模型 参与${typeof record.advisor.p === 'number' ? ` p=${record.advisor.p.toFixed(2)}` : ''}`
		: '判定模型 关';
	const gateText = !record.gate || record.gate === 'ok' ? '门 通过' : `门 未通过(${record.gate})`;
	return `${usage} → ${hit} → ${planText}｜${advisorText}｜${gateText}`;
}

export function buildPolicyPanelData(skillNames?: ReadonlySet<string>): PolicyPanelData {
	const cfg = loadPolicy(loadConfig);
	// 预览里的"最后一条决策"必须是**本会话的最新一条**：
	// jsonl 跨会话共享（要按 sessionId 过滤），且 `recentDecisionRecords` 返回**时间正序**
	// （取 [0] 会拿到 baseline:start 或 20 条前的旧记录）。
	const last = recentDecisionRecords(20, {}, getSessionId()).at(-1);
	const masked = computeUnreachableRows(cfg.policy);
	const gates = cfg.policy.gates;
	return {
		preview: last ? formatPreview(last) : '（本次会话尚未进入评估）',
		rows: cfg.policy.rows.map((row, i) => ({
			index: i,
			text: describeRow(row),
			masked: masked.has(i),
			use: row.use,
			when: row.when as PolicyRowView['when'],
			// 引用未入候选/不存在的方法 = 这条规则永远不会真的压缩，必须在界面上标出来
			missing: row.use !== 'wait' && !cfg.policy.candidates.includes(row.use),
		})),
		fallback: cfg.policy.fallback,
		methods: Object.values(cfg.methods).map((m) => ({
			id: m.id,
			label: m.label,
			executor:
				m.executor.kind === 'external'
					? `外部(${m.executor.adapterId ?? '?'})`
					: m.executor.kind === 'passthrough'
						? '直通'
						: '自建摘要',
			loss: m.profile.loss,
			cost: m.profile.cost,
			candidate: cfg.policy.candidates.includes(m.id),
			desc: describeMethod(m),
			usedBy: cfg.policy.rows.filter((r) => r.use === m.id).length,
			unavailable: !isMethodAvailable(m),
			kind: m.executor.kind,
		})),
		settings: [
			{ key: 'enabled', label: '自动压缩', value: gates.enabled ? '开' : '关' },
			// 活跃层：编辑写回的就是这一层（读到哪层写回哪层）
			{ key: 'layer', label: '策略层', value: activePolicyScope() },
			// 评估点不可配（ADR-0110 D4：策略决策固定发生在 agent_end），说明行只陈述事实
			{ key: 'trigger', label: '评估点', value: '固定 agent_end' },
			{
				key: 'interval',
				label: '结构性间隔',
				value: `≥ ${gates.minMessagesSinceCompact} 条消息`,
			},
			{
				key: 'cooldown',
				label: '失败冷却',
				value: `计划耗尽后 ${Math.round(gates.cooldownMs / 1000)}s`,
			},
			{
				key: 'ineffective',
				label: '连续无效上限',
				value: String(gates.maxConsecutiveIneffective),
			},
			{
				key: 'fallback',
				label: '没命中时',
				value:
					cfg.policy.fallback === 'wait'
						? '不压缩'
						: cfg.policy.fallback === 'default-order'
							? '按默认顺序'
							: methodLabel(cfg.policy.fallback),
			},
			{ key: 'advisor', label: '判定模型', value: cfg.policy.advisor.enabled ? '开' : '关' },
		],
		adapterSkill: {
			name: ADAPTER_SKILL,
			available: isSkillAvailable(ADAPTER_SKILL, skillNames),
		},
		advisorSummary: cfg.policy.advisor.enabled
			? `${cfg.policy.advisor.provider ?? '自动'}/${cfg.policy.advisor.id ?? ''} p≥${cfg.policy.advisor.minConfidence}`
			: '关闭（Enter 进入二级页开启，会做一次真实冲烟）',
		enabled: gates.enabled,
	};
}

/** 单行编辑：用量阈值 + 目标方法（原生对话框） */
async function editRowThreshold(ctx: ExtensionCommandContext, index: number): Promise<void> {
	const cfg = loadPolicy(loadConfig);
	const row = cfg.policy.rows[index];
	if (!row) return;
	const raw = await ctx.ui.input(
		`用量阈值 %（当前 ${row.when?.minPercent ?? '无条件'}；留空=保持不变）`,
		'',
	);
	if (raw === undefined) return;
	const trimmed = raw.trim();
	if (trimmed === '') return;
	const pct = Number(trimmed);
	if (!Number.isFinite(pct) || pct <= 0 || pct >= 100) {
		ctx.ui.notify('阈值必须是 1..99 的数字', 'warning');
		return;
	}
	const next = normalizePolicy(structuredClone(cfg));
	const target = next.policy.rows[index];
	if (!target) return;
	target.when = { ...(target.when ?? {}), minPercent: pct };
	savePolicyWithNotify(ctx, next);
}

/**
 * 方法编辑（方法库 tab 按 `Enter`）：label / model / prompt / aftermath 走原生对话框（无字母别名）。
 *
 * 为什么必须留这个口子：旧设置面板（`openSettingsPanel`）已不再注册到命令上，
 * 没有它用户就只能手改 JSON。空输入回车 = 保留当前值（pi 的 `ui.input` 不渲染 placeholder，
 * 当前值只能放进标题）。
 */
async function editPolicyMethod(ctx: ExtensionCommandContext, methodId: string): Promise<void> {
	const cfg = loadPolicy(loadConfig);
	const method = cfg.methods[methodId];
	if (!method) {
		ctx.ui.notify(`方法 "${methodId}" 不存在`, 'warning');
		return;
	}
	// 菜单按执行体类型裁剪：外部方法没有模型/提示词，但有 adapter 出口（ADR-0112 D8）
	const fields =
		method.executor.kind === 'external'
			? [
					'label（显示名）',
					'看/写 adapter 模板',
					'压完之后：自动续跑',
					'压完之后：注入可见文本',
					'压完之后：续跑说什么',
				]
			: [
					'label（显示名）',
					'model（current 或 provider/id）',
					'prompt（摘要提示词）',
					'压完之后：自动续跑',
					'压完之后：注入可见文本',
					'压完之后：续跑说什么',
				];
	const field = await ctx.ui.select(`编辑方法 ${methodId}`, fields);
	if (field === undefined) return;

	const next = normalizePolicy(structuredClone(cfg));
	const target = next.methods[methodId];
	if (!target) return;

	if (field === fields[0]) {
		const raw = await ctx.ui.input(`显示名（当前：${target.label}，直接回车保留）`, '');
		if (raw === undefined || raw.trim() === '') return;
		target.label = raw.trim();
	} else if (field.includes('adapter')) {
		// 必须排在 model 分支之前：外部方法的 fields[1] 就是这一项，
		// 否则会先命中 `field === fields[1]` 的 model 分支并提示"外部方法由适配器管模型"而 return，
		// adapterTemplate 永远走不到（ADR-0112 D8 的出口变成死路）。
		await adapterTemplate(ctx, methodId);
		return;
	} else if (field.startsWith('model')) {
		// 用字段名（而不是 fields 下标）判别：外部方法的 fields[1] 是 adapter 项，下标会漂移
		if (target.executor.kind !== 'llm') {
			ctx.ui.notify('只有自建摘要方法有模型可配（外部方法由适配器自己管）', 'warning');
			return;
		}
		const value = await pickModel(ctx, target.executor.model ?? 'current');
		if (value === undefined) return;
		target.executor.model = value as 'current' | `${string}/${string}`;
	} else if (
		field.includes('自动续跑') ||
		field.includes('注入可见文本') ||
		field.includes('续跑说什么')
	) {
		const next2 = normalizePolicy(structuredClone(cfg));
		const t = next2.methods[methodId];
		if (!t) return;
		const am = { ...(t.aftermath ?? {}) };
		if (field.includes('自动续跑')) {
			am.autoContinue = !am.autoContinue;
			t.aftermath = am;
			if (savePolicyWithNotify(ctx, next2)) {
				ctx.ui.notify(
					`自动续跑：${am.autoContinue ? '开（压完继续跑一轮）' : '关'}`,
					'info',
				);
			}
			return;
		}
		if (field.includes('注入可见文本')) {
			am.injectContinueText = !am.injectContinueText;
			t.aftermath = am;
			if (savePolicyWithNotify(ctx, next2)) {
				ctx.ui.notify(
					`续跑方式：${am.injectContinueText ? '注入一条可见消息' : '隐形 marker（模型看不到文字）'}`,
					'info',
				);
			}
			return;
		}
		const cur = am.message ?? '（内置默认：继续）';
		const raw = await ctx.ui.input(`续跑说一句（当前：${cur}；直接回车保留）`, '');
		if (raw === undefined || raw.trim() === '') return;
		am.message = raw.trim();
		t.aftermath = am;
		savePolicyWithNotify(ctx, next2);
		return;
	} else if (field.startsWith('prompt')) {
		if (target.executor.kind !== 'llm') {
			ctx.ui.notify('只有自建摘要方法有提示词', 'warning');
			return;
		}
		const preview = target.executor.prompt?.trim() ? target.executor.prompt : '（内置默认）';
		const raw = await ctx.ui.input(
			`提示词（当前：${preview}；直接回车保留，输入 - 清空用默认）`,
			'',
		);
		if (raw === undefined || raw === '') return;
		target.executor.prompt = raw === '-' ? '' : raw;
	}
	if (!savePolicyWithNotify(ctx, next)) return;
	ctx.ui.notify(`已更新方法 ${methodId}`, 'info');
}

/** 判定模型二级页：查凭证 → 真实冲烟 → 写盘（失败保持关闭） */
async function openAdvisorPage(ctx: ExtensionCommandContext): Promise<void> {
	const cfg = loadPolicy(loadConfig);
	// 关闭分支必须排在准入检查**之前**：ADR-0111 D4 里"无凭证"是常态，用户换机/凭证失效后
	// 若先查可用性就永远关不掉（只能手改配置）。
	if (cfg.policy.advisor.enabled) {
		// 已开启时给三个动作：关掉 / 改置信门限 / 换模型（换模型会重新冲烟）。
		// 以前这里只能关，`minConfidence` 永远改不到（ADR-0112 D1 的"半沉默字段"）。
		const opts = [
			'关闭判定模型',
			`改置信门限（当前 ${cfg.policy.advisor.minConfidence}）`,
			'换模型（会重新做一次冲烟）',
		];
		const action = await ctx.ui.select('判定模型（当前：开启）', opts);
		if (action === undefined) return;
		if (action.startsWith('改置信门限')) {
			const raw = await ctx.ui.input(
				`置信门限 0..1（当前 ${cfg.policy.advisor.minConfidence}；留空保留）`,
				'',
			);
			if (raw === undefined || raw.trim() === '') return;
			const v = Number(raw.trim());
			if (!Number.isFinite(v) || v < 0 || v > 1) {
				ctx.ui.notify('门限必须是 0..1 的数字', 'warning');
				return;
			}
			const next2 = normalizePolicy(structuredClone(cfg));
			next2.policy.advisor.minConfidence = v;
			savePolicyWithNotify(ctx, next2, '保存失败：门限未改动');
			return;
		}
		if (action.startsWith('换模型')) {
			// 落到下面的开启路径：重新选模型并冲烟
		} else {
			const prev = { ...cfg.policy.advisor };
			const next = normalizePolicy(structuredClone(cfg));
			next.policy.advisor.enabled = false;
			if (!savePolicyWithNotify(ctx, next, '保存失败：判定模型保持开启')) return;
			ctx.ui.notify(
				`判定模型已关闭（原 ${prev.provider ?? '自动'}/${prev.id ?? ''}）`,
				'info',
			);
			return;
		}
	}

	// 只有开启路径需要可用性：目录可读 + 至少一个 classifier 有凭证
	let available: Array<{ provider: string; id: string }> = [];
	try {
		available = [...(await ctx.modelRegistry.getAvailableOfType('classifier'))];
	} catch (e) {
		ctx.ui.notify(`判定模型目录不可读：${e instanceof Error ? e.message : String(e)}`, 'error');
		return;
	}
	if (available.length === 0) {
		ctx.ui.notify('无可用判定模型（目录里没有 classifier，或都没配凭证）', 'warning');
		return;
	}
	const labels = available.map((m) => `${m.provider}/${m.id}`);
	const picked = await ctx.ui.select('判定模型（Enter 会发一次真实判定做冲烟）', labels);
	if (picked === undefined) return;
	const model = available[labels.indexOf(picked)];
	if (!model) return;
	const smoke = await runAdvisorSmoke(ctx, model);
	if (!smoke.ok) {
		ctx.ui.notify(`开启失败：${smoke.error ?? '未知原因'} —— 已保持关闭`, 'error');
		return;
	}
	const next = normalizePolicy(structuredClone(cfg));
	next.policy.advisor = {
		...next.policy.advisor,
		enabled: true,
		provider: model.provider,
		id: model.id,
	};
	if (!savePolicyWithNotify(ctx, next, '保存失败：判定模型保持关闭')) return;
	ctx.ui.notify(`已开启：${model.provider}/${model.id} 冲烟 ${smoke.detail ?? ''}`, 'info');
}

async function runAdvisorSmoke(
	ctx: ExtensionCommandContext,
	model: { provider: string; id: string },
): Promise<{ ok: boolean; error?: string; detail?: string }> {
	const started = Date.now();
	// 与 advisor.ts 同写法：超时不仅要 reject，还要**取消请求**并清定时器，
	// 否则冲烟成功后定时器仍挂着拖住退出，超时后模型调用继续跑并计费。
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				controller.abort();
				reject(new Error('判定超时（>8000ms）'));
			}, 8_000);
		});
		const call = ctx.modelRegistry.classify(
			model as Parameters<typeof ctx.modelRegistry.classify>[0],
			{
				state: { probe: true },
				questions: {
					ok: {
						type: 'bool',
						instructions: '这是一个连通性探测。',
						criteria: { true: '是', false: '否' },
					},
				},
			},
			{ signal: controller.signal },
		);
		// 被 abort 时 call 会 reject；避免变成未处理的 rejection（错误由 race 结果统一处理）
		call.catch(() => {});
		const result = await Promise.race([call, timeout]);
		if (result.stopReason !== 'stop') {
			return { ok: false, error: result.errorMessage ?? `stopReason=${result.stopReason}` };
		}
		return {
			ok: true,
			detail: `latency=${Date.now() - started}ms tokens=${result.usage?.totalTokens ?? '?'}`,
		};
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * 打开策略面板（ADR-0109 D12）。
 *
 * 非 TUI 模式（rpc/json/print）下 `ctx.ui.custom` 是空实现，直接文本回退——否则面板会静默拿不到东西。
 */
export async function openPolicyPanel(
	ctx: ExtensionCommandContext,
	skillNames?: ReadonlySet<string>,
): Promise<void> {
	log.info('policy panel open request (mode=%s)', ctx.mode);
	if (ctx.mode !== 'tui') {
		const data = buildPolicyPanelData(skillNames);
		ctx.ui.notify(`压缩策略：${data.preview}`, 'info');
		return;
	}
	// 重入必须保持视图状态（docs/tui-interaction-patterns.md §3.7）：
	// 每个动作都会重新 `ctx.ui.custom()`，不带上 tab/选中项就会「按一下 Space 跳回决策表」。
	let view = defaultPanelView();
	while (true) {
		const cfg = loadPolicy(loadConfig);
		const data = buildPolicyPanelData(skillNames);
		let comp: PolicyPanelComponent | undefined;
		const action = await ctx.ui.custom<PolicyAction>((_tui, theme, _kb, done) => {
			comp = new PolicyPanelComponent(data, done, theme, view);
			return comp;
		});
		if (comp) view = comp.getView();
		if (!action || action.type === 'close') {
			log.info('policy panel closed');
			return;
		}

		if (action.type === 'edit-threshold') {
			await editRowThreshold(ctx, action.index);
			continue;
		}
		if (action.type === 'delete-row') {
			const next = normalizePolicy(structuredClone(cfg));
			next.policy.rows.splice(action.index, 1);
			savePolicyWithNotify(ctx, next);
			continue;
		}
		if (action.type === 'add-row') {
			const next = normalizePolicy(structuredClone(cfg));
			const method = next.policy.candidates[0];
			if (!method) {
				ctx.ui.notify(
					'没有候选方法：先在方法库 tab 按 Enter 进入、Space 加入候选',
					'warning',
				);
				continue;
			}
			// 新行给一个保守可编辑的默认值（60%），不用无条件行——无条件行会立刻改变压缩时机
			next.policy.rows.push({ when: { minPercent: 60 }, use: method });
			if (savePolicyWithNotify(ctx, next)) {
				ctx.ui.notify(`已新增一行：用量 ≥ 60% → ${method}（Enter 可编辑）`, 'info');
			}
			continue;
		}
		if (action.type === 'reorder-row') {
			const to = action.index + action.delta;
			if (to < 0 || to >= cfg.policy.rows.length) continue;
			const next = normalizePolicy(structuredClone(cfg));
			const [row] = next.policy.rows.splice(action.index, 1);
			next.policy.rows.splice(to, 0, row);
			savePolicyWithNotify(ctx, next);
			continue;
		}
		if (action.type === 'edit-method') {
			await editPolicyMethod(ctx, action.methodId);
			continue;
		}
		if (action.type === 'toggle-candidate') {
			const next = normalizePolicy(structuredClone(cfg));
			const inSet = next.policy.candidates.includes(action.methodId);
			next.policy.candidates = inSet
				? next.policy.candidates.filter((id) => id !== action.methodId)
				: [...next.policy.candidates, action.methodId];
			if (next.policy.candidates.length === 0) {
				ctx.ui.notify('至少保留一个候选方法', 'warning');
				continue;
			}
			savePolicyWithNotify(ctx, next);
			continue;
		}
		if (action.type === 'toggle-enabled') {
			const next = normalizePolicy(structuredClone(cfg));
			next.policy.gates.enabled = !next.policy.gates.enabled;
			savePolicyWithNotify(ctx, next);
			continue;
		}
		if (action.type === 'advisor') {
			await openAdvisorPage(ctx);
			continue;
		}
		if (action.type === 'edit-target') {
			await chooseRowMethod(ctx, action.index);
			continue;
		}
		if (action.type === 'edit-condition') {
			await editCondition(ctx, action.index, action.dim);
			continue;
		}
		if (action.type === 'clear-condition') {
			clearCondition(ctx, action.index, action.dim);
			continue;
		}
		if (action.type === 'repair-row') {
			await repairRow(ctx, action.index);
			continue;
		}
		if (action.type === 'set-gate') {
			await editGateNumber(ctx, action.key);
			continue;
		}
		if (action.type === 'set-fallback') {
			await editFallback(ctx);
			continue;
		}
		if (action.type === 'switch-layer') {
			await switchPolicyLayer(ctx);
			continue;
		}
		if (action.type === 'create-method') {
			await createMethod(ctx);
			continue;
		}
		if (action.type === 'delete-method') {
			await deleteMethod(ctx, action.methodId);
			continue;
		}
		if (action.type === 'use-method-in-new-row') {
			await addRowForMethod(ctx, action.methodId);
			continue;
		}
		if (action.type === 'history') {
			await openHistoryPage(ctx);
			continue;
		}
		if (action.type === 'adapter-template') {
			await adapterTemplate(ctx, action.methodId, skillNames);
			continue;
		}
		if (action.type === 'jump-to-method') {
			// 双向定位（ADR-0112 D4）：决策表 m → 方法库；方法库 u → 决策表首条引用
			const nextCfg = loadPolicy(loadConfig);
			const target = action.methodId;
			const methodIdx = Object.keys(nextCfg.methods).indexOf(target);
			if (view.tab === 'methods' && methodIdx >= 0) {
				view = {
					...view,
					tab: 'table',
					selected: {
						...view.selected,
						table: Math.max(
							0,
							nextCfg.policy.rows.findIndex((r) => r.use === target),
						),
					},
				};
			} else if (methodIdx >= 0) {
				view = {
					...view,
					tab: 'methods',
					selected: { ...view.selected, methods: methodIdx },
				};
			} else {
				ctx.ui.notify(`方法 "${target}" 不在方法库里：可能已被删除`, 'warning');
			}
			continue;
		}
	}
}

// ─── 策略面板的动作实现（ADR-0112 D2–D9）───────────────────────────────

/** 保存并把"落到哪个文件"告诉用户（ADR-0112 D7：不让人猜生效层） */
function savePolicyWithNotify(
	ctx: ExtensionCommandContext,
	next: PolicyConfig,
	failNote = '保存失败',
): boolean {
	const scope = activePolicyScope();
	if (!savePolicy(next, scope)) {
		ctx.ui.notify(failNote, 'error');
		return false;
	}
	const file = scope === 'project' ? policyPaths().projectFile : policyPaths().userFile;
	const label = scope === 'project' ? '项目级' : '用户级';
	ctx.ui.notify(`已保存到${label}配置 → ${file}`, 'info');
	return true;
}

const DIM_INPUT: Record<string, { title: string; numeric: boolean }> = {
	minPercent: { title: '用量 ≥ %（留空=不限）', numeric: true },
	maxPercent: { title: '用量 ≤ %（留空=不限）', numeric: true },
	minTokens: { title: 'token ≥（留空=不限）', numeric: true },
	maxTokens: { title: 'token ≤（留空=不限）', numeric: true },
	remainingBelow: { title: '剩余窗口 <（留空=不限）', numeric: true },
	model: { title: '模型 ~（如 anthropic/claude-*，留空=不限）', numeric: false },
};

/** 模型选择：列可用模型让用户直接选（不再要求手打 provider/id） */
async function pickModel(
	ctx: ExtensionCommandContext,
	current: string,
): Promise<string | undefined> {
	let all: Array<{ provider: string; id: string }> = [];
	try {
		// 只列可用模型（与 `/model` 同一口径：getAvailable），未配凭证的不要出现在列表里
		all = (
			(ctx.modelRegistry?.getAvailable?.() ?? []) as Array<{ provider: string; id: string }>
		).map((m) => ({ provider: m.provider, id: m.id }));
	} catch {
		all = [];
	}
	const manual = '手填 provider/modelId';
	const labels = ['current（跟随当前模型）', ...all.map((m) => `${m.provider}/${m.id}`), manual];
	const picked = await ctx.ui.select(`选择模型（当前：${current}）`, labels);
	if (picked === undefined) return undefined;
	if (picked === labels[0]) return 'current';
	if (picked === manual) {
		const raw = await ctx.ui.input('模型（provider/modelId，留空取消）', '');
		return raw?.trim() ? raw.trim() : undefined;
	}
	return picked;
}

const COMPLEXITY_LABELS: Array<{ label: string; value: 'low' | 'medium' | 'high' | undefined }> = [
	{ label: '（不限）', value: undefined },
	{ label: '简单', value: 'low' },
	{ label: '中等', value: 'medium' },
	{ label: '复杂', value: 'high' },
];

const ACCEL_LABELS: Array<{ label: string; value: boolean | undefined }> = [
	{ label: '（不限）', value: undefined },
	{ label: '仅加速', value: true },
	{ label: '非加速', value: false },
];

/** 编辑条件行的某一维（ADR-0112 D6） */
async function editCondition(
	ctx: ExtensionCommandContext,
	index: number,
	dim: ConditionDim,
): Promise<void> {
	const cfg = loadPolicy(loadConfig);
	const row = cfg.policy.rows[index];
	if (!row) return;
	const next = normalizePolicy(structuredClone(cfg));
	const target = next.policy.rows[index];
	if (!target) return;

	if (dim === 'model') {
		const cur = String((row.when as Record<string, unknown> | undefined)?.model ?? '—');
		const value = await pickModel(ctx, cur);
		if (value === undefined) return;
		const when = { ...(target.when ?? {}) } as Record<string, unknown>;
		if (value === 'current' || value === '') delete when.model;
		else when.model = value;
		target.when = when as typeof target.when;
		savePolicyWithNotify(ctx, next);
		return;
	}
	if (dim === 'complexity' || dim === 'eventAccelerated') {
		const opts =
			dim === 'complexity'
				? COMPLEXITY_LABELS.map((o) => o.label)
				: ACCEL_LABELS.map((o) => o.label);
		const picked = await ctx.ui.select('选择取值（（不限）= 该维度不参与判断）', opts);
		if (picked === undefined) return;
		const i = opts.indexOf(picked);
		const value = dim === 'complexity' ? COMPLEXITY_LABELS[i]?.value : ACCEL_LABELS[i]?.value;
		const when = { ...(target.when ?? {}) } as Record<string, unknown>;
		if (value === undefined) delete when[dim];
		else when[dim] = value;
		target.when = when as typeof target.when;
		savePolicyWithNotify(ctx, next);
		return;
	}

	const spec = DIM_INPUT[dim];
	if (!spec) return;
	const raw = await ctx.ui.input(
		`${spec.title}（当前：${formatDim(dim, (row.when as Record<string, unknown> | undefined)?.[dim])}）`,
		'',
	);
	if (raw === undefined) return;
	const trimmed = raw.trim();
	const when = { ...(target.when ?? {}) } as Record<string, unknown>;
	if (trimmed === '') delete when[dim];
	else if (spec.numeric) {
		const num = Number(trimmed);
		if (!Number.isFinite(num) || num <= 0) {
			ctx.ui.notify('请输入正数（或留空表示不限）', 'warning');
			return;
		}
		when[dim] = num;
	} else {
		when[dim] = trimmed;
	}
	target.when = when as typeof target.when;
	savePolicyWithNotify(ctx, next);
}

/** 清空条件行的某一维 */
function clearCondition(ctx: ExtensionCommandContext, index: number, dim: ConditionDim): void {
	const cfg = loadPolicy(loadConfig);
	if (!cfg.policy.rows[index]) return;
	const next = normalizePolicy(structuredClone(cfg));
	const target = next.policy.rows[index];
	if (!target?.when) return;
	const when = { ...target.when } as Record<string, unknown>;
	delete when[dim];
	target.when = when as typeof target.when;
	savePolicyWithNotify(ctx, next);
}

/** 失效引用就地修复（ADR-0112 D5）：三选一，不允许把用户推回配置文件 */
async function repairRow(ctx: ExtensionCommandContext, index: number): Promise<void> {
	const cfg = loadPolicy(loadConfig);
	const row = cfg.policy.rows[index];
	if (!row) return;
	const options = [
		`把这个方法加入候选集（${methodLabel(row.use)}）`,
		'换成另一个可用方法',
		'这一行改成"不压缩"',
	];
	const picked = await ctx.ui.select(`第 ${index + 1} 行引用的方法不可用，怎么办？`, options);
	if (picked === undefined) return;
	const next = normalizePolicy(structuredClone(cfg));
	const target = next.policy.rows[index];
	if (!target) return;
	const i = options.indexOf(picked);
	if (i === 0) {
		if (!next.policy.candidates.includes(row.use)) next.policy.candidates.push(row.use);
	} else if (i === 1) {
		const usable = Object.values(next.methods)
			.filter((m) => isMethodAvailable(m))
			.map((m) => m.id);
		if (usable.length === 0) {
			ctx.ui.notify('没有可用的方法：先在「方法库」新建或启用一个', 'warning');
			return;
		}
		const labels = usable.map((id) => `${methodLabel(id)}（${id}）`);
		const chosen = await ctx.ui.select('换成哪个方法？', labels);
		if (chosen === undefined) return;
		target.use = usable[labels.indexOf(chosen)];
	} else {
		target.use = 'wait';
	}
	savePolicyWithNotify(ctx, next);
}

/** 门限数值就地编辑（结构性间隔 / 失败冷却 / 连续无效上限） */
async function editGateNumber(
	ctx: ExtensionCommandContext,
	key: 'minMessagesSinceCompact' | 'cooldownMs' | 'maxConsecutiveIneffective',
): Promise<void> {
	const cfg = loadPolicy(loadConfig);
	const gates = cfg.policy.gates;
	const titles: Record<typeof key, string> = {
		minMessagesSinceCompact: '结构性间隔：距上次压缩至少多少条消息（当前 {v}）',
		cooldownMs: '失败冷却：多少秒（当前 {v}s）',
		maxConsecutiveIneffective: '连续无效压缩上限：几次（当前 {v}）',
	};
	const current =
		key === 'cooldownMs' ? Math.round(gates.cooldownMs / 1000) : (gates[key] as number);
	const raw = await ctx.ui.input(titles[key].replace('{v}', String(current)), '');
	if (raw === undefined) return;
	const trimmed = raw.trim();
	if (trimmed === '') return;
	const num = Number(trimmed);
	if (!Number.isFinite(num) || num < 0) {
		ctx.ui.notify('请输入非负数字', 'warning');
		return;
	}
	const next = normalizePolicy(structuredClone(cfg));
	if (key === 'cooldownMs') next.policy.gates.cooldownMs = Math.round(num * 1000);
	else next.policy.gates[key] = Math.round(num);
	savePolicyWithNotify(ctx, next);
}

/** fallback 编辑：没命中任何条件行时做什么 */
async function editFallback(ctx: ExtensionCommandContext): Promise<void> {
	const cfg = loadPolicy(loadConfig);
	const usable = Object.values(cfg.methods)
		.filter((m) => isMethodAvailable(m))
		.map((m) => m.id);
	const options = [
		'不压缩（等更合适的时机）',
		'按默认顺序依次尝试',
		...usable.map((id) => `只用 ${methodLabel(id)}`),
	];
	const picked = await ctx.ui.select('没命中任何条件行时：', options);
	if (picked === undefined) return;
	const next = normalizePolicy(structuredClone(cfg));
	const i = options.indexOf(picked);
	next.policy.fallback = i === 0 ? 'wait' : i === 1 ? 'default-order' : usable[i - 2];
	savePolicyWithNotify(ctx, next);
}

/** 策略层切换（ADR-0112 D7）：此后编辑写回该层 */
async function switchPolicyLayer(ctx: ExtensionCommandContext): Promise<void> {
	const current = activePolicyScope();
	const options = ['用户级（所有项目共用）', '项目级（本仓库所有 worktree 共享，覆盖用户级）'];
	const picked = await ctx.ui.select(
		`策略层（当前：${current === 'project' ? '项目级' : '用户级'}）`,
		options,
	);
	if (picked === undefined) return;
	const scope: 'user' | 'project' = options.indexOf(picked) === 1 ? 'project' : 'user';
	const cfg = loadPolicy(loadConfig);
	if (!savePolicy(normalizePolicy(structuredClone(cfg)), scope)) {
		ctx.ui.notify('切换失败：目标层写入失败', 'error');
		return;
	}
	const file = scope === 'project' ? policyPaths().projectFile : policyPaths().userFile;
	ctx.ui.notify(
		`已切到${scope === 'project' ? '项目级' : '用户级'}：此后编辑写回 ${file}（改完 /reload 生效）`,
		'info',
	);
}

/** 新建 LLM 方法（ADR-0112 D1：不能把"新建方法"留成沉默字段） */
async function createMethod(ctx: ExtensionCommandContext): Promise<void> {
	const cfg = loadPolicy(loadConfig);
	const label = await ctx.ui.input('新方法显示名（如「便宜模型摘要」）', '');
	if (label === undefined || label.trim() === '') return;
	const model = await ctx.ui.input('模型（current 或 provider/modelId，留空=current）', '');
	if (model === undefined) return;
	const prompt = await ctx.ui.input('摘要提示词（留空=内置默认）', '');
	if (prompt === undefined) return;
	const next = normalizePolicy(structuredClone(cfg));
	let n = 2;
	while (next.methods[`llm-${n}`]) n += 1;
	const id = `llm-${n}`;
	next.methods[id] = {
		id,
		label: label.trim(),
		executor: {
			kind: 'llm',
			model: (model.trim() || 'current') as 'current' | `${string}/${string}`,
			...(prompt.trim() ? { prompt: prompt.trim() } : {}),
		},
		profile: { loss: 'summarize', cost: 'cheap' },
		// 默认与 /continue 同实现：隐形续跑（不注入可见文本）
		aftermath: { autoContinue: true, injectContinueText: false },
	};
	// 新方法默认不进候选：用户显式 Space 才启用（避免建完立刻改变压缩行为）
	if (savePolicyWithNotify(ctx, next)) {
		ctx.ui.notify(
			`已新建方法 ${label.trim()}（id=${id}）：按 Space 加入候选集后才会被使用`,
			'info',
		);
	}
}

/** 删除方法：内置不可删；被规则引用先确认 */
async function deleteMethod(ctx: ExtensionCommandContext, methodId: string): Promise<void> {
	const cfg = loadPolicy(loadConfig);
	const method = cfg.methods[methodId];
	if (!method) return;
	if (BUILTIN_METHOD_IDS.includes(methodId)) {
		ctx.ui.notify(`${method.label} 是内置方法，不可删除`, 'warning');
		return;
	}
	const refs = cfg.policy.rows.filter((r) => r.use === methodId).length;
	if (refs > 0) {
		const ok = await ctx.ui.confirm(
			'删除被引用的方法',
			`有 ${refs} 条规则在用它，删除后这些规则会变成"方法库未启用"，仍要删除？`,
		);
		if (!ok) return;
	}
	const next = normalizePolicy(structuredClone(cfg));
	delete next.methods[methodId];
	next.policy.candidates = next.policy.candidates.filter((id) => id !== methodId);
	if (next.policy.candidates.length === 0 && Object.keys(next.methods).length > 0) {
		next.policy.candidates = [Object.keys(next.methods)[0]];
	}
	savePolicyWithNotify(ctx, next);
}

/** 用某个方法新建一条规则，并直接进入阈值编辑（ADR-0112 D4 反向建规则） */
async function addRowForMethod(ctx: ExtensionCommandContext, methodId: string): Promise<void> {
	const cfg = loadPolicy(loadConfig);
	if (!cfg.methods[methodId]) return;
	const next = normalizePolicy(structuredClone(cfg));
	if (!next.policy.candidates.includes(methodId)) next.policy.candidates.push(methodId);
	next.policy.rows.push({ when: { minPercent: 60 }, use: methodId });
	const index = next.policy.rows.length - 1;
	if (!savePolicyWithNotify(ctx, next)) return;
	await editRowThreshold(ctx, index);
}

/** 内置方法：迁移产物，不可删除（删了会破坏默认压缩路径） */
const BUILTIN_METHOD_IDS = ['default', 'passthrough', 'smart-compact'];

/**
 * `l` 历史页（ADR-0112 D8）：最近决策 / 回检技能预填 / 决策文件路径。
 * 三项都在这里闭合——用户不需要知道 jsonl 在哪也能"看"和"体检"。
 */
async function openHistoryPage(ctx: ExtensionCommandContext): Promise<void> {
	const records = recentDecisionRecords(20, {}, getSessionId());
	const options = [
		`最近 ${Math.min(5, records.length)} 条决策（只读摘要）`,
		`用 ${AUDIT_SKILL} 体检历史策略（把指令预填到输入框）`,
		'决策文件路径（复制/查看）',
	];
	const picked = await ctx.ui.select('决策历史', options);
	if (picked === undefined) return;
	const i = options.indexOf(picked);
	if (i === 0) {
		if (records.length === 0) {
			ctx.ui.notify('本会话还没有决策记录：下次评估后会出现在这里', 'info');
			return;
		}
		const lines = records.slice(-5).map((r) => `${r.ts} ${r.decision} ${r.reason}`);
		ctx.ui.notify(lines.join('\n'), 'info');
		return;
	}
	if (i === 1) {
		prefillOrShow(ctx, `用 ${AUDIT_SKILL} 技能看一下我最近的压缩策略是否合理`);
		return;
	}
	const dir = join(dirname(policyPaths().userFile), 'decisions');
	ctx.ui.notify(`决策记录目录：${dir}\n（按天分片，JSONL；改完 /reload 不影响历史）`, 'info');
}

/** 回检技能名（内嵌技能，随插件同步） */
const AUDIT_SKILL = 'compaction-audit';

/**
 * 预填指令（ADR-0112 D2）：输入框非空时不覆盖，改为展示文本让用户自己处理。
 * 不自动发送——是否执行由用户按 Enter 决定。
 */
export function prefillOrShow(ctx: ExtensionCommandContext, text: string): void {
	const current = ctx.ui.getEditorText?.() ?? '';
	if (current.trim() !== '') {
		ctx.ui.notify(`输入框已有内容，未覆盖。可以粘贴这段：\n${text}`, 'info');
		return;
	}
	ctx.ui.pasteToEditor(text);
	ctx.ui.notify('指令已预填到输入框：按 Enter 发送，或先改一改', 'info');
}

/**
 * 外部方法（adapter）出口（ADR-0112 D2/D8）：
 * ① 写模板文件到 extensions-data/.../adapters/<id>.ts；② 预填指令让 agent 带你写完。
 * 扩展**不**代替用户调用技能。
 */
async function adapterTemplate(
	ctx: ExtensionCommandContext,
	methodId: string,
	skillNames?: ReadonlySet<string>,
): Promise<void> {
	const cfg = loadPolicy(loadConfig);
	const method = cfg.methods[methodId];
	if (!method) return;
	const adapterId = method.executor.adapterId ?? methodId;
	const dir = join(dirname(policyPaths().userFile), 'adapters');
	const file = join(dir, `${adapterId}.ts`);
	try {
		mkdirSync(dir, { recursive: true });
		if (!existsSync(file))
			writeFileSync(file, ADAPTER_TEMPLATE(adapterId, method.label), 'utf8');
	} catch (e) {
		ctx.ui.notify(`模板写入失败：${e instanceof Error ? e.message : String(e)}`, 'error');
		return;
	}
	const skillVisible = isSkillAvailable(ADAPTER_SKILL, skillNames);
	if (!skillVisible) {
		ctx.ui.notify(
			`模板已生成：${file}\n未检测到 ${ADAPTER_SKILL} 技能（可能未同步到当前 profile）——可以手动写，或先同步该技能`,
			'warning',
		);
		return;
	}
	ctx.ui.notify(`模板已生成：${file}`, 'info');
	prefillOrShow(
		ctx,
		`用 ${ADAPTER_SKILL} 技能帮我把 ${file} 这个 adapter 补完，并在方法库里注册成方法 ${methodId}`,
	);
}

/** adapter 模板（喂给技能前的最小骨架，字段语义与 mechanisms 的 CompactionAdapter 对齐） */
const ADAPTER_TEMPLATE = (adapterId: string, label: string) => `/**
 * ${label} — 自定义压缩方法适配器（模板）
 *
 * 用法：
 * 1. 注册：在 custom-compaction 扩展启动时调用 registerAdapter({...})；
 * 2. 把方法登记进 config 的 methods（executor.kind = 'external', adapterId = '${adapterId}'）；
 * 3. 在面板「方法库」按 Space 把它加入候选集；
 * 4. 必须给出可观测证据（日志 / 会话条目 / 决策记录），只"没报错"不算。
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

type CompactionProfile = {
	id: string;
	label: string;
	mechanism: { type: string; adapterId?: string };
};

export const adapter = {
	id: '${adapterId}',
	name: '${label}',
	description: 'TODO: 一句话说明这个方法怎么压缩、丢什么、留什么',
	// 自述画像：决定了它在默认顺序里的位置（unknown 只能被条件行显式指名）
	profile: { loss: 'unknown' as const, cost: 'expensive' as const },
	register(pi: ExtensionAPI): void {
		// 可选：注册事件处理器 / 工具
		void pi;
	},
	async beforeCompact(ctx: ExtensionContext, profile: CompactionProfile): Promise<boolean> {
		// 返回 true = 本适配器完成了压缩；false = 交回后续（pi 默认或其它扩展）
		void ctx;
		void profile;
		return false;
	},
};
`;

/** 选这一行的目标方法（ADR-0112 D3：列方法库显示名 + 候选状态，不出现裸 id） */
async function chooseRowMethod(ctx: ExtensionCommandContext, index: number): Promise<void> {
	const cfg = loadPolicy(loadConfig);
	const row = cfg.policy.rows[index];
	if (!row) return;
	const usable = Object.values(cfg.methods).filter((m) => isMethodAvailable(m));
	const dupLabel = new Set<string>();
	const seen = new Set<string>();
	for (const m of usable) {
		if (seen.has(m.label)) dupLabel.add(m.label);
		seen.add(m.label);
	}
	const labelOf = (id: string) => {
		const m = cfg.methods[id];
		if (!m) return id;
		const state = cfg.policy.candidates.includes(id) ? '[x]' : '[ ]';
		const base = `${state} ${m.label}`;
		return dupLabel.has(m.label) ? `${base}（${id}）` : base;
	};
	const options = [...usable.map((m) => labelOf(m.id)), '不压缩（这一行跳过）'];
	const picked = await ctx.ui.select(
		`第 ${index + 1} 行的目标方法（[x] = 已在候选集，可直接用）`,
		options,
	);
	if (picked === undefined) return;
	const next = normalizePolicy(structuredClone(cfg));
	const target = next.policy.rows[index];
	if (!target) return;
	if (picked === options.at(-1)) {
		target.use = 'wait';
	} else {
		const id = usable[options.indexOf(picked)]?.id;
		if (!id) return;
		if (!next.policy.candidates.includes(id)) next.policy.candidates.push(id);
		target.use = id;
	}
	savePolicyWithNotify(ctx, next);
}
