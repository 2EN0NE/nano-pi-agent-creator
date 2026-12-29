/**
 * 模型规则组面板（ADR-0133 选组/求值 + ADR-0134 TUI 设计稿）。
 *
 * 首页按「会话模型 │ 环境条件 │ 压缩动作」展示**真实规则顺序**，焦点默认落在静态预览结果上；
 * 不重排、不切换会话。规则详情逐维显示「满足 / 未满足 / 未知」与阻塞原因。
 *
 * 渲染与按键被判纯函数导出（`buildGroupedLines` / `renderGroupedPanel` / `groupedKeyAction`），
 * 便于 headless 快照测试在不同宽度与不同状态下断言（AGENTS「TUI 测试强制要求」）。
 */

import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { matchesKey, Key, truncateToWidth } from '@earendil-works/pi-tui';
import { topBorder, bottomBorder, selectPanel } from '@zenone/pi-tui-helpers';
import { loadConfig } from './config.js';
import { editablePolicy, openPolicyPanel, savePolicyWithNotify } from './settings-panel.js';
import {
	CONDITION_FIELDS,
	conditionFieldStatus,
	describeRow,
	loadPolicy,
	sameRowIdentity,
	selectModelGroup,
	type Condition,
	type ConditionField,
	type ConditionRow,
	type DecideInput,
	type ModelRuleGroup,
	type PolicyConfig,
} from './policy.js';
import {
	hostThreshold,
	methodAvailability,
	previewModelPolicy,
	type observeComposition,
	type ReadSettings,
} from './model-policy-runtime.js';
import { takeGroupedFocus } from './panel-focus.js';
import { toModelSpec } from './types.js';
import { listRuleCandidates } from './rule-promotion.js';
import { openRulePromotion } from './rule-promotion-ui.js';

interface Sources {
	getSettings: ReadSettings;
	input(cfg: PolicyConfig, usage: DecideInput['usage']): DecideInput;
	skillNames: ReadonlySet<string>;
	composition: () => ReturnType<typeof observeComposition> | undefined;
	gate: () => string | undefined;
}

/** 规则详情里可编辑/可查看的条件维度（`model`/`eventAccelerated` 是旧字段，只展示不编辑） */
const DETAIL_FIELDS = [
	'minPercent',
	'maxPercent',
	'minTokens',
	'maxTokens',
	'remainingBelow',
	'minCompressibleTokens',
	'projectedRemainingAtMost',
	'complexity',
] as const satisfies readonly ConditionField[];

type DetailField = (typeof DETAIL_FIELDS)[number];

const fields: Record<DetailField, string> = {
	minPercent: '已用比例 ≥ (%)',
	maxPercent: '已用比例 ≤ (%)',
	minTokens: '已用 ≥ (token)',
	maxTokens: '已用 ≤ (token)',
	remainingBelow: '剩余 ≤ (token)',
	minCompressibleTokens: '可压历史（宿主切点）≥ (token)',
	projectedRemainingAtMost: '预计下一轮剩余 ≤ (token)',
	complexity: '会话复杂度',
};

const STATUS_LABEL = {
	met: '满足',
	unmet: '未满足',
	unknown: '证据未知',
} as const;

/** 首页视口行数（固定高度：面板三铁律之一） */
export const GROUPED_VIEWPORT = 8;

function write(ctx: ExtensionCommandContext, cfg: PolicyConfig) {
	savePolicyWithNotify(ctx, cfg);
}

/**
 * 规则里的主方法与替补都必须已在候选集（ADR-0133 D5）。允许选未启用方法
 * 等于当场写出一条永远不会命中的规则——抽成单一判据，既给选择器也便于断言。
 */
export function methodPickable(cfg: PolicyConfig, id: string): boolean {
	return id === 'wait' || cfg.policy.candidates.includes(id);
}

