import type { ClassifierBackend } from "../classifier-backends.ts";
import type { ClassifierEnablement, ClassifierReadiness } from "../runtime-state.ts";
import type { SummaryBlock, SummaryPanelContent } from "./summary-panel.ts";
import type { Evidence } from "../modules/diagnostics/contracts.ts";
import { RUNTIME_STATE_HINT } from "../router-paths.ts";

/** Effective direct-classifier transport, already resolved by the handler. */
export interface ClassifierBackendFacts {
  readonly name: ClassifierBackend;
  readonly auto: boolean;
  /** Detection reason, or "explicit config"; only shown when `auto`. */
  readonly reason: string;
  readonly model?: string;
  readonly endpoint?: string;
  readonly method?: string;
  readonly minConfidence?: number;
  readonly credential?: string;
  readonly fallback?: string;
  readonly fallbackModel?: string;
}

/** Persisted aggregates; absent for backends that keep no metrics. */
export interface ClassifierActivityFacts {
  readonly observations: number;
  readonly outcomes: Readonly<Record<string, number>>;
  readonly averageLatencyMs?: number;
  /** Transport attempts behind the average; a fallback can make it exceed observations. */
  readonly attempts?: number;
}

/** Everything the status command knows before presentation decides layout. */
export interface ClassifierStatusFacts {
  /** Passed through from the runtime rather than copied field by field. */
  readonly enablement: ClassifierEnablement;
  /** Why configured state takes precedence; present with a legacy conflict. */
  readonly conflictNote?: string;
  readonly configured: boolean;
  readonly readiness: ClassifierReadiness;
  readonly backend: ClassifierBackendFacts;
  readonly contextEvidence?: readonly Evidence[];
  readonly errors?: readonly string[];
  readonly activity?: ClassifierActivityFacts;
}

function onOff(value: boolean): string {
  return value ? "开启" : "关闭";
}

/** A row appears only when its value exists, so callers list settings declaratively. */
function row(label: string, value: string | undefined): SummaryBlock[] {
  return value ? [{ kind: "row", label, value }] : [];
}

function statusValue(facts: ClassifierStatusFacts): string {
  return `${onOff(facts.enablement.enabled)} · ${facts.readiness}（${facts.enablement.source}）`;
}

function backendLabel(backend: ClassifierBackendFacts): string {
  return backend.auto ? `auto: ${backend.name} (${backend.reason})` : backend.name;
}

function outcomeSummary(outcomes: Readonly<Record<string, number>>): string {
  const entries = Object.entries(outcomes).sort(([a], [b]) => a.localeCompare(b));
  return entries.length ? entries.map(([outcome, count]) => `${outcome} ${count}`).join(" · ") : "暂无记录";
}

/** Label the sample size, so the average cannot read as one observation. */
function averageLatency(activity: ClassifierActivityFacts): string | undefined {
  if (activity.averageLatencyMs === undefined) return undefined;
  const { attempts } = activity;
  return attempts ? `${activity.averageLatencyMs} ms（${attempts} 次尝试）` : `${activity.averageLatencyMs} ms`;
}

function activityBlocks(activity: ClassifierActivityFacts | undefined): SummaryBlock[] {
  if (!activity) return [];
  return [
    ...row("活动", `${activity.observations} 次观测（持久化聚合）`),
    ...row("结果分布", outcomeSummary(activity.outcomes)),
    ...row("平均延迟", averageLatency(activity)),
  ];
}

const historyReasons: Readonly<Record<string, string>> = {
  recipient_inactive: "请选择受支持的判定后端",
  routing_inactive: "请先运行 /model-router on、/model-router unpin，再选择 Auto",
  physical_model: "请选择 Auto",
  child_agent: "子代理不使用",
  classifier_inactive: "请开启档位判定",
  classifier_config_invalid: "请修复判定配置后重载",
  typesafe_credential_missing: "请登录 TypeSafe 或设置其 API 密钥",
  native_recipient_floating: "请选择原生判定模型",
  native_api_not_observed: "请完成一次 Auto 用户回合",
  native_api_unsupported: "请选择受支持的原生判定后端",
  native_adapter_unqualified: "请选择合格的原生适配器",
  session_not_observed: "请开始一次 Auto 用户回合",
};

function unavailableHistory(current: Evidence | undefined): string {
  const reason = historyReasons[current?.reason ?? "session_not_observed"] ?? "请检查判定设置";
  if (current?.facts?.availability === "inactive") return "已配置开启；未生效：" + reason;
  return (current?.facts?.configured === true ? "已配置开启；未知：" : "未知：") + reason;
}

