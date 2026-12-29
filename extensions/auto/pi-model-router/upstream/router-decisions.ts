/**
 * [pi-model-router patch-9] 决策记录（ADR-0171 D5 / ADR-0177 / SPEC-0006 C14）。
 *
 * 追加一行 JSONL，字段固定，供 bench 只读复算：触发比例、派发分布、分类器成本、结果分布。
 * **不放日志里**——日志文案会变，且历史上正是「读日志当结论」骗过人。
 *
 * 记录分三类（ADR-0177 D2/D3）：
 *  · 路由决策：`dispatch`（每次派发一行）。
 *  · 状态转换：`paused-by-preset` / `not-opted-in` / `pinned` / `disabled`，**进入该状态时各写一条**，
 *    同一状态不逐请求重复（离开不写，再次进入才再写）。
 *  · 结果：`outcome`，按 `decisionId` 关联某条 `dispatch`；只记事实，不判对错。
 * （另有 `cooldown-reset` / `pool-judgment` / `tier-judgment` 三种非决策记录。）
 *
 * 路径：`<agent>/extensions-data/pi-model-router/runtime/decisions/<YYYY-MM-DD>.jsonl`（用户级，与 cwd 无关）。
 * 记录失败只 warn：审计数据不该让路由本身失败。
 */
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { RouteDecisionSummary } from "./classification-pipeline.ts";
import type { WeightedSelectionRecord } from "./modules/strategies/weighted.ts";
import { logRouteStage, logWarn } from "./logging.ts";
import { runtimeDir, runtimeFile } from "./router-paths.ts";
import { readJsonFile, writeJsonFile } from "./storage.ts";

export type RouteDecisionKind =
	| "dispatch"
	| "paused-by-preset"
	| "not-opted-in"
	| "pinned"
	| "disabled"
	| "cooldown-reset"
	| "pool-judgment"
	| "tier-judgment"
	| "outcome";

/** 状态转换 kind：进入该状态时写一条，离开后再进入才再写（ADR-0177 D2）。 */
export type StateTransitionKind = "not-opted-in" | "paused-by-preset" | "pinned" | "disabled";

export type OutcomeStatus = "success" | "failure" | "cancelled";

/** outcome 归因：缺省/`matched` = 回应模型就是派发模型；`model-mismatch` 只记事实、不计入模型成功统计。 */
export type OutcomeAttribution = "matched" | "model-mismatch";

/** provider 未上报的字段一律 null，不补 0（与成本记账口径一致）。 */
export interface OutcomeUsage {
	readonly input: number | null;
	readonly output: number | null;
	readonly cacheRead: number | null;
	readonly cacheWrite: number | null;
	readonly costUsd: number | null;
}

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
	/** 已废弃：恒 null；用量见 `outcome` 记录的 `usage`（ADR-0177 D3）。 */
	readonly promptTokens: number | null;
	/** 派发 / 判定 / 结果共用的关联键（ADR-0177 D3）。旧记录可能只有 `judgmentId`。 */
	readonly decisionId?: string;
	/** 旧字段，读侧兼容（`decisionIdOf` 会回退到它）。 */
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
	/** `kind:"outcome"` 记录的结果字段（ADR-0177 D3）。 */
	readonly outcome?: OutcomeStatus;
	/** 归因标记：`model-mismatch` = 回应模型与派发模型不一致，不计入成功统计（ADR-0177 D3 修订）。 */
	readonly attribution?: OutcomeAttribution;
	readonly durationMs?: number;
	readonly stopReason?: string;
	readonly usage?: OutcomeUsage;
	/** 运行期预算护栏归因（ADR-0193）：仅在 warn/degraded 时出现 */
	readonly budget?: {
		readonly status: "warn" | "degraded";
		readonly dailyUsd: number;
		readonly sessionUsd: number;
		readonly reason?: string;
		readonly downgradedTo?: string;
		readonly downgradeUnresolved?: boolean;
	};
	/** 任务信号（tier:signal 分桶用） */
	readonly taskSignal?: string;
	/** 在线实验策略臂归因（ADR-0194）：仅在 pi-lab 实验激活时出现 */
	readonly experiment?: {
		readonly arm: "weighted" | "in-pool-explore" | "pool-judgment";
		readonly blocked?: boolean;
	};
}

export function decisionsDir(cwd?: string): string {
	return join(runtimeDir(cwd), "decisions");
}

/** 记录 → 关联键，兼容只有旧 `judgmentId` 的行。 */
export function decisionIdOf(record: Pick<RouteDecisionRecord, "decisionId" | "judgmentId">): string | undefined {
	return record.decisionId ?? record.judgmentId;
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
		...(summary.budget ? { budget: summary.budget } : {}),
		...(summary.taskSignal ? { taskSignal: summary.taskSignal } : {}),
		...(summary.experiment ? { experiment: summary.experiment } : {}),
	};
}