async function chooseMethod(
	ctx: ExtensionCommandContext,
	cfg: PolicyConfig,
	title: string,
	allowWait = true,
) {
	const ids = [...(allowWait ? ['wait'] : []), ...Object.keys(cfg.methods)];
	const labels = ids.map((id) =>
		id === 'wait'
			? '本轮不主动压缩'
			: `${cfg.methods[id].label} (${id})${cfg.policy.candidates.includes(id) ? '' : ' [未启用]'}${
					methodAvailability(cfg, id, ctx).available
						? ''
						: ` [不可用：${methodAvailability(cfg, id, ctx).reason}]`
				}`,
	);
	const pick = await selectPanel(ctx, title, labels);
	const id = pick === undefined ? undefined : ids[labels.indexOf(pick)];
	if (id && !methodPickable(cfg, id)) {
		ctx.ui.notify(`方法 ${id} 未启用：先在方法库按 Space 启用后再选它`, 'warning');
		return undefined;
	}
	return id;
}

/** 规则详情：逐维三态 + 阻塞/未知原因（ADR-0134 D1） */
async function editRule(
	ctx: ExtensionCommandContext,
	group: ModelRuleGroup,
	index: number,
	evidence: {
		input?: DecideInput;
		simulated: boolean;
		gate?: string;
		composition?: ReturnType<typeof observeComposition>;
	},
) {
	const loaded = editablePolicy(ctx);
	if (!loaded) return;
	const cfg = loaded.config;
	const liveGroup = (cfg.policy.modelGroups ?? []).find(
		(g) => (g.model ?? undefined) === (group.model ?? undefined),
	);
	// 展示的组来自**生效层**，这里改的是**目标层**：两层不是同一份策略时，拿展示克隆兜底
	// 会让编辑落在不属于 `cfg` 的对象上——保存成功、其实一个字节都没改。
	if (!liveGroup) {
		ctx.ui.notify(
			`该规则组不在当前编辑目标层（${loaded.file}），未做任何修改。\n请先用「策略层」切回生效层。`,
			'warning',
		);
		return;
	}
	const row = liveGroup.rows[index];
	// 展示行来自生效层，编辑落在目标层同下标的行：两层内容可以不同。
	// 按人类可读描述核对身份，不一致就停手（与设置面板 `rowEditTarget` 同一判据）。
	if (!row || !sameRowIdentity(row, group.rows[index])) {
		ctx.ui.notify(
			`展示的是生效层规则，而编辑目标是 ${loaded.file}：第 ${index + 1} 条不一致，未做任何修改。\n请先把「策略层」切回生效层再编辑。`,
			'warning',
		);
		return;
	}
	const input = evidence.simulated ? undefined : evidence.input;
	const describe = (field: ConditionField, value: unknown): string =>
		input ? STATUS_LABEL[conditionFieldStatus(field, value, input, row.use)] : '未知';
	const conditions = DETAIL_FIELDS.map((field) => {
		const value = row.when?.[field];
		// 未设置的维度**不参与**判断：不能显示成「未满足」，否则等于凭空报错。
		if (value === undefined) return `${fields[field]}：不限 │ —`;
		return `${fields[field]}：${String(value)} │ ${describe(field, value)}`;
	});
	const options = [
		...conditions,
		'压缩动作',
		'设置按序替补',
		'查看当前观测',
		'上移',
		'下移',
		'删除规则',
	];
	const legacy = CONDITION_FIELDS.filter(
		(field) => field === 'model' || field === 'eventAccelerated',
	).filter((field) => (row.when as Record<string, unknown> | undefined)?.[field] !== undefined);
	const description = [
		`用量 ${evidence.input ? `${evidence.input.usage.tokens} token / ${evidence.input.usage.percent ?? '?'}%` : '未知'}`,
		evidence.gate ? `本轮被门阻塞：${evidence.gate}` : '门：通过（本轮可发起）',
		legacy.length ? `旧条件不再参与判断：${legacy.join('、')}` : undefined,
	]
		.filter(Boolean)
		.join('\n');
	const action = await selectPanel(
		ctx,
		`会话模型：${liveGroup.model ?? '任意模型'} / 规则 ${index + 1}`,
		options,
		{ description },
	);
	if (!action) return;
	const key: DetailField | undefined = DETAIL_FIELDS[conditions.indexOf(action)];
	if (key) {
		const next = { ...row.when } as Record<string, unknown>;
		if (key === 'complexity') {
			const raw = await selectPanel(ctx, fields[key], ['不限', 'low', 'medium', 'high']);
			if (!raw) return;
			if (raw === '不限') delete next.complexity;
			else if (raw === 'low' || raw === 'medium' || raw === 'high') next.complexity = raw;
		} else {
			// dialog-source: human 设置面板入口：仅人类主动打开（ADR-0161 B 类）
			const raw = await ctx.ui.input(
				`${fields[key]}（留空清除）`,
				String(row.when?.[key] ?? ''),
			);
			if (raw === undefined) return;
			const n = Number(raw);
			if (raw.trim() === '') delete next[key];
			else if (
				!Number.isFinite(n) ||
				(key !== 'projectedRemainingAtMost' && n < 0) ||
				(key.endsWith('Percent') && n > 100)
			) {
				ctx.ui.notify('数值不合法', 'warning');
				return;
			} else next[key] = n;
		}
		// 清空最后一个条件后不能留 `when: {}`：它求值恒真、行为就是无条件行，
		// 但空对象不会被当作无条件行（遮蔽检测/告警按“没有条件”判断），
		// 后续行会静默变成走不到的规则。
		row.when = Object.keys(next).length > 0 ? (next as Condition) : undefined;
	} else if (action === '压缩动作') {
		const id = await chooseMethod(ctx, cfg, action);
		if (!id) return;
		row.use = id;
	} else if (action === '设置按序替补') {
		if (row.use === 'wait') return;
		const ids: string[] = [];
		// 标签必须**每轮重算**：`[已选]` 依赖本轮累积的 `ids`，循环外算一次永远是空集。
		const labels = (): string[] =>
			Object.keys(cfg.methods).map(
				(id) =>
					`${cfg.methods[id].label} (${id})${ids.includes(id) ? ' [已选]' : ''}${
						methodPickable(cfg, id) ? '' : ' [未启用]'
					}${
						methodAvailability(cfg, id, ctx).available
							? ''
							: ` [不可用：${methodAvailability(cfg, id, ctx).reason}]`
					}`,
			);
		for (;;) {
			const current = labels();
			const pick = await selectPanel(ctx, '选择下一替补（Esc 完成）', [
				'完成选择',
				...current,
			]);
			if (pick === undefined || pick === '完成选择') break;
			const id = Object.keys(cfg.methods)[current.indexOf(pick)];
			// 替补与主方法同一判据（ADR-0133 D5）：未进候选集的替补在决策时被静默过滤，
			// 用户会以为配好了，实际永远轮不到它。
			if (id && !methodPickable(cfg, id)) {
				ctx.ui.notify(`方法 ${id} 未启用：先在方法库按 Space 启用后再选它`, 'warning');
				continue;
			}
			if (id && id !== row.use && !ids.includes(id)) ids.push(id);
		}
		// dialog-source: human 设置面板入口：仅人类主动打开（ADR-0161 B 类）
		if (!ids.length && !(await ctx.ui.confirm('清空替补？', '仅尝试主方法'))) return;
		row.alternatives = ids;
	} else if (action === '查看当前观测') {
		ctx.ui.notify(
			[
				`用量：${evidence.input?.usage.tokens ?? '未知'}；可压历史：${evidence.input?.compressibleTokens?.[row.use] ?? '未知'}；预计下一轮剩余：${evidence.input?.projectedRemaining ?? '未知'}`,
				`最近实际请求（字符，不参与预算加总）：项目上下文 ${evidence.composition?.contextChars ?? '未知'}，系统分段 ${evidence.composition?.sectionChars ?? '未知'}，工具声明 ${evidence.composition?.toolDeclarationChars ?? '未知'}`,
				`保留内容观测：工具结果 ${evidence.composition?.toolResults ?? '未知'} 条，代码块约 ${evidence.composition?.codeChars ?? '未知'} 字符，显式推理块 ${evidence.composition?.thinkingChars ?? '未知'} 字符`,
			].join('\n'),
			'info',
		);
		return;
	} else if (action === '删除规则') {
		// dialog-source: human 设置面板入口：仅人类主动打开（ADR-0161 B 类）
		if (!(await ctx.ui.confirm('删除规则？', describeRow(row)))) return;
		if (liveGroup.rows.length === 1 && liveGroup.model) {
			// 没有任意模型组时，「改用任意模型」是空话：说清删除后的真实后果。
			const hasCommonGroup = (cfg.policy.modelGroups ?? []).some((g) => !g.model);
			const mode = await selectPanel(ctx, '最后一条专用规则', [
				'保留空专用组',
				hasCommonGroup
					? '删除组，改用任意模型'
					: '删除组（此后该模型无规则，本轮不主动压缩）',
			]);
			if (!mode) return;
			if (mode.startsWith('删除组')) {
				cfg.policy.modelGroups = (cfg.policy.modelGroups ?? []).filter(
					(g) => g !== liveGroup,
				);
			}
		}
		liveGroup.rows.splice(index, 1);
	} else {
		const to = index + (action === '上移' ? -1 : 1);
		if (!liveGroup.rows[to]) return;
		[liveGroup.rows[index], liveGroup.rows[to]] = [liveGroup.rows[to], liveGroup.rows[index]];
	}
	write(ctx, cfg);
}

