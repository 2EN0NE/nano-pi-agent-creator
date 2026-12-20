/**
 * [pi-model-router patch-9] 决策审计汇总与导出（ADR-0177 D6）。
 *
 * 纯函数：只吃 `RouteDecisionRecord[]`，不碰文件系统与宿主 —— 命令层负责 IO，
 * bench / 测试可直接复算。口径见 ADR-0177：只记事实，不判「对/错」。
 */
import { decisionIdOf, type RouteDecisionRecord } from "./router-decisions.ts";

export interface DecisionAuditSummary {
	readonly window: { readonly days: number; readonly from: string; readonly to: string; readonly generatedAt: string };
	readonly counts: { readonly byKind: Record<string, number> };
	readonly dispatches: {
		readonly total: number;
		readonly byModel: Record<string, number>;
		readonly byTier: Record<string, number>;
	};
	readonly outcomes: {
		readonly total: number;
		readonly byStatus: Record<string, number>;
		readonly byModel: Record<string, Record<string, number>>;
		/** outcome 缺 usage 或缺 costUsd 的条数（provider 未上报，不当 0） */
		readonly usageUnknown: number;
		/** outcome 的 decisionId 找不到对应 dispatch 的条数 */
		readonly unmatched: number;
		/** dispatch 找不到对应 outcome 的条数（含旧记录无 decisionId） */
		readonly noOutcome: number;
		/** `attribution:"model-mismatch"` 的 outcome 条数（回应模型≠派发模型，不计入 byStatus/byModel） */
		readonly mismatched: number;
	};
	readonly skipped: { readonly top: Array<{ readonly reason: string; readonly count: number }> };
	readonly classifierCostUsd: { readonly known: number; readonly unknown: number };
}

const SKIPPED_TOP = 5;

/**
 * 分类器成本记账：只统计 dispatch / pool-judgment / tier-judgment 三类记录。
 * 池判定路径的 dispatch 刻意把 `classifierCostUsd` 置 null、成本写在同批 judgment 记录上
 * （router-decisions.ts recordRouteDecision）——那些 null 不是「没有成本数据」，不能计 unknown；
 * `not-called` 的池判定（authority-changed / model-unavailable 等）根本没调分类器，也不算「成本未知」。
 */
function classifierCostTally(records: readonly RouteDecisionRecord[]): { known: number; unknown: number } {
	// 同一个 `decisionId` 下可能同时有 tier-judgment 与 pool-judgment，两者都算「同一批」。
	const judgmentIds = new Set<string>();
	const notCalledJudgmentIds = new Set<string>();
	for (const record of records) {
		if (record.kind !== "pool-judgment" && record.kind !== "tier-judgment") continue;
		const id = decisionIdOf(record);
		if (!id) continue;
		judgmentIds.add(id);
		if (record.kind === "pool-judgment" && record.poolJudgment?.outcome === "not-called") {
			notCalledJudgmentIds.add(id);
		}
	}
	let known = 0;
	let unknown = 0;
	for (const record of records) {
		if (record.kind !== "dispatch" && record.kind !== "pool-judgment" && record.kind !== "tier-judgment") continue;
		if (typeof record.classifierCostUsd === "number") {
			known += record.classifierCostUsd;
			continue;
		}
		const id = decisionIdOf(record) ?? "";
		// `not-called` 的池判定与它的 dispatch 都没发生分类器调用：既不算 known 也不算 unknown。
		// 配对到 judgment 记录的 dispatch：成本记在 judgment 上，不算 unknown。
		const billedElsewhere = notCalledJudgmentIds.has(id) || (record.kind === "dispatch" && judgmentIds.has(id));
		if (billedElsewhere) continue;
		unknown += 1;
	}
	return { known, unknown };
}

