/**
 * Model-facing text rendering for the Bifrost configuration tool.
 *
 * Pure functions over the tool's result types: no IO, validation, routing, or
 * writes live here, and the dependency runs one way. This module imports the
 * result types (and the shared `shortDigest`) from `config-agent.ts`; the host
 * entry passes `reportText` back into the tool as its renderer, so
 * `config-agent.ts` never imports this module.
 */
import {
  shortDigest,
  economicModeLines,
  economicTransitionLines,
  type ConfigAgentApplyResult,
  type ConfigAgentChange,
  type ConfigAgentCheckResult,
  type ConfigAgentGuards,
  type ConfigAgentInspectResult,
  type ConfigAgentModel,
  type ConfigAgentPreviewResult,
  type ConfigAgentProbeResult,
  type ConfigAgentToolResult,
} from "./config-agent.ts";

import { PROBE_RESOURCE_DISCLOSURE } from "./probe-workload.ts";
import { RUNTIME_STATE_HINT } from "./router-paths.ts";
import { formatLocalTime } from "./zh-copy.ts";

const MAX_REPORT_LINES = 120;
/** Changes get their own budget: a long proposal must not push warnings, probe
 * scope, write eligibility, or the apply digests out of the report. */
const MAX_CHANGE_LINES = 40;
/** The protected tail still needs budgets of its own, or a candidate that warns
 * on every model would grow the report without limit. Omitted entries keep a
 * count so the truncation is visible rather than silent. */
const MAX_WARNING_LINES = 12;
const MAX_PROBE_FAILURE_LINES = 8;

// ── Rendering ──────────────────────────────────────────────────

function modelLine(model: ConfigAgentModel): string {
  return `${model.key}（输入 $${model.inputCost.toFixed(2)} / 输出 $${model.outputCost.toFixed(2)} 每百万 token，上下文 ${model.contextWindow}${model.reasoning ? "，支持推理" : ""}）`;
}

function singleLine(value: string): string {
  return value.replace(/\r\n|\r|\n/g, "\\n");
}

function bounded(lines: readonly string[]): string[] {
  if (lines.length <= MAX_REPORT_LINES) return [...lines];
  // The marker is one of the MAX_REPORT_LINES, not an extra line above it.
  const room = MAX_REPORT_LINES - 1;
  return [...lines.slice(0, room), `... 省略 ${lines.length - room} 行`];
}

/**
 * Bound the report body but never drop `tail`. The agent copies the tail
 * (the apply digests) off this report, so truncation may only shorten the
 * optional detail above it. The truncation marker is charged to the same
 * budget, and the tail's own detail lines are capped by their builders, so
 * the result never exceeds MAX_REPORT_LINES.
 */
function boundedWithTail(lines: readonly string[], tail: readonly string[]): string[] {
  const available = MAX_REPORT_LINES - tail.length;
  if (lines.length <= available) return [...lines, ...tail];
  const room = Math.max(available - 1, 0);
  return [...lines.slice(0, room), `... 省略 ${lines.length - room} 行`, ...tail];
}

type Observation = NonNullable<ConfigAgentInspectResult["dimoutObservation"]>["observations"][number];

function observationLines(record: Observation): string[] {
  const lines = [
    `${record.tier}：${record.status}/${record.reason}；代次 ${record.generation}；记录于 ${formatLocalTime(record.recordedAt)}；${record.validity}`,
  ];
  const evidence = record.evidence;
  if (evidence) lines.push(
    `  来源 ${evidence.sourceId}（${evidence.authority}，修订 ${evidence.revision}），范围 ${evidence.scopeRef}，窗口 ${evidence.windowId}，周期 ${evidence.periodId}/${evidence.periodSequence}`,
    `  剩余比例 ${evidence.ratio} 对比阈值 ${evidence.threshold}；证据有效至 ${formatLocalTime(evidence.validUntil)}`,
    `  ${record.alternativeCount} 个已评估替代项（显示 ${record.alternativeIds.length} 个）：${JSON.stringify(record.alternativeIds)}`,
  );
  return lines;
}