async function manage(ctx: ExtensionCommandContext, group: ModelRuleGroup | undefined) {
	const action = await selectPanel(ctx, '管理模型组与规则顺序', [
		'新增模型专用组',
		'添加规则到当前组',
		'删除当前专用组',
		'方法库 / 设置 / 历史',
	]);
	if (action === '方法库 / 设置 / 历史') return 'other';
	const loaded = editablePolicy(ctx);
	if (!loaded) return;
	const cfg = loaded.config;
	const groups = cfg.policy.modelGroups;
	// 展示的组来自**生效层**，编辑落在**编辑目标层**。目标层还没有 modelGroups 时，
	// `?? []` 只会得到一份游离数组：push 进去的组/规则不在 `cfg` 里，随后
	// `write()` 保存的是未改动的配置——「保存成功、其实一个字节都没改」。
	if (!groups) {
		ctx.ui.notify(
			`当前编辑目标层（${loaded.file}）还没有模型规则组，展示的规则来自生效层，未做任何修改。\n请先用「策略层」切回生效层，或先完成迁移。`,
			'warning',
		);
		return;
	}
	if (action === '新增模型专用组') {
		// dialog-source: human 设置面板入口：仅人类主动打开（ADR-0161 B 类）
		const model = (await ctx.ui.input('精确模型 ID：provider/id'))?.trim();
		if (!model) return;
		if (!/^[^/\s*?]+\/[^\s*?]+$/.test(model) || groups.some((g) => g.model === model)) {
			ctx.ui.notify('模型 ID 不合法或已存在', 'warning');
			return;
		}
		groups.push({ model, rows: [] });
		write(ctx, cfg);
		return;
	}
	const liveGroup = groups.find((g) => (g.model ?? undefined) === (group?.model ?? undefined));
	// 目标层没有这个组时，「往当前组加规则 / 删当前组」都写不到它——
	// 两者都会落到别的组（新建任意模型组 / 静默 no-op）。说清楚，别静默改到别的组。
	if (!liveGroup) {
		ctx.ui.notify(
			`规则组 ${group?.model ?? '任意模型'} 不在当前编辑目标层（${loaded.file}），未做任何修改。\n请先用「策略层」切回生效层。`,
			'warning',
		);
		return;
	}
	if (action === '添加规则到当前组') {
		const use = await chooseMethod(ctx, cfg, '选择压缩动作');
		if (!use) return;
		// dialog-source: human 设置面板入口：仅人类主动打开（ADR-0161 B 类）
		const value = await ctx.ui.input('已用比例下限 (0–100%)', '60');
		if (value === undefined || !value.trim()) return;
		const minPercent = Number(value);
		if (!Number.isFinite(minPercent) || minPercent < 0 || minPercent > 100) return;
		const row: ConditionRow = { use, when: { minPercent } };
		liveGroup.rows.push(row);
	} else if (action === '删除当前专用组') {
		// 「任意模型」组是兜底，删掉等于让没有专用组的模型无规则可走：只允许删专用组。
		if (!liveGroup.model) {
			ctx.ui.notify('「任意模型」组不能删除：它是没有专用组时的兜底', 'warning');
			return;
		}
		const hasCommonGroup = groups.some((g) => !g.model);
		if (
			// dialog-source: human 设置面板入口：仅人类主动打开（ADR-0161 B 类）
			!(await ctx.ui.confirm(
				'删除专用组？',
				hasCommonGroup
					? '该模型将使用任意模型组'
					: '当前没有任意模型组：该模型此后无规则，本轮不主动压缩',
			))
		)
			return;
		cfg.policy.modelGroups = groups.filter((g) => g !== liveGroup);
	} else return;
	write(ctx, cfg);
}

