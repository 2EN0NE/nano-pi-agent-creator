/**
 * [pi-model-router patch-9] 决策记录（ADR-0171 D5 / SPEC-0006 C14）。
 *
 * 每次派发（以及后续的「因 preset 退避而未派发」）追加一行 JSONL，字段固定，供 bench 只读复算：
 * 触发比例、派发分布、分类器成本。**不放日志里**——日志文案会变，且历史上正是「读日志当结论」骗过人。
 *
 * 路径：`<agent>/extensions-data/pi-model-router/runtime/decisions/<YYYY-MM-DD>.jsonl`（用户级，与 cwd 无关）。
 * 记录失败只 warn：审计数据不该让路由本身失败。
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RouteDecisionSummary } from "./classification-pipeline.ts";
import type { WeightedSelectionRecord } from "./modules/strategies/weighted.ts";
import { logWarn } from "./logging.ts";
import { runtimeDir } from "./router-paths.ts";

export type RouteDecisionKind = "dispatch" | "paused-by-preset" | "not-opted-in" | "cooldown-reset" | "pool-judgment" | "tier-judgment";

export interface SkippedCandidateRecord {
	readonly model: string;
	readonly reason: string;
	readonly evidence: string;
}

export interface RouteDecisionRecord {
	readonly ts: string;
	readonly kind: RouteDecisionKind;
	readonly tier?: string;
	readonly tierSource?: string;
	readonly model?: string;
	readonly candidatePool: readonly string[];
	readonly skipped: readonly SkippedCandidateRecord[];
	readonly classifierCostUsd: number | null;
	readonly promptTokens: number | null;
	readonly judgmentId?: string;
	/** Weighted-strategy attribution (ADR-0168 D7); absent on old records. */
	readonly selection?: WeightedSelectionRecord;
	readonly tierJudgment?: { readonly source: string; readonly outcome: string; readonly durationMs: number; readonly confidence?: number };
	readonly poolJudgment?: {
		readonly version: "v1" | "v2" | "v3";
		readonly outcome: "not-called" | "rejected" | "accepted";
		readonly reason?: string;
		readonly model?: string;
		readonly confidence?: number;
		readonly durationMs: number;
	};
}

export function decisionsDir(cwd?: string): string {
	return join(runtimeDir(cwd), "decisions");
}

function evidenceLabel(evidence: readonly { readonly source: string }[] | undefined): string {
	if (!evidence || evidence.length === 0) return "unknown";
	return [...new Set(evidence.map((item) => item.source))].join(",");
}

/** 从上游的 route-decision 摘要投影出评测口径的固定记录。 */
export function projectDecision(summary: RouteDecisionSummary): RouteDecisionRecord {
	const pool = summary.requested;
	const candidates = pool?.candidates ?? [];
	const skipped = candidates
		.filter((candidate) => candidate.status === "excluded")
		.map((candidate) => ({
			model: candidate.model,
			reason: candidate.exclusion ?? "unknown",
			evidence: candidate.evidence ?? evidenceLabel(candidate.exclusionEvidence),
		}));

	return {
		ts: new Date().toISOString(),
		kind: "dispatch",
		tier: summary.selectedTier ?? summary.classification.tier,
		tierSource: summary.classification.source,
		model: summary.selected,
		candidatePool: candidates.filter((candidate) => candidate.status === "eligible").map((c) => c.model),
		skipped,
		classifierCostUsd: summary.classifierAttempt?.fallbackKind === "prompt" ? null : summary.classifierAttempt?.costUsd ?? null,
		promptTokens: null,
		...(summary.selection ? { selection: summary.selection } : {}),
	};
}

