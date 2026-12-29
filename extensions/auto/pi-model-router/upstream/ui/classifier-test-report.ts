import type { ClassifierConfig } from "../config.ts";
import type { EffectiveBackend } from "../classifier-detection.ts";
import type { ClassificationResult } from "../classification-pipeline.ts";
import type { ClassifierMetricsState } from "../classifier-metrics.ts";
import { CLASSIFIER_BACKEND_IDS } from "../classifier-backends.ts";

// ── Classifier test report ────────────────────────────────────
//
// Pure presentation: builds the `/model-router classifier test` report lines from
// typed inputs. No host effects and no credential acquisition — credential
// provenance arrives on the request-bound attempt from its owning backend.
// Presentation lives in ui/ per modules/pi/README.md; the adapter holds
// executable bindings and effects only.

export type ClassifierTestReportInput = {
  classifier: ClassifierConfig | undefined;
  result: ClassificationResult;
  /** Optional aggregate snapshots accepted for existing report callers; never used as request facts. */
  before?: ClassifierMetricsState;
  after?: ClassifierMetricsState;
  effectiveBackend?: EffectiveBackend;
  mode?: "prompt" | "context";
  requestId?: string;
  contextReason?: string;
  elapsedMs?: number;
  tiers?: readonly string[];
  budgets?: { readonly totalTimeoutMs?: number; readonly timeoutMs?: number; readonly maxAttempts?: number; readonly fallback?: string };
};

function formatProbability(value: number): string {
  return String(Number(value.toFixed(4)));
}

/** The only report projection of attempt facts; missing correlation is not a match. */
function requestBoundResult(input: ClassifierTestReportInput): ClassificationResult {
  const { result, requestId } = input;
  const attempt = result.classifierAttempt;
  if (!attempt || (!input.mode && requestId === undefined) || (requestId !== undefined && attempt.requestId === requestId)) return result;
  const termination = result.diagnosticTermination;
  return {
    ...result,
    classifierAttempt: undefined,
    ...(termination ? { diagnosticTermination: { reason: termination.reason } } : {}),
  };
}

function probabilitiesOf(input: ClassifierTestReportInput, backend: string): string {
  const judgment = judgmentOf(input);
  const accepted = judgment?.backend === backend ? judgment.probabilities : undefined;
  const attempt = input.result.classifierAttempt;
  const rejected = attempt?.backend === backend ? attempt.rejectedProbabilities : undefined;
  const vector = accepted ?? rejected;
  if (!vector) return "未知";
  const tiers = input.tiers ?? Object.keys(vector);
  if (tiers.some((tier) => typeof vector[tier] !== "number")) return "未知";
  const parts = tiers.map((tier) => `${tier}=${formatProbability(vector[tier])}`);
  return parts.length ? parts.join(" ") : "unknown";
}

function backendOf(input: ClassifierTestReportInput): string {
  return (
    input.effectiveBackend?.backend ??
    input.classifier?.backend ??
    CLASSIFIER_BACKEND_IDS.prompt
  );
}

function backendLabelOf(input: ClassifierTestReportInput, backend: string): string {
  const effective = input.effectiveBackend;
  return effective?.auto ? `auto: ${backend} (${effective.reason})` : backend;
}

function judgmentOf(input: ClassifierTestReportInput) {
  return input.result.kind === "classified" ? input.result.judgment : undefined;
}

// A rejected judgment still names the tier it proposed. Aggregate metric
// deltas are never authoritative evidence for a single request.
function observedTierOf(input: ClassifierTestReportInput, backend: string): string | undefined {
  const judgment = judgmentOf(input);
  if (judgment?.backend === backend) return judgment.tier;
  const attempt = input.result.classifierAttempt;
  return attempt?.backend === backend ? attempt.tier : undefined;
}

function observedConfidenceOf(input: ClassifierTestReportInput, backend: string): string {
  const judgment = judgmentOf(input);
  const accepted = judgment?.backend === backend ? judgment.confidence : undefined;
  if (accepted !== undefined) return String(accepted);
  const attempt = input.result.classifierAttempt;
  const attempted = attempt?.backend === backend ? attempt.confidence : undefined;
  if (attempted !== undefined) return String(attempted);
  return "未知";
}

// A rejected attempt's model belongs to the model that produced it, which may be
// auto-resolved from the catalog and differ from configured values.
function modelOf(input: ClassifierTestReportInput, backend: string): string | undefined {
  const judgment = judgmentOf(input);
  if (judgment?.backend === backend) return judgment.model;
  const attempt = input.result.classifierAttempt;
  const attemptedModel = attempt?.backend === backend ? attempt.model : undefined;
  return attemptedModel;
}

function configuredModelOf(input: ClassifierTestReportInput, backend: string): string | undefined {
  const raw = input.classifier?.model;
  const configured = Array.isArray(raw) ? raw.join(", ") : raw;
  if (backend === CLASSIFIER_BACKEND_IDS.typesafe) {
    return input.classifier?.typesafe?.model;
  }
  if (backend === CLASSIFIER_BACKEND_IDS.piNative) {
    return input.classifier?.piNative?.model;
  }
  return configured;
}

