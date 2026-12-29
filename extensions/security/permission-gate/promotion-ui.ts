/**
 * permission-gate — 提升建议的非阻塞提示与采纳入口
 *
 * - **Ticket 06（非阻塞提示）**：候选产生时用状态栏 + 一条通知告知，不抢焦点、不阻塞 agent。
 *   文本以 `|` 开头（AGENTS.md 状态栏约定）。
 * - **Ticket 07（确认卡片）**：见 `promotion-card.ts`——范围选择 + 出处条件勾选 + 证据 + 预览确认。
 * - 列表、提升卡片与撤销确认都走底部主视图 `ctx.ui.custom`（不传 overlay）；
 *   本文件负责把它们接到面板「设置 → 提升建议」的端到端入口及状态栏/通知提示。
 *
 * 不使用定时器（AGENTS.md 坑 #13）：提示只在事件到达时刷新。
 */

import { createLogger } from '@zenone/pi-logger';
import type { ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { makeThemeColors } from '@zenone/pi-tui-helpers';
import { getPromotionTracker, type PromotionCandidate } from './promotion.js';
import {
	adoptPromotion,
	buildPromotionPlan,
	buildRevokePreview,
	listPromoted,
	promotionLevels,
	revokePromotion,
} from './promotion-adopt.js';
import { PromotionCard, type PromotionCardResult } from './promotion-card.js';
import {
	PromotionConfirmPanel,
	PromotionListPanel,
	type PromotionListItem,
	type PromotionListResult,
	type PromotionView,
} from './promotion-panel.js';

const log = createLogger('permission-gate:promotion-ui');

const STATUS_KEY = 'permission-gate:promotion';

/** 刷新状态栏（无待处理项时清空） */
export function refreshPromotionStatus(ctx: ExtensionContext): void {
	const n = getPromotionTracker().peekPending().length;
	ctx.ui.setStatus(STATUS_KEY, n > 0 ? `| 提升建议 ${n} 条 · 面板设置（p）` : undefined);
}

/** 候选产生时的非阻塞提示：状态栏 + 一条通知，不抢焦点、不阻塞 agent */
export function notifyCandidate(ctx: ExtensionContext, candidate: PromotionCandidate): void {
	refreshPromotionStatus(ctx);
	const e = candidate.evidence;
	ctx.ui.notify(
		`提升建议：${candidate.tool} 已被人工放行 ${e.sessionManual} 次却从未自动放行（自动 ${e.sessionAuto} 次）——打开 /permission-gate 面板的「设置」（快捷键 p）`,
		'info',
	);
}

/**
 * 面板「设置」里「提升建议」行的摘要：待看候选数 / 已提升条目数。
 */
export function promotionSummary(cwd: string): { pending: number; promoted: number } {
	return {
		pending: getPromotionTracker().peekPending().length,
		promoted: listPromoted(cwd).length,
	};
}

function pendingItems(pending: PromotionCandidate[]): PromotionListItem[] {
	return pending.map((c) => ({
		id: `adopt:${c.key}`,
		label: `${c.tool} · ${c.dir}`,
		detail: [
			`本会话人工 ${c.evidence.sessionManual} / 自动 ${c.evidence.sessionAuto}`,
			`历史 ${c.evidence.historyDirectories} 目录 / ${c.evidence.historySessions} 会话 / ${c.evidence.userDenials} 次用户拒绝`,
		],
		hint: 'Enter 查看证据、范围与预览后确认；只在明确确认后写入',
	}));
}

function promotedItems(cwd: string): PromotionListItem[] {
	return listPromoted(cwd)
		.filter((p) => !p.synthetic)
		.map((p) => ({
			id: `revoke:${p.key}`,
			label: `${p.key}${p.root ? ` → ${p.root}` : ''}`,
			detail: [
				p.evidence,
				...(p.createdAt ? [`采纳时间：${p.createdAt.slice(0, 16).replace('T', ' ')}`] : []),
			],
			hint: 'Enter 查看撤销预览并确认；保留后续无关编辑',
		}));
}

/** 面板「设置 → 提升建议」：横排「待看 / 已采纳」页签，逐条采纳 / 撤销。 */
export async function handlePromotionCommand(
	ctx: ExtensionCommandContext,
	cwd: string,
): Promise<void> {
	if (!ctx.hasUI) {
		const tracker = getPromotionTracker();
		log.info(
			'提升建议：待看 %d 条，已采纳 %d 条（无界面，仅日志）',
			tracker.peekPending().length,
			listPromoted(cwd).filter((p) => !p.synthetic).length,
		);
		return;
	}

	let initialView: Partial<PromotionView> | undefined;
	for (;;) {
		const tracker = getPromotionTracker();
		const pending = [...tracker.peekPending()];
		const data = {
			pending: pendingItems(pending),
			promoted: promotedItems(cwd),
		};

		// dialog-source: human 命令/面板入口：提升建议主视图，仅人类主动打开（ADR-0161 B 类）
		const picked = await ctx.ui.custom<PromotionListResult>(
			(tui, theme, _kb, done) =>
				new PromotionListPanel(
					data,
					makeThemeColors(theme),
					done,
					() => tui.terminal.rows,
					initialView,
				),
		);
		if (!picked || picked.action === 'close') return;
		initialView = picked.view;

		const [action, ...rest] = picked.id.split(':');
		const key = rest.join(':');

		if (action === 'revoke') {
			const preview = buildRevokePreview(cwd, key);
			if (!preview.canApply) {
				ctx.ui.notify(`无法撤销：${preview.reason ?? '未知原因'}`, 'error');
				continue;
			}
			// dialog-source: human 命令/面板入口：撤销提升确认，仅人类主动打开（ADR-0161 B 类）
			const confirmed = await ctx.ui.custom<boolean>(
				(tui, theme, _kb, done) =>
					new PromotionConfirmPanel(
						{
							title: `确认撤销提升：${key}`,
							details: preview.details,
							hint: '确认后只回滚本次迁层与新增范围根，保留后续无关编辑',
							context: `确认对象：${key}（目标 ${preview.targetPath}）`,
							confirmLabel: '确认撤销',
						},
						makeThemeColors(theme),
						done,
						() => tui.terminal.rows,
					),
			);
			if (!confirmed) {
				// D8 留痕：确认/取消都必须可追溯（否则无从区分「用户取消」与「弹框没出现」）
				log.info('撤销提升已取消：%s（目标 %s）', key, preview.targetPath);
				continue;
			}
			const r = revokePromotion(cwd, key, undefined, preview);
			if (r.ok) tracker.markIgnored(key);
			ctx.ui.notify(
				r.ok
					? `已撤销 ${key}${r.removedRoot ? `（并移除范围根 ${r.removedRoot}）` : ''}`
					: `撤销失败：${r.error ?? '未知原因'}`,
				r.ok ? 'info' : 'error',
			);
			refreshPromotionStatus(ctx);
			return;
		}

		const candidate = pending.find((c) => c.key === key);
		if (!candidate) {
			ctx.ui.notify('该建议已过期，请重新打开', 'warning');
			refreshPromotionStatus(ctx);
			continue;
		}

		// Ticket 07：范围选择 + 出处条件勾选 + 证据，之后进入预览确认页（默认焦点返回修改）
		const levels = promotionLevels(candidate.dir, cwd);
		// dialog-source: human 命令/面板入口：提升建议卡片，仅人类主动打开（ADR-0161 B 类）
		const cardResult = await ctx.ui.custom<PromotionCardResult>(
			(_tui, theme, _kb, done) =>
				new PromotionCard(
					candidate,
					levels,
					makeThemeColors(theme),
					done,
					(level, requireProvenance) =>
						buildPromotionPlan({ cwd, candidate, level, requireProvenance }),
				),
		);

		// ADR-0161 D3 约束 2：生效期收口让 `custom` 立即返回 undefined（卡片没渲染），
		// 与「卡片里选了取消」是两件事，必须先挡住 undefined 再解引用。
		if (cardResult === undefined) {
			ctx.ui.notify('面板已被免确认模式取消（/no-agent off 可恢复）', 'warning');
			refreshPromotionStatus(ctx);
			return;
		}

		if (cardResult.action === 'cancel') {
			log.info('采纳提升已取消：%s（卡片内选择取消）', key);
			continue;
		}
		if (cardResult.action === 'ignore') {
			tracker.markIgnored(key);
			tracker.resolvePending(key);
			refreshPromotionStatus(ctx);
			ctx.ui.notify(`已忽略本次建议：${key}（本会话不再提示）`, 'info');
			continue;
		}

		const preview =
			cardResult.plan ??
			buildPromotionPlan({
				cwd,
				candidate,
				level: cardResult.level,
				requireProvenance: cardResult.requireProvenance,
			});
		const r = adoptPromotion({
			cwd,
			candidate,
			level: cardResult.level,
			requireProvenance: cardResult.requireProvenance,
			preview,
		});
		if (!r.ok) {
			ctx.ui.notify(`采纳失败：${r.error ?? '未知原因'}`, 'error');
			continue;
		}
		tracker.resolvePending(key);
		refreshPromotionStatus(ctx);
		ctx.ui.notify(
			[
				`已采纳：${key}`,
				r.moved.length > 0 ? '计数已迁到用户层（跨目录生效）' : '',
				r.scopeRoot
					? `范围 += ${r.scopeRoot}${cardResult.requireProvenance ? '（仅限本会话创建的路径）' : '（未挂条件）'}`
					: '',
				r.shadowedByProject ? '注意：该范围被项目级收紧遮蔽，可能不生效' : '',
			]
				.filter(Boolean)
				.join('；'),
			r.shadowedByProject ? 'warning' : 'info',
		);
		return;
	}
}