/** 归档保留天数：超过的分片移入 `decisions/archive/<年>/`，不删数据（ADR-0177 D5）。 */
const ARCHIVE_AFTER_DAYS = 90;
const ARCHIVE_MARKER = ".archive-check";

/** 写入侧惰性归档：每天最多扫一次 `decisions/`，把超过 90 天的分片移到 `archive/<年>/`。 */
function archiveOldShards(dir: string, now: Date): void {
	try {
		const today = now.toISOString().slice(0, 10);
		const marker = join(dir, ARCHIVE_MARKER);
		let markerDay: string | undefined;
		try {
			markerDay = readFileSync(marker, "utf8").trim();
		} catch {
			markerDay = undefined;
		}
		if (markerDay === today) return;
		const cutoff = new Date(now.getTime() - ARCHIVE_AFTER_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
		for (const name of readdirSync(dir)) {
			if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue;
			if (name.slice(0, 10) >= cutoff) continue;
			const targetDir = join(dir, "archive", name.slice(0, 4));
			mkdirSync(targetDir, { recursive: true, mode: 0o700 });
			renameSync(join(dir, name), join(targetDir, name));
		}
		// 标记只保留最近一天：避免文件随天数增长。
		writeFileSync(marker, `${today}\n`, { mode: 0o600 });
	} catch (error) {
		logWarn(`[bifrost] decision archive skipped: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export function appendDecision(record: RouteDecisionRecord, cwd?: string): void {
	try {
		const dir = decisionsDir(cwd);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const day = record.ts.slice(0, 10);
		appendFileSync(join(dir, `${day}.jsonl`), `${JSON.stringify(record)}\n`, { mode: 0o600 });
		archiveOldShards(dir, new Date());
	} catch (error) {
		logWarn(`[bifrost] decision record skipped: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * 写一条 `dispatch`，返回它的 `decisionId`（供 outcome / judgment 关联）。
 * 派发意味着「离开不派发状态」，因此同时清掉状态转换去重标记（ADR-0177 D2）。
 */
export function recordRouteDecision(
	summary: RouteDecisionSummary, cwd?: string, decisionId?: string, tierJudgment?: RouteDecisionRecord["tierJudgment"],
): string {
	const id = decisionId ?? randomDecisionId();
	noteLocalDecisionId(id);
	// 派发意味着「离开不派发状态」：清掉这些状态（全局开关 / preset 权威）的去重标记（ADR-0177 D2）。
	// 不清 `pinned`：它是**会话内**状态，别的进程一次派发不能抹掉本会话的钉住（否则同一 pin 会被反复记录）；
	// `pinned` 的清理由 unpin、切回 virtual auto、session_start 三处显式承担。
	resetStateTransitions(["not-opted-in", "disabled", "paused-by-preset"], cwd);
	const projected = projectDecision(summary);
	appendDecision({ ...projected,
		decisionId: id,
		...(decisionId ? { classifierCostUsd: null } : tierJudgment ? { tierJudgment } : {}),
	}, cwd);
	logRouteStage("info", "dispatch", {
		decisionId: id,
		tier: projected.tier,
		tierSource: projected.tierSource,
		model: projected.model,
		candidateCount: projected.candidatePool.length,
		skippedCount: projected.skipped.length,
		skippedTop: projected.skipped.slice(0, 3).map((item) => `${item.model}:${item.reason}`).join(",") || undefined,
	});
	return id;
}

function randomDecisionId(): string {
	return `d-${randomUUID()}`;
}

/**
 * 本进程派发过的 decisionId（有界）：`outcome` 归因只认自己派发的记录，
 * 避免并发 pi 进程共享用户级 decisions 目录时把别的会话结果当成本会话样本（ADR-0194 D3）。
 */
const localDecisionIds = new Set<string>();
const MAX_LOCAL_DECISION_IDS = 2000;

export function isLocalDecisionId(decisionId: string): boolean {
	return localDecisionIds.has(decisionId);
}

/** 登记本进程派发的 decisionId（有界）；recordRouteDecision 内部调用，测试可直接登记。 */
export function noteLocalDecisionId(decisionId: string): void {
	localDecisionIds.add(decisionId);
	if (localDecisionIds.size > MAX_LOCAL_DECISION_IDS) {
		const oldest = localDecisionIds.values().next().value;
		if (oldest !== undefined) localDecisionIds.delete(oldest);
	}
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

/** 默认回溯天数：原先只读「今天+昨天」两个 UTC 分片，路由关一天就把之前的派发记录全挤出视野。 */
export const MAX_LOOKBACK_DAYS = 7;

/** 面板「决策记录」列出的 kind：路由决策 + 状态转换。`outcome` 并到 dispatch 行，judgment 不单列。 */
export const ROUTING_DECISION_KINDS: readonly RouteDecisionKind[] = [
	"dispatch",
	"paused-by-preset",
	"not-opted-in",
	"pinned",
	"disabled",
	"cooldown-reset",
];

/**
 * 读一天的分片：当日分片缺失时回退到 `archive/<年>/`（90 天后惰性归档，ADR-0177 D5）。
 * `tailBytes` 给定且分片大于该值时只读末尾字节（丢弃可能被截断的首行），
 * 供高频调用方（每回合 `turn_end`）做有界扫描，避免整文件读入。
 */
function readShardText(
	dir: string,
	day: string,
	tailBytes?: number,
): { text: string; label: string } | undefined {
	const label = `${day}.jsonl`;
	for (const candidate of [join(dir, label), join(dir, "archive", day.slice(0, 4), label)]) {
		try {
			if (tailBytes === undefined) return { text: readFileSync(candidate, "utf8"), label };
			const fd = openSync(candidate, "r");
			try {
				const size = fstatSync(fd).size;
				if (size <= tailBytes) return { text: readFileSync(candidate, "utf8"), label };
				const buffer = Buffer.alloc(tailBytes);
				// 尾读起点前一字节若为换行，说明起点正好落在行首，首行无需丢弃。
				const boundary = Buffer.alloc(1);
				readSync(fd, boundary, 0, 1, size - tailBytes - 1);
				const aligned = boundary[0] === 0x0a;
				let offset = 0;
				while (offset < tailBytes) {
					const read = readSync(fd, buffer, offset, tailBytes - offset, size - tailBytes + offset);
					if (read <= 0) break;
					offset += read;
				}
				const text = buffer.subarray(0, offset).toString("utf8");
				if (aligned) return { text, label };
				const firstNewline = text.indexOf("\n");
				return { text: firstNewline >= 0 ? text.slice(firstNewline + 1) : "", label };
			} finally {
				closeSync(fd);
			}
		} catch (error) {
			// 只有「分片不存在」等于该日无记录；其余 IO 错误（EACCES / EISDIR …）
			// 静默成空表会让面板与 bench 把「读不到数据」读成「没派发过」。
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			logWarn(
				`[bifrost] decision records for ${day} could not be read: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return undefined;
		}
	}
	return undefined;
}

/** 供面板/bench 只读复算：按时间倒序取最近 N 条（从今天起逐日回溯，凑够 N 条即停）。 */
export function readRecentDecisions(
	cwd: string | undefined,
	limit: number,
	now = new Date(),
	kinds?: readonly RouteDecisionKind[],
	lookbackDays = MAX_LOOKBACK_DAYS,
	options?: { tailBytes?: number },
): RouteDecisionRecord[] {
	const dir = decisionsDir(cwd);
	const records: RouteDecisionRecord[] = [];
	for (let back = 0; back < lookbackDays && records.length < limit; back += 1) {
		const day = new Date(now.getTime() - back * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
		const shard = readShardText(dir, day, options?.tailBytes);
		if (!shard) continue;
		const lines = shard.text.split("\n");
		// 从分片末尾倒序解析，凑够 limit 条即停：避免每回合全量 JSON.parse 当日分片。
		for (let index = lines.length - 1; index >= 0 && records.length < limit; index -= 1) {
			const line = lines[index] ?? "";
			if (line.trim().length === 0) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				logWarn(`[bifrost] decision record skipped in ${shard.label}:${index + 1}: not valid JSON`);
				continue;
			}
			if (!isDecisionRecordShape(parsed)) {
				logWarn(`[bifrost] decision record skipped in ${shard.label}:${index + 1}: unexpected shape`);
				continue;
			}
			if (kinds && !kinds.includes(parsed.kind)) continue;
			records.push(parsed);
		}
	}
	// 分片内是倒序解析的：先翻回文件顺序，再按 ts 升序（同 ts 保留文件顺序，避免并列 tie 顺序抖动），
	// 取尾部反转（最新在前）。直接 slice(-limit) 会在「今日条数 < limit」时挤掉今日记录。
	records.reverse();
	records.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
	return records.slice(-limit).reverse();
}

/**
 * 当前处于哪些「不派发状态」：同一状态只在进入时记一条（ADR-0177 D2）。
 * 标记持久化在 runtime 目录（`state-transitions.json`），因此重启 Pi / 换会话
 * 不会把同一状态再记一遍；离开状态由 `resetStateTransitions` 清掉。
 */
const TRANSITION_MARKER_NAME = "state-transitions.json";
const TRANSITION_KINDS: readonly StateTransitionKind[] = ["not-opted-in", "paused-by-preset", "pinned", "disabled"];

export function stateTransitionMarkerPath(cwd?: string): string {
	return runtimeFile(TRANSITION_MARKER_NAME, cwd, TRANSITION_MARKER_NAME);
}

function readActiveTransitions(cwd?: string): Set<StateTransitionKind> {
	try {
		const raw = readJsonFile<unknown>(stateTransitionMarkerPath(cwd));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return new Set();
		const active = (raw as { active?: unknown }).active;
		if (!Array.isArray(active)) return new Set();
		const kinds = active.filter(
			(item): item is StateTransitionKind => typeof item === "string" && (TRANSITION_KINDS as readonly string[]).includes(item),
		);
		return new Set(kinds);
	} catch (error) {
		logWarn(
			`[bifrost] state-transition marker unreadable (${stateTransitionMarkerPath(cwd)}): ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return new Set();
	}
}

function writeActiveTransitions(active: ReadonlySet<StateTransitionKind>, cwd?: string): void {
	try {
		writeJsonFile(stateTransitionMarkerPath(cwd), {
			version: 1,
			active: [...active].sort(),
		});
	} catch (error) {
		logWarn(
			`[bifrost] state-transition marker could not be written (${stateTransitionMarkerPath(cwd)}): ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
}

/** 清空状态转换去重标记（离开状态 / 测试用）：持久化文件同步更新，跨进程一致。 */
export function resetStateTransitions(kinds?: readonly StateTransitionKind[], cwd?: string): void {
	const active = readActiveTransitions(cwd);
	let changed = false;
	if (!kinds) {
		changed = active.size > 0;
		active.clear();
	} else {
		for (const kind of kinds) {
			if (active.delete(kind)) changed = true;
		}
	}
	// 没有变化就不落盘：`resetStateTransitions(undefined)` 在每次派发时都会被调用，
	// 而写入走的是原子写 + fsync（见 storage.ts atomicWriteTextFile），空写会落在路由热路径上。
	if (!changed) return;
	writeActiveTransitions(active, cwd);
}

export interface StateTransitionInput {
	readonly preset?: string;
	readonly tier?: string;
	readonly requestedModel?: string;
}

/**
 * 状态转换记录：只有「进入」该状态时才写一行，已在同一状态时直接跳过。
 * 返回是否真的写了。离开状态由 `resetStateTransitions(kind)` 或一次 `dispatch` 清除。
 */
export function recordStateTransition(kind: StateTransitionKind, input: StateTransitionInput, cwd?: string): boolean {
	const active = readActiveTransitions(cwd);
	if (active.has(kind)) return false;
	active.add(kind);
	writeActiveTransitions(active, cwd);
	const tierSource = kind === "paused-by-preset"
		? (input.preset ? `preset:${input.preset}` : "preset")
		: kind === "not-opted-in" ? "opt-in:none" : "state";
	appendDecision(
		{
			ts: new Date().toISOString(),
			kind,
			tier: input.tier,
			tierSource,
			model: input.requestedModel,
			candidatePool: [],
			skipped: [],
			classifierCostUsd: null,
			promptTokens: null,
		},
		cwd,
	);
	return true;
}

/** 「因 preset 接管而未派发」也留一条，避免「为什么这轮没路由」只能靠猜（ADR-0171 D4）。 */
export function recordPausedByPreset(input: StateTransitionInput, cwd?: string): boolean {
	return recordStateTransition("paused-by-preset", input, cwd);
}

/**
 * 「未启用（没 opt-in）」也留一条。**不要**复用 `paused-by-preset`：
 * 「用户没开启」与「preset 接管模型」是两件事，混记会让 bench/面板把未启用读成被接管
 * （实测：bench 的 router 臂因缺 opt-in 标记全员落成 paused-by-preset，导致误判跑过 —— 见 bench/NOTES.md B-001b）。
 */
export function recordNotOptedIn(input: StateTransitionInput, cwd?: string): boolean {
	return recordStateTransition("not-opted-in", input, cwd);
}

export interface OutcomeInput {
	readonly decisionId: string;
	readonly model: string;
	readonly outcome: OutcomeStatus;
	readonly attribution?: OutcomeAttribution;
	readonly durationMs: number;
	readonly stopReason?: string;
	readonly usage?: OutcomeUsage;
}

/** 一次派发的生成结局（ADR-0177 D3）：只记事实；`unknown` 不写成成功。 */
export function recordOutcome(input: OutcomeInput, cwd?: string): void {
	appendDecision(
		{
			ts: new Date().toISOString(),
			kind: "outcome",
			decisionId: input.decisionId,
			model: input.model,
			candidatePool: [],
			skipped: [],
			classifierCostUsd: null,
			promptTokens: null,
			outcome: input.outcome,
			...(input.attribution && input.attribution !== "matched" ? { attribution: input.attribution } : {}),
			durationMs: input.durationMs,
			...(input.stopReason ? { stopReason: input.stopReason } : {}),
			...(input.usage ? { usage: input.usage } : {}),
		},
		cwd,
	);
}