function thresholdLabel(input: ClassifierTestReportInput, backend: string): string {
  if (backend === CLASSIFIER_BACKEND_IDS.prompt) return "不适用";
  return String(input.classifier?.minConfidence ?? 0.8);
}

function conditionalLines(backend: string, input: ClassifierTestReportInput): string[] {
  const lines: string[] = [];
  if (backend === CLASSIFIER_BACKEND_IDS.typesafe) {
    lines.push(`凭据来源：${input.result.classifierAttempt?.credentialSource ?? "未知"}`);
  }
  if (backend === CLASSIFIER_BACKEND_IDS.piNative) {
    lines.push("凭据来源：未知（由 Pi 托管）");
  }
  return lines;
}

function reasonOf(input: ClassifierTestReportInput, backend: string, accepted: boolean): string {
  const { result } = input;
  if (accepted) return "已接受";
  if (result.diagnosticTermination) return result.diagnosticTermination.reason;
  const attempt = result.classifierAttempt;
  if (attempt?.backend === backend) return attempt.outcome;
  return result.classificationOutcome ?? "未知";
}

function modeLabel(mode: "prompt" | "context"): string {
  return mode === "context" ? "合成上下文" : "仅合成提示词";
}

const OUTCOME_LABELS: Readonly<Record<string, string>> = {
  low_confidence: "未达到置信度阈值",
  timeout: "超时",
  auth: "鉴权被拒绝",
  network: "无法连接",
  rate_limited: "被限流",
  http: "返回 HTTP 错误",
  invalid_response: "返回无效响应",
  missing_key: "未配置凭据",
  missing_catalog: "没有可用的判定模型",
  unsupported: "当前环境不支持",
  circuit_open: "健康熔断已打开",
  aborted: "已取消",
  context_denied: "发送前被拒绝",
  success: "未返回可用的能力档",
};

const FALLBACK_LABELS: Readonly<Record<string, string>> = {
  prompt: "提示词判定模型",
  regex: "正则",
  default: "默认能力档",
  none: "无回退",
};

function sendCountLabel(sends: number | undefined): string {
  if (sends === undefined) return "";
  return sends === 1 ? "（发送 1 次）" : `（发送 ${sends} 次）`;
}

function revokedVerdict(sends: number | undefined): string {
  const count = sends === undefined ? "（发送次数未知）" : sendCountLabel(sends);
  return `已丢弃：路由权威已变化${count}；判定结果未被采用`;
}

function deniedVerdict(sends: number | undefined): string {
  const prefix = sends === 0 ? "未发送：上下文被拒绝" : "上下文被拒绝";
  const count = sends === undefined ? "（发送次数未知）" : sendCountLabel(sends);
  return `${prefix}${count} — 请检查分类器状态，或运行 /model-router classifier test 只做提示词判定检查`;
}

function terminationVerdict(
  termination: NonNullable<ClassifierTestReportInput["result"]["diagnosticTermination"]>,
  attempt: ClassifierTestReportInput["result"]["classifierAttempt"],
): string {
  const sends = attempt?.delegatedSends ?? termination.sends;
  if (termination.reason === "authority_revoked") return revokedVerdict(sends);
  if (termination.reason === "context_denied") return deniedVerdict(sends);
  if (termination.reason === "direct_stage_absent") return "未发送：未配置直接判定阶段";
  if (termination.reason === "direct_error") return "直接判定失败 — 未执行路由";
  if (termination.reason === "no_attempt_regex") return "未发送：判定前已有直接模型规则命中";
  return "未发送：未配置任何能力档";
}

function fallbackKindOf(result: ClassificationResult): string {
  return result.kind === "fallback" ? "default" : result.classifierAttempt?.fallbackKind ?? "none";
}

function usedLabel(input: ClassifierTestReportInput): string {
  const { result } = input;
  if (result.kind === "unclassified") return "未执行路由";
  return `使用 ${result.tier}（${FALLBACK_LABELS[fallbackKindOf(result)] ?? "回退"}）`;
}

function rejectedVerdict(input: ClassifierTestReportInput, backend: string): string {
  const attempt = input.result.classifierAttempt;
  const proposed = observedTierOf(input, backend) ?? "unknown";
  const used = usedLabel(input);
  if (attempt?.backend === backend && attempt.outcome === "low_confidence") {
    return `已拒绝：${proposed} 置信度 ${attempt.confidence ?? "未知"}（阈值 ${thresholdLabel(input, backend)}）— ${used}`;
  }
  const why = attempt?.backend === backend ? (OUTCOME_LABELS[attempt.outcome] ?? attempt.outcome) : "no judgment was accepted";
  return `已拒绝：${proposed} — ${why} — ${used}`;
}