/** 跳过原因 → 首页短标记（原因字符串是稳定标识，不按文案判断） */
const SKIP_MARK: Record<string, string> = {
	'method-unavailable': ' [方法不可用]',
	'method-not-enabled': ' [方法库未启用]',
	'method-missing': ' [方法不存在]',
	'condition-unmet': ' [条件未满足]',
	'condition-unknown': ' [证据未知]',
	'legacy-condition': ' [旧条件不适用]',
};

function rowMark(
	preview: ReturnType<typeof previewModelPolicy> | undefined,
	index: number,
): string {
	if (preview?.decision.rowIndex === index) return ' [预览命中]';
	// 遮蔽是静态事实（前面那条无条件的行吞掉本节）：不能只写进日志，首页要看得到。
	if (preview?.decision.maskedRows.includes(index)) return ' [被遮蔽]';
	const skip = preview?.decision.skipped?.find(({ index: i }) => i === index)?.reason;
	if (!skip) return '';
	return SKIP_MARK[skip] ?? ' [跳过]';
}

/** 首页一行：规则行带命中/跳过标记，末尾两档是固定收尾 */
export function buildGroupedLines(view: {
	cfg: PolicyConfig;
	group?: ModelRuleGroup;
	preview?: ReturnType<typeof previewModelPolicy>;
	alternateGroup?: string;
	hasCommonGroup: boolean;
	hostLine: string;
	promotionCount?: number;
}): string[] {
	const { cfg, group, preview, alternateGroup, hasCommonGroup } = view;
	const rows = group?.rows ?? [];
	const labels = rows.map((row, i) => {
		const condition = describeRow(row).split(' → ')[0];
		const action =
			row.use === 'wait' ? '本轮不主动压缩' : (cfg.methods[row.use]?.label ?? row.use);
		return `${i + 1}. ${condition} │ ${action}${rowMark(preview, i)}`;
	});
	return [
		...labels,
		view.hostLine,
		'以上均不适用 │ 本轮不主动压缩',
		...(alternateGroup
			? [`返回 ${alternateGroup} 专用组`]
			: group?.model && hasCommonGroup
				? ['查看任意模型（当前不参与匹配）']
				: []),
		'管理模型组与规则顺序',
		...(view.promotionCount !== undefined
			? [`规则反馈与提升 · 待看 ${view.promotionCount} 条`]
			: []),
	];
}

