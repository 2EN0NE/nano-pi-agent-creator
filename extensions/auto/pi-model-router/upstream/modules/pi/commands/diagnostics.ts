import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BIFROST_JSON_PREFIX } from "../../../ui/preview-report.ts";
import { RUNTIME_STATE_HINT } from "../../../router-paths.ts";
import {
  inspectDiagnostics,
  safeInteractiveDiagnosticPath,
  validateDiagnostics,
  type AffinityInspectEvidence,
  type BifrostDiagnostic,
  type EconomicInspectEvidence,
  type InspectReport,
  type ReliabilityV2InspectEvidence,
  type ValidateDiagnosticsReport,
} from "../../../diagnostics.ts";
import { inspectDimoutFields } from "../../../modules/dimout/diagnostics.ts";
import type { DimoutPolicy } from "../../dimout/configuration.ts";
import type { EconomicDiagnostic } from "../../../economic-signals.ts";
import { effectiveWindowStamp } from "../../../modules/economics/immutability.ts";
import { dimoutRuleLine } from "../../../ui/dimout-diagnostics.ts";
import { formatDiagnosticTimestamp } from "../../../ui/format.ts";
import { showInspectView } from "../../../ui/inspect-view.ts";
import { affinityModeIsOff, resolvePiAffinityMode } from "../../affinity/mode.ts";
import { inspectAffinityFacts } from "../../affinity/evidence.ts";
import { isBifrostAuto } from "../../../virtual-model.ts";
import { ReliabilityV2StoreError } from "../../../reliability-v2-store.ts";
import { reliabilityView } from "../../../reliability.ts";
import { inspectReliabilityV2Facts } from "../../../reliability-v2-inspect.ts";
import { projectProviderCooldownsForRouting } from "../../../provider-cooldowns.ts";
import type { BifrostState } from "../state.ts";
import type { ClassifierEnablement } from "../../../runtime-state.ts";
import { classifierConflictNote, classifierEnablementFor, log, uiResult } from "./host-ops.ts";

// Pi adapter handlers for the diagnostics commands (/model-router validate|inspect).
// They own the host effects: capability probes, local sidecar reads, and result
// emission. Report builders stay with diagnostics.ts; routing and admission
// authority stay with their owners. (Split step from #525; previously inline
// in commands.ts. The classifier-status facts builder lives with the
// classifier family in classifier.ts; this module only reads enablement.)

/**
 * State the diagnostics handlers read; no writes, no install/init authority.
 * Top-level `Readonly<>` makes accidental assignment to a picked property a
 * compile error; nested objects (e.g. `state.config`) stay mutable by owner
 * convention, so treat this as a shallow guard, not deep immutability.
 */
export type DiagnosticsState = Readonly<Pick<
  BifrostState,
  | "config"
  | "enabled"
  | "pinned"
  | "economicPolicyValid"
  | "economicPolicy"
  | "economicSnapshot"
  | "economicDiagnostics"
  | "getAllowanceDiagnostics"
  | "dimoutPolicy"
  | "reliabilityV2Store"
  | "providerCooldownStore"
  | "lastRegistryRefreshAt"
  | "forceRegistryRefresh"
  | "bootstrapModelsInMemory"
  | "getAffinityAnchor"
  | "effectiveClassifierBackend"
  | "getClassifierEnablementForSession"
  | "getClassifierContextEvidence"
>>;

// -- Evidence probe ---------------------------------------------------------------

function inspectAffinity(
  state: DiagnosticsState,
  ctx: ExtensionContext,
): AffinityInspectEvidence | undefined {
  const surface = isBifrostAuto(ctx.model) && state.enabled && !state.pinned ? "auto" : "physical";
  const { mode, source } = resolvePiAffinityMode(state.config.affinity?.mode, surface);
  return inspectAffinityFacts(mode, source, affinityModeIsOff(mode) ? undefined : state.getAffinityAnchor?.(ctx));
}

function parseDiagnosticJsonFlag(
  args: string,
  command: "validate" | "inspect",
): boolean | undefined {
  const rest = args.slice(command.length).trim();
  if (!rest) return false;
  if (rest === "--json") return true;
  return undefined;
}