function verdictOf(
  input: ClassifierTestReportInput,
  backend: string,
  accepted: boolean,
  judgment: ReturnType<typeof judgmentOf>,
): string {
  const { result } = input;
  if (result.diagnosticTermination) return terminationVerdict(result.diagnosticTermination, result.classifierAttempt);
  if (accepted) return `已接受：${judgment?.tier ?? "未知"}`;
  if (!result.classifierAttempt && result.classificationOutcome === "deadline") return `判定总时限已超 — ${usedLabel(input)}`;
  if (!result.classifierAttempt) return `无已确认的判定结果 — ${usedLabel(input)}`;
  return rejectedVerdict(input, backend);
}

function finalLines(
  input: ClassifierTestReportInput,
  judgment: ReturnType<typeof judgmentOf>,
  backend: string,
  testedModel: string | undefined,
): string[] {
  const { result } = input;
  const lines = [
    `最终结果：${result.kind === "unclassified" ? "未分类" : result.tier}`,
    `最终来源：${result.kind === "classified" ? result.source : result.kind}`,
  ];
  if (judgment && judgment.backend !== backend) lines.push(`最终后端：${judgment.backend}`);
  if (judgment?.model && judgment.model !== testedModel) lines.push(`最终模型：${judgment.model}`);
  return lines;
}

function elapsedLabel(elapsedMs: number | undefined): string {
  return elapsedMs === undefined ? "未知" : `${Math.round(elapsedMs)} ms`;
}

function observedLabel(value: string | number | undefined): string {
  return String(value ?? "未知（未观测到）");
}

function contextReasonLabel(input: ClassifierTestReportInput): string {
  if (input.contextReason) return input.contextReason;
  if (input.mode === "prompt") return "不适用";
  return input.result.diagnosticTermination?.reason ?? "未知（未观测到）";
}

function budgetsLabel(input: ClassifierTestReportInput): string {
  const budgets = input.budgets;
  if (!budgets) return "预算：未知（未观测到）";
  const total = budgets.totalTimeoutMs === undefined ? "未配置" : `${budgets.totalTimeoutMs} ms`;
  const transport = budgets.timeoutMs === undefined ? "由传输层决定" : `${budgets.timeoutMs} ms`;
  return `预算（已配置）：总时限 ${total}，后端超时 ${transport}，尝试次数 ${budgets.maxAttempts ?? "未知"}，回退 ${budgets.fallback ?? "未知"}`;
}

function diagnosticLines(input: ClassifierTestReportInput): string[] {
  if (!input.mode) return [];
  const attempt = input.result.classifierAttempt;
  const sends = attempt?.delegatedSends ?? input.result.diagnosticTermination?.sends;
  const correlation = input.requestId ?? attempt?.requestId;
  const elapsed = elapsedLabel(input.elapsedMs);
  return [
    "",
    `历史：${observedLabel(attempt?.historyObservation)}`,
    `已发送次数：${sends ?? "未知"}`,
    `耗时：${elapsed}`,
    `关联键：${correlation ?? "未知"}`,
    "分类缓存：已跳过（诊断）",
    `上下文原因：${contextReasonLabel(input)}`,
    `传输层：${observedLabel(attempt?.backend)}`,
    `传输追踪：${observedLabel(attempt?.traceId)}`,
    `尝试次数：${observedLabel(attempt?.attempts)}`,
    budgetsLabel(input),
    "用量：未知（未观测到）",
  ];
}

function configuredModelLine(input: ClassifierTestReportInput, backend: string, testedModel: string | undefined): string[] {
  const configuredModel = configuredModelOf(input, backend);
  if (!configuredModel || configuredModel === testedModel) return [];
  return [`配置模型：${configuredModel}`];
}

export function buildClassifierTestReport(raw: ClassifierTestReportInput): string[] {
  const input = { ...raw, result: requestBoundResult(raw) };
  const { result } = input;
  const backend = backendOf(input);
  const judgment = judgmentOf(input);
  const accepted = result.kind === "classified" && judgment?.backend === backend;
  const testedModel = modelOf(input, backend);
  return [
    verdictOf(input, backend, accepted, judgment),
    ...(input.mode ? [
      `模式：${modeLabel(input.mode)}`,
      "范围：仅测试判定传输；不使用真实 Auto 历史或生成",
      "",
    ] : []),
    `判定后端：${backendLabelOf(input, backend)}`,
    `模型：${testedModel ?? "未知"}`,
    ...configuredModelLine(input, backend, testedModel),
    `建议能力档：${observedTierOf(input, backend) ?? "未知"}`,
    `置信度：${observedConfidenceOf(input, backend)}`,
    `阈值：${thresholdLabel(input, backend)}`,
    `概率分布：${probabilitiesOf(input, backend)}`,
    `已接受：${accepted ? "是" : "否"}`,
    ...(accepted ? [] : [`原因：${reasonOf(input, backend, accepted)}`]),
    ...finalLines(input, judgment, backend, testedModel),
    ...diagnosticLines(input),
    `判定回退：${fallbackKindOf(result)}`,
    ...conditionalLines(backend, input),
  ];
}