function dimoutObservationLines(report: ConfigAgentInspectResult["dimoutObservation"]): string[] {
  if (!report) return [];
  if (report.state === "not_evaluated") return ["Dimout 实时观测：本会话暂无保留的评估结果。"];
  return [
    `Dimout 实时观测（已评估但未派发；当前可用性未知）：${report.observations.length}/${report.total} 个能力档`,
    ...report.observations.flatMap(observationLines),
    "可用候选预览评估拟议策略。Dimout 观测不改变选模结果。其他经济策略仍可能生效；仅在明确要求时更改策略，并先解决实质性权衡。",
  ];
}

function renderInspect(result: ConfigAgentInspectResult): string {
  const lines = [
    "--- 模型路由配置 ---",
    `启用：${result.routing.enabled}`,
    `配置结构版本：${result.routing.schemaVersion}`,
    `默认能力档：${result.routing.defaultTier ?? "无"}`,
    `全局选择策略：${result.routing.strategy ?? "first"}`,
    ...economicModeLines(result.loadedEconomics, result.routing.economics, "已加载", "磁盘生效"),
    ...dimoutObservationLines(result.dimoutObservation),
    "配置层（优先级从低到高）：",
    ...result.layers.map((layer) => `  ${layer.layer}${layer.editable ? "" : "（只读）"}：${layer.path}${layer.exists ? ` [${layer.bytes} 字节，${layer.fields.length} 个字段]` : " [缺失]"}${layer.readError ? ` -- ${layer.readError}` : ""}`),
    "能力档：",
    ...result.routing.tiers.map((tier) => `  ${tier.tier}（${tier.strategy}）${tier.fallbackTiers ? ` 回退：[${tier.fallbackTiers.join(", ")}]` : ""}：${tier.pool.join(", ") || "空"}`),
    `分类链运行态（已加载${result.routing.classifier.configGeneration === undefined ? "" : `，代次 ${result.routing.classifier.configGeneration}`}）：${result.routing.classifier.enabled ? "启用" : "停用"}（${result.routing.classifier.source}）；配置=${result.routing.classifier.configuredEnabled ? "开" : "关"}；后端=${result.routing.classifier.backend ?? "自动后端"}${result.routing.classifier.legacyConflict ? `；旧保存值=${result.routing.classifier.legacyConflict.saved} 与配置值=${result.routing.classifier.legacyConflict.configured} 冲突` : ""}`,
    ...(result.routing.classifier.projected ? [`磁盘层中的分类链策略：运行态将为${result.routing.classifier.projected.enabled ? "启用" : "停用"}（${result.routing.classifier.projected.source}）；配置=${result.routing.classifier.projected.configuredEnabled ? "开" : "关"}；后端=${result.routing.classifier.projected.backend ?? "自动后端"}`] : []),
    ...(result.routing.classifier.loadedConfigMatches === false ? ["已加载配置与磁盘生效层不一致；运行 /model-router reload 激活磁盘改动"] : []),
    ...(result.routing.classifier.runtimeStateIssue ? [`分类链运行态无效（${result.routing.classifier.runtimeStateIssue}）；把 ${RUNTIME_STATE_HINT} 修复为 JSON 对象（存在时含布尔字段 enabled 与 classifierEnabled），然后运行 /model-router reload`] : []),
    `亲和：${result.routing.affinity.mode}`,
    `可靠性：v${result.routing.reliability.stateVersion}${result.routing.reliability.enabled ? "" : "（停用）"}`,
    `可用模型：${result.inventory.length}${result.inventoryProvider ? `（共 ${result.availableModelCount}，供应商 "${result.inventoryProvider}"）` : ""}`,
    `已知但不可用模型：${result.knownUnavailableCount}`,
  ];
  const authProblems = result.providerAuth.filter((auth) => auth.state === "invalid" || auth.state === "not_configured");
  if (authProblems.length > 0) {
    lines.push("供应商登录态：");
    for (const auth of authProblems) {
      lines.push(auth.state === "invalid"
        ? `  ${auth.provider}：无效 -- ${auth.reason ?? "登录态无法解析"}（重新登录前，选中其模型会失败）`
        : `  ${auth.provider}：未配置 -- 其模型无法路由`);
    }
  }
  lines.push("可用模型清单：");
  for (const model of result.inventory.slice(0, 40)) lines.push(`  ${modelLine(model)}`);
  if (result.inventory.length > 40) {
    const nextOffset = (result.inventoryOffset ?? 0) + 40;
    lines.push(`  ... 还有 ${result.inventory.length - 40} 个；再次运行 inspect 并指定${result.inventoryProvider ? ` "provider": "${result.inventoryProvider}" 与` : ""} "offset": ${nextOffset} 以列出其余`);
  }
  if (result.issues.length > 0) {
    lines.push("问题：");
    for (const issue of result.issues) lines.push(`  ${issue.severity}：${issue.message}`);
  }
  lines.push("限制：");
  for (const restriction of result.restrictions) lines.push(`  ${restriction}`);
  lines.push("-----------------------------");
  return bounded(lines).join("\n");
}