function inspectReliabilityV2(state: DiagnosticsState): ReliabilityV2InspectEvidence | undefined {
  const observationsEnabled = state.config.reliability?.observations?.enabled === true;
  try {
    if (!state.reliabilityV2Store)
      throw new ReliabilityV2StoreError("uninitialized_state", "unavailable");
    const snapshot = state.reliabilityV2Store.readSnapshot();
    return inspectReliabilityV2Facts(
      snapshot,
      observationsEnabled,
      state.config.reliability?.cooldownOnAllowanceExhausted ?? true,
    );
  } catch (error) {
    const code = error instanceof ReliabilityV2StoreError ? error.code : "state_unavailable";
    return {
      version: 2,
      status: "unavailable",
      observationsEnabled,
      cooldownOnAllowanceExhausted: state.config.reliability?.cooldownOnAllowanceExhausted ?? true,
      reasonCode: code,
    };
  }
}

function dimoutInspectLines(value?: EconomicInspectEvidence["dimout"]): string[] {
  if (!value) return [];
  const state = value.enabled ? "已启用" : "已关闭";
  const tiers = `${value.tierCount} 个已配置能力档`;
  const rules = value.enabled ? (value.rules ?? []).map((rule) => `  ${dimoutRuleLine(rule)}`) : [];
  return [`Dimout 降档偏好：${state}（${tiers}）· ${value.mode}（${value.modeSource}）`, ...rules];
}

/**
 * Compatibility export: this exact name/signature was exported from
 * `commands.ts` before the #525 diagnostics extraction and the package
 * wildcard export (`./*`) makes it reachable. Kept so existing importers
 * do not break; new code should call `inspectDimoutFields` directly.
 */
export function dimoutInspectFields(
  dimout: DimoutPolicy | undefined,
  state: DiagnosticsState,
  now: number,
  diagnostics: readonly EconomicDiagnostic[],
): Pick<EconomicInspectEvidence, "dimout"> {
  return inspectDimoutFields(dimout, state.economicPolicy, state.economicSnapshot, now, diagnostics);
}

type EconomicSignal = NonNullable<DiagnosticsState["economicSnapshot"]>["signals"][number];
type EconomicWindow = EconomicSignal["windows"][number];

function economicSourceFreshness(signal: EconomicSignal | undefined, now: number) {
  if (!signal) return "missing" as const;
  if (now < signal.observedAt) return "future" as const;
  if (signal.expiresAt <= now) return "expired" as const;
  return "current" as const;
}

function economicWindowApplicability(signal: EconomicSignal, window: EconomicWindow, now: number) {
  const stamp = effectiveWindowStamp(signal, window);
  if (now < stamp.observedAt) return "future" as const;
  if (stamp.expiresAt <= now) return "expired" as const;
  if (window.resetsAt !== undefined && window.resetsAt <= now) return "reset" as const;
  return "current" as const;
}

function inspectEconomicEvidence(state: DiagnosticsState, now = Date.now()): EconomicInspectEvidence {
  if (state.economicPolicyValid === false) return { mode: "invalid", sources: [], diagnostics: [] };
  if (!state.config.economics) return { mode: "off", sources: [], diagnostics: [] };
  const policy = state.economicPolicy;
  if (!policy) return { mode: "off", sources: [], diagnostics: [] };
  const diagnostics = state.getAllowanceDiagnostics?.() ?? state.economicDiagnostics ?? [];
  const signals = state.economicSnapshot?.signals ?? [];
  const sources = policy.sources.map((source) => {
    const signal = signals.find(
      (item) => item.sourceId === source.id && item.scopeRef === source.scopeRef,
    );
    const freshness = economicSourceFreshness(signal, now);
    const periods = signal
      ? signal.windows.map((window) => ({
          window: window.id,
          period: window.period.id,
          unit: window.unit,
          applicability: economicWindowApplicability(signal, window, now),
        }))
      : [];
    return {
      source: source.id,
      scope: source.scopeRef,
      authority: source.authority,
      freshness,
      ...(signal ? { observedAgeMs: Math.max(0, now - signal.observedAt) } : {}),
      periods,
    };
  });
  return {
    mode: policy.mode,
    ...inspectDimoutFields(
      state.dimoutPolicy,
      state.economicPolicy,
      state.economicSnapshot,
      now,
      diagnostics,
    ),
    sources,
    diagnostics: diagnostics.map((item) => ({
      code: item.code,
      severity: item.severity,
      ...(item.sourceId ? { source: item.sourceId } : {}),
      ...(item.scopeRef ? { scope: item.scopeRef } : {}),
    })),
  };
}

// -- Text rendering ---------------------------------------------------------------

