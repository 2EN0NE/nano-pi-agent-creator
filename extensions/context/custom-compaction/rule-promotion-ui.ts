import { createLogger } from '@zenone/pi-logger';
import { makeThemeColors } from '@zenone/pi-tui-helpers';
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { loadConfig } from './config.js';
import { recentDecisionRecords } from './gates.js';
import { loadPolicy, type PolicyConfig } from './policy.js';
import { methodAvailability } from './model-policy-runtime.js';
import {
	RULE_FEEDBACK_THRESHOLD,
	applyRulePromotionUndo,
	commitRulePromotionPlan,
	ignoreRuleCandidate,
	latestAutoRuleHit,
	listRuleCandidates,
	listRulePromotionUndos,
	recordRuleFeedback,
	type AutoRuleHit,
} from './rule-promotion.js';
import { methodLabel } from './labels.js';
import {
	RulePromotionPanel,
	type RulePromotionFeedbackView,
	type RulePromotionPanelResult,
	type RulePromotionView,
} from './rule-promotion-panel.js';

const log = createLogger('custom-compaction:rule-promotion-ui');

function sessionIdOf(ctx: ExtensionCommandContext): string {
	try {
		const id = ctx.sessionManager?.getSessionId?.();
		if (id) return id;
		log.warn('session id unavailable: evidence will count as one constant session');
		return 'unknown-session';
	} catch (err) {
		log.warn('session id read failed: %s', err instanceof Error ? err.message : String(err));
		return 'unknown-session';
	}
}

function feedbackView(
	policy: PolicyConfig,
	ctx: ExtensionCommandContext,
	hit: AutoRuleHit | undefined,
): RulePromotionFeedbackView | undefined {
	if (!hit) return undefined;
	const methods = Object.keys(policy.methods)
		.filter((id) => id !== hit.use && methodAvailability(policy, id, ctx).available)
		.map((id) => ({ id, label: methodLabel(id), description: '可用' }));
	if (methods.length === 0) return undefined;
	return {
		ruleText: hit.ruleText,
		currentMethod: `${methodLabel(hit.use)}（${hit.use}）`,
		group: hit.group,
		methods,
	};
}

function noHitMessage(): string {
	return `当前没有可反馈的自动规则命中；先让一条自动规则实际命中并完成压缩，再运行此命令（需 ${RULE_FEEDBACK_THRESHOLD} 个独立会话确认后形成候选）`;
}

/** `/custom-compaction-rule`：反馈、建议与撤销在同一个主视图的横排页签内完成。 */
export async function openRulePromotion(ctx: ExtensionCommandContext): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify('/custom-compaction-rule 需要 TUI 模式', 'error');
		return;
	}
	const cwd = ctx.cwd;
	const sessionId = sessionIdOf(ctx);
	let initialView: Partial<RulePromotionView> | undefined;
	let notice: string | undefined;
	try {
		for (;;) {
			const policy = loadPolicy(loadConfig);
			const candidates = listRuleCandidates(cwd, policy);
			const undos = listRulePromotionUndos(cwd);
			const hit = latestAutoRuleHit(policy, recentDecisionRecords(100, {}, sessionId));
			const feedback = feedbackView(policy, ctx, hit);
			let panelRef: RulePromotionPanel | undefined;
			// dialog-source: human 规则反馈命令入口，仅人类主动打开（ADR-0161 B 类）
			const result = await ctx.ui.custom<RulePromotionPanelResult>(
				(tui, theme, _kb, done) => {
					panelRef = new RulePromotionPanel(
						{
							cwd,
							policy,
							candidates,
							undos,
							feedback,
							notice,
							initialView,
						},
						makeThemeColors(theme),
						done,
						() => tui.terminal.rows,
					);
					return panelRef;
				},
			);
			if (!result) {
				log.info('rule promotion panel unavailable or dismissed');
				return;
			}
			const view = panelRef?.getView() ?? initialView;
			if (result.action === 'cancel') {
				log.info('rule promotion command cancelled');
				return;
			}
			if (result.action === 'feedback-unavailable') {
				notice = hit ? '当前没有其它可用的压缩方法可替换' : noHitMessage();
				initialView = view?.tab ? { tab: 'feedback', cursors: view.cursors } : initialView;
				continue;
			}
			if (result.action === 'feedback') {
				if (!hit) {
					notice = noHitMessage();
					initialView = view?.tab
						? { tab: 'feedback', cursors: view.cursors }
						: initialView;
					continue;
				}
				const record = recordRuleFeedback(cwd, {
					row: hit.row,
					toMethod: result.methodId,
					sessionId,
					group: hit.group,
				});
				if (!record) {
					notice = '该选择不需要记录（方法相同或反馈无效）';
					initialView = view?.tab
						? { tab: 'feedback', cursors: view.cursors }
						: initialView;
					continue;
				}
				log.info('explicit rule feedback recorded: %s -> %s', hit.use, result.methodId);
				const formed = listRuleCandidates(cwd, policy).length > 0;
				notice = formed
					? `已记录规则反馈：${methodLabel(hit.use)} → ${methodLabel(result.methodId)}；已形成建议，Tab 查看`
					: `已记录规则反馈：${methodLabel(hit.use)} → ${methodLabel(result.methodId)}（${record.sessions.length}/${RULE_FEEDBACK_THRESHOLD} 个独立会话确认）`;
				initialView = view?.tab
					? { tab: 'feedback', cursors: view.cursors }
					: { tab: 'feedback' };
				continue;
			}
			if (result.action === 'ignore') {
				ignoreRuleCandidate(cwd, result.candidateKey);
				log.info('rule promotion candidate ignored: %s', result.candidateKey);
				ctx.ui.notify('已忽略这条规则提升候选（保留证据，不再提示）', 'info');
				initialView = view;
				notice = undefined;
				continue;
			}
			if (result.action === 'adopt') {
				const committed = commitRulePromotionPlan(cwd, result.plan);
				if (!committed.ok) {
					ctx.ui.notify(`采纳失败：${committed.reason ?? '未知原因'}`, 'error');
					return;
				}
				log.info(
					'rule promotion committed: %s -> %s',
					result.plan.fromMethod,
					result.plan.toMethod,
				);
				ctx.ui.notify(
					`已写入 ${result.plan.targetPath} 并重新加载策略；将在下一次策略评估生效`,
					'info',
				);
				return;
			}
			if (result.action === 'undo') {
				const undone = applyRulePromotionUndo(cwd, result.undoId);
				if (!undone.ok) {
					ctx.ui.notify(`撤销失败：${undone.reason ?? '未知原因'}`, 'error');
					return;
				}
				ctx.ui.notify('已撤销规则方法替换并重新加载策略', 'info');
				return;
			}
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		log.error('rule promotion command failed: %s', message);
		ctx.ui.notify(`规则提升读取/执行失败：${message}`, 'error');
	}
}