export function appendDecision(record: RouteDecisionRecord, cwd?: string): void {
	try {
		const dir = decisionsDir(cwd);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const day = record.ts.slice(0, 10);
		appendFileSync(join(dir, `${day}.jsonl`), `${JSON.stringify(record)}\n`, { mode: 0o600 });
	} catch (error) {
		logWarn(`[bifrost] decision record skipped: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export function recordRouteDecision(
	summary: RouteDecisionSummary, cwd?: string, judgmentId?: string, tierJudgment?: RouteDecisionRecord["tierJudgment"],
): void {
	appendDecision({ ...projectDecision(summary),
		...(judgmentId ? { judgmentId, classifierCostUsd: null } : tierJudgment ? { tierJudgment } : {}),
	}, cwd);
}

const SKIPPED_FIELDS = ["model", "reason", "evidence"] as const;

/**
 * 读侧形态校验：面板/bench 直接消费 `ts` 与 `skipped[]`（`ts.slice` / `skipped.map`），
 * 残缺记录（写入被截断、手改、旧版本字段）会在渲染/复算处抛 TypeError 且不指向坏行。
 * `kind` 不枚举：允许多出未来的新取值。
 */
function isDecisionRecordShape(value: unknown): value is RouteDecisionRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	if (typeof record.ts !== "string" || typeof record.kind !== "string") return false;
	if (!Array.isArray(record.candidatePool) || !record.candidatePool.every((item) => typeof item === "string")) return false;
	if (!Array.isArray(record.skipped)) return false;
	return record.skipped.every(
		(skip) =>
			!!skip &&
			typeof skip === "object" &&
			SKIPPED_FIELDS.every((field) => typeof (skip as Record<string, unknown>)[field] === "string"),
	);
}

/** 供面板/bench 只读复算：按时间倒序取最近 N 条（今日 + 昨日两个分片，够面板用）。 */
export function readRecentDecisions(cwd: string | undefined, limit: number, now = new Date()): RouteDecisionRecord[] {
	const dir = decisionsDir(cwd);
	const days = [now, new Date(now.getTime() - 24 * 60 * 60 * 1000)].map((d) => d.toISOString().slice(0, 10));
	const records: RouteDecisionRecord[] = [];
	for (const day of days) {
		let text: string;
		try {
			text = readFileSync(join(dir, `${day}.jsonl`), "utf8");
		} catch (error) {
			// 只有「分片不存在」等于该日无记录；其余 IO 错误（EACCES / EISDIR …）
			// 静默成空表会让面板与 bench 把「读不到数据」读成「没派发过」。
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			logWarn(
				`[bifrost] decision records for ${day} could not be read: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			continue;
		}
		for (const [index, line] of text.split("\n").entries()) {
			if (line.trim().length === 0) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				logWarn(`[bifrost] decision record skipped in ${day}.jsonl:${index + 1}: not valid JSON`);
				continue;
			}
			if (!isDecisionRecordShape(parsed)) {
				logWarn(`[bifrost] decision record skipped in ${day}.jsonl:${index + 1}: unexpected shape`);
				continue;
			}
			records.push(parsed);
		}
	}
	// 分片按 [今日, 昨日] 读入：直接 slice(-limit) 会在「今日条数 < limit」时把今日记录挤掉、
	// 返回顺序也变成昨日在前。先按 ts 升序（同 ts 保留读入顺序）再取尾部反转。
	records.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
	return records.slice(-limit).reverse();
}

/** 「因 preset 接管而未派发」也留一条，避免「为什么这轮没路由」只能靠猜（ADR-0171 D4）。 */
export function recordPausedByPreset(input: {
	readonly preset?: string;
	readonly tier?: string;
	readonly requestedModel?: string;
}, cwd?: string): void {
	appendDecision(
		{
			ts: new Date().toISOString(),
			kind: "paused-by-preset",
			tier: input.tier,
			tierSource: input.preset ? `preset:${input.preset}` : "preset",
			model: input.requestedModel,
			candidatePool: [],
			skipped: [],
			classifierCostUsd: null,
			promptTokens: null,
		},
		cwd,
	);
}

/**
 * 「首次运行未启用（没 opt-in）」也留一条。**不要**复用 `paused-by-preset`：
 * 「用户没开启」与「preset 接管模型」是两件事，混记会让 bench/面板把未启用读成被接管
 * （实测：bench 的 router 臂因缺 opt-in 标记全员落成 paused-by-preset，导致误判跑过 —— 见 bench/NOTES.md B-001b）。
 */
export function recordNotOptedIn(input: {
	readonly tier?: string;
	readonly requestedModel?: string;
}, cwd?: string): void {
	appendDecision(
		{
			ts: new Date().toISOString(),
			kind: "not-opted-in",
			tier: input.tier,
			tierSource: "opt-in:none",
			model: input.requestedModel,
			candidatePool: [],
			skipped: [],
			classifierCostUsd: null,
			promptTokens: null,
		},
		cwd,
	);
}