export function summarizeDecisions(
	records: readonly RouteDecisionRecord[],
	options: { readonly days: number; readonly now?: Date },
): DecisionAuditSummary {
	const now = options.now ?? new Date();
	const byKind: Record<string, number> = {};
	const byModel: Record<string, number> = {};
	const byTier: Record<string, number> = {};
	const outcomeStatus: Record<string, number> = {};
	const outcomeByModel: Record<string, Record<string, number>> = {};
	const skippedReasons = new Map<string, number>();
	const dispatchIds = new Set<string>();
	const dispatchIdList: (string | undefined)[] = [];
	const outcomeIdList: (string | undefined)[] = [];
	let dispatchTotal = 0;
	let outcomeTotal = 0;
	let mismatched = 0;
	let usageUnknown = 0;
	const { known: costKnown, unknown: costUnknown } = classifierCostTally(records);

	// 先收齐 dispatch 的关联键：outcome 是否归入成功/失败分布取决于能否对上某条 dispatch，
	// 而读侧按 ts 倒序返回（outcome 排在它的 dispatch 之前），不能边扫边判。
	for (const record of records) {
		byKind[record.kind] = (byKind[record.kind] ?? 0) + 1;
		if (record.kind === "dispatch") {
			dispatchTotal += 1;
			const model = record.model ?? "unknown";
			const tier = record.tier ?? "unknown";
			byModel[model] = (byModel[model] ?? 0) + 1;
			byTier[tier] = (byTier[tier] ?? 0) + 1;
			const id = decisionIdOf(record);
			if (id) dispatchIds.add(id);
			dispatchIdList.push(id);
			for (const skip of record.skipped) {
				skippedReasons.set(skip.reason, (skippedReasons.get(skip.reason) ?? 0) + 1);
			}
		}
	}

	for (const record of records) {
		if (record.kind !== "outcome") continue;
		outcomeTotal += 1;
		const status = record.outcome ?? "unknown";
		const model = record.model ?? "unknown";
		const id = decisionIdOf(record);
		// 换模型未归因（ADR-0177 D3 修订）与找不到对应派发的 outcome 都只记事实，
		// 不计入成功/失败分布（unmatched / mismatched 各自单独计数）。
		if (record.attribution === "model-mismatch") {
			mismatched += 1;
		} else if (id && dispatchIds.has(id)) {
			outcomeStatus[status] = (outcomeStatus[status] ?? 0) + 1;
			const bucket = outcomeByModel[model] ?? (outcomeByModel[model] = {});
			bucket[status] = (bucket[status] ?? 0) + 1;
		}
		if (!record.usage || record.usage.costUsd === null) usageUnknown += 1;
		outcomeIdList.push(id);
	}

	// 关联统计在整批读完后算（dispatch 集合已齐）。
	const outcomeIds = new Set(outcomeIdList.filter((id): id is string => !!id));
	const unmatched = outcomeIdList.filter((id) => !id || !dispatchIds.has(id)).length;
	const noOutcome = dispatchIdList.filter((id) => !id || !outcomeIds.has(id)).length;

	const topSkipped = [...skippedReasons.entries()]
		.map(([reason, count]) => ({ reason, count }))
		.sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
		.slice(0, SKIPPED_TOP);

	return {
		window: {
			days: options.days,
			from: new Date(now.getTime() - options.days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
			to: now.toISOString().slice(0, 10),
			generatedAt: now.toISOString(),
		},
		counts: { byKind },
		dispatches: { total: dispatchTotal, byModel, byTier },
		outcomes: { total: outcomeTotal, byStatus: outcomeStatus, byModel: outcomeByModel, usageUnknown, unmatched, noOutcome, mismatched },
		skipped: { top: topSkipped },
		classifierCostUsd: { known: Number(costKnown.toFixed(6)), unknown: costUnknown },
	};
}

const CSV_HEADER = [
	"ts", "kind", "decisionId", "tier", "tierSource", "model", "outcome",
	"durationMs", "costUsd", "inputTokens", "outputTokens", "candidatePoolCount", "skippedCount",
] as const;

function csvField(value: string | number | null | undefined): string {
	if (value === null || value === undefined) return "";
	const text = String(value);
	return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** 扁平 CSV：每条记录一行（按 ts 升序），空值留空而不是 0。 */
export function decisionsCsv(records: readonly RouteDecisionRecord[]): string {
	const rows = [...records].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
	const lines = [CSV_HEADER.join(",")];
	for (const record of rows) {
		lines.push([
			record.ts,
			record.kind,
			decisionIdOf(record),
			record.tier,
			record.tierSource,
			record.model,
			record.outcome,
			record.durationMs,
			record.usage?.costUsd,
			record.usage?.input,
			record.usage?.output,
			record.candidatePool.length,
			record.skipped.length,
		].map(csvField).join(","));
	}
	return `${lines.join("\n")}\n`;
}

/** 文本汇总（命令默认输出）：一行一句，中文。 */
export function formatAuditText(summary: DecisionAuditSummary): string[] {
	const kinds = Object.entries(summary.counts.byKind)
		.sort((a, b) => b[1] - a[1])
		.map(([kind, count]) => `${kind} ${count}`)
		.join(" · ");
	const models = Object.entries(summary.dispatches.byModel)
		.sort((a, b) => b[1] - a[1])
		.map(([model, count]) => `${model} ${count}`)
		.join(" / ");
	const statuses = ["success", "failure", "cancelled"]
		.map((status) => `${status} ${summary.outcomes.byStatus[status] ?? 0}`)
		.join(" · ");
	const skipped = summary.skipped.top.map((item) => `${item.reason} ${item.count}`).join(" · ");
	return [
		`窗口 近 ${summary.window.days} 天（${summary.window.from} ~ ${summary.window.to}）`,
		`记录 ${Object.values(summary.counts.byKind).reduce((sum, count) => sum + count, 0)} 条：${kinds || "（无）"}`,
		`派发 ${summary.dispatches.total} 次：${models || "（无）"}`,
		`结果 ${summary.outcomes.total} 条：${statuses}（改模型未归因 ${summary.outcomes.mismatched} · usage unknown ${summary.outcomes.usageUnknown} · 未匹配派发 ${summary.outcomes.unmatched} · 无结果派发 ${summary.outcomes.noOutcome}）`,
		`剔除原因 top：${skipped || "（无）"}`,
		`分类器成本 $${summary.classifierCostUsd.known.toFixed(4)}（unknown ${summary.classifierCostUsd.unknown} 次）`,
	];
}