function renderDiagnostic(item: BifrostDiagnostic): string {
  const fieldPath = safeInteractiveDiagnosticPath(item.path) ? `path=${item.path}` : "";
  const location = [
    fieldPath,
    item.tier ? `tier=${item.tier}` : "",
    item.entryIndex !== undefined ? `entry=${item.entryIndex}` : "",
    item.ruleIndex !== undefined ? `rule=${item.ruleIndex}` : "",
    item.model ? `model=${item.model}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `  ${item.severity} ${item.code}${location ? ` (${location})` : ""}: ${item.repair}`;
}

function diagnosticHeaderLines(
  report: ValidateDiagnosticsReport | InspectReport,
): string[] {
  const lines = [
    report.kind === "validation"
      ? "--- 校验（已加载生效配置） ---"
      : "--- 检视（本地快照） ---",
  ];
  if (report.kind === "validation") {
    lines.push("配置来源：已加载生效配置（编辑配置文件后请运行 /model-router reload）");
  }
  const classifier = report.classifier;
  const backend = classifier.backend ? `; backend=${classifier.backend}` : "";
  const configured = classifier.configuredEnabled ? "on" : "off";
  lines.push(
    `判定运行时：${classifier.enabled ? "已启用" : "已禁用"}（${classifier.source}）；` +
      `配置=${configured}；就绪=${classifier.readiness}${backend}`,
  );
  if (classifier.legacyConflict) {
    const conflict = classifier.legacyConflict;
    const note = classifierConflictNote(conflict, classifier.source);
    lines.push(
      `判定冲突：saved=${conflict.saved}，configured=${conflict.configured}；${note}`,
    );
  }
  if (classifier.runtimeStateIssue) {
    lines.push(
      `判定运行时状态无效（${classifier.runtimeStateIssue}）；档位判定默认暂停。` +
        `请修复 ${RUNTIME_STATE_HINT}：须为 JSON 对象，若含 enabled 与 classifierEnabled 字段须为布尔值。` +
        `然后运行 /model-router reload。`,
    );
  }
  for (const error of report.classifier.errors) lines.push(`判定错误：${error}`);
  return lines;
}

function tierCandidateLines(report: InspectReport): string[] {
  const lines: string[] = [];
  for (const tier of report.tiers) {
    lines.push(`${tier.tier}：${tier.configuredEntryCount} 个配置项`);
    for (const candidate of tier.candidates) {
      const evidence = candidate.failureEvidence;
      const failure = evidence
        ? `，最近失败=${evidence.category}，证据=${evidence.evidence}，范围=${evidence.scope}`
        : "";
      const openUntil =
        candidate.openUntil === undefined ? "" : `，打开至 ${formatDiagnosticTimestamp(candidate.openUntil)}`;
      lines.push(
        `  ${candidate.model}：可用=${candidate.available}，凭据=${candidate.auth}，` +
          `健康熔断=${candidate.circuit}${openUntil}${failure}`,
      );
    }
  }
  return lines;
}

/**
 * Append lines without spreading: a spread passes every line as a separate
 * argument and throws RangeError past the engine argument limit on large
 * reports; the loop form has no such bound.
 */
function pushLines(target: string[], lines: string[]): void {
  for (const line of lines) target.push(line);
}

function economicsReportLines(report: InspectReport): string[] {
  const lines: string[] = [];
  if (report.economics) {
    lines.push(`预留策略：${report.economics.mode}`);
    pushLines(lines, dimoutInspectLines(report.economics.dimout));
    for (const source of report.economics.sources) {
      const age = source.observedAgeMs === undefined ? "" : ` 年龄=${source.observedAgeMs}ms`;
      const periods =
        source.periods
          .map((period) => `${period.window}:${period.period}(${period.applicability})`)
          .join(", ") || "无";
      lines.push(
        `  来源=${source.source} 范围=${source.scope} 权威=${source.authority} ` +
          `新鲜度=${source.freshness}${age} 周期=${periods}`,
      );
    }
    for (const diagnostic of report.economics.diagnostics) {
      const origin =
        (diagnostic.source ? ` 来源=${diagnostic.source}` : "") +
        (diagnostic.scope ? ` 范围=${diagnostic.scope}` : "");
      lines.push(`  ${diagnostic.severity} ${diagnostic.code}${origin}`);
    }
  }
  return lines;
}

/** Observations beyond this count are summarized, matching the producer's slice cap. */
const RELIABILITY_V2_OBSERVATION_DISPLAY_LIMIT = 200;

function reliabilityV2ScopeLines(reliability: NonNullable<InspectReport["reliabilityV2"]>): string[] {
  const lines: string[] = [];
  if (reliability.reasonCode) lines.push(`  原因=${reliability.reasonCode}`);
  for (const scope of reliability.scopes ?? []) {
    const openUntil =
      scope.openUntil === undefined ? "" : ` 打开至=${formatDiagnosticTimestamp(scope.openUntil)}`;
    lines.push(
      `  模型=${scope.model} 代次=${scope.generation} ` +
        `最近失败=${scope.recentFailureCount}${openUntil}`,
    );
  }
  for (const observation of reliability.observations ?? []) {
    const retryAt =
      observation.retryAt === undefined ? "" : ` 重试于=${formatDiagnosticTimestamp(observation.retryAt)}`;
    const observedAt = formatDiagnosticTimestamp(observation.observedAt);
    lines.push(
      `  观测 模型=${observation.model} 类别=${observation.category} ` +
        `证据=${observation.categoryEvidence} 于=${observedAt}${retryAt} ` +
        `来源=${observation.source}`,
    );
  }
  if ((reliability.observationCount ?? 0) > RELIABILITY_V2_OBSERVATION_DISPLAY_LIMIT)
    lines.push(
      `  … 另有 ${reliability.observationCount! - RELIABILITY_V2_OBSERVATION_DISPLAY_LIMIT} 条观测`,
    );
  return lines;
}

function reliabilityV2ReportLines(report: InspectReport): string[] {
  const lines: string[] = [];
  if (report.reliabilityV2) {
    const reliability = report.reliabilityV2;
    const revision = reliability.revision === undefined ? "" : ` revision=${reliability.revision}`;
    const observations = reliability.observationsEnabled ? "开启" : "关闭";
    const allowanceCooldown = reliability.cooldownOnAllowanceExhausted ? "开启" : "关闭";
    lines.push(
      `健康熔断 v2：${reliability.status}${revision} 观测=${observations} ` +
        `额度冷却=${allowanceCooldown}`,
    );
    pushLines(lines, reliabilityV2ScopeLines(reliability));
  }
  return lines;
}

function affinityReportLines(report: InspectReport): string[] {
  const lines: string[] = [];
  if (report.affinity) {
    lines.push(
      `亲和：${report.affinity.mode}（${report.affinity.status}；来源=${report.affinity.source}）`,
    );
    if (report.affinity.anchor) {
      const anchor = report.affinity.anchor;
      lines.push(
        `  最近成功 模型=${anchor.model} 供应商=${anchor.provider} ` +
          `于=${anchor.lastSuccessfulAt} 年龄=${anchor.ageMs}ms`,
      );
    }
  }
  return lines;
}

function classifierContextLines(report: InspectReport): string[] {
  const lines: string[] = [];
  for (const evidence of report.classifierContext ?? []) {
    lines.push(evidence.source + "：" + evidence.status + (evidence.reason ? "（" + evidence.reason + "）" : ""));
    for (const [key, value] of Object.entries(evidence.facts ?? {})) lines.push("  " + key + ": " + value);
  }
  return lines;
}

function renderDiagnosticLines(
  report:
    | ValidateDiagnosticsReport
    | InspectReport,
): string[] {
  const lines = [...diagnosticHeaderLines(report)];
  if (report.kind === "inspection") {
    lines.push(`观测时间：${formatDiagnosticTimestamp(report.observedAt)}`);
    lines.push(
      `模型目录：已知 ${report.registry.knownModelCount}，可用 ${report.registry.availableModelCount}`,
    );
    const policy = report.reliabilityPolicy;
    lines.push(
      `健康熔断策略：${policy.enabled ? "已启用" : "已禁用"}；` +
        `用量/账单冷却=${policy.cooldownOnAllowanceExhausted ? "开启" : "关闭"} ` +
        `（范围：${policy.allowanceCooldownScope}）；` +
        `供应商限流节流=开启`,
    );
    if (report.registry.bifrostLastRefreshAgeMs !== undefined) {
      lines.push(
        `模型路由上次刷新模型目录距今：${report.registry.bifrostLastRefreshAgeMs} ms`,
      );
    }
    lines.push(
      `模型目录刷新阈值：${report.registry.bifrostRegistryRefreshTtlMs / 1000}s`,
    );
    if (report.registry.forceRegistryRefresh) {
      lines.push("模型目录：需要刷新");
    }
    pushLines(lines, tierCandidateLines(report));
    pushLines(lines, economicsReportLines(report));
    pushLines(lines, reliabilityV2ReportLines(report));
    pushLines(lines, affinityReportLines(report));
    pushLines(lines, classifierContextLines(report));
  }
  if (report.diagnostics.length === 0) lines.push("诊断：无");
  else lines.push("诊断：", ...report.diagnostics.map(renderDiagnostic));
  lines.push("----------------");
  return lines;
}

type ReliabilityState = import("../../../reliability.ts").ReliabilityState;

// -- Report assembly ---------------------------------------------------------------

function withProviderCooldowns(
  ctx: ExtensionContext,
  state: DiagnosticsState,
  reliabilityState: ReliabilityState,
): ReliabilityState {
  const store = state.providerCooldownStore;
  if (!store) return reliabilityState;
  try {
    const registryModels =
      typeof ctx.modelRegistry.getAll === "function"
        ? ctx.modelRegistry.getAll()
        : ctx.modelRegistry.getAvailable();
    return projectProviderCooldownsForRouting(
      reliabilityState,
      store,
      registryModels,
      state.config.reliability?.cooldownOnAllowanceExhausted !== false &&
        state.config.reliability?.allowanceCooldownScope !== "model",
    );
  } catch {
    /* provider state is local-only; an unreadable sidecar adds no health evidence */
    return reliabilityState;
  }
}

function projectedReliabilityState(
  command: "validate" | "inspect",
  ctx: ExtensionContext,
  state: DiagnosticsState,
) {
  let reliabilityState = reliabilityView(state.reliabilityV2Store, state.config.reliability);
  if (
    command === "inspect" &&
    state.enabled &&
    state.config.reliability?.enabled !== false &&
    state.providerCooldownStore
  ) {
    reliabilityState = withProviderCooldowns(ctx, state, reliabilityState);
  }
  return reliabilityState;
}

function buildDiagnosticsReport(
  command: "validate" | "inspect",
  ctx: ExtensionContext,
  state: DiagnosticsState,
  reliabilityState: ReliabilityState,
  classifierRuntime: ClassifierEnablement,
  affinityEvidence: AffinityInspectEvidence | undefined,
  v2Evidence: ReliabilityV2InspectEvidence | undefined,
) {
  const classifierFields = {
    classifierEnabled: classifierRuntime.enabled,
    classifierEnablementSource: classifierRuntime.source,
    ...(classifierRuntime.legacyConflict
      ? { classifierConflict: classifierRuntime.legacyConflict }
      : {}),
    ...(classifierRuntime.runtimeStateIssue
      ? { classifierRuntimeStateIssue: classifierRuntime.runtimeStateIssue }
      : {}),
  };
  return command === "validate"
    ? validateDiagnostics({
        config: state.config,
        registry: ctx.modelRegistry,
        effectiveClassifierBackend: state.effectiveClassifierBackend(state.config, ctx).backend,
        ...classifierFields,
      })
    : {
        ...inspectDiagnostics({
          config: state.config,
          registry: ctx.modelRegistry,
          reliabilityState,
          reliabilityConfig: state.config.reliability,
          lastRegistryRefreshAt: state.lastRegistryRefreshAt,
          forceRegistryRefresh: state.forceRegistryRefresh === true,
          effectiveClassifierBackend: state.effectiveClassifierBackend(state.config, ctx).backend,
          ...classifierFields,
        }),
        classifierContext: state.getClassifierContextEvidence?.(ctx),
        economics: inspectEconomicEvidence(state),
        ...(affinityEvidence ? { affinity: affinityEvidence } : {}),
        ...(v2Evidence ? { reliabilityV2: v2Evidence } : {}),
        modelPoolSource: state.bootstrapModelsInMemory
          ? "session_catalog_in_memory" as const
          : "configured" as const,
      };
}

export async function handleDiagnosticsCommand(
  command: "validate" | "inspect",
  args: string,
  ctx: ExtensionContext,
  state: DiagnosticsState,
): Promise<void> {
  const json = parseDiagnosticJsonFlag(args, command);
  if (json === undefined) {
    log(ctx, `用法：/model-router ${command} [--json]`, "warning");
    return;
  }
  const v2Evidence = command === "inspect" ? inspectReliabilityV2(state) : undefined;
  const reliabilityState = projectedReliabilityState(command, ctx, state);
  const affinityEvidence = command === "inspect" ? inspectAffinity(state, ctx) : undefined;
  const classifierRuntime = classifierEnablementFor(state, ctx);
  const report = buildDiagnosticsReport(
    command,
    ctx,
    state,
    reliabilityState,
    classifierRuntime,
    affinityEvidence,
    v2Evidence,
  );
  if (json) {
    console.error(`${BIFROST_JSON_PREFIX}${JSON.stringify(report)}`);
    return;
  }
  const lines = renderDiagnosticLines(report);
  if (command === "inspect")
    lines.splice(
      -1,
      0,
      `模型池来源：${state.bootstrapModelsInMemory
        ? "Pi 内存目录（运行 /model-router init 可刷新并保存）"
        : "配置"}`,
    );
  if (report.kind === "inspection" && await showInspectView(ctx, report, state.config)) return;
  await uiResult(ctx, `模型路由 ${command}`, lines);
}
