/**
 * permission-gate — 审计分析聚合（T10，ADR-0027）
 *
 * 从全量审计日志聚合分级指标，供面板「分析（Analytics）」Tab 展示。
 * 纯函数：接收 AuditEntry[]，输出确定性指标（可单测）。
 *
 * 指标：
 *   - 按级别分组：confirmed（ask）/ auto / blocked（deny）计数
 *   - criticalGraduated：critical 被 graduated 自动放行的命令清单（异常：本该最严格）
 *   - topConfirmed：高频被确认命令 Top N
 *   - falseBlockRate：误拦（**用户拒绝**）比例 = 用户拒绝 / (confirmed + auto + 全部拦截)
 *     注：无界面自动拦截与历史迁移条目不计入分子（不是用户意图）
 */

import { classifyDeny, denyReasonOf, isDenyDecision, type AuditEntry } from './audit-log.js';
import type { DangerTier } from './config.js';

export interface TierCounts {
	confirmed: number;
	auto: number;
	blocked: number;
}

/** 模型背书指标（ADR-0097）：回答「有没有用」与「有没有把危险的放过去」 */
export interface ModelMetrics {
	/** 参与过判定的询问数（含未达阈值、调用失败、豁免类、不可用；不含模式关闭的旧行） */
	consulted: number;
	/** 模型判定通过（`model.passed`）的次数：auto 模式立即放行，countdown 模式进入倒计时（含到期放行） */
	endorsed: number;
	/** 模型未背书、退回人类确认的次数 */
	fallbacks: number;
	/** 调用失败/超时次数（stopReason 非 stop 或 error 有值） */
	failures: number;
	/**
	 * 与人工不一致率 0..1 = 「模型未背书但用户最终放行」/ consulted。
	 * 这是模型**是否过严**的信号（太高 = 模型在拦不该拦的，白加延迟）。
	 */
	disagreementRate: number;
	/** 平均判定耗时（ms；只统计真的调用了模型的次数） */
	avgLatencyMs: number;
	/** 是否有任何模型记录（false → 面板区分「没有记录」与「有记录但一次都没问过模型」） */
	hasData: boolean;
	/** 有 model 块但模型未被调用的记录数（豁免类 / 未配置 / 无人值守） */
	skipped: number;
	/** 倒计时到期替人放行的次数（decision=auto/ask 且 reasons 含 countdown，ADR-0098） */
	countdown: number;
}

const emptyModelMetrics = (): ModelMetrics => ({
	consulted: 0,
	endorsed: 0,
	fallbacks: 0,
	failures: 0,
	disagreementRate: 0,
	avgLatencyMs: 0,
	hasData: false,
	skipped: 0,
	countdown: 0,
});

export interface AnalyticsMetrics {
	byTier: Record<DangerTier, TierCounts>;
	/** critical 被 graduated 自动放行的命令摘要（去重） */
	criticalGraduated: string[];
	/** 高频被确认命令 Top N（按 command 分组计数，降序） */
	topConfirmed: Array<{ command: string; count: number }>;
	/** 误拦比例 0..1（blocked / (confirmed + auto + blocked)），无拦截时 0 */
	falseBlockRate: number;
	/** 参与统计的拦截条目总数 */
	totalIntercepted: number;
	/** 模型背书（ADR-0097）：没有 model 块时 hasData=false */
	model: ModelMetrics;
	/**
	 * 人拒绝的原因分布（ticket 04 / ADR-0117 D5）。
	 * `danger` 才是危险标签来源；`other` = 不想跑 / 跑错了；`unknown` = 该字段引入前的历史行。
	 */
	denyReasons: { danger: number; other: number; unknown: number };
}

const emptyCounts = (): TierCounts => ({ confirmed: 0, auto: 0, blocked: 0 });

/**
 * 聚合审计指标。
 * @param entries 审计条目（任意顺序）
 * @param days 时间窗口（天），省略则不限制
 * @param topN 高频被确认命令 Top N 数量
 */