/** Pi 保底档：关闭 / 未知 / 未到线 / 已到线 必须区分（ADR-0133 D6） */
export function hostLine(hostEnabled: boolean, atLine: boolean | undefined): string {
	if (!hostEnabled) return 'Pi 阈值保底已关闭 │ 仅溢出恢复由 Pi 处理';
	// `atLine === undefined` = 没有本轮用量（查看其它模型 / 用量未知）：
	// 这是「无法判断」，不能写成「达到条件」——ADR-0133 D6 要求三态可区分且不预告未发生的事。
	if (atLine === undefined) return 'Pi 保底条件未知 │ 无本轮用量，到了由 Pi 发起';
	return atLine ? '已到 Pi 保底线 │ 等待 Pi 发起原生摘要' : '未到 Pi 保底线 │ 到了由 Pi 发起';
}

/** 首页渲染（纯函数：headless 测试直接调用） */
export function renderGroupedPanel(
	state: {
		model?: string;
		common: boolean;
		simulated: boolean;
		percent?: number | null;
		groupLabel: string;
		gate?: string;
		lines: string[];
		selected: number;
	},
	width: number,
): string[] {
	const { lines, selected } = state;
	const start = Math.max(
		0,
		Math.min(selected - (GROUPED_VIEWPORT - 1), lines.length - GROUPED_VIEWPORT),
	);
	const output = [
		topBorder('── 自定义压缩 ', width),
		'  [规则]  方法库  设置  历史',
		`  会话模型：${state.common ? '任意模型' : (state.model ?? '未知')}${state.simulated ? ' · 模拟' : ''} │ ${state.percent ?? '?'}%`,
		`  ${state.groupLabel} │ 环境条件 │ 压缩动作${state.gate ? ` · ${state.gate}` : ''}`,
		...Array.from({ length: GROUPED_VIEWPORT }, (_, offset) =>
			lines[start + offset]
				? `${selected === start + offset ? ' > ' : '   '}${lines[start + offset]}`
				: '',
		),
		'  ↑↓ 选择  Enter 详情  m 方法  Tab 查看模型  ←→ 其它页  Esc 关闭',
		bottomBorder(width),
	];
	return output.map((line) => truncateToWidth(line, width));
}

