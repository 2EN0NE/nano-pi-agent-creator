import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { selectPanel } from '@zenone/pi-tui-helpers';
import {
	activePolicyScope,
	describeRow,
	policyPaths,
	savePolicy,
	type ConditionRow,
	type ModelRuleGroup,
	type PolicyConfig,
} from './policy.js';
import { toModelSpec } from './types.js';

/** No live write until every potentially non-equivalent behavior is resolved. */
export async function migrateToModelGroups(
	ctx: ExtensionCommandContext,
	old: PolicyConfig,
): Promise<boolean> {
	if (old.policy.modelGroups) return false;
	const next = structuredClone(old);
	const groups = new Map<string | undefined, ModelRuleGroup>();
	const models = [
		...new Set(
			ctx.modelRegistry
				.getAvailable()
				.map(toModelSpec)
				.filter((id): id is string => Boolean(id)),
		),
	];
	for (const [i, original] of next.policy.rows.entries()) {
		const row: ConditionRow = original;
		const pattern = row.when?.model;
		const event = row.when?.eventAccelerated;
		const title = `旧规则 ${i + 1}：${describeRow(row)}`;
		let model: string | undefined;
		// 旧语义下这条规则**可能被更早的通用行抢先命中**（或被无条件行永久遮蔽）；
		// 迁移后它只在所属组内参与。这不是等价重排，必须逐条说明并让用户确认（D7）。
		const preemptedBy = old.policy.rows
			.slice(0, i)
			.map((earlier, j) => ({ earlier, j }))
			.filter(({ earlier }) => earlier.when?.model === undefined)
			.map(({ earlier, j }) => ({ j, text: describeRow(earlier) }));
		// 只对**换组**的行问：通用行留在任意模型组里、组内相对顺序不变，语义没有漂移。
		if (pattern !== undefined && preemptedBy.length > 0) {
			const detail = [
				`旧表里第 ${preemptedBy.map(({ j }) => j + 1).join('、')} 条可能先命中：`,
				...preemptedBy.map(({ text }) => `  · ${text}`),
				'迁移后这条只在所属模型组内判断（不再与这些通用行竞争）。',
			].join('\n');
			const choice = await selectPanel(
				ctx,
				title,
				['确认：迁移后只在所属组内生效', '停用这条规则', '取消迁移'],
				{ description: detail },
			);
			if (choice !== '确认：迁移后只在所属组内生效') {
				if (choice === '停用这条规则') continue;
				return false;
			}
		}
		if (pattern !== undefined) {
			const choice = await selectPanel(ctx, title, [
				'停用这条规则',
				'输入精确 provider/id',
				...models,
			]);
			if (!choice) return false;
			if (choice === '停用这条规则') continue;
			model =
				choice === '输入精确 provider/id'
					? // dialog-source: human 设置面板入口：仅人类主动打开（ADR-0161 B 类）
						(await ctx.ui.input('精确会话模型（不再做前缀或子串匹配）'))?.trim()
					: choice;
			// 非法输入不能静默终止整轮迁移：此前逐条确认的选择会凭空丢失。
			if (!model || !/^[^/\s*?]+\/[^\s*?]+$/.test(model)) {
				ctx.ui.notify(
					`模型 ID "${model ?? ''}" 不合法：要写成 provider/model（不允许通配符或空格）。\n迁移未写入任何改动，可重新执行。`,
					'error',
				);
				return false;
			}
		}
		if (event !== undefined) {
			const action = await selectPanel(ctx, title, [
				'停用这条规则',
				'移除事件加速条件并保留其余条件',
			]);
			if (action === '停用这条规则') continue;
			if (!action) return false;
		}
		if (row.when) {
			delete row.when.model;
			delete row.when.eventAccelerated;
		}
		if (!groups.has(model)) groups.set(model, { model, rows: [] });
		groups.get(model)!.rows.push(row);
	}
	const changes = [
		['规则优先级', '有专用组就只检查该组，专用规则不再被全局通用行遮蔽，也不落回任意模型。'],
		['方法不可用', '已知不可用改为检查同组下一条，显式不压缩仍然终止。'],
		[
			'降级计划',
			'不再自动追加默认全序；仅使用该行显式配置且合格的替补。迁移后可在规则详情添加替补。',
		],
		[
			'Pi 宿主保底',
			'Pi 发起阈值或溢出压缩时将使用原生摘要，不再替换为插件方法或安排插件善后。',
		],
	];
	if (old.policy.fallback !== 'wait')
		changes.push([
			'无行命中的旧动作',
			`旧兜底 ${old.policy.fallback} 将停用；新策略若无命中只等待 Pi 或本轮不主动压缩。`,
		]);
	for (const [title, detail] of changes)
		// dialog-source: human 设置面板入口：仅人类主动打开（ADR-0161 B 类）
		if (!(await ctx.ui.confirm(`确认迁移：${title}`, detail))) return false;
	// dialog-source: human 设置面板入口：仅人类主动打开（ADR-0161 B 类）
	if (!(await ctx.ui.confirm('启用模型规则组？', '此前的选择尚未写入；确认后备份原文件并切换。')))
		return false;
	next.v = 2;
	next.policy.modelGroups = [...groups.values()];
	next.policy.rows = [];
	next.policy.fallback = 'wait';
	const scope = activePolicyScope();
	if (!savePolicy(next, scope, { backupBeforeWrite: true })) {
		ctx.ui.notify('迁移保存失败，继续使用旧策略', 'error');
		return false;
	}
	const paths = policyPaths();
	ctx.ui.notify(
		`已启用模型规则组：${scope === 'project' ? paths.projectFile : paths.userFile}`,
		'info',
	);
	return true;
}