/**
 * Render a pointer on one line without merging distinct keys: backslashes
 * double, so a key with a literal "\\u000a" reads differently from one with a
 * real newline. The stored path stays unescaped, which keeps it unique.
 */
function displayPath(field: string): string {
  return field
    .replace(/\\/g, "\\\\")
    .replace(/[\u0000-\u001f\u007f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function changeLine(change: ConfigAgentChange): string {
  const base = `${change.kind} ${displayPath(change.field)}`;
  if (change.kind === "add") return `${base}: ${compactValue(change.after)}`;
  if (change.kind === "remove") return `${base} (was ${compactValue(change.before)})`;
  return `${base}: ${compactValue(change.before)} -> ${compactValue(change.after)}`;
}

/** Change list on its own budget, with a count so an omitted tail is never
 * mistaken for the whole proposal. */
function changeLines(changes: readonly ConfigAgentChange[]): string[] {
  if (changes.length === 0) return [];
  const shown = changes.slice(0, MAX_CHANGE_LINES);
  const lines = ["变更：", ...shown.map((change) => `  ${changeLine(change)}`)];
  const omitted = changes.length - shown.length;
  if (omitted > 0) lines.push(`  ... 省略 ${omitted} 项变更`);
  return lines;
}

function warningLines(result: ConfigAgentCheckResult): string[] {
  const warnings = result.issues.filter((issue) => issue.severity === "warning");
  if (warnings.length === 0) return [];
  const shown = warnings.slice(0, MAX_WARNING_LINES);
  const lines = ["警告：", ...shown.map((warning) => `  ${warning.message}`)];
  const omitted = warnings.length - shown.length;
  if (omitted > 0) {
    lines.push(`  ... 省略 ${omitted} 条警告；工具结果的 issues 列表包含全部消息`);
  }
  return lines;
}

/** Probe scope and outcome. The denominator is what was requested, not what came
 * back: a transport that returned fewer outcomes must not read as a full pass. */
function probeLines(result: ConfigAgentCheckResult): string[] {
  const lines: string[] = [];
  if (result.probePlan && result.probePlan.length > 0) {
    const planned = result.liveProbe ? "实测目标" : "未运行实测";
    lines.push(`${planned}：${result.probePlan.length} 个模型，每个仅一次主探测，不回落会话 -- ${result.probePlan.join(", ")}`);
    lines.push(`  ${PROBE_RESOURCE_DISCLOSURE}`);
    // The consent dialog cannot afford this sentence: it renders above the model
    // list, where every extra line pushes real content off a small terminal. The
    // report has its own bounded budget, so the guarantee lives here.
    lines.push("  通过只描述该供应商当前状态，不构成后续承诺");
    if (!result.liveProbe) lines.push("  仅在用户同意后以 probe: true 运行；普通核对不发送任何请求");
  }
  // A skipped model was never asked, so it is neither a pass nor a failure.
  if (result.probeSkipped && result.probeSkipped.length > 0) {
    lines.push(`实测跳过：${result.probeSkipped.length} 个模型的供应商登录态在本会话无法解析 -- ${result.probeSkipped.map((entry) => entry.model).join(", ")}`);
    lines.push("  跳过不等于探测失败；这些模型未被请求");
  }
  // Failures only, plus a count. A succeeded probe carries no decision, and one
  // line per model would crowd out the change list above it.
  if (result.liveProbe) {
    const answered = result.liveProbe.filter((entry) => entry.status === "ok");
    const skipped = result.liveProbe.filter((entry) => entry.status === "skipped");
    const failed = result.liveProbe.filter((entry) => entry.status === "error" || entry.status === "timeout");
    const requested = result.probePlan?.length ?? result.liveProbe.length;
    lines.push(`实测（每个模型一次主探测）：${answered.length}/${requested} 已应答${skipped.length > 0 ? `，${skipped.length} 个跳过` : ""}${result.liveProbe.length < requested ? `，${requested - result.liveProbe.length} 个无结果上报` : ""}`);
    if (skipped.length > 0) lines.push(`  ${skipped.length} 个模型跳过：核对被取消，或模型未被请求；被取消的请求可能已经发出并计费`);
    if (result.liveProbe.length < requested) lines.push(`  请求了 ${requested - result.liveProbe.length} 个模型但没有结果；它们应视为未验证，而非通过`);
    lines.push(...failedProbeLines(failed));
  }
  return lines;
}

/** Failed probes only; their count is capped so the protected tail cannot grow
 * past the report budget, and the omission stays visible. */
function failedProbeLines(failed: readonly ConfigAgentProbeResult[]): string[] {
  const lines = failed.slice(0, MAX_PROBE_FAILURE_LINES).map((entry) => `  ${entry.model}：${entry.status}${entry.reason ? ` -- ${entry.reason}` : ""}`);
  const omitted = failed.length - MAX_PROBE_FAILURE_LINES;
  if (omitted > 0) lines.push(`  ... 省略 ${omitted} 条失败探测；工具结果的 liveProbe 列表包含全部结果`);
  return lines;
}

const MAX_VALUE_CHARS = 100;

function compactValue(value: unknown): string {
  if (value === undefined) return "";
  const text = JSON.stringify(value) ?? "";
  return text.length <= MAX_VALUE_CHARS ? text : `${text.slice(0, MAX_VALUE_CHARS - 3)}...`;
}

/**
 * The agent has to pass these digests back to apply, so the model-facing report
 * carries them in full even though the summary lines stay abbreviated.
 */
function digestLines(proposalDigest: string | null, guards: ConfigAgentGuards | null): string[] {
  if (!proposalDigest || !guards) return [];
  return [
    "应用摘要（原样回传）：",
    `  proposalDigest: ${proposalDigest}`,
    `  sourceDigest: ${guards.sourceDigest ?? "absent"}`,
    `  effectiveDigest: ${guards.effectiveDigest}`,
    `  catalogDigest: ${guards.catalogDigest}`,
    ...(guards.classifierRuntimeDigest ? [`  classifierRuntimeDigest: ${guards.classifierRuntimeDigest}`] : []),
  ];
}

function renderCheck(result: ConfigAgentCheckResult): string {
  const lines = [
    "--- 候选配置核对 ---",
    `状态：${result.status}`,
    `来源：${result.source} (${result.sourcePath})`,
    `提案摘要：${shortDigest(result.proposalDigest)}`,
  ];
  if (result.routingBefore?.classifier || result.routingAfter?.classifier) {
    const before = result.routingBefore?.classifier;
    const after = result.routingAfter?.classifier;
    const projected = after?.projected;
    lines.push(`分类链当前运行态：${before?.enabled ? "启用" : "停用"}（${before?.source ?? "未知"}）；配置=${before?.configuredEnabled ? "开" : "关"}；后端=${before?.backend ?? "auto"}；已加载代次=${before?.configGeneration ?? "未知"}`);
    if (projected) lines.push(`候选后的分类链运行态预测：${projected.enabled ? "启用" : "停用"}（${projected.source}）；配置=${projected.configuredEnabled ? "开" : "关"}；后端=${projected.backend ?? "auto"}`);
    if (before?.loadedConfigMatches === false) lines.push("当前已加载配置与磁盘生效层不一致；需 reload 才能激活磁盘改动");
    if (before?.runtimeStateIssue) lines.push(`运行态无效（${before.runtimeStateIssue}）；在修复并 reload 前，即使有会话覆盖，分类仍暂停`);
  }
  if (result.status === "usage" || result.status === "rejected") {
    lines.push("未写入任何内容");
    for (const issue of result.issues.filter((issue) => issue.severity === "error")) lines.push(`  错误：${issue.message}`);
    for (const note of result.notes) lines.push(`  ${note}`);
    return boundedWithTail(lines, [...warningLines(result), "------------------------------"]).join("\n");
  }
  lines.push(...economicTransitionLines(result.loadedEconomics, result.routingBefore?.economics, result.routingAfter?.economics, "候选"));
  // A deep-merged patch changes nested fields, so report those paths. The plan
  // computes this list from the same source pair as `changes`, so the two are
  // non-empty together.
  lines.push(...(result.nestedChanges.length === 0 ? ["变更：无"] : changeLines(result.nestedChanges)));
  lines.push("变更后的能力档：");
  for (const tier of result.routingAfter?.tiers ?? []) {
    lines.push(`  ${tier.tier}（${tier.strategy}）${tier.fallbackTiers ? ` 回退：[${tier.fallbackTiers.join(", ")}]` : ""}：${tier.pool.join(", ") || "空"}`);
  }
  if (result.references.length > 0) {
    lines.push("无法路由的模型池条目：");
    for (const reference of result.references) lines.push(`  ${reference.tier}：${reference.entry}（${reference.status}）`);
  }
  if (result.newlyEligibleModels.length > 0) lines.push(`新引用且可用的模型：${result.newlyEligibleModels.join(", ")}`);
  if (result.removedModels.length > 0) lines.push(`不再被任何能力档引用的模型：${result.removedModels.join(", ")}`);
  for (const note of result.notes) lines.push(`备注：${note}`);
  // Safety data is never truncated: a long change or tier list may not push the
  // warnings, probe scope, write eligibility, or apply digests out of the report.
  const tail = [
    ...warningLines(result),
    ...probeLines(result),
    `可写入：${result.writeEligible}`,
    ...(result.writeEligible ? digestLines(result.proposalDigest, result.guards) : []),
    "------------------------------",
  ];
  return boundedWithTail(lines, tail).join("\n");
}

function renderPreview(result: ConfigAgentPreviewResult): string {
  const lines = [
    "--- 候选配置离线预览 ---",
    `状态：${result.status}`,
    `来源：${result.source} (${result.sourcePath})`,
    `提案摘要：${shortDigest(result.proposalDigest)}`,
    `网络：${result.network}；提示词执行：${result.promptExecution}`,
  ];
  for (const issue of result.issues) lines.push(`  ${issue.severity}：${issue.message}`);
  if (result.status !== "ok") {
    for (const note of result.notes) lines.push(`  ${note}`);
    lines.push("-------------------------------------------");
    return bounded(lines).join("\n");
  }
  if (result.routing) {
    const classifier = result.routing.classifier;
    lines.push(`分类链运行态（已加载${classifier.configGeneration === undefined ? "" : `，代次 ${classifier.configGeneration}`}）：${classifier.enabled ? "启用" : "停用"}（${classifier.source}）；配置=${classifier.configuredEnabled ? "开" : "关"}；后端=${classifier.backend ?? "auto"}`);
    if (classifier.projected) lines.push(`分类链策略预测：运行态将为${classifier.projected.enabled ? "启用" : "停用"}（${classifier.projected.source}）；配置=${classifier.projected.configuredEnabled ? "开" : "关"}；后端=${classifier.projected.backend ?? "auto"}`);
    if (classifier.runtimeStateIssue) lines.push(`运行态无效（${classifier.runtimeStateIssue}）；在修复并 reload 前，即使有会话覆盖，分类仍暂停`);
  }
  lines.push(...economicTransitionLines(result.loadedEconomics, result.diskEconomics, result.routing?.economics, "候选"));
  lines.push("能力档分配（强制档位解析，确定性）：");
  for (const tier of result.tiers) {
    lines.push(`  请求 ${tier.requestedTier ?? tier.tier}（${tier.strategy}） -> ${tier.selectedTier ?? tier.tier}：${tier.selected ?? "未解析出模型"}`);
    lines.push(...dimoutPreviewLines(tier.dimout, true));
    if (tier.fallbackReason) lines.push(`    回退：${tier.fallbackReason}`);
    for (const excluded of tier.excluded) lines.push(`    排除：${excluded.model}（${excluded.exclusion}）`);
    if (tier.unknownUnavailable.length > 0) lines.push(`    已知但不可用：${tier.unknownUnavailable.join(", ")}`);
  }
  if (result.cases.length > 0) {
    lines.push("代表性提示词：");
    for (const entry of result.cases) {
      lines.push(`  "${entry.prompt.slice(0, 80)}" -> ${entry.decidedBy} / ${entry.confidence}：请求=${entry.tier ?? "无"}；选中=${entry.selected ? `${entry.selectedTier ?? "未知"} => ${entry.selected}` : "无"}`);
      lines.push(...dimoutPreviewLines(entry.dimout));
      if (entry.fallbackReason) lines.push(`    回退：${entry.fallbackReason}`);
      for (const excluded of entry.excluded) lines.push(`    排除：${excluded.model}（${excluded.exclusion}）`);
      if (entry.unavailable.length > 0) lines.push(`    已知但不可用：${entry.unavailable.join(", ")}`);
    }
  }
  const noteLines = result.notes.map((note) => `备注：${singleLine(note)}`);
  const tail = [...noteLines, ...digestLines(result.proposalDigest, result.guards), "-------------------------------------------"];
  return boundedWithTail(lines, tail).join("\n");
}

function dimoutPreviewLines(dimout: ConfigAgentPreviewResult["cases"][number]["dimout"], forced = false): string[] {
  if (!dimout) return [];
  const count = dimout.alternativeCount ?? 0;
  const alternatives = `${count} 个可选替代项`;
  const effect = dimout.status === "would_prefer"
    ? `已达压力阈值；${alternatives}；观察模式不改变选模`
    : dimout.status === "preferred"
      ? `已达压力阈值；选择池限制为 ${alternatives}`
      : `未应用（${dimout.reason.replaceAll("_", " ")}）`;
  return [`    Dimout：${effect}${forced ? "；强制档位清单绕过" : ""}`];
}

function renderApply(result: ConfigAgentApplyResult): string {
  const lines = [
    "--- 模型路由配置应用 ---",
    `状态：${result.status}`,
    ...(result.sourcePath ? [`来源：${result.source} (${result.sourcePath})`] : []),
    `已应用：${result.applied}；已重载：${result.reloaded}；已验证：${result.verified}`,
  ];
  if (result.reason) lines.push(`原因：${result.reason}`);
  lines.push(...changeLines(result.nestedChanges));
  if (result.routing) {
    const classifier = result.routing.classifier;
    lines.push(...economicModeLines(undefined, result.routing.economics, "", "写入后生效"));
    const tierLabel = result.reloaded && result.verified ? "当前生效默认能力档" : "磁盘生效默认能力档";
    lines.push(`${tierLabel}：${singleLine(result.routing.defaultTier ?? "无")}；能力档：${result.routing.tiers.map((tier) => singleLine(tier.tier)).join(", ") || "无"}`);
    lines.push(`分类链运行态（已加载${classifier.configGeneration === undefined ? "" : `，代次 ${classifier.configGeneration}`}）：${classifier.enabled ? "启用" : "停用"}（${classifier.source}）；配置=${classifier.configuredEnabled ? "开" : "关"}；后端=${classifier.backend ?? "auto"}`);
    if (classifier.projected) lines.push(`分类链策略预测：运行态将为${classifier.projected.enabled ? "启用" : "停用"}（${classifier.projected.source}）；配置=${classifier.projected.configuredEnabled ? "开" : "关"}；后端=${classifier.projected.backend ?? "auto"}`);
    if (classifier.loadedConfigMatches === false) lines.push("已加载配置与磁盘生效层不一致；运行中的扩展未激活这些改动");
    if (classifier.runtimeStateIssue) lines.push(`运行态无效（${classifier.runtimeStateIssue}）；在修复并 reload 前，即使有会话覆盖，分类仍暂停`);
  }
  const warnings = result.notes.filter((note) => note.startsWith("Warning: "));
  const tail = [
    ...result.notes.filter((note) => !note.startsWith("Warning: ")).map((note) => `备注：${singleLine(note)}`),
    ...warnings.slice(0, MAX_WARNING_LINES).map((note) => `备注：${singleLine(note)}`),
    ...(warnings.length > MAX_WARNING_LINES ? [`备注：省略 ${warnings.length - MAX_WARNING_LINES} 条警告；请查看结构化结果。`] : []),
    "----------------------------------",
  ];
  return boundedWithTail(lines, tail).join("\n");
}

export function reportText(result: ConfigAgentToolResult): string {
  switch (result.operation) {
    case "inspect": return renderInspect(result);
    case "check": return renderCheck(result);
    case "preview": return renderPreview(result);
    case "apply": return renderApply(result);
  }
}