export type GroupedKeyAction =
	| { type: 'close' }
	| { type: 'model' }
	| { type: 'methods' }
	| { type: 'history' }
	| { type: 'select' }
	| { type: 'move'; delta: -1 | 1 };

/** 按键归一（面板三铁律：一律走 matchesKey，禁止字面量比较） */
export function groupedKeyAction(key: string): GroupedKeyAction | undefined {
	if (matchesKey(key, Key.escape)) return { type: 'close' };
	if (matchesKey(key, Key.tab)) return { type: 'model' };
	if (matchesKey(key, Key.right)) return { type: 'methods' };
	if (matchesKey(key, Key.left)) return { type: 'history' };
	if (matchesKey(key, Key.enter)) return { type: 'select' };
	if (matchesKey(key, Key.up)) return { type: 'move', delta: -1 };
	if (matchesKey(key, Key.down)) return { type: 'move', delta: 1 };
	return undefined;
}

export function moveSelection(selected: number, total: number, delta: -1 | 1): number {
	return Math.max(0, Math.min(total - 1, selected + delta));
}

export async function openGroupedPanel(ctx: ExtensionCommandContext, sources: Sources) {
	let model = toModelSpec(ctx.model);
	let common = false;
	let cursor: number | undefined;
	if (ctx.mode !== 'tui') {
		ctx.ui.notify('模型规则组策略已启用；用 TUI 查看和编辑规则', 'info');
		return;
	}
	while (true) {
		// 方法库 `u` 交回的焦点：进入本轮时一次性消费（ADR-0134 D2 的 m/u 双向定位）。
		const focus = takeGroupedFocus(ctx);
		if (focus) {
			model = focus.model;
			common = focus.model === undefined;
			cursor = focus.rowIndex;
		}
		const cfg = structuredClone(loadPolicy(loadConfig));
		const groups = cfg.policy.modelGroups;
		if (!groups) return;
		const current = toModelSpec(ctx.model);
		const group = selectModelGroup(groups, common ? undefined : model);
		const alternateGroup = common ? selectModelGroup(groups, model)?.model : undefined;
		const simulated = common || model !== current;
		const usage = ctx.getContextUsage();
		const input =
			usage?.tokens != null && !simulated
				? sources.input(loadPolicy(loadConfig), {
						tokens: usage.tokens,
						percent: usage.percent,
						window: ctx.model?.contextWindow,
					})
				: undefined;
		const preview = input ? previewModelPolicy(cfg, input, sources.getSettings) : undefined;
		const hostEnabled = sources.getSettings()?.compaction?.enabled ?? true;
		const atLine = hostEnabled && input ? hostThreshold(input, sources.getSettings) : undefined;
		const gate = simulated ? undefined : sources.gate();
		const rows = group?.rows ?? [];
		const promotionCount = listRuleCandidates(ctx.cwd, cfg).length;
		const lines = buildGroupedLines({
			cfg,
			group,
			preview,
			alternateGroup,
			hasCommonGroup: groups.some((g) => !g.model),
			hostLine: hostLine(hostEnabled, atLine),
			promotionCount,
		});
		let selected = Math.min(
			cursor ??
				preview?.decision.rowIndex ??
				(preview?.waitingForPi ? rows.length : rows.length + 1),
			lines.length - 1,
		);
		const state = {
			model,
			common,
			simulated,
			percent: input?.usage.percent,
			groupLabel: group?.model ?? '任意模型',
			gate,
			lines,
			selected,
		};
		const picked = await ctx.ui.custom<
			number | 'model' | 'methods' | 'history' | { method: string } | undefined
		>((tui, _theme, _kb, done) => ({
			render(width) {
				state.selected = selected;
				return renderGroupedPanel(state, width);
			},
			invalidate() {},
			handleInput(key) {
				// `m`：本行引用的方法 → 方法库定位（ADR-0112 D4 保留）
				const row = rows[selected];
				if (key === 'm' && row) return done({ method: row.use });
				const action = groupedKeyAction(key);
				if (!action) return;
				if (action.type === 'close') return done(undefined);
				if (action.type === 'model') return done('model');
				if (action.type === 'methods') return done('methods');
				if (action.type === 'history') return done('history');
				if (action.type === 'select') return done(selected);
				selected = moveSelection(selected, lines.length, action.delta);
				tui.requestRender();
			},
		}));
		if (picked === undefined) return;
		if (picked === 'methods') {
			await openPolicyPanel(ctx, sources.skillNames, 'methods');
			continue;
		}
		if (picked === 'history') {
			await openPolicyPanel(ctx, sources.skillNames, 'history');
			continue;
		}
		if (picked === 'model') {
			const models = [
				...new Set(
					[
						current,
						...groups.map((g) => g.model),
						...ctx.modelRegistry.getAvailable().map(toModelSpec),
					].filter((m): m is string => Boolean(m)),
				),
			];
			const chosen = await selectPanel(ctx, '查看模型（不切换会话）', models);
			if (chosen) {
				model = chosen;
				common = false;
				cursor = undefined;
			}
			continue;
		}
		if (typeof picked === 'object') {
			await openPolicyPanel(ctx, sources.skillNames, 'methods', picked.method);
			continue;
		}
		cursor = picked;
		if (picked < rows.length && group) {
			await editRule(ctx, group, picked, {
				input,
				simulated,
				gate,
				composition: simulated ? undefined : sources.composition(),
			});
		} else if (picked === lines.length - 1) {
			await openRulePromotion(ctx);
		} else if (picked === lines.length - 2) {
			if ((await manage(ctx, group)) === 'other')
				await openPolicyPanel(ctx, sources.skillNames, 'methods');
		} else if (picked > rows.length + 1) {
			common = !common;
			cursor = undefined;
		}
	}
}