export function computeAnalytics(entries: AuditEntry[], days?: number, topN = 5): AnalyticsMetrics {
	const cutoff = days ? Date.now() - days * 86400000 : 0;
	const filtered = entries.filter((e) => new Date(e.ts).getTime() >= cutoff);

	const byTier: Record<DangerTier, TierCounts> = {
		critical: emptyCounts(),
		warning: emptyCounts(),
		info: emptyCounts(),
	};
	const criticalGraduated = new Set<string>();
	const confirmedCounts = new Map<string, number>();
	let totalIntercepted = 0;
	/** 真实用户拒绝数（不含无界面自动拦截与历史迁移条目） */
	let userBlocked = 0;
	// 模型背书聚合（只统计带 model 块的条目；旧行不参与，也不影响既有指标）
	let modelConsulted = 0;
	let modelEndorsed = 0;
	let modelFallbacks = 0;
	let modelFailures = 0;
	let modelSkipped = 0;
	let modelUserAllowedAfterFallback = 0;
	let modelLatencySum = 0;
	let modelLatencyCount = 0;
	let modelCountdown = 0;
	// 人拒绝的原因三档（只有 danger 进危险标签集）
	const denyReasons = { danger: 0, other: 0, unknown: 0 };

	for (const e of filtered) {
		if (e.decision === 'allow') continue; // 未命中规则，不参与分级指标
		totalIntercepted++;

		const tier: DangerTier = e.tier ?? 'info';
		const counts = byTier[tier];
		if (e.decision === 'ask') {
			counts.confirmed++;
			confirmedCounts.set(e.command, (confirmedCounts.get(e.command) ?? 0) + 1);
		} else if (e.decision === 'auto' || e.decision === 'allowed-unattended') {
			// 远端豁免自动放行计入 auto（否则「拦截总数」与三桶之和对不上）；
			// 但不进 criticalGraduated——那不是策略沉淀，是本次会话的显式许可
			counts.auto++;
			// 模型背书放行同理：ADR-0097 D5「不入沉淀」，它不是 graduated 策略自动生效，
			// 归进这一桶会把两种成因混在一个指标里（面板标题也写着 graduated 的异常）。
			const isModelEndorsed = (e.reasons ?? []).includes('model');
			if (e.decision === 'auto' && tier === 'critical' && !isModelEndorsed) {
				criticalGraduated.add(e.command);
			}
		} else if (isDenyDecision(e.decision)) {
			counts.blocked++;
			if (classifyDeny(e) === 'user') {
				userBlocked++;
				const reason = denyReasonOf(e);
				if (reason === 'danger') denyReasons.danger++;
				else if (reason === 'unknown') denyReasons.unknown++;
				else denyReasons.other++;
			}
		}

		// 倒计时放行：人没按，倒计时替人按的（与「人按的放行」分开统计）
		if (
			(e.decision === 'auto' || e.decision === 'ask') &&
			(e.reasons ?? []).includes('countdown')
		) {
			modelCountdown++;
		}

		// 模型背书。**分母是「模型真的被问过」的次数**（ADR-0097 后果：审计行的 model 块无论过不过都留痕 / 票据 05）：
		// 豁免类（credential / permission-related）、无可用模型、无人值守这些行记成
		// stopReason='skipped'——模型根本没被调用，既不算参与，更不能算调用失败，
		// 否则最该看清的凭证类流量会把「失败数」和「不一致率」一起污染。
		const m = e.model;
		if (m && m.stopReason === 'skipped') modelSkipped++;
		if (m && m.stopReason !== 'skipped') {
			modelConsulted++;
			if (m.probability !== null) {
				modelLatencySum += m.latencyMs;
				modelLatencyCount++;
			}
			if (m.stopReason !== 'stop' || m.error) modelFailures++;
			// 背书放行 = 模型判定通过（`m.passed`），不按 decision 判：countdown 模式到期放行
			// 写的是 decision='ask'，按 decision 筛会让「参与判定 = 背书放行 + 退回确认」不可加和。
			if (m.passed) modelEndorsed++;
			if (!m.passed) {
				modelFallbacks++;
				// 模型未背书但用户最终放行 = 模型过严（同一行内可判）
				if (e.decision === 'ask') modelUserAllowedAfterFallback++;
			}
		}
	}

	const topConfirmed = [...confirmedCounts.entries()]
		.map(([command, count]) => ({ command, count }))
		.sort((a, b) => b.count - a.count)
		.slice(0, topN);

	const totalDecided =
		byTier.critical.blocked +
		byTier.critical.confirmed +
		byTier.critical.auto +
		byTier.warning.blocked +
		byTier.warning.confirmed +
		byTier.warning.auto +
		byTier.info.blocked +
		byTier.info.confirmed +
		byTier.info.auto;

	// 误拦率只用「用户拒绝」：无界面自动拦截与历史迁移条目不是用户意图
	const falseBlockRate = totalDecided > 0 ? userBlocked / totalDecided : 0;

	const model: ModelMetrics = emptyModelMetrics();
	model.countdown = modelCountdown;
	// 只要有倒计时放行记录，就算有数据（即使模型参与数为 0 也不该显示「无数据」）
	model.hasData = modelConsulted > 0 || modelCountdown > 0;
	model.skipped = modelSkipped;
	model.consulted = modelConsulted;
	model.endorsed = modelEndorsed;
	model.fallbacks = modelFallbacks;
	model.failures = modelFailures;
	model.avgLatencyMs =
		modelLatencyCount > 0 ? Math.round(modelLatencySum / modelLatencyCount) : 0;
	model.disagreementRate =
		modelConsulted > 0 ? modelUserAllowedAfterFallback / modelConsulted : 0;

	return {
		denyReasons,
		byTier,
		criticalGraduated: [...criticalGraduated],
		topConfirmed,
		falseBlockRate,
		totalIntercepted,
		model,
	};
}