export function historySummary(current: Evidence | undefined): string {
  const availability = current?.facts?.availability;
  if (availability === "off") return "关闭（仅提示词）";
  if (availability === "eligible") return current?.reason === "native_api_last_observed"
    ? "可在 Auto 下使用（最近观测到的适配器）" : "可在 Auto 下使用（至多一次已结算交互）";
  return unavailableHistory(current);
}

function blockedHistory(facts: NonNullable<Evidence["facts"]>): string {
  if (facts.delegatedHistory === "included") return "历史已委托；后续发送被阻断";
  return facts.history === "captured" ? "历史已捕获；发送被阻断" : "发送被阻断";
}

function historyUse(facts: NonNullable<Evidence["facts"]>): string {
  if (facts.guard === "blocked") return blockedHistory(facts);
  if (facts.delegatedHistory === "included") return "历史已委托";
  if (facts.delegatedHistory === "prompt-only") return "仅提示词已委托";
  if (facts.history === "captured") return "历史已捕获；未观测到发送";
  if (facts.history === "omitted") return "历史已省略；未观测到发送";
  return "未观测到";
}

export function lastHistorySummary(last: Evidence | undefined): string {
  const facts = last?.facts;
  if (!facts) return "未观测到";
  const freshness = facts.freshness === "current" ? "" : "历史记录：";
  const outcome = typeof facts.outcome === "string" ? "；判定 " + facts.outcome.replaceAll("_", " ") : "";
  return freshness + historyUse(facts) + outcome;
}

function contextBlocks(evidence: readonly Evidence[] | undefined): SummaryBlock[] {
  const current = evidence?.find(item => item.source === "classifier_context");
  const last = evidence?.find(item => item.source === "classifier_context_last");
  if (!current) return [];
  const witness = current.facts?.witness;
  return [
    ...row("历史", historySummary(current)),
    ...row("上一轮交互", witness === "settled" ? "已结算" : "未就绪"),
    ...row("最近判定", lastHistorySummary(last)),
    ...lastContextDetails(last),
  ];
}

function lastContextDetails(last: Evidence | undefined): SummaryBlock[] {
  const facts = last?.facts;
  if (!facts) return [];
  return [
    ...row("最近接收方", [facts.model, facts.nativeApi].filter(Boolean).join(" · ")),
    ...row("最近分类", [facts.classification, facts.classificationBackend].filter(Boolean).join(" · ")),
  ];
}

function diagnosticBlocks(facts: ClassifierStatusFacts): SummaryBlock[] {
  const blocks: SummaryBlock[] = [];
  const conflict = facts.enablement.legacyConflict;
  if (conflict) {
    blocks.push({
      kind: "message",
      tone: "warning",
      text: `旧版保存的 classifierEnabled=${conflict.saved} 与配置值 ${conflict.configured} 冲突${facts.conflictNote ? `；${facts.conflictNote}` : ""}`,
    });
  }
  if (facts.enablement.runtimeStateIssue) {
    blocks.push({
      kind: "message",
      tone: "error",
      text: `档位判定已暂停：${RUNTIME_STATE_HINT} 不可读或无效（${facts.enablement.runtimeStateIssue}）。请将其修复为 JSON 对象（若含 enabled 与 classifierEnabled 字段须为布尔值），然后运行 /model-router reload。`,
    });
  }
  for (const error of facts.errors ?? []) blocks.push({ kind: "message", tone: "error", text: error });
  return blocks;
}

/**
 * Build the classifier status panel. Rows are declarative: a new classifier
 * setting becomes one `kind: "row"` entry, and absent fields simply omit their
 * row, so the panel and headless text never drift apart.
 */
export function classifierStatusPanel(facts: ClassifierStatusFacts): SummaryPanelContent {
  const { backend } = facts;
  const settings: SummaryBlock[] = [
    { kind: "row", label: "配置", value: onOff(facts.configured) },
    { kind: "row", label: "后端", value: backendLabel(backend) },
    ...row("模型", backend.model),
    ...row("端点", backend.endpoint),
    ...row("方法", backend.method),
    ...row("最低置信度", backend.minConfidence === undefined ? undefined : String(backend.minConfidence)),
    ...row("凭据", backend.credential),
    ...row("回退", backend.fallback),
    ...row("回退模型", backend.fallbackModel),
  ];
  const activity = activityBlocks(facts.activity);
  return {
    title: "模型路由 · 判定后端状态",
    blocks: [
      { kind: "row", label: "状态", value: statusValue(facts) },
      ...diagnosticBlocks(facts),
      { kind: "spacing" },
      ...settings,
      ...contextBlocks(facts.contextEvidence),
      ...(activity.length ? [{ kind: "spacing" } as const, ...activity] : []),
    ],
  };
}
