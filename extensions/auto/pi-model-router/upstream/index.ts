import { logError, logRouteStage, logWarn } from "./logging.ts";
import { budgetDowngradeTier, budgetNoticeText, clearPendingClassifierCost, configureBudgetRuntime, currentBudgetSnapshot, markDegradedNotified, noteClassifierCost, recordBudgetTurn, sessionKeyOf, shouldEmitBudgetWarn } from "./budget-runtime.ts";
import { AB_SUMMARY_UNAVAILABLE_LINES, abSummaryLines, collectTuningSuggestions, hasLabExperimentManager, loadTuningState, rememberPendingSuggestions, saveTuningState, tuningSuggestionLines } from "./ab-insights.ts";
import { askPoolJudgment, poolCandidates, resolvePoolJudgmentVersion, POOL_CAPABILITY, POOL_TIMEOUT_MS } from "./pool-judgment.ts";
import { appendDecision, decisionIdOf, readRecentDecisions, recordNotOptedIn, recordOutcome, recordPausedByPreset, recordRouteDecision, recordStateTransition, resetStateTransitions, ROUTING_DECISION_KINDS, type OutcomeUsage } from "./router-decisions.ts";
import { openRouterPanel, type PanelClassifierView, type PanelData, type PanelConfigView, type PoolTier, type RouterPanelView } from "./router-panel.ts";
import { applyPanelConfigMutation, panelCatalogModels } from "./modules/pi/commands/panel-config.ts";
import { RUNTIME_STATE_HINT, runtimeFile } from "./router-paths.ts";
import { generateClassifierCriteria, loadModelProfiles, matchedPromptBoosts } from "./model-profiles.ts";
import { effectiveStrategyArm, strategyArmFor, type EffectiveStrategyArm } from "./experiment-arms.ts";
import { resolveClassifierTakeover } from "./classifier-takeover.ts";
import { createClassifierDecisionGate } from "./classifier-decision-gate.ts";
import { inspectDimoutFields } from "./modules/dimout/diagnostics.ts";
import { createDiagnosticsTool } from "./modules/pi/tools/diagnostics-tool.ts";
import { registerBifrostNotices } from "./ui/notice.ts";
import { createDimoutObservations } from "./runtime-dimout-observation.ts";
import { createActiveAllowanceAcquisition, type ActiveAllowanceBinding, type ActiveAllowanceResult } from "./modules/allowance-acquisition/pi/acquisition.ts";
import { configuredModelIds, usageProviders } from "./modules/allowance-acquisition/pi/providers.ts";
import type { ExtensionAPI, ExtensionContext, TurnEndEvent, AgentBeforeSettleEvent, SessionMessageEntry, ModelRouteRequest, InputEvent, InputEventResult } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, getAgentDir, readStoredCredential } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { classifyWithLLM as invokeClassifier } from "./classifier.ts";
import { classifierCacheEnabled, classifierCacheKey, boundedClassifierPrompt, directStagePlan } from "./classifier-semantics.ts";
import { ClassifierMetricsStore, classifierMetricsEnabled } from "./classifier-metrics.ts";
import {
  buildRouteDecisionSummary,
  createPipeline,
  type ClassifierModelRef,
  type PipelineDeps,
  type ClassificationPipeline,
  type ClassifyOptions,
  type DirectClassifierAttempt,
  type DirectClassifierObservation,
  type ClassificationResult,
  type RouteDecisionSummary,
} from "./classification-pipeline.ts";
import type { ClassificationJudgment } from "./classifier-backends.ts";
import type { TypeSafeObservation } from "./classifier-metrics.ts";
import {
  cachePath,
  lookupCache,
  touchCacheEntry,
  loadCache,
  saveCache,
  updateCache,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_THRESHOLD,
  DEFAULT_TTL_HOURS,
  type CacheEntry,
} from "./cache.ts";
import {
  configHasNoPools,
  BUNDLED_PUBLIC_INIT_DEFAULTS,
  DEFAULT_CLASSIFIER_CRITERIA,
  validateConfig,
  hasExplicitTierPolicy,
  hasExplicitTierPolicies,
  hasClassifierConfigErrors,
  classifierConfigErrors,
  mergeConfig,
  validateTierPolicyConfig,
  validateEconomicConfig,
  type BifrostConfig,
} from "./config.ts";
import { configLayerPaths, loadConfigForReload, loadRulePolicy } from "./config-load.ts";
import {
  resolveConfiguredTier,
  findCandidates,
  lastModelFallbackAllowed,
  modelKey,
  type ConfiguredTierResolution,
  type RoutedModelResolution,
  type SkippedCandidate,
  type AffinityRoutingContext,
} from "./routing.ts";
import { checkProviderScope, compileRoutingScope } from "./routing-scope.ts";
import { reconcileComposedEconomics } from "./economic-composition.ts";
import { registerDimoutRuntimeSources, publishDimoutRuntimeEvidence, describeAllowanceScopes, recordAllowanceAttempt, allowanceScopeReason, retireDimoutRuntimeSources, runtimeAllowanceScopeBlocker } from "./runtime-allowance-composition.ts";
import { emptyEconomicSnapshot, evaluateReserves, hasHardEconomicAdmission } from "./economic-signals.ts";
import { effectiveWindowStamp, isRuntimeEconomicSignal, isRuntimeEconomicSource, runtimeAllowanceBinding } from "./modules/economics/immutability.ts";
import type { ReliabilityV2Store } from "./reliability-v2-store.ts";
import { getCircuitState, nativeFailoverEnabled, reliabilityView, reliabilityViewWithIssue } from "./reliability.ts";
import { projectReliabilityV2ForRouting } from "./reliability-v2-routing.ts";
import { projectProviderCooldownsForRouting, type ProviderTrialClaim } from "./provider-cooldowns.ts";
import { hasExplicit429StatusText, normalizeFailureObservation, providerPauseIntent, runtimeAllowanceEvidence, type ProviderPauseIntent } from "./failure-observations.ts";
import { createRuntimeAffinityStore, type RuntimeAffinitySuccessProof, type RuntimeAffinityStore } from "./runtime-affinity.ts";
import { affinityObservationEnabled, affinityRetentionEnabled, resolvePiAffinityMode } from "./modules/affinity/mode.ts";
import type { AffinityAnchor } from "./modules/affinity/observation.ts";
import {
  AutoDispatchReceiptBook,
  createReliabilityV2Store,
  createProviderCooldownStore,
  healCorruptReliabilityV2,
  reliabilityV2Config,
  serializeReceiptOperation,
  V2_LEASE_TTL_MS,
  V2_RENEW_INTERVAL_MS,
  V2_MAX_DISPATCH_LIFETIME_MS,
  type AutoDispatchReceipt,
} from "./runtime-reliability-v2.ts";
import { loadRuntimeState, resolveClassifierEnablement, runtimeStatePath, saveRuntimeState, isPassiveModelSelection, createSelfSelectTracker } from "./runtime-state.ts";
import { createCommandRouter, getBifrostCommandCompletions, reloadBifrostConfig, runBifrostCommand, log, uiBusy, uiDone, syncBifrostModeStatus, clearBifrostWidgets, type BifrostState } from "./commands.ts";
import { handleModeOff, handleModeOn, handleModePin, handleModeUnpin } from "./modules/pi/commands/session.ts";
import { configAgentConfigDigest, createBifrostConfigTool, resolveProviderAuth, summarizeEconomicConfig } from "./config-agent.ts";
import { reportText } from "./config-agent-report.ts";
import { renderConfigAgentResult } from "./config-agent-renderer.ts";
import { setupDebug, debug, debugMeasure, isDebugEnabled, withDebugRequest, flushDebug } from "./debug.ts";
import { parseInlineOverride } from "./inline-override.ts";
import { BIFROST_AUTO_ID, BIFROST_AUTO_PROVIDER, isBifrostAuto, isVirtualModel } from "./virtual-model.ts";
import { getCostReportData } from "./cost-report.ts";
import { presetTakesOverModel, readPresetState } from "./preset-bridge.ts";
import { isOptedIn, writeOptIn } from "./opt-in.ts";
import { createDispatchOwnership, RuntimeReliabilityTracker, allowancePauseNotice, ProviderAdmissionBlocked, providerAdmissionNotice, providerBlockState } from "./runtime-reliability.ts";
import { VirtualOverride } from "./virtual-override.ts";
import { createVirtualRoute, noModelError, poolProblem } from "./virtual-routing.ts";
import { provesNativeRetryLineage, type RetryLineageFact } from "./failover.ts";
import { CLASSIFIER_BACKEND_IDS, TYPE_SAFE_API_KEY_ENV } from "./classifier-backends.ts";
import { createTypeSafeClassifier, resolveTypeSafeApiKey, type TypeSafeContext } from "./typesafe-classifier.ts";
import { createPiClassifierContext, observedClassifierSessionId } from "./modules/pi/classifier-context.ts";
import { createPiNativeClassifier, piClassificationSupported, type PiClassifierRegistry } from "./classifier-pi-native.ts";
import { collectDetectionFacts, createDetectionEngine, createDetectionNoticeGate, effectiveBackendOf, piNativeCredentialMissing, selectEffectiveBackend, type EffectiveBackend } from "./classifier-detection.ts";
import {
  REGISTRY_REFRESH_TTL_MS,
  setBifrostStatus,
  setBifrostWorkingMessage,
  shouldRefreshRegistry,
} from "./ux-status.ts";
import { projectProviderRefreshEvidence, waitForRegistryRefresh } from "./registry-refresh.ts";
import { buildBootstrapPools, canBootstrapModels, hasBlockingRuntimePreferences, hasExplicitExtensionRoutingFile, hasUserBootstrapFiles, serializeBootstrapConfig } from "./auto-setup.ts";
import { buildInitOwnershipReceipt } from "./reconciliation-command.ts";
import { applyReconciliationTransaction } from "./reconciliation-store.ts";
import { probeOptionsFromConfig, readRecentCompleteProbeReportCacheHit, runProbe } from "./probe.ts";

type IdentityObject = object;


interface DebugCorrelationState {
  readonly id: string;
  readonly turns: WeakMap<object, string>;
}

let debugRunCorrelationId: string | undefined;
let debugSessionCorrelations: WeakMap<object, DebugCorrelationState> | undefined;
const classifierNoticeStates = new WeakMap<object, Map<string, { readonly binding: string; readonly stateKey: string }>>();
const MAX_LOGGABLE_CIRCUIT_EPOCH = 8_640_000_000_000_000;

function classifierOutcomeLabel(outcome: TypeSafeObservation["outcome"]): string {
  switch (outcome) {
    case "timeout": return "timed out";
    case "network": return "could not connect";
    case "auth": return "was rejected by authentication";
    case "rate_limited": return "was rate limited";
    case "http": return "returned an HTTP error";
    case "invalid_response": return "returned an invalid response";
    case "low_confidence": return "did not meet its confidence threshold";
    case "missing_key": return "has no configured credential";
    case "missing_catalog": return "has no available classifier model";
    case "unsupported": return "is unsupported in this environment";
    case "circuit_open": return "is temporarily disabled by its circuit breaker";
    case "aborted": return "was cancelled";
    case "context_denied": return "was denied before sending";
    case "success": return "completed successfully";
  }
}

function classifierAttemptSummary(
  attempt: ClassificationResult["classifierAttempt"],
): string | undefined {
  if (!attempt) return undefined;

  const backend = attempt.backend === "typesafe" ? "TypeSafe" : "Pi-native";
  const outcome = attempt.outcome === "success"
    ? "returned no usable tier"
    : attempt.outcome.replaceAll("_", " ");
  return `${backend} ${outcome}`;
}

function autoRouteClassificationLabel(
  result: ClassificationResult,
  configuredFallback: "prompt" | "regex" | undefined,
): string {
  if (result.kind === "unclassified") {
    return "fallback: no tier selected";
  }

  const attempt = result.classifierAttempt;
  const cause = classifierAttemptSummary(attempt);
  const prefix = cause ? `fallback: ${cause} → ` : "fallback: ";
  const regexPrefix = configuredFallback === "prompt"
    ? `${prefix}prompt fallback did not select a tier → `
    : prefix;

  if (result.kind === "classified") {
    if (attempt?.fallbackKind === "regex") {
      return `${regexPrefix}regex matched`;
    }

    if (attempt?.fallbackKind === "prompt") {
      const model = attempt.fallbackModel;
      return `${prefix}prompt classifier${model ? ` (${model})` : ""}`;
    }

    return result.source;
  }

  if (attempt?.fallbackKind === "default") {
    return `${regexPrefix}regex no match → default ${result.tier}`;
  }

  return `${prefix}default ${result.tier}`;
}

function hasRecentCompleteFailedProbeReport(path: string, catalog: readonly Model<Api>[]): boolean {
  const report = readRecentCompleteProbeReportCacheHit(path, catalog);
  return !!report && report.results.every((result) => result.status === "error" || result.status === "timeout");
}

function classifierFallbackLabel(result: ClassificationResult): string {
  const attempt = result.classifierAttempt;
  switch (attempt?.fallbackKind) {
    case "prompt": return `the prompt classifier${attempt.fallbackModel ? ` (${attempt.fallbackModel})` : ""}`;
    case "regex": return "regex routing";
    case "default": return "the configured default tier";
    default: return "no configured tier matched";
  }
}

function reportClassifierAttempt(
  ctx: ExtensionContext,
  result: ClassificationResult,
  turn?: IdentityObject,
  requestCorrelationId?: string,
): void {
  try {
    const attempt = result.classifierAttempt;
    // ADR-0193 D1：本回合已知判定费用并入预算账本（未知 → 记 null，由 turn_end 计入 unknown）。
    if (attempt) noteClassifierCost(ctx, attempt.fallbackKind === "prompt" ? null : attempt.costUsd ?? null);
    if (!attempt) {
      if (result.kind === "classified" && result.source === "classifier" && result.judgment?.backend === "prompt") {
        const recovered = classifierNoticeStates.get(ctx.sessionManager)?.delete("pipeline") ?? false;
        if (recovered) {
          debugLifecycle("classifier", "budget_recovered", ctx.sessionManager, turn, {
            request_correlation_id: requestCorrelationId ?? null,
            backend: "prompt",
          });
        }
      }
      if (result.classificationOutcome !== "deadline") return;
      let states = classifierNoticeStates.get(ctx.sessionManager);
      if (!states) {
        states = new Map();
        classifierNoticeStates.set(ctx.sessionManager, states);
      }
      debugLifecycle("classifier", "budget_expired", ctx.sessionManager, turn, {
        request_correlation_id: requestCorrelationId ?? null,
        fallback: result.kind === "unclassified" ? "none" : result.kind === "fallback" ? "default" : result.source === "regex" ? "regex" : "none",
      });
      if (states.get("pipeline")?.stateKey === "deadline") return;
      states.set("pipeline", { binding: "pipeline", stateKey: "deadline" });
      const routeMessage = result.kind === "unclassified"
        ? "No tier was selected; select a tier/model or adjust routing rules."
        : `Using ${result.kind === "fallback" ? "the configured default tier" : "local routing"}. Routing is still active.`;
      log(ctx, `Bifrost classifier time budget expired. ${routeMessage}`, "warning");
      return;
    }
    const meta = {
      request_correlation_id: requestCorrelationId ?? null,
      backend: attempt.backend,
      outcome: attempt.outcome,
      ...(attempt.model ? { model: attempt.model } : {}),
      fallback: attempt.fallbackKind,
      ...(attempt.fallbackModel ? { fallback_model: attempt.fallbackModel } : {}),
      ...(attempt.circuitOpenUntil ? { circuit_open_until: attempt.circuitOpenUntil } : {}),
      ...(result.classificationOutcome === "deadline" ? { classification_outcome: "deadline" } : {}),
    };
    debugLifecycle("classifier", "attempt_outcome", ctx.sessionManager, turn, meta);
    if (result.classificationOutcome === "deadline") {
      debugLifecycle("classifier", "budget_expired", ctx.sessionManager, turn, {
        ...meta,
        budget_scope: "total_classifier",
      });
    }

    let states = classifierNoticeStates.get(ctx.sessionManager);
    if (!states) {
      states = new Map();
      classifierNoticeStates.set(ctx.sessionManager, states);
    }
    const binding = `${attempt.backend}:${attempt.model ?? "unknown"}`;
    if (attempt.outcome === "success") {
      const recoveredBackend = states.delete(attempt.backend);
      const recoveredPipeline = states.delete("pipeline");
      const recovered = recoveredBackend || recoveredPipeline;
      if (recovered) {
        debugLifecycle("classifier", "recovered", ctx.sessionManager, turn, {
          request_correlation_id: requestCorrelationId ?? null,
          backend: attempt.backend,
          ...(attempt.model ? { model: attempt.model } : {}),
        });
        log(ctx, `Bifrost: ${attempt.backend} classifier recovered${attempt.model ? ` (${attempt.model})` : ""}.`);
      }
      return;
    }

    if (attempt.outcome === "aborted") return;
    const openUntil = attempt.circuitOpenUntil;
    const validOpenUntil = Number.isSafeInteger(openUntil) && (openUntil ?? 0) <= MAX_LOGGABLE_CIRCUIT_EPOCH && (openUntil ?? 0) > Date.now();
    const stateKey = validOpenUntil
      ? `open:${openUntil}`
      : `outcome:${attempt.outcome}`;
    const noticeStateKey = `${stateKey}${result.classificationOutcome === "deadline" ? ":deadline" : ""}`;
    const previous = states.get(attempt.backend);
    if (previous?.binding === binding && previous.stateKey === noticeStateKey) return;
    states.set(attempt.backend, { binding, stateKey: noticeStateKey });

    const circuitMessage = validOpenUntil
      ? ` Its model-only circuit is open until ${new Date(openUntil!).toISOString()}.`
      : "";
    debugLifecycle("classifier", "degraded", ctx.sessionManager, turn, meta);
    const routeMessage = attempt.fallbackKind === "none"
      ? `No tier was selected; ${classifierFallbackLabel(result)}. Select a tier/model or adjust routing rules.`
      : `Using ${classifierFallbackLabel(result)}. Routing is still active.`;
    const budgetMessage = result.classificationOutcome === "deadline" ? " The total classifier time budget expired." : "";
    log(ctx, `Bifrost: ${attempt.backend} classifier ${classifierOutcomeLabel(attempt.outcome)}${attempt.model ? ` (${attempt.model})` : ""}. ${routeMessage}${budgetMessage}${circuitMessage}`, "warning");
  } catch {
    // Warning and telemetry failures must never affect a route or input action.
  }
}

function debugCorrelation(session?: IdentityObject, turn?: IdentityObject): Record<string, string> | undefined {
  if (!isDebugEnabled()) return undefined;
  debugRunCorrelationId ??= randomUUID();
  const correlation: Record<string, string> = { run_correlation_id: debugRunCorrelationId };
  if (!session) return correlation;
  debugSessionCorrelations ??= new WeakMap();
  let sessionState = debugSessionCorrelations.get(session);
  if (!sessionState) {
    sessionState = { id: randomUUID(), turns: new WeakMap() };
    debugSessionCorrelations.set(session, sessionState);
  }
  correlation.session_correlation_id = sessionState.id;
  if (turn) {
    let turnId = sessionState.turns.get(turn);
    if (!turnId) {
      turnId = randomUUID();
      sessionState.turns.set(turn, turnId);
    }
    correlation.turn_correlation_id = turnId;
  }
  return correlation;
}

function debugLifecycle(
  module: string,
  event: string,
  session: IdentityObject | undefined,
  turn: IdentityObject | undefined,
  meta: Record<string, unknown>,
): void {
  try {
    const correlation = debugCorrelation(session, turn);
    if (!correlation) return;
    debug(module, event, { ...correlation, ...meta });
  } catch { /* optional observability must not change routing */ }
}

// ── Pipeline builder (composition root) ────────────────────────

function lastDispatchedPhysical(ctx: ExtensionContext): Model<Api> | undefined {
  for (const entry of ctx.sessionManager.getBranch().slice().reverse()) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    // Defense in depth: assistant messages record physical dispatches only
    // (a virtual model never reaches a provider), but never trust identity
    // bookkeeping when choosing a model to activate.
    if (isVirtualModel(entry.message)) continue;
    const model = ctx.modelRegistry.find(entry.message.provider, entry.message.model);
    if (model && !isVirtualModel(model)) return model;
  }
  return undefined;
}

function readEditorText(ctx: ExtensionContext): string | undefined {
  if (ctx.mode !== "tui" || !ctx.hasUI) return undefined;
  try {
    return ctx.ui.getEditorText();
  } catch {
    return undefined;
  }
}

function restoreRejectedPrompt(
  ctx: ExtensionContext,
  originalText: string,
  editorTextAtInput: string | undefined,
): void {
  if (ctx.mode !== "tui" || !ctx.hasUI) return;
  try {
    const current = ctx.ui.getEditorText();
    if (current === "" || current === editorTextAtInput) ctx.ui.setEditorText(originalText);
  } catch {
    // Failing to restore the text must never let the rejected turn continue.
  }
}

function strictInputHandled(
  ctx: ExtensionContext,
  state: Pick<BifrostState, "enabled" | "pinned" | "config" | "economicPolicyValid" | "getClassifierEnablementForSession">,
  originalText: string,
  editorTextAtInput: string | undefined,
  message: string,
) {
  restoreRejectedPrompt(ctx, originalText, editorTextAtInput);
  try { log(ctx, message, "error"); } catch { /* preserve handled result */ }
  try { uiDone(ctx); } catch { /* best effort */ }
  try { setBifrostWorkingMessage(ctx, undefined); } catch { /* best effort */ }
  try { syncBifrostModeStatus(ctx, state); } catch { /* best effort */ }
  return { action: "handled" as const };
}

function resolveClassifierModels(
  ctx: ExtensionContext,
  config: BifrostConfig,
): ClassifierModelRef<Model<Api>>[] {
  const pattern = config.classifier?.model;
  if (!pattern) return [];
  return findCandidates(ctx, pattern)
    .slice(0, 3)
    .map((model) => ({ kind: "registry" as const, model }));
}

function endpointClassifier(id: string, endpoint: string): ClassifierModelRef<Model<Api>> {
  return { kind: "endpoint", id, baseUrl: endpoint };
}

interface ReserveExclusionSummary {
  readonly count: number;
  readonly reasonCodes: readonly string[];
  readonly tiers: readonly string[];
}

const SAFE_RESERVE_REASON_CODES = new Set([
  "above_reserve", "reserve_reached", "missing_fact", "stale_fact", "invalid_fact",
  "source_conflict", "period_conflict", "unsupported_scope", "scope.invalid", "context.invalid",
]);

function reserveExclusionSummary(resolution: RoutedModelResolution): ReserveExclusionSummary {
  const pools = resolution.attemptedTiers?.map((attempt) => ({ tier: attempt.tier, resolution: attempt.resolution }))
    ?? [
      { tier: resolution.requestedTier, resolution: resolution.primary },
      ...(resolution.fallback ? [{ tier: resolution.fallbackTier ?? resolution.requestedTier, resolution: resolution.fallback }] : []),
    ];
  const candidates = new Map<string, Set<string>>();
  const tiers = new Set<string>();
  for (const { tier, resolution: pool } of pools) {
    for (const { key, evaluation } of pool.economic ?? []) {
      if (evaluation.mode !== "policy" || evaluation.disposition !== "rejected") continue;
      tiers.add(tier);
      const reasons = candidates.get(key) ?? new Set<string>();
      for (const result of evaluation.results) {
        if ((result.status === "reject" || (result.status === "unknown" && result.unknownHandling === "block"))
          && SAFE_RESERVE_REASON_CODES.has(result.reason)) reasons.add(result.reason);
      }
      candidates.set(key, reasons);
    }
  }
  const reasonCodes = [...new Set([...candidates.values()].flatMap((reasons) => [...reasons]))].sort();
  return { count: candidates.size, reasonCodes, tiers: [...tiers].sort() };
}

/** Dimout detail for the route notice; empty unless policy selected from alternatives. */
function dimoutRouteDetail(resolution: RoutedModelResolution): string {
  const dimout = resolution.primary.dimout;
  if (dimout?.status !== "preferred") return "";
  return "Dimout: usage pressure; selected alternative";
}

function routingPolicyInvalid(state: Pick<BifrostState, "tierPolicyValid" | "economicPolicyValid" | "reliabilityV2ConfigValid" | "affinityConfigValid">): boolean {
  return state.tierPolicyValid === false || state.economicPolicyValid === false || state.reliabilityV2ConfigValid === false || state.affinityConfigValid === false;
}

function hasHardProviderScope(config: BifrostConfig): boolean {
  const scope = config.routingScope;
  return scope?.providers !== undefined || Object.values(scope?.tiers ?? {}).some((entry) => entry?.providers !== undefined);
}

function registryProviders(ctx: ExtensionContext): string[] {
  try {
    const registered = ctx.modelRegistry.getRegisteredProviderIds();
    if (Array.isArray(registered)) return [...new Set(registered.filter((id): id is string => typeof id === "string" && id.length > 0))];
  } catch { /* fall back to the current catalog snapshot */ }
  try {
    return [...new Set(ctx.modelRegistry.getAll().map((model) => model.provider).filter((id) => typeof id === "string" && id.length > 0))];
  } catch { return []; }
}

function updateRegistryInventoryEvidence(
  state: BifrostState,
  ctx: ExtensionContext,
  result?: Parameters<typeof projectProviderRefreshEvidence>[0],
): void {
  const evidence = Object.assign(Object.create(null) as Record<string, { status: "complete" | "partial" | "stale"; refreshedAt: number }>, state.registryInventoryEvidence ?? {});
  const providers = registryProviders(ctx);
  const refreshedAt = Date.now();
  for (const provider of providers) {
    const value = result
      ? projectProviderRefreshEvidence(result, provider, providers, refreshedAt)
      : { status: "stale" as const, refreshedAt };
    Object.defineProperty(evidence, provider, { value, enumerable: true, configurable: true, writable: true });
  }
  state.registryInventoryEvidence = Object.freeze(evidence);
}

function activeClassifierCacheKey(config: BifrostConfig, detectionEngine: ReturnType<typeof createDetectionEngine>): string {
  const effective = effectiveBackendOf(config, detectionEngine);
  return classifierCacheKey(config, Object.keys(config.models ?? {}), {
    typesafeCredentialAvailable: resolveTypeSafeApiKey().source !== "missing",
    effectiveBackend: effective.backend,
  });
}

function boundedClassifierId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : undefined;
}

/** Diagnostic-only attempt fields copied from the per-call observation. */
function diagnosticAttemptFields(observation: TypeSafeObservation): Partial<Pick<DirectClassifierObservation, "requestId" | "attempts" | "traceId" | "credentialSource" | "credentialAcquisition" | "rejectedProbabilities" | "delegatedSends" | "historyObservation">> {
  return {
    ...(observation.requestId !== undefined ? { requestId: observation.requestId, attempts: observation.attempts } : {}),
    ...(observation.traceId !== undefined ? { traceId: observation.traceId } : {}),
    ...(observation.credentialSource !== undefined ? { credentialSource: observation.credentialSource } : {}),
    ...(observation.credentialAcquisition !== undefined ? { credentialAcquisition: observation.credentialAcquisition } : {}),
    ...(observation.rejectedProbabilities !== undefined ? { rejectedProbabilities: observation.rejectedProbabilities } : {}),
    ...(observation.delegatedSends !== undefined ? { delegatedSends: observation.delegatedSends } : {}),
    ...(observation.historyObservation !== undefined ? { historyObservation: observation.historyObservation } : {}),
  };
}

function directClassifierAttempt(
  backend: DirectClassifierObservation["backend"],
  observation: TypeSafeObservation | undefined,
  judgment?: ClassificationJudgment,
): DirectClassifierAttempt {
  const model = boundedClassifierId(observation?.model);
  const tier = boundedClassifierId(observation?.tier);
  const confidence = typeof observation?.confidence === "number" && Number.isFinite(observation.confidence)
    ? observation.confidence
    : undefined;
  return {
    kind: "direct-classifier-attempt",
    ...(judgment ? { judgment } : {}),
    ...(observation ? {
      observation: {
        backend,
        outcome: observation.outcome,
        ...(observation.costUsd !== undefined ? { costUsd: observation.costUsd } : {}),
        ...(tier ? { tier } : {}),
        ...(model ? { model } : {}),
        ...(confidence !== undefined ? { confidence } : {}),
        ...diagnosticAttemptFields(observation),
      },
    } : {}),
  };
}

function buildPipeline(
  ctx: ExtensionContext,
  config: BifrostConfig,
  cacheEntries: CacheEntry[],
  classifierEnabled: boolean,
  classifierMetricsStore: ClassifierMetricsStore,
  cacheSemanticKey: string,
  effective: EffectiveBackend,
  isGenerationCircuitUnavailable: (model: string) => boolean,
  isProviderClassifierUnavailable: (model: Model<Api>) => boolean,
  recordProviderClassifierFailure: (model: Model<Api>, status?: number, retryAfter?: string, errorText?: string, allowTextInference?: boolean) => Promise<void>,
): ClassificationPipeline<TypeSafeContext> {
  const tiers = Object.keys(config.models ?? {});
  const rulePolicy = loadRulePolicy(process.cwd(), config);
  const cacheCfg = config.cache;
  const cacheEnabled = classifierEnabled && classifierCacheEnabled(config, effective.backend);
  const threshold = cacheCfg?.threshold ?? DEFAULT_THRESHOLD;
  const cacheMaxAgeMs = (cacheCfg?.ttlHours ?? DEFAULT_TTL_HOURS) * 60 * 60 * 1000;

  // Resolve classifier models once at pipeline construction.
  // If classifier is disabled, pass empty array — pipeline skips LLM stage.
  let classifierModels: ClassifierModelRef<Model<Api>>[] = [];
  let classifyDirect: ((text: string, tiers: readonly string[], signal?: AbortSignal, context?: TypeSafeContext, diagnostic?: { readonly purpose: "diagnostic-prompt" | "diagnostic-context"; readonly requestId: string }) => Promise<DirectClassifierAttempt>) | undefined;
  const directConfigOk = !hasClassifierConfigErrors(config, effective.backend, classifierEnabled);
  const plan = directStagePlan({
    backend: effective.backend,
    auto: effective.auto,
    classifierEnabled,
    tierCount: tiers.length,
    directConfigOk,
    fallback: config.classifier?.fallback,
  });
  if (plan.directDegraded) {
    for (const message of classifierConfigErrors(config, effective.backend, classifierEnabled)) {
      logError(`[bifrost/config] error: ${message}`);
    }
    logError(`[bifrost/config] auto backend ${effective.backend} is unusable; ${plan.usePromptFallback ? "using prompt classifier fallback" : "regex/default fallback only"}. Fix the errors above or pin classifier.backend.`);
  }
  if (plan.useDirect && effective.backend === CLASSIFIER_BACKEND_IDS.typesafe) {
    const classifierConfig = config.classifier!;
    const classify = createTypeSafeClassifier({
      timeoutMs: classifierConfig.typesafe?.timeoutMs,
      maxAttempts: classifierConfig.typesafe?.maxAttempts,
      debug: Boolean(config.debug?.enabled && classifierConfig.typesafe?.debug),
      minConfidence: classifierConfig.minConfidence,
      observe: (observation) => classifierMetricsStore.record(observation),
    });
    classifyDirect = async (text, availableTiers, signal, context, diagnostic) => {
      let observation: TypeSafeObservation | undefined;
      const judgment = await classify(
        {
          prompt: boundedClassifierPrompt(text), tiers: availableTiers, criteria: classifierConfig.criteria ?? DEFAULT_CLASSIFIER_CRITERIA,
          ...(diagnostic ? { purpose: diagnostic.purpose, requestId: diagnostic.requestId } : {}),
        },
        signal,
        (value) => { observation = value; },
        context,
      );
      return directClassifierAttempt("typesafe", observation, judgment);
    };
  }
  if (plan.useDirect && effective.backend === CLASSIFIER_BACKEND_IDS.piNative) {
    const classify = createPiNativeClassifier({
      registry: ctx.modelRegistry,
      model: config.classifier?.piNative?.model,
      timeoutMs: config.classifier?.piNative?.timeoutMs,
      maxAttempts: config.classifier?.piNative?.maxAttempts,
      debug: Boolean(config.debug?.enabled),
      minConfidence: config.classifier?.minConfidence,
      onProviderSelected: (providerModel) => !isProviderClassifierUnavailable(providerModel as Model<Api>),
      onProviderError: async (providerModel, errorText) => {
        const model = { provider: providerModel.provider, id: providerModel.id } as Model<Api>;
        await recordProviderClassifierFailure(model, undefined, undefined, errorText);
      },
      credentialMissing: () => config.classifier?.piNative?.model?.startsWith("typesafe/") === true && piNativeCredentialMissing(
        (providerId) => ctx.modelRegistry.getProviderAuthStatus(providerId),
        resolveTypeSafeApiKey().source !== "missing",
      ),
      observe: (observation) => classifierMetricsStore.record(observation),
    });
    classifyDirect = async (text, availableTiers, signal, context, diagnostic) => {
      let observation: TypeSafeObservation | undefined;
      const judgment = await classify(
        {
          prompt: boundedClassifierPrompt(text), tiers: availableTiers, criteria: config.classifier?.criteria ?? DEFAULT_CLASSIFIER_CRITERIA,
          ...(diagnostic ? { purpose: diagnostic.purpose, requestId: diagnostic.requestId } : {}),
        },
        signal,
        (value) => { observation = value; },
        context,
      );
      return directClassifierAttempt("pi-native", observation, judgment);
    };
  }
  const usePromptClassifier = plan.usePromptFallback;
  if (usePromptClassifier) {
    const classifierEndpoint = config.classifier?.endpoint;
    if (classifierEndpoint) {
      const rawModel = config.classifier?.model;
      const modelIds = Array.isArray(rawModel) ? rawModel : [rawModel ?? "classifier"];
      classifierModels = modelIds.map((modelId) => endpointClassifier(modelId, classifierEndpoint));
    } else {
      classifierModels = resolveClassifierModels(ctx, config);
    }
  }

  const pipelineDeps: PipelineDeps<Model<Api>, TypeSafeContext> = {
    classifyDirect,
    totalTimeoutMs: config.classifier?.totalTimeoutMs,
    cacheLookup: (text) => {
      if (!cacheEnabled) return undefined;
      const entry = lookupCache(cacheEntries, text, threshold, cacheSemanticKey, cacheMaxAgeMs);
      if (entry) {
        touchCacheEntry(entry);
        return entry.category;
      }
      return undefined;
    },
    classifierModels,
    classifyWithLLM: async (model: ClassifierModelRef<Model<Api>>, text, tiers, signal) => {
      if (model.kind === "registry") {
        const key = modelKey(model.model);
        if (isProviderClassifierUnavailable(model.model)) {
          debug("classifier", "provider_cooldown_skip", { provider: model.model.provider, scope: "provider" });
          return undefined;
        }
        if (config.reliability?.enabled !== false
          && isGenerationCircuitUnavailable(key)) {
          debug("classifier", "generation_circuit_unavailable_skip", { model: key, scope: "model-only" });
          return undefined;
        }
      }
      const tier = await invokeClassifier(ctx, model, tiers, boundedClassifierPrompt(text), {
        systemPrompt: config.classifier?.systemPrompt,
        maxTokens: config.classifier?.maxTokens,
        temperature: config.classifier?.temperature,
        method: config.classifier?.method,
        onProviderHttpResponse: async (providerModel, _statusHint, _retryAfter, errorText) => {
          if (signal?.aborted || ctx.signal?.aborted) return;
          await recordProviderClassifierFailure(providerModel, undefined, undefined, errorText, true);
        },
      }, signal);
      if (!tier) return undefined;
      return {
        tier,
        backend: CLASSIFIER_BACKEND_IDS.prompt,
        model: model.kind === "registry" ? `${model.model.provider}/${model.model.id}` : model.id,
      };
    },
    regexRules: rulePolicy.rules,
    defaultTier: config.default,
    tiers,
  };
  return createPipeline(pipelineDeps, message => logError(`[bifrost] ${rulePolicy.source}: ${message}`));
}

function classifierRetryAt(value: string, now: number): number | undefined {
  const text = value.trim();
  const seconds = /^(?:0|[1-9]\d{0,8})$/.test(text) ? Number(text) : undefined;
  const parsed = seconds === undefined ? Date.parse(text) : now + seconds * 1000;
  return Number.isSafeInteger(parsed) && parsed > now && parsed - now <= 24 * 60 * 60 * 1000
    ? parsed : undefined;
}


export default function bifrostExtension(pi: ExtensionAPI) {
  registerBifrostNotices(pi);
  const extensionDir = fileURLToPath(new URL(".", import.meta.url));

  // Setup debug logging first — so startup errors are captured.
  const bootLoad = loadConfigForReload(process.cwd(), extensionDir);
  const bootConfig = bootLoad.config;
  setupDebug(bootConfig.debug ?? { enabled: false }, process.cwd());
  if (bootConfig.debug?.enabled) {
    debugLifecycle("bifrost", "startup", undefined, undefined, {
      extensionDir,
      processId: process.pid,
      runtimeVersion: process.version,
      routingMode: bootConfig.reliability?.enabled !== false ? "reliability_v2" : "reliability_v1",
      enabled: bootConfig.enabled === false ? false : true,
    });
  }

  const config = bootConfig;
  configureBudgetRuntime(() => runtimeFile("budget-ledger.json", process.cwd()));
  const detectionEngine = createDetectionEngine();

  // Validate config on startup. Errors are logged; the extension
  // continues with best-effort routing for warnings.
  // [pi-model-router patch-38] 空池基座（重置后/首次运行未建档）不是配置错误：
  // 面板会显示空池提示并引导 b/n 生成；仅抑制这两条“空 models”噪声，其它错误照旧。
  const hasNoTierModels = Object.keys(config.models ?? {}).length === 0;
  const configIssues = [
    ...validateConfig(config).filter((issue) => !(
      hasNoTierModels
      && issue.severity === "error"
      && (issue.message.startsWith("No tiers configured in \"models\".")
        || issue.message.startsWith("Default tier \""))
    )),
    ...bootLoad.diagnostics.map(({ message }) => ({ severity: "error" as const, code: "config.source_invalid", message })),
  ];
  if (config.classifier?.backend === CLASSIFIER_BACKEND_IDS.typesafe && resolveTypeSafeApiKey().source === "missing") {
    logWarn(`[bifrost/config] warning: TypeSafe classifier unavailable; configure typesafe in ~/.pi/agent/auth.json or set ${TYPE_SAFE_API_KEY_ENV}`);
  }
  for (const issue of configIssues) {
    const tag = issue.severity === "error" ? "error" : "warning";
    logError(`[bifrost/config] ${tag}: ${issue.message}`);
  }
  // Schema findings that the domain validators own are reported but do not
  // block routing; the domain validator decides whether the surrounding
  // policy fails closed or degrades safely.
  for (const warning of bootLoad.warnings) {
    logError(`[bifrost/config] warning: ${warning.message}`);
  }
  const cacheTtlMs = (config.cache?.ttlHours ?? DEFAULT_TTL_HOURS) * 60 * 60 * 1000;
  const cacheEntries = loadCache(cachePath(process.cwd(), config.cache?.path), cacheTtlMs);
  const providerCooldownStore = config.reliability?.enabled === false
    || configIssues.some((issue) => issue.severity === "error" && issue.code?.startsWith("config.reliability_"))
    ? undefined : createProviderCooldownStore(process.cwd(), config.reliability);
  let providerCooldownWriteFailed = false;
  const classifierMetricsStore = new ClassifierMetricsStore({
    cwd: process.cwd(),
    enabled: classifierMetricsEnabled(config, effectiveBackendOf(config, detectionEngine).backend),
  });
  const runtimeStateFile = runtimeStatePath(process.cwd());
  // 票 20「首版默认关闭」的落点是**首次运行未 opt-in**，不是把 `state.enabled` 打死：
  // 首次运行的自动探测（auto-bootstrap）本身需要 enabled，才能生成候选池并询问是否保存。
  // 所以这里只在「没有任何配置层 + 没有运行态文件」时把派发关掉，并让状态行明确提示。
  const runtimeState = loadRuntimeState(runtimeStateFile, {
    enabled: config.enabled ?? true,
    pinned: false,
    classifierEnabled: config.classifier?.enabled ?? true,
    classifierSource: "configuration",
});
  // Programmatic activation keys, scoped per session: two sessions selecting
  // the same model concurrently must never swallow each other's event (#17).
  const selfSelect = createSelfSelectTracker();
  const selfSetModelChangeBySession = new WeakMap<object, {
    entryId: string;
    parentId?: string;
    modelKey: string;
    thinkingEntryId?: string;
    thinkingLevel?: string;
  }>();
  // One extension runtime can host several sessions: scope mutable routing
  // state per session so concurrent sessions cannot consume each other's
  // prompt handoffs or reliability outcomes.
  const overridesBySession = new WeakMap<object, VirtualOverride>();
  const dimoutInputs = new WeakMap<object, { prompt: string; precedingUserId?: string; generation: number; branchEpoch: number; manualGeneration: number } | null>();
  const trackersBySession = new WeakMap<object, RuntimeReliabilityTracker>();
  const allowanceRetryBySession = new WeakMap<object, AllowanceRetryToken>();
  const allowanceRetryAttemptBySession = new WeakMap<object, AllowanceRetryToken>();
  const allowanceRetryCancelledBySession = new WeakMap<object, AllowanceRetryToken>();
  const allowanceRetryStopReasonBySession = new WeakMap<object, string>();
  const pendingAllowanceFailureBySession = new WeakMap<object, PendingAllowanceFailure>();
  const pendingInferredRateBySession = new WeakMap<object, { provider: string; entryId: string; configGeneration: number }>();
  const allowanceActivityBySession = new WeakMap<object, { firstUser?: object; multipleUsers: boolean }>();
  const providerClaimsBySession = new WeakMap<object, Map<string, ProviderTrialClaim>>();
  const providerTrialTimersBySession = new WeakMap<object, Map<string, ReturnType<typeof setInterval>>>();
  const providerTrialSessionRefs = new Set<WeakRef<object>>();
  const providerTrialSessionRefBySession = new WeakMap<object, WeakRef<object>>();
  const autoRouteProofsBySession = new WeakMap<object, AutoRouteProof[]>();

  interface AutoBootstrapRecord {
    promise: Promise<boolean>;
    readonly originalConfig: BifrostConfig;
    config: BifrostConfig;
    configGeneration: number;
    autoClassifierModel?: string;
    readonly session: object;
    readonly projectRoot: string;
    lifecycle: number;
    readonly controller: AbortController;
    cancelled: boolean;
    configPersisted: boolean;
    progress?: { done: number; total: number; passed: number };
    readonly verified: Set<string>;
  }
  const autoBootstrapBySession = new WeakMap<object, AutoBootstrapRecord>();
  const autoBootstrapRecords = new Set<AutoBootstrapRecord>();
  const pendingBootstrapConfigBySession = new WeakMap<object, { record: AutoBootstrapRecord; config: BifrostConfig }>();
  const autoBootstrapLifecycleBySession = new WeakMap<object, number>();
  function advanceAutoBootstrapLifecycle(session: IdentityObject, preserveEligibleBootstrap = false, ctx?: ExtensionContext): void {
    const record = preserveEligibleBootstrap ? autoBootstrapBySession.get(session) : undefined;
    const previousLifecycle = autoBootstrapLifecycleBySession.get(session) ?? 0;
    const nextLifecycle = previousLifecycle + 1;
    autoBootstrapLifecycleBySession.set(session, nextLifecycle);
    if (!record) return;
    if (record.lifecycle === previousLifecycle && !record.cancelled && !record.configPersisted
      && state.bootstrapModelsInMemory && state.config === record.config
      && (state.configGeneration ?? 0) === record.configGeneration
      && resolve(process.cwd()) === record.projectRoot && !record.controller.signal.aborted
      && bootstrapContextStillEligible()) {
      record.lifecycle = nextLifecycle;
      debugLifecycle("bifrost", "auto_bootstrap.lifecycle_transfer", session, undefined, { reason: "user_selected_auto" });
      return;
    }
    cancelAutoBootstrap(session, ctx);
  }
  const allowanceRetrySessions = new Set<WeakRef<object>>();
  const allowanceRetrySessionRefs = new WeakMap<object, WeakRef<object>>();
  const v2Receipts = new AutoDispatchReceiptBook();
  const ALLOWANCE_RETRY_TTL_MS = 5 * 60_000;
  interface PendingAffinityProof {
    readonly userEntryId: string;
    readonly userMessage: WeakRef<object>;
    readonly modelKey: string;
    readonly dispatchId: string;
    outcome?: "success" | "failure" | "unknown";
    assistantEntryId?: string;
    successObservedAt?: number;
  }
  const usesRuntimeAffinity = (value: BifrostConfig): boolean =>
    affinityObservationEnabled(value.affinity?.mode);
  let affinityStore: RuntimeAffinityStore | undefined = usesRuntimeAffinity(config) ? createRuntimeAffinityStore() : undefined;
  let pendingAffinityBySession = new WeakMap<object, Map<string, PendingAffinityProof>>();
  /** 最近一次派发：turn_end 时据此归因 outcome（ADR-0177 D3）。 */
  interface PendingDispatchOutcome { decisionId: string; modelKey: string; dispatchedAt: number }
  let pendingOutcomeBySession = new WeakMap<ExtensionContext["sessionManager"], PendingDispatchOutcome>();
  function pendingAffinity(session: IdentityObject, create = false): Map<string, PendingAffinityProof> | undefined {
    let pending = pendingAffinityBySession.get(session);
    if (!pending && create) {
      pending = new Map();
      pendingAffinityBySession.set(session, pending);
    }
    return pending;
  }
  function affinityAnchor(ctx: ExtensionContext): AffinityAnchor | undefined {
    const anchor = affinityStore?.read(ctx.sessionManager, ctx.sessionManager.getBranch());
    return anchor ? { modelKey: anchor.modelKey, provider: anchor.provider, lastSuccessfulDispatchAt: anchor.observedAt } : undefined;
  }
  function affinityProofStillJoined(
    userEntryId: string,
    userMessage: IdentityObject,
    assistantEntryId: string,
    key: string,
    branch: readonly unknown[],
  ): boolean {
    const entries = branch as readonly SessionMessageEntry[];
    const userIndexes = entries.flatMap((entry, index) => entry.type === "message" && entry.id === userEntryId && entry.message === userMessage ? [index] : []);
    const assistantIndexes = entries.flatMap((entry, index) => entry.type === "message" && entry.id === assistantEntryId
      && entry.message.role === "assistant" && `${entry.message.provider}/${entry.message.model}` === key ? [index] : []);
    if (userIndexes.length !== 1 || assistantIndexes.length !== 1 || assistantIndexes[0]! <= userIndexes[0]!) return false;
    for (let index = assistantIndexes[0]! - 1; index >= 0; index -= 1) {
      const entry = entries[index]!;
      if (entry.type === "message" && entry.message.role === "user") return entry.id === userEntryId && entry.message === userMessage;
    }
    return false;
  }
  function promoteAffinityProof(
    session: IdentityObject,
    proof: Omit<RuntimeAffinitySuccessProof, "dispatchUnambiguous" | "physicalDispatch" | "outcome"> & { userEntryId: string; userMessage: IdentityObject },
    branch: readonly unknown[],
  ): boolean {
    if (!affinityStore || !affinityProofStillJoined(proof.userEntryId, proof.userMessage, proof.branchEntryId, proof.modelKey, branch)) return false;
    return affinityStore.promote(session, {
      outcome: "success",
      modelKey: proof.modelKey,
      branchEntryId: proof.branchEntryId,
      dispatchId: proof.dispatchId,
      dispatchUnambiguous: true,
      physicalDispatch: true,
      observedAt: proof.observedAt,
    }, branch);
  }
  function promotePendingAffinity(ctx: ExtensionContext, pending: PendingAffinityProof): boolean {
    const userMessage = pending.userMessage.deref();
    if (!userMessage || pending.outcome !== "success" || !pending.assistantEntryId || pending.successObservedAt === undefined) return false;
    return promoteAffinityProof(ctx.sessionManager, {
      userEntryId: pending.userEntryId,
      userMessage,
      modelKey: pending.modelKey,
      dispatchId: pending.dispatchId,
      branchEntryId: pending.assistantEntryId,
      observedAt: pending.successObservedAt,
    }, ctx.sessionManager.getBranch());
  }
  function finalizePriorAffinityProofs(ctx: ExtensionContext, currentUserEntryId: string): void {
    const pending = pendingAffinity(ctx.sessionManager);
    if (!pending) return;
    for (const [entryId, proof] of pending) {
      if (entryId === currentUserEntryId) continue;
      promotePendingAffinity(ctx, proof);
      pending.delete(entryId);
    }
  }
  function promoteV2ReceiptAffinity(ctx: ExtensionContext, receipt: AutoDispatchReceipt): void {
    const userMessage = receipt.userMessage.deref();
    if (!receipt.affinityEligible || !userMessage || !receipt.assistantEntryId || receipt.successObservedAt === undefined) return;
    promoteAffinityProof(ctx.sessionManager, {
      userEntryId: receipt.userEntryId,
      userMessage,
      modelKey: receipt.modelKey,
      dispatchId: receipt.dispatchId,
      branchEntryId: receipt.assistantEntryId,
      observedAt: receipt.successObservedAt,
    }, ctx.sessionManager.getBranch());
  }
  function overrideFor(ctx: ExtensionContext): VirtualOverride {
    const key = ctx.sessionManager;
    let value = overridesBySession.get(key);
    if (!value) {
      value = new VirtualOverride();
      overridesBySession.set(key, value);
    }
    return value;
  }
  function trackerFor(ctx: ExtensionContext): RuntimeReliabilityTracker {
    const key = ctx.sessionManager;
    let value = trackersBySession.get(key);
    if (!value) {
      value = new RuntimeReliabilityTracker();
      trackersBySession.set(key, value);
    }
    return value;
  }
  interface ClassifierSessionRuntime {
    readonly sessionId?: string;
    override?: boolean;
    generation: number;
    controller: AbortController;
    pipeline?: ClassificationPipeline<TypeSafeContext>;
    pipelineConfigGeneration?: number;
    pipelineEnabled?: boolean;
    pipelineBackend?: string;
  }
  const classifierSessions = new Map<ExtensionContext["sessionManager"], ClassifierSessionRuntime>();
  const shouldNotifyDetection = createDetectionNoticeGate();

  function classifierSessionFor(manager: ExtensionContext["sessionManager"]): ClassifierSessionRuntime {
    const sessionId = observedClassifierSessionId(manager);
    let session = classifierSessions.get(manager);
    if (!session || session.sessionId !== sessionId) {
      session?.controller.abort(new Error("Classifier session changed"));
      session = { sessionId, generation: 0, controller: new AbortController() };
      classifierSessions.set(manager, session);
    }
    return session;
  }

  function classifierSessionIsCurrent(manager: ExtensionContext["sessionManager"], session: ClassifierSessionRuntime, generation: number): boolean {
    return classifierSessionFor(manager) === session && session.generation === generation && !session.controller.signal.aborted;
  }

  function classifierEnablementFor(ctx: ExtensionContext, targetConfig: BifrostConfig = state.config) {
    return resolveClassifierEnablement(
      targetConfig.classifier?.enabled !== false,
      state.legacyClassifierEnabled,
      classifierSessionFor(ctx.sessionManager).override,
      state.classifierRuntimeStateIssue,
    );
  }

  function classifierSignalFor(ctx: ExtensionContext, signal?: AbortSignal): AbortSignal {
    const sessionSignal = classifierSessionFor(ctx.sessionManager).controller.signal;
    return signal ? AbortSignal.any([sessionSignal, signal]) : sessionSignal;
  }

  function effectiveClassifierFor(ctx: ExtensionContext, targetConfig: BifrostConfig): EffectiveBackend {
    const detected = detectionEngine.detect(() => collectDetectionFacts({
      readStoredCredential,
      getProviderAuthStatus: (providerId) => ctx.modelRegistry.getProviderAuthStatus(providerId),
      env: process.env,
      nativeSupported: piClassificationSupported(ctx.modelRegistry),
    }));
    const effective = selectEffectiveBackend(targetConfig.classifier?.backend, detected);
    if (effective.auto) state.classifierDetection = { backend: effective.backend, reason: effective.reason };
    return effective;
  }

  function getPipeline(ctx: ExtensionContext): ClassificationPipeline<TypeSafeContext> {
    const effective = effectiveClassifierFor(ctx, state.config);
    const session = classifierSessionFor(ctx.sessionManager);
    const enablement = classifierEnablementFor(ctx);
    if (effective.auto) {
      if (shouldNotifyDetection(ctx.sessionManager)) {
        debug("classifier", "backend.detected", { backend: effective.backend, reason: effective.reason });
        logWarn(`Bifrost: classifier backend auto: ${effective.backend} (${effective.reason}). Run /model-router classifier to change.`);
      }
    }
    if (!session.pipeline || session.pipelineConfigGeneration !== state.configGeneration
      || session.pipelineEnabled !== enablement.enabled || session.pipelineBackend !== effective.backend) {
      classifierMetricsStore.setEnabled(classifierMetricsEnabled(state.config, effective.backend));
      const pipelineConfig = state.config;
      const pipelineGeneration = state.configGeneration;
      const pipelineSignal = session.controller.signal;
      const pipelineSessionId = ctx.sessionManager.getHeader?.()?.id;
      session.pipeline = buildPipeline(
        ctx,
        state.config,
        state.cacheEntries,
        enablement.enabled,
        classifierMetricsStore,
        activeClassifierCacheKey(state.config, detectionEngine),
        effective,
        (model) => {
          if (!reliabilityEnabled()) return false;
          if (!state.reliabilityV2Store) return true;
          const now = Date.now();
          try {
            const reliability = projectReliabilityV2ForRouting(
              state.reliabilityV2Store.readSnapshot(),
              reliabilityV2Config(state.config.reliability),
              now,
            );
            const circuit = getCircuitState(reliability, model, now, state.config.reliability);
            const provider = model.slice(0, model.indexOf("/"));
            const providerView = providerCooldownsEnabled() && provider
              ? state.providerCooldownStore?.read(provider,
                state.config.reliability?.cooldownOnAllowanceExhausted !== false
                && state.config.reliability?.allowanceCooldownScope !== "model", now)
              : undefined;
            return circuit.open || circuit.trialActive || providerView?.openUntil !== undefined
              || providerView?.trialActive === true || providerView?.recoveryPending === true;
          } catch {
            return true;
          }
        },
        (model) => {
          if (!providerCooldownsEnabled()) return false;
          if (providerCooldownWriteFailed || !state.providerCooldownStore) return true;
          try {
            const view = state.providerCooldownStore.read(
              model.provider,
              state.config.reliability?.cooldownOnAllowanceExhausted !== false
                && state.config.reliability?.allowanceCooldownScope !== "model",
            );
            return view.openUntil !== undefined || view.trialActive || view.recoveryPending;
          } catch { return true; }
        },
        async (model, status, retryAfter, errorText, allowTextInference) => {
          if (pipelineSignal.aborted || ctx.signal?.aborted || state.config !== pipelineConfig
            || state.configGeneration !== pipelineGeneration || pipelineSessionId === undefined
            || ctx.sessionManager.getHeader?.()?.id !== pipelineSessionId) return;
          try { await recordClassifierProviderFailure(model, status, retryAfter, errorText, allowTextInference); }
          catch {
            providerCooldownWriteFailed = true;
            throw new Error("Provider cooldown could not be saved; routing is blocked.");
          }
        },
      );
      session.pipelineConfigGeneration = state.configGeneration;
      session.pipelineEnabled = enablement.enabled;
      session.pipelineBackend = effective.backend;
    }
    return session.pipeline;
  }

  const CLASSIFIER_DECISION_CAPABILITY = "pi-model-router:classifier";
  const classifierDecisionGate = createClassifierDecisionGate(pi.events, CLASSIFIER_DECISION_CAPABILITY);
  const poolDecisionGate = createClassifierDecisionGate(pi.events, POOL_CAPABILITY);

  /**
   * 池内选模实际使用的判定模型键（`provider/id`）。
   * 开箱即用：未显式配置 `poolSelection.model` 时，继承档位判定已配置的 classifier 模型
   * （`classifier.piNative.model`，其次单字符串的 `classifier.model`）；显式配置始终优先。
   */
  function configuredPoolModel(ctx: ExtensionContext): string | undefined {
    const config = state.config.poolSelection;
    if (!config?.enabled || !piClassificationSupported(ctx.modelRegistry)) return undefined;
    const classifierModel = state.config.classifier?.model;
    const configured = config.model
      ?? state.config.classifier?.piNative?.model
      ?? (typeof classifierModel === "string" ? classifierModel : undefined);
    if (!configured) return undefined;
    const slash = configured.indexOf("/");
    const provider = configured.slice(0, slash);
    if (slash <= 0) return undefined;
    const model = ctx.modelRegistry.getModelOfType("classifier", provider, configured.slice(slash + 1));
    const registry = ctx.modelRegistry as unknown as { hasConfiguredAuth?: (model: unknown) => boolean };
    return model && registry.hasConfiguredAuth?.(model) !== false ? configured : undefined;
  }

  function tierJudgmentEvidence(result: ClassificationResult, started: number) {
    const attempt = result.classifierAttempt;
    const source = result.kind === "classified" ? result.source : result.kind;
    return { source, outcome: attempt?.outcome ?? (source === "classifier" ? "success" : result.classificationOutcome ?? "not-observed"),
      durationMs: Math.round(performance.now() - started),
      ...(attempt?.confidence !== undefined ? { confidence: attempt.confidence } : {}),
    };
  }

  /** 待归因派发的有效期：超过后不再归因（阻断「陈旧 pending 被后续无关回合消费」）。 */
  const OUTCOME_PENDING_TTL_MS = 60 * 60_000;

  /** 把一次派发登记为待归因：下一次 turn_end 的 assistant 消息若模型一致，就写 outcome（ADR-0177 D3）。 */
  function rememberDispatchOutcome(session: ExtensionContext["sessionManager"], decisionId: string, modelKeyValue: string | undefined): void {
    if (!modelKeyValue) return;
    pendingOutcomeBySession.set(session, { decisionId, modelKey: modelKeyValue, dispatchedAt: Date.now() });
  }

  function outcomeUsageOf(message: unknown): OutcomeUsage | undefined {
    const raw = (message as { usage?: unknown } | null | undefined)?.usage;
    if (!raw || typeof raw !== "object") return undefined;
    const value = raw as Record<string, unknown>;
    const num = (key: string) => (typeof value[key] === "number" ? (value[key] as number) : null);
    const cost = value.cost && typeof value.cost === "object" ? (value.cost as Record<string, unknown>).total : undefined;
    return {
      input: num("input"), output: num("output"), cacheRead: num("cacheRead"), cacheWrite: num("cacheWrite"),
      costUsd: typeof cost === "number" ? cost : null,
    };
  }

  /** turn_end 归因：中间轮（toolUse/pending/deferred）不落；模型不一致不归因；未知结局不写成成功。 */
  function recordTurnOutcome(
    event: { message: { role?: string; stopReason?: string; provider?: string; model?: string; usage?: unknown } },
    ctx: ExtensionContext,
  ): void {
    const pending = pendingOutcomeBySession.get(ctx.sessionManager);
    if (!pending || event.message?.role !== "assistant") return;
    const stopReason = event.message.stopReason;
    if (stopReason === "toolUse" || stopReason === "pending" || stopReason === "deferred") return;
    pendingOutcomeBySession.delete(ctx.sessionManager);
    // 陈旧登记不归因：本轮未真正派发的 pending 不能被后续无关回合写成 outcome。
    if (Date.now() - pending.dispatchedAt > OUTCOME_PENDING_TTL_MS) return;
    const actualKey = event.message.provider && event.message.model
      ? `${event.message.provider}/${event.message.model}`
      : undefined;
    if (!actualKey) return;
    const outcome = stopReason === "error"
      ? "failure"
      : stopReason === "aborted"
        ? "cancelled"
        : stopReason === "stop" || stopReason === "length"
          ? "success"
          : undefined;
    if (!outcome) return;
    const usage = outcomeUsageOf(event.message);
    const attribution = actualKey === pending.modelKey ? undefined : ("model-mismatch" as const);
    recordOutcome({
      decisionId: pending.decisionId,
      model: attribution ? actualKey : pending.modelKey,
      outcome,
      ...(attribution ? { attribution } : {}),
      durationMs: Math.max(0, Date.now() - pending.dispatchedAt),
      ...(typeof stopReason === "string" ? { stopReason } : {}),
      ...(usage ? { usage } : {}),
    });
  }

  function recordTierJudgment(id: string, result: ClassificationResult, tierJudgment: ReturnType<typeof tierJudgmentEvidence>): void {
    const attempt = result.classifierAttempt;
    appendDecision({ ts: new Date().toISOString(), kind: "tier-judgment", decisionId: id,
      tier: result.kind === "unclassified" ? undefined : result.tier,
      candidatePool: [], skipped: [], classifierCostUsd: attempt?.fallbackKind === "prompt" ? null : attempt?.costUsd ?? null, promptTokens: null,
      tierJudgment,
    });
    logRouteStage("info", "tier-judgment", {
      decisionId: id,
      tier: result.kind === "unclassified" ? undefined : result.tier,
      source: tierJudgment.source,
      outcome: tierJudgment.outcome,
      durationMs: tierJudgment.durationMs,
      confidence: tierJudgment.confidence,
    });
  }

  async function chooseInPool(ctx: ExtensionContext, input: {
    prompt: string;
    initial: ConfiguredTierResolution<Model<Api>>;
    refresh: () => ConfiguredTierResolution<Model<Api>>;
    deadline: number;
    signal?: AbortSignal;
    current: () => boolean;
    judgmentId: string;
    onAccepted: (token: string) => void;
  }): Promise<ConfiguredTierResolution<Model<Api>>> {
    const { prompt, initial, refresh, deadline, signal, current } = input;
    const version = resolvePoolJudgmentVersion(state.config.poolSelection?.version);
    const model = configuredPoolModel(ctx);
    const tier = initial.resolution.selectedTier;
    const token = poolDecisionGate.token();
    const candidates = poolCandidates(initial.resolution, prompt);
    const timeoutMs = Math.min(POOL_TIMEOUT_MS, Math.floor(deadline - performance.now()));
    if (!model || !tier || token === null || !current() || candidates.length < 2 || timeoutMs <= 0) {
      appendDecision({ ts: new Date().toISOString(), kind: "pool-judgment", tier, decisionId: input.judgmentId,
        candidatePool: candidates.map(modelKey), skipped: [], classifierCostUsd: null, promptTokens: null,
        poolJudgment: { version, outcome: "not-called", durationMs: 0,
          reason: !current() ? "authority-changed" : !model ? "model-unavailable" : token === null ? "unauthorized"
            : candidates.length < 2 ? "insufficient-candidates" : "deadline",
        },
      });
      return initial;
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const callerSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const started = performance.now();
    let answer: Awaited<ReturnType<typeof askPoolJudgment>> | undefined;
    logRouteStage("info", "pool-judgment-start", { decisionId: input.judgmentId, tier, candidateCount: candidates.length });
    const recommended = await poolDecisionGate.run({
      callerSignal,
      classify: (gateSignal, offline) => offline || poolDecisionGate.token() !== token || !current()
        ? Promise.resolve(undefined) : askPoolJudgment({
          registry: ctx.modelRegistry as PiClassifierRegistry, model, prompt, tier, version, cwd: ctx.cwd,
          ...(typeof state.config.poolSelection?.minConfidence === "number" ? { minConfidence: state.config.poolSelection.minConfidence } : {}),
          candidates, profiles: loadModelProfiles(process.cwd()), signal: gateSignal ?? callerSignal,
        }).then(result => { answer = result; return result.model; }),
      fallback: async () => undefined,
    });
    // 池内选模判定费用同样属于本回合已知判定费用（未实际发起则不记）。
    if (answer) noteClassifierCost(ctx, answer.costUsd ?? null);
    const authorityCurrent = current();
    const fresh = authorityCurrent ? refresh() : initial;
    const authorized = poolDecisionGate.token() === token;
    const admitted = authorityCurrent && recommended && !callerSignal.aborted && authorized && fresh.resolution.selectedTier === tier
      ? poolCandidates(fresh.resolution, prompt).find(candidate => modelKey(candidate) === recommended) : undefined;
    appendDecision({
      ts: new Date().toISOString(), kind: "pool-judgment", tier, decisionId: input.judgmentId, candidatePool: candidates.map(modelKey), skipped: [],
      classifierCostUsd: answer?.costUsd ?? null, promptTokens: null,
      poolJudgment: { version, outcome: !answer ? "not-called" : admitted ? "accepted" : "rejected",
        ...(!admitted ? { reason: !authorityCurrent ? "authority-changed" : !authorized ? "unauthorized"
          : timeout.aborted ? "deadline" : answer?.reason ?? (recommended ? "candidate-changed" : "cancelled") } : {}),
        ...(answer?.confidence !== undefined ? { confidence: answer.confidence } : {}),
        ...(admitted ? { model: modelKey(admitted) } : {}), durationMs: Math.round(performance.now() - started),
      },
    });
    logRouteStage("info", "pool-judgment-result", {
      decisionId: input.judgmentId,
      tier,
      outcome: !answer ? "not-called" : admitted ? "accepted" : "rejected",
      reason: !admitted ? (!authorityCurrent ? "authority-changed" : !authorized ? "unauthorized" : answer?.reason) : undefined,
      recommended: recommended ?? undefined,
      admitted: admitted ? modelKey(admitted) : undefined,
      confidence: answer?.confidence,
      durationMs: Math.round(performance.now() - started),
    });
    if (!authorityCurrent) throw new Error("Bifrost: routing authority changed during pool selection; no model was dispatched.");
    if (!admitted) return fresh;
    input.onAccepted(token);
    const { weighted: _weighted, ...resolution } = fresh.resolution;
    const withoutWeightedScore = (skipped: typeof resolution.skipped) =>
      skipped.filter(candidate => candidate.reason !== "weighted_score");
    // 采纳后不仅替换顶层 selected/skipped，还要同步 primary（以及显式边界下的 attemptedTiers），
    // 否则 buildRouteDecisionSummary 仍从 primary.skipped 读到旧的 weighted_score 剔除项，
    // 会出现「派发模型同时被记为 weighted_score 剔除」的自相矛盾审计记录。
    const attemptResolutionOf = (pool: (typeof resolution)["primary"]) => ({
      ...pool,
      selected: admitted,
      skipped: withoutWeightedScore(pool.skipped),
    });
    const updatedAttempted = resolution.attemptedTiers?.map(attempt =>
      attempt.tier === tier ? { ...attempt, resolution: attemptResolutionOf(attempt.resolution) } : attempt,
    );
    return { ...fresh, resolution: {
      ...resolution,
      selected: admitted,
      skipped: withoutWeightedScore(resolution.skipped),
      primary: attemptResolutionOf(resolution.primary),
      ...(updatedAttempted ? { attemptedTiers: updatedAttempted } : {}),
    } };
  }

  async function classifyForSession(
    ctx: ExtensionContext,
    text: string,
    signal?: AbortSignal,
    options?: ClassifyOptions<TypeSafeContext>,
  ): Promise<ClassificationResult> {
    const session = classifierSessionFor(ctx.sessionManager);
    const generation = session.generation;
    const sessionSignal = classifierSignalFor(ctx, signal);
    const contextSignal = options?.directContext?.signal;
    // A diagnostic call must never replace the last real Auto observation.
    const observeResult = options?.purpose === undefined || options.purpose === "routing"
      ? (options?.cacheEligible !== undefined ? conversationContext.resultObserver(ctx) : undefined)
      : undefined;
    const callerSignal = contextSignal ? AbortSignal.any([sessionSignal, contextSignal]) : sessionSignal;
    const result = await classifierDecisionGate.run({
      callerSignal,
      classify: (gateSignal, offline) =>
        getPipeline(ctx).classify(
          text,
          gateSignal,
          offline ? { ...options, offline: true } : options,
        ),
      fallback: () => getPipeline(ctx).classify(text, callerSignal, { ...options, offline: true }),
    });
    const current: ClassificationResult = classifierSessionIsCurrent(ctx.sessionManager, session, generation)
      ? result
      : {
          kind: "unclassified",
          classificationOutcome: "aborted",
          ...(result.diagnosticTermination ? { diagnosticTermination: result.diagnosticTermination } : {}),
        };
    observeResult?.(current);
    return current;
  }

  function discardClassifierPipeline(manager: ExtensionContext["sessionManager"]): void {
    const session = classifierSessions.get(manager);
    if (!session) return;
    session.pipeline = undefined;
    session.pipelineConfigGeneration = undefined;
    session.pipelineEnabled = undefined;
    session.pipelineBackend = undefined;
  }

  function discardAllClassifierPipelines(): void {
    for (const manager of classifierSessions.keys()) discardClassifierPipeline(manager);
  }

  function invalidatePipeline(manager?: ExtensionContext["sessionManager"]): void {
    debug("bifrost", "pipeline.invalidate", { scope: manager ? "session" : "all" });
    const sessions = manager ? [classifierSessions.get(manager)].filter((value): value is ClassifierSessionRuntime => Boolean(value)) : [...classifierSessions.values()];
    for (const session of sessions) {
      session.generation += 1;
      session.controller.abort(new Error("Classifier state changed"));
      session.controller = new AbortController();
      session.pipeline = undefined;
      session.pipelineConfigGeneration = undefined;
      session.pipelineEnabled = undefined;
      session.pipelineBackend = undefined;
    }
  }

  // Mutable state shared with command handlers.
  const economicPolicyValid = validateEconomicConfig(config).every((issue) => issue.severity !== "error");
  const initialEconomic = economicPolicyValid
    ? reconcileComposedEconomics(undefined, undefined, config.economics, config.models ?? {})
    : { snapshot: emptyEconomicSnapshot(), diagnostics: [], policy: undefined, historyPolicy: undefined, dimout: undefined, quarantinedSourceRevisions: new Map() };
  const state: BifrostState = {
    config,
    tierPolicyValid: bootLoad.diagnostics.length === 0 && validateTierPolicyConfig(config).every((issue) => issue.severity !== "error"),
    affinityConfigValid: validateConfig(config).every((issue) => issue.severity !== "error" || !issue.code?.startsWith("config.affinity_")),
    reliabilityV2ConfigValid: validateConfig(config).every((issue) => !issue.code?.startsWith("config.reliability_")),
    reliabilityV2Store: config.reliability?.enabled !== false
      && validateConfig(config).every((issue) => !issue.code?.startsWith("config.reliability_"))
      ? createReliabilityV2Store(process.cwd(), config.reliability)
      : undefined,
    configGeneration: 0,
    economicSnapshot: initialEconomic.snapshot,
    economicPolicy: initialEconomic.policy,
    economicHistoryPolicy: initialEconomic.historyPolicy,
    dimoutPolicy: initialEconomic.dimout,
    economicPolicyValid,
    economicDiagnostics: initialEconomic.diagnostics,
    economicQuarantinedSourceRevisions: initialEconomic.quarantinedSourceRevisions,
    enabled: runtimeState.enabled,
    legacyClassifierEnabled: runtimeState.legacyClassifierEnabled,
    classifierRuntimeStateIssue: runtimeState.runtimeStateIssue,
    getClassifierEnablementForSession: (manager, targetConfig = state.config) => resolveClassifierEnablement(
      targetConfig.classifier?.enabled !== false,
      state.legacyClassifierEnabled,
      classifierSessionFor(manager).override,
      state.classifierRuntimeStateIssue,
    ),
    setClassifierSessionOverride: (manager, enabled) => {
      conversationContext.invalidate(manager, "classifier_override");
      classifierSessionFor(manager).override = enabled;
      invalidatePipeline(manager);
    },
    classifyForSession,
    getClassifierContextEvidence: (ctx) => {
      const session = classifierSessions.get(ctx.sessionManager);
      const sessionId = observedClassifierSessionId(ctx.sessionManager);
      if (!session || !sessionId || session.sessionId !== sessionId || session.controller.signal.aborted) {
        return [{ source: "classifier_context", status: "unknown", reason: "session_not_observed" }];
      }
      return conversationContext.evidence(ctx);
    },
    getClassifierDiagnosticAuthority: (ctx, scoped) => conversationContext.diagnosticAuthority(ctx, scoped),
    pinned: runtimeState.pinned,
    cacheEntries,
    providerCooldownStore,
    classifierMetricsStore,
    extensionDir,
    getAffinityAnchor: affinityAnchor,
    isBootstrapSelectionActive: (ctx) => bootstrapVerifiedSelectionConfig(ctx) !== undefined,
    // Read-only: a command view never triggers a credential resolution.
    getSignInExclusions: cachedSignInExclusions,
    effectiveClassifierBackend: (targetConfig, ctx) => ctx
      ? effectiveClassifierFor(ctx, targetConfig)
      : effectiveBackendOf(targetConfig, detectionEngine),
    getPipeline,
    invalidatePipeline,
    saveModeState: () => saveRuntimeState(runtimeStateFile,
      state.enabled === (state.config.enabled ?? true) ? {} : { enabled: state.enabled }),
    lastRegistryRefreshAt: undefined,
    forceRegistryRefresh: false,
  };

  /** 进入「不派发」状态（disabled / pinned）时各写一条状态转换记录（ADR-0177 D2）。 */
  function recordDispatchBlockedTransition(ctx: ExtensionContext): void {
    const requestedModel = ctx.model ? modelKey(ctx.model) : undefined;
    recordStateTransition(state.enabled ? "pinned" : "disabled", { requestedModel });
  }

  const dimoutObservations = createDimoutObservations();
  const allowanceAcquisition = createActiveAllowanceAcquisition(usageProviders);
  let allowanceSession: ExtensionContext["sessionManager"] | undefined;
  let allowanceEpoch = 0;
  const supportsUsageProvider = (provider: string) => usageProviders.some((item) => item.provider === provider);
  function allowanceBindings(ctx: ExtensionContext): ActiveAllowanceBinding[] {
    if (!state.dimoutPolicy?.enabled || !state.economicPolicy || !state.economicPolicyValid) return [];
    const pools = new Map<string, string[][]>();
    for (const [tier, rule] of Object.entries(state.dimoutPolicy.tiers)) {
      const scope = state.economicPolicy.scopes[rule.scopeRef];
      const models = state.config.models?.[tier];
      if (scope?.kind !== "provider" || models === undefined) {
        debug("allowance", "scope_skipped", { tier, scopeRef: rule.scopeRef,
          reason: scope?.kind !== "provider" ? "provider_scope_unavailable" : "tier_models_unavailable" });
        continue;
      }
      const blocker = runtimeAllowanceScopeBlocker(state.economicPolicy, rule.scopeRef, supportsUsageProvider);
      if (blocker) {
        debug("allowance", "scope_blocked", { tier, scopeRef: rule.scopeRef, reason: blocker });
        continue;
      }
      const list = pools.get(scope.provider) ?? [];
      const expanded = findCandidates(ctx, models).map(modelKey);
      // Keep an exact configured model the registry no longer has, so resolution reports
      // it as unsupported and retires stale facts instead of silently omitting the provider.
      const missing = (Array.isArray(models) ? models : [models])
        .filter((item) => typeof item === "string" && item.includes("/") && !expanded.includes(item));
      list.push(expanded.concat(missing));
      pools.set(scope.provider, list);
    }
    return usageProviders.flatMap((provider) => {
      const modelIds = configuredModelIds(provider.provider, pools.get(provider.provider) ?? []);
      return modelIds.length ? [{ provider, modelIds }] : [];
    });
  }
  function hasFreshAllowance(binding: ActiveAllowanceBinding): boolean {
    if (!state.economicPolicy || !state.economicSnapshot || !state.dimoutPolicy) return false;
    const now = Date.now();
    for (const rule of Object.values(state.dimoutPolicy.tiers)) {
      const scope = state.economicPolicy.scopes[rule.scopeRef];
      if (scope?.kind !== "provider" || scope.provider !== binding.provider.provider) continue;
      const sources = state.economicPolicy.sources.filter((source) => source.scopeRef === rule.scopeRef
        && isRuntimeEconomicSource(source) && runtimeAllowanceBinding(source)?.provider === binding.provider.provider);
      if (!sources.length) return false;
      const sourceIds = new Set(sources.map((source) => source.id));
      const expected = rule.windowId ? [rule.windowId] : binding.provider.windowIds;
      for (const windowId of expected) {
        const fresh = state.economicSnapshot.signals.some((signal) => {
          if (!sourceIds.has(signal.sourceId) || signal.scopeRef !== rule.scopeRef || !isRuntimeEconomicSignal(signal)) return false;
          const window = signal.windows.find((item) => item.id === windowId);
          if (!window) return false;
          const stamp = effectiveWindowStamp(signal, window);
          return stamp.observedAt <= now && now - stamp.observedAt <= (rule.maxAgeMs ?? Infinity)
            && stamp.expiresAt > now && (window.resetsAt === undefined || window.resetsAt > now);
        });
        if (!fresh) return false;
      }
    }
    return true;
  }
  function commitAllowance(ctx: ExtensionContext, result: ActiveAllowanceResult): void {
    debug("allowance", "acquisition_result", { provider: result.provider, kind: result.kind,
      windowIds: result.windows?.map((window) => window.id), observedAt: result.observedAt, retryAfterMs: result.retryAfterMs });
    try {
      if (result.kind === "denied" || result.kind === "unsupported") {
        retireAllowanceFacts(result.provider);
        allowanceDiagnostic(result.kind === "unsupported" ? "allowance.unsupported_binding" : "allowance.authentication_denied", result.provider);
      } else if (result.kind !== "ok" || !result.windows?.length || result.observedAt === undefined) {
        allowanceDiagnostic(result.kind === "invalid" ? "allowance.metadata_unavailable" : "allowance.refresh_unavailable", result.provider);
      } else if (state.economicSnapshot && state.economicPolicy && state.dimoutPolicy) {
        const binding = usageProviders.find((item) => item.provider === result.provider);
        if (!binding) return;
        const policy = registerDimoutRuntimeSources(state.economicPolicy, state.dimoutPolicy,
          { provider: binding.provider, expectedWindowIds: binding.windowIds });
        if (!policy) return;
        const publication = publishDimoutRuntimeEvidence(state.economicSnapshot, policy,
          { provider: result.provider, model: `${result.provider}/usage` }, result.windows, result.observedAt);
        debug("allowance", "publication_result", { provider: result.provider, accepted: publication.accepted,
          code: publication.code, diagnosticCodes: publication.diagnostics.map((item) => item.code) });
        if (publication.accepted) {
          state.economicPolicy = policy;
          state.economicSnapshot = publication.snapshot;
          allowanceDiagnostic(undefined, result.provider);
        } else allowanceDiagnostic("allowance.publication_unavailable", result.provider);
      }
      assessAllowanceRules(ctx);
    } catch { allowanceDiagnostic("allowance.acquisition_unavailable", result.provider); }
  }
  function startAllowanceAcquisition(ctx: ExtensionContext, force = false): void {
    if (process.env.PI_SUBAGENT_CHILD === "1") {
      debug("allowance", "acquisition_skipped", { reason: "child_agent", force });
      return;
    }
    if (!state.enabled || state.config.enabled === false) {
      debug("allowance", "acquisition_skipped", { reason: "routing_disabled", force });
      return;
    }
    if (state.pinned) {
      debug("allowance", "acquisition_skipped", { reason: "pinned", force });
      return;
    }
    if (!state.dimoutPolicy?.enabled) {
      debug("allowance", "acquisition_skipped", { reason: "dimout_disabled", force });
      return;
    }
    debug("allowance", "acquisition_check", { force, generation: state.configGeneration ?? 0 });
    const config = state.config;
    const generation = state.configGeneration ?? 0;
    const epoch = allowanceEpoch;
    let sessionId: string;
    debug("allowance", "session_binding_check", { bound: allowanceSession === ctx.sessionManager, force });
    try {
      if (allowanceSession !== ctx.sessionManager) return;
      sessionId = ctx.sessionManager.getSessionId();
    } catch {
      debug("allowance", "acquisition_skipped", { reason: "session_id_unavailable", force });
      return;
    }
    const bindings = allowanceBindings(ctx);
    debug("allowance", "bindings_resolved", { providers: bindings.map((binding) => ({
      provider: binding.provider.provider, modelIds: binding.modelIds,
    })) });
    for (const binding of bindings) {
      const fresh = hasFreshAllowance(binding);
      debug("allowance", "provider_evaluated", { provider: binding.provider.provider,
        modelIds: binding.modelIds, fresh, force });
      if (!force && fresh) continue;
      allowanceAcquisition.demand(ctx, binding, () => {
        try {
          return state.config === config && (state.configGeneration ?? 0) === generation
            && allowanceEpoch === epoch && allowanceSession === ctx.sessionManager
            && ctx.sessionManager.getSessionId() === sessionId && !ctx.signal?.aborted
            && process.env.PI_SUBAGENT_CHILD !== "1" && state.enabled && state.config.enabled !== false
            && !state.pinned && state.dimoutPolicy?.enabled === true;
        } catch { return false; }
      }, (result) => commitAllowance(ctx, result));
    }
  }
  function retireAllowanceFacts(provider?: string): void {
    const retired = retireDimoutRuntimeSources(state.economicPolicy, state.economicSnapshot, provider);
    state.economicPolicy = retired.policy;
    state.economicSnapshot = retired.snapshot;
    state.economicDiagnostics = provider === undefined
      ? state.economicDiagnostics?.filter((item) => !item.code.startsWith("allowance."))
      : recordAllowanceAttempt(state.economicPolicy, state.dimoutPolicy, state.economicDiagnostics ?? [], undefined, provider);
  }
  function retireAllowanceBinding(provider?: string): void {
    if (provider === undefined) allowanceEpoch++;
    allowanceAcquisition.retire(provider);
    retireAllowanceFacts(provider);
  }
  state.getAllowanceDiagnostics = () => {
    const diagnostics = state.economicDiagnostics ?? [];
    if (!state.economicPolicy || !state.dimoutPolicy?.enabled) return diagnostics;
    return describeAllowanceScopes(state.economicPolicy, state.dimoutPolicy, diagnostics, supportsUsageProvider);
  };
  function assessAllowanceRules(ctx: ExtensionContext): void {
    try {
      const diagnostics = state.getAllowanceDiagnostics?.() ?? [];
      state.economicDiagnostics = diagnostics;
      dimoutObservations.assess(ctx, state.configGeneration ?? 0, state.economicPolicy, state.economicSnapshot, state.dimoutPolicy,
        (scopeRef) => allowanceScopeReason(diagnostics, scopeRef));
    } catch { /* Optional acquisition diagnostics cannot interrupt routing. */ }
  }
  function allowanceDiagnostic(code: string | undefined, provider?: string): void {
    state.economicDiagnostics = recordAllowanceAttempt(state.economicPolicy, state.dimoutPolicy, state.economicDiagnostics ?? [], code, provider);
  }

  pi.on("turn_start", (_event, ctx) => {
    debug("allowance", "turn_start", { dimoutEnabled: Boolean(state.dimoutPolicy?.enabled),
      routingEnabled: state.enabled && state.config.enabled !== false, pinned: state.pinned,
      childAgent: process.env.PI_SUBAGENT_CHILD === "1" });
    if (!state.dimoutPolicy?.enabled || !state.enabled || state.pinned) return;
    startAllowanceAcquisition(ctx);
    assessAllowanceRules(ctx);
  });

  state.onConfigInstalled = (nextConfig, previousConfig, validatedReload = false, ctx) => {
    retireAllowanceBinding();
    dimoutObservations.resetAll();
    for (const record of autoBootstrapRecords) cancelAutoBootstrap(record.session, record.session === ctx?.sessionManager ? ctx : undefined);
    if (ctx && ctx.mode === "tui" && ctx.hasUI) ctx.ui.setWidget("bifrost-probe", []);
    void cleanupAllProviderTrials();
    state.bootstrapModelsInMemory = false;
    const previousReliability = previousConfig.reliability;
    const nextReliability = nextConfig.reliability;
    const keepActiveV2Store = previousReliability?.enabled !== false
      && nextReliability?.enabled !== false
      && (previousReliability?.failureThreshold ?? 3) === (nextReliability?.failureThreshold ?? 3)
      && (previousReliability?.windowMinutes ?? 5) === (nextReliability?.windowMinutes ?? 5)
      && (previousReliability?.cooldownMinutes ?? 60) === (nextReliability?.cooldownMinutes ?? 60)
      && (previousReliability?.cooldownOnAllowanceExhausted ?? true) === (nextReliability?.cooldownOnAllowanceExhausted ?? true)
      && (previousReliability?.allowanceCooldownScope ?? "provider") === (nextReliability?.allowanceCooldownScope ?? "provider")
      && (previousReliability?.retryOnAllowanceExhausted ?? false) === (nextReliability?.retryOnAllowanceExhausted ?? false)
      && (previousReliability?.observations?.enabled ?? false) === (nextReliability?.observations?.enabled ?? false);
    state.configGeneration = (state.configGeneration ?? 0) + 1;
    for (const reference of allowanceRetrySessions) {
      const session = reference.deref();
      if (session) clearAllowanceRetry(session, "config_changed");
      else allowanceRetrySessions.delete(reference);
    }
    debugLifecycle("config", "installed", undefined, undefined, {
      generation: state.configGeneration,
      reliabilityMode: "reliability_v2",
      routingEnabled: nextConfig.enabled === false ? false : true,
    });
    state.affinityConfigValid = validateConfig(nextConfig).every((issue) => issue.severity !== "error" || !issue.code?.startsWith("config.affinity_"));
    state.reliabilityV2ConfigValid = validateConfig(nextConfig).every((issue) => !issue.code?.startsWith("config.reliability_"));
    state.providerCooldownStore = nextConfig.reliability?.enabled === false || !state.reliabilityV2ConfigValid
      ? undefined : createProviderCooldownStore(process.cwd(), nextConfig.reliability);
    if (validatedReload) {
      try {
        state.providerCooldownStore?.store.readSnapshot();
        providerCooldownWriteFailed = false;
      } catch {
        providerCooldownWriteFailed = true;
      }
    }
    state.reliabilityV2Store = keepActiveV2Store && state.reliabilityV2ConfigValid
      ? state.reliabilityV2Store
      : nextConfig.reliability?.enabled !== false && state.reliabilityV2ConfigValid
        ? createReliabilityV2Store(process.cwd(), nextConfig.reliability)
        : undefined;
    // Existing receipts retain their originating store and config generation;
    // a later route/settlement abandons those exact leases without touching a
    // newer runtime's state.
    if (!keepActiveV2Store || !state.reliabilityV2ConfigValid) {
      for (const session of v2Receipts.knownSessions()) void cleanupV2Receipts(session);
    }
    affinityStore = usesRuntimeAffinity(nextConfig) ? createRuntimeAffinityStore() : undefined;
    pendingAffinityBySession = new WeakMap();
    if (ctx) startAllowanceAcquisition(ctx, true);
  };

  state.onManualControl = (session, action) => {
    conversationContext.invalidate(session, "manual_control");
    retireAllowanceBinding();
    dimoutObservations.hideAll();
    cancelAutoBootstrap(session);
    clearAllowanceRetry(session, "manual_control");
    debugLifecycle("bifrost", "manual_control", session, undefined, {
      action: action ?? "model_select",
      category: "routing_ownership_reset",
    });
    v2Receipts.advanceManual(session);
    void cleanupV2Receipts(session, "cancelled");
    affinityStore?.reset(session);
    pendingAffinityBySession.delete(session);
  };

  state.onInitStarted = (session) => {
    pendingBootstrapConfigBySession.delete(session);
    const record = autoBootstrapBySession.get(session);
    if (record?.autoClassifierModel && state.config === record.config
      && state.config.classifier?.model === record.autoClassifierModel) {
      const classifier = { ...state.config.classifier };
      if (record.originalConfig.classifier?.model === undefined) delete classifier.model;
      else classifier.model = record.originalConfig.classifier.model;
      state.config = { ...state.config, classifier };
    }
    cancelAutoBootstrap(session);
    return record?.originalConfig;
  };

  function cancelAutoBootstrap(session: IdentityObject, ctx?: ExtensionContext): void {
    const pending = autoBootstrapBySession.get(session);
    if (pending) {
      pending.cancelled = true;
      pending.controller.abort();
      autoBootstrapRecords.delete(pending);
    }
    autoBootstrapBySession.delete(session);
    if (ctx?.sessionManager === session) clearBifrostWidgets(ctx);
  }

  function installPendingBootstrapConfig(session: IdentityObject): void {
    const pending = pendingBootstrapConfigBySession.get(session);
    if (!pending) return;
    pendingBootstrapConfigBySession.delete(session);
    const { record, config } = pending;
    if ((!record.configPersisted && (record.cancelled || autoBootstrapBySession.get(session) !== record
      || (autoBootstrapLifecycleBySession.get(session) ?? 0) !== record.lifecycle))
      || state.config !== record.config
      || (state.configGeneration ?? 0) !== record.configGeneration
      || resolve(process.cwd()) !== record.projectRoot) return;
    state.config = config;
    state.invalidatePipeline();
    state.bootstrapModelsInMemory = false;
    if (!configHasNoPools(config)) autoBootstrapBySession.delete(session);
    autoBootstrapRecords.delete(record);
  }

  function bootstrapContextStillEligible(): boolean {
    const userFiles = hasUserBootstrapFiles(process.cwd(), getAgentDir(), CONFIG_DIR_NAME, join(extensionDir, "bifrost.json"));
    const runtimePreferencesChanged = hasBlockingRuntimePreferences(runtimeStateFile);
    const emptyFirstUseConfig = configHasNoPools(state.config);
    return state.enabled && !state.pinned
      && state.tierPolicyValid !== false
      // Empty code defaults are the input to first-use pool generation; the
      // completed provisional config is validated after pools are installed.
      && (emptyFirstUseConfig || !validateConfig(state.config).some((issue) => issue.severity === "error"))
      && canBootstrapModels({
        ...userFiles,
        runtimePreferences: runtimePreferencesChanged,
        extensionRoutingOverride: hasExplicitExtensionRoutingFile(join(extensionDir, "bifrost.json")),
    });
  }

  function autoBootstrapOwnsCurrentUi(record: AutoBootstrapRecord): boolean {
    return autoBootstrapBySession.get(record.session) === record
      && (autoBootstrapLifecycleBySession.get(record.session) ?? 0) === record.lifecycle
      && state.config === record.config
      && (state.configGeneration ?? 0) === record.configGeneration
      && resolve(process.cwd()) === record.projectRoot;
  }

  function autoBootstrapCanUpdateProgress(record: AutoBootstrapRecord): boolean {
    return autoBootstrapOwnsCurrentUi(record) && !record.cancelled && !record.controller.signal.aborted
      && state.bootstrapModelsInMemory === true && bootstrapContextStillEligible();
  }

  function bootstrapVerifiedSelectionConfig(ctx: ExtensionContext): BifrostConfig | undefined {
    const record = autoBootstrapBySession.get(ctx.sessionManager);
    if (!record || !autoBootstrapCanUpdateProgress(record) || record.verified.size === 0) return undefined;
    const models = Object.fromEntries(Object.entries(state.config.models ?? {}).map(([tier, pool]) => [
      tier, Array.isArray(pool) ? pool.filter((key) => record.verified.has(key)) : [],
    ]));
    const defaultTier = models[state.config.default ?? ""]?.length
      ? state.config.default
      : Object.keys(models).find((tier) => models[tier]?.length);
    return defaultTier ? { ...state.config, default: defaultTier, models } : undefined;
  }

  function renderAutoBootstrapProgress(ctx: ExtensionContext, record: AutoBootstrapRecord): void {
    if (!record.progress || !autoBootstrapCanUpdateProgress(record)) return;
    if (ctx.mode === "tui" && ctx.hasUI) {
      const { done, total, passed } = record.progress;
      ctx.ui.setWidget("bifrost-probe", [`Checking models: ${done}/${total}`, `  passed: ${passed}`]);
    }
  }

  function clearAutoBootstrapProgress(ctx: ExtensionContext, record: AutoBootstrapRecord): void {
    if (!autoBootstrapOwnsCurrentUi(record)) return;
    if (ctx.mode === "tui" && ctx.hasUI) ctx.ui.setWidget("bifrost-probe", []);
  }

  function bootstrapStillEligible(): boolean {
    return configHasNoPools(state.config) && bootstrapContextStillEligible();
  }

  function persistAutoBootstrap(
    ctx: ExtensionContext,
    session: IdentityObject,
    record: AutoBootstrapRecord,
    nextConfig: BifrostConfig,
    generatedModels: Record<string, string[]>,
  ): void {
    const generation = record.configGeneration;
    const ownsPersistence = (): boolean => !record.cancelled
      && autoBootstrapBySession.get(session) === record
      && (autoBootstrapLifecycleBySession.get(session) ?? 0) === record.lifecycle
      && resolve(process.cwd()) === record.projectRoot
      && state.config === record.config
      && (state.configGeneration ?? 0) === generation
      && state.bootstrapModelsInMemory === true
      && !record.controller.signal.aborted;
    const stillOwned = (): boolean => ownsPersistence() && bootstrapContextStillEligible();
    const warn = (): void => {
      if (!record.cancelled) log(ctx, "Bifrost could not safely save the detected pools to project config; routing continues with in-memory pools.", "warning");
    };

    if (!stillOwned()) {
      if (ownsPersistence()) warn();
      return;
    }
    const projectDirectory = record.projectRoot;
    const piDirectory = join(projectDirectory, CONFIG_DIR_NAME);
    const configPath = join(piDirectory, "bifrost.json");
    const ownershipPath = runtimeFile("reconcile-ownership.json", projectDirectory, "bifrost-reconcile-ownership.json");
    const journalPath = runtimeFile("reconcile.journal", projectDirectory, "bifrost-reconcile.journal");
    try {
      try { mkdirSync(piDirectory, 0o700); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const piStats = lstatSync(piDirectory);
      if (!piStats.isDirectory() || piStats.isSymbolicLink()
        || realpathSync(piDirectory) !== join(realpathSync(projectDirectory), CONFIG_DIR_NAME)) {
        warn();
        return;
      }
      if (!stillOwned()) {
        if (ownsPersistence()) warn();
        return;
      }

      let expectedConfigDigest: string | null = null;
      try {
        const configStats = lstatSync(configPath);
        if (!configStats.isFile() || configStats.isSymbolicLink() || configStats.size > 65_536) {
          warn();
          return;
        }
        const existingBytes = readFileSync(configPath);
        const existing = JSON.parse(existingBytes.toString("utf8")) as unknown;
        if (!existing || typeof existing !== "object" || Array.isArray(existing) || Object.keys(existing).length !== 0) {
          warn();
          return;
        }
        expectedConfigDigest = createHash("sha256").update(existingBytes).digest("hex");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          warn();
          return;
        }
      }
      for (const path of [ownershipPath, journalPath]) {
        try { lstatSync(path); warn(); return; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") { warn(); return; } }
      }
      const ownership = buildInitOwnershipReceipt(generatedModels, record.originalConfig.models ?? {});
      if (!ownership) return;
      if (!stillOwned()) {
        if (ownsPersistence()) warn();
        return;
      }
      const ownershipBytes = Buffer.from(JSON.stringify(ownership, null, 2) + "\n", "utf8");
      const savedConfig = serializeBootstrapConfig(
        mergeConfig(BUNDLED_PUBLIC_INIT_DEFAULTS as BifrostConfig, nextConfig),
        nextConfig.default ?? "general",
        generatedModels,
      );
      const configBytes = Buffer.from(JSON.stringify(savedConfig, null, 2) + "\n", "utf8");
      applyReconciliationTransaction({
        configPath,
        ownershipPath,
        journalPath,
        expectedConfigDigest,
        expectedOwnershipDigest: null,
        nextConfigBytes: configBytes,
        nextOwnershipBytes: ownershipBytes,
      });
      if (ownsPersistence()) {
        record.configPersisted = true;
        pendingBootstrapConfigBySession.set(session, {
          record,
          config: {
            ...nextConfig,
            models: generatedModels,
            categoryStrategies: savedConfig.categoryStrategies,
            rules: savedConfig.rules ?? [],
          },
        });
        log(ctx, `Bifrost saved the detected starter pools to project config at ${configPath}.`);
      }
    } catch {
      warn();
    }
  }

  function startAutoBootstrap(ctx: ExtensionContext): AutoBootstrapRecord | undefined {
    const session = ctx.sessionManager;
    const existing = autoBootstrapBySession.get(session);
    if (existing && !existing.cancelled) return existing;
    if (!bootstrapStillEligible()) return undefined;
    const config = state.config;
    const configGeneration = state.configGeneration ?? 0;
    const record: AutoBootstrapRecord = {
      originalConfig: config,
      config,
      configGeneration,
      session,
      projectRoot: resolve(process.cwd()),
      lifecycle: autoBootstrapLifecycleBySession.get(session) ?? 0,
      controller: new AbortController(),
      cancelled: false,
      configPersisted: false,
      verified: new Set(),
      promise: Promise.resolve(false),
    };
    const stillOwned = (): boolean => !record.cancelled
      && (autoBootstrapLifecycleBySession.get(session) ?? 0) === record.lifecycle
      && state.config === record.config
      && (state.configGeneration ?? 0) === record.configGeneration
      && bootstrapContextStillEligible();
    record.promise = Promise.resolve().then(() => {
      if (!stillOwned()) return false;
      let available: readonly Model<Api>[];
      try { available = ctx.modelRegistry.getAvailable(); }
      catch { available = []; }
      const catalogModels = available.filter((model) => !isVirtualModel(model));
      const pools = buildBootstrapPools(catalogModels);
      if (!pools) {
        log(ctx, "Bifrost: Pi has no available chat models. Sign in to a provider or refresh Pi's catalog; /model-router init can refresh the model list.", "warning");
        return false;
      }
      if (hasRecentCompleteFailedProbeReport(runtimeFile("probe.json", record.projectRoot, "bifrost-probe.json"), catalogModels)) {
        log(ctx, "The recent health report found no usable models; automatic probing is paused. Check provider access, then run /model-router init -f to retry.", "warning");
        return false;
      }
      if (!stillOwned()) return false;
      const effective = state.effectiveClassifierBackend(state.config, ctx);
      const classifier = state.config.classifier;
      // 只读一次 v2 快照：循环里逐模型 readSnapshot 会做 100 次持久读取（auto-bootstrap 有界读测试压这条）。
      const bootstrapReliability = reliabilityView(state.reliabilityV2Store, state.config.reliability);
      const classifierModel = state.enabled && classifierEnablementFor(ctx).enabled
        && effective.backend === CLASSIFIER_BACKEND_IDS.prompt && classifier?.model === undefined
        ? [...catalogModels]
          .sort((a, b) => modelKey(a).localeCompare(modelKey(b)))
          .find((model) => {
            const key = modelKey(model);
            const circuit = getCircuitState(bootstrapReliability, key, Date.now(), state.config.reliability);
            let providerUnavailable = false;
            if (providerCooldownsEnabled()) {
              try {
                const provider = state.providerCooldownStore?.read(
                  model.provider,
                  state.config.reliability?.cooldownOnAllowanceExhausted !== false
                    && state.config.reliability?.allowanceCooldownScope !== "model",
                );
                providerUnavailable = providerCooldownWriteFailed || !provider
                  || provider.openUntil !== undefined || provider.trialActive || provider.recoveryPending;
              } catch { providerUnavailable = true; }
            }
            return !providerUnavailable && !circuit.open;
          })
        : undefined;
      if (classifierModel) record.autoClassifierModel = modelKey(classifierModel);
      const nextConfig: BifrostConfig = {
        ...state.config,
        default: pools.default,
        models: {
          ...Object.fromEntries(Object.keys(state.config.categoryStrategies ?? {}).map((tier) => [tier, []])),
          ...pools.models,
        },
        ...(classifierModel ? { classifier: { ...classifier, model: modelKey(classifierModel), method: classifier?.method ?? "auto" } } : {}),
      };
      if (validateConfig(nextConfig).some((issue) => issue.severity === "error") || !stillOwned()) return false;
      state.config = nextConfig;
      record.config = nextConfig;
      record.configGeneration = state.configGeneration ?? 0;
      state.invalidatePipeline();
      state.bootstrapModelsInMemory = true;
      log(ctx, `Bifrost loaded ${Object.values(pools.models).reduce((count, pool) => count + pool.length, 0)} provisional chat model(s) into in-memory pools; checking model access in the background.`);
      record.progress = { done: 0, total: catalogModels.length, passed: 0 };
      renderAutoBootstrapProgress(ctx, record);
      const configAfterInstall = state.config;
      const generationAfterInstall = state.configGeneration ?? 0;
      const pendingDeniedProviders = new Map<string, number>();
      const providerPauseWrites: Promise<void>[] = [];
      let persistenceWarningShown = false;
      let lastStatusUpdate = 0;
      const statusUpdateInterval = 200;
      const warnBootstrapSaveBlocked = (): void => {
        if (persistenceWarningShown || record.cancelled) return;
        persistenceWarningShown = true;
        log(ctx, "Bifrost could not safely save the detected pools to project config; routing continues with in-memory pools.", "warning");
      };
      const recordOwnsConfig = (): boolean => !record.cancelled
        && (autoBootstrapLifecycleBySession.get(session) ?? 0) === record.lifecycle
        && state.config === configAfterInstall
        && (state.configGeneration ?? 0) === generationAfterInstall
        && resolve(process.cwd()) === record.projectRoot
        && !record.controller.signal.aborted;
      const readProbeEligibilitySnapshot = (models: readonly Model<Api>[]) => {
        try {
          const now = Date.now();
          const reliability = reliabilityView(state.reliabilityV2Store, state.config.reliability, now);
          const providerChecks = providerCooldownsEnabled();
          if (providerChecks && (providerCooldownWriteFailed || !state.providerCooldownStore)) return undefined;
          const providers = providerChecks
            ? state.providerCooldownStore!.readMany(models.map((model) => model.provider),
              state.config.reliability?.cooldownOnAllowanceExhausted !== false
                && state.config.reliability?.allowanceCooldownScope !== "model", now)
            : undefined;
          return { now, reliability, providers };
        } catch { return undefined; }
      };
      const canProbe = (model: Model<Api>, snapshot?: NonNullable<ReturnType<typeof readProbeEligibilitySnapshot>>): boolean => {
        if (!recordOwnsConfig()) {
          record.controller.abort();
          return false;
        }
        if (!bootstrapContextStillEligible()) {
          warnBootstrapSaveBlocked();
          record.controller.abort();
          return false;
        }
        if (state.config !== configAfterInstall
          || (state.configGeneration ?? 0) !== generationAfterInstall) {
          record.controller.abort();
          return false;
        }
        try {
          if (pendingDeniedProviders.has(model.provider)) return false;
          const now = snapshot?.now ?? Date.now();
          const reliability = snapshot?.reliability ?? reliabilityView(state.reliabilityV2Store, state.config.reliability, now);
          const circuit = getCircuitState(reliability, modelKey(model), now, state.config.reliability);
          if (circuit.open || circuit.trialActive) return false;
          if (providerCooldownsEnabled()) {
            if (providerCooldownWriteFailed || !state.providerCooldownStore) return false;
            const provider = snapshot ? snapshot.providers?.get(model.provider) : state.providerCooldownStore.read(
              model.provider,
              state.config.reliability?.cooldownOnAllowanceExhausted !== false
                && state.config.reliability?.allowanceCooldownScope !== "model",
              now,
            );
            if (!provider || provider.openUntil !== undefined || provider.trialActive || provider.recoveryPending) return false;
          }
          return true;
        } catch { return false; }
      };
      const initialEligibility = readProbeEligibilitySnapshot(catalogModels);
      const probeModels = initialEligibility ? catalogModels.filter((model) => canProbe(model, initialEligibility)) : [];
      if (probeModels.length === 0) {
        autoBootstrapRecords.delete(record);
        clearAutoBootstrapProgress(ctx, record);
        log(ctx, "No catalog models are currently eligible for background checks; existing provider and model pauses remain in force.", "warning");
        return true;
      }
      void runProbe(ctx, {
        ...probeOptionsFromConfig(state.config.probe),
        models: catalogModels,
        concurrency: state.config.probe?.concurrency ?? 3,
        // 每次 admission 复用本次快照（v2 readSnapshot 是一次持久读；逐模型重读会让 100 模型扫描读 100 次）。
        shouldProbe: (model) => canProbe(model, initialEligibility),
        signal: record.controller.signal,
        onProgress: (_done, _total, result) => {
          if (!autoBootstrapCanUpdateProgress(record)) return;
          if (result.status === "ok") record.verified.add(`${result.provider}/${result.model}`);
          const progress = record.progress!;
          record.progress = { ...progress, done: _done, passed: progress.passed + (result.status === "ok" ? 1 : 0) };
          const now = Date.now();
          if (now - lastStatusUpdate > statusUpdateInterval || _done === _total) {
            renderAutoBootstrapProgress(ctx, record);
            lastStatusUpdate = now;
          }
          if (result.status !== "error" || !stillOwned()) return;
          const model = catalogModels.find((candidate) => candidate.provider === result.provider && candidate.id === result.model);
          if (!model) return;
          const observedAt = Date.now();
          const observation = normalizeFailureObservation({
            outcomeId: randomUUID(),
            modelKey: modelKey(model),
            source: "probe",
            errorText: result.error,
            observedAt,
          }, { now: observedAt });
          const intent = pauseIntentFor(modelKey(model), "probe", observation, "legacy-terminal",
            hasExplicit429StatusText(result.error ?? ""), observedAt);
          if (!intent || !recordOwnsConfig()) return;
          const provider = model.provider;
          pendingDeniedProviders.set(provider, (pendingDeniedProviders.get(provider) ?? 0) + 1);
          providerPauseWrites.push(applyProviderPause(provider, intent, observedAt).then((openUntil) => {
            try {
              if (intent.kind === "rate" && autoBootstrapCanUpdateProgress(record)) {
                log(ctx, `Bifrost paused provider ${provider} for 5 seconds: rate limit inferred from probe error text (until ${new Date(openUntil).toISOString()}).`, "warning");
              }
            } catch { /* an optional notification cannot invalidate a saved cooldown */ }
          }).catch(() => {
            providerCooldownWriteFailed = true;
          }).finally(() => {
            const remaining = (pendingDeniedProviders.get(provider) ?? 1) - 1;
            if (remaining > 0) pendingDeniedProviders.set(provider, remaining);
            else pendingDeniedProviders.delete(provider);
          }));
        },
      }).then(async ({ results, cancelled }) => {
        await Promise.all(providerPauseWrites);
        if (autoBootstrapOwnsCurrentUi(record)) clearAutoBootstrapProgress(ctx, record);
        if (cancelled || state.config !== configAfterInstall
          || (state.configGeneration ?? 0) !== generationAfterInstall) {
          return;
        }
        if (!stillOwned()) {
          if (recordOwnsConfig()) warnBootstrapSaveBlocked();
          return;
        }
        let currentCatalogModels: readonly Model<Api>[];
        try { currentCatalogModels = ctx.modelRegistry.getAvailable().filter((model) => !isVirtualModel(model)); }
        catch {
          log(ctx, "Bifrost could not confirm the current model catalog after background checks; no starter config was saved.", "warning");
          autoBootstrapRecords.delete(record);
          return;
        }
        const currentModels = new Map(currentCatalogModels.map((model) => [modelKey(model), model]));
        const finalEligibility = readProbeEligibilitySnapshot(currentCatalogModels);
        const verified = new Set(results.filter((result) => result.status === "ok"
          && currentModels.has(`${result.provider}/${result.model}`)
          && finalEligibility && canProbe(currentModels.get(`${result.provider}/${result.model}`)!, finalEligibility))
          .map((result) => `${result.provider}/${result.model}`));
        const verifiedModels = Object.fromEntries(Object.keys(nextConfig.models ?? {}).map((tier) => [
          tier,
          (pools.models[tier] ?? []).filter((key) => verified.has(key)),
        ]));
        if (!Object.values(verifiedModels).some((pool) => pool.length > 0)) {
          pendingBootstrapConfigBySession.set(session, { record, config });
          autoBootstrapRecords.delete(record);
          log(ctx, "No catalog models passed the background health check; starter config was not saved. Check provider access, then run /model-router init when ready.", "warning");
          return;
        }
        const defaultTier = verifiedModels[pools.default]?.length
          ? pools.default
          : Object.keys(verifiedModels).find((tier) => verifiedModels[tier]?.length)!;
        const verifiedConfig: BifrostConfig = { ...nextConfig, default: defaultTier, models: verifiedModels };
        const autoClassifier = classifierModel && !verified.has(modelKey(classifierModel))
          && config.classifier?.model === undefined;
        if (autoClassifier) {
          const { model: _model, ...classifierWithoutModel } = verifiedConfig.classifier ?? {};
          verifiedConfig.classifier = classifierWithoutModel;
        }
        if (validateConfig(verifiedConfig).some((issue) => issue.severity === "error")) return;
        state.config = configAfterInstall;
        persistAutoBootstrap(ctx, session, record, verifiedConfig, verifiedModels);
        autoBootstrapRecords.delete(record);
      }).catch(() => {
        if (autoBootstrapOwnsCurrentUi(record)) {
          clearAutoBootstrapProgress(ctx, record);
          if (autoBootstrapCanUpdateProgress(record)) {
            log(ctx, "Bifrost could not finish its background health check; provisional pools remain available and no config was saved.", "warning");
          }
        }
        autoBootstrapRecords.delete(record);
      });
      return true;
    }).catch(() => false).then((ready) => {
      if (!ready) {
        autoBootstrapRecords.delete(record);
        if (autoBootstrapBySession.get(session) === record) autoBootstrapBySession.delete(session);
      }
      return ready;
    });
    autoBootstrapBySession.set(session, record);
    autoBootstrapRecords.add(record);
    return record;
  }

  async function joinAutoBootstrap(ctx: ExtensionContext): Promise<boolean> {
    if (ctx.signal?.aborted) return false;
    const record = startAutoBootstrap(ctx);
    if (!record) return false;
    setBifrostWorkingMessage(ctx, "Bifrost preparing model pools...");
    try { return await record.promise; }
    finally { setBifrostWorkingMessage(ctx, undefined); }
  }

  interface AutoUserBoundary {
    readonly sessionId: string;
    readonly entryId: string;
    readonly message: object;
    readonly branchEpoch: number;
    readonly manualGeneration: number;
    readonly configGeneration: number;
  }

  interface AutoRouteProof extends Omit<AutoUserBoundary, "message"> {
    readonly userMessage: WeakRef<object>;
    readonly modelKey: string;
    readonly requestedTier: string;
    readonly selectedTier: string;
    readonly explicitTier: boolean;
    readonly nativeFailoverOrigin?: "automatic" | "explicit_tier";
    readonly attemptedModels?: readonly string[];
    readonly signInExclusions?: ReadonlySet<string>;
  }

  interface PendingAllowanceFailure extends Omit<AutoUserBoundary, "message"> {
    readonly userMessage: WeakRef<object>;
    readonly assistantEntryId: string;
    readonly assistantMessage: WeakRef<object>;
    readonly failedModelKey: string;
    readonly requestedTier: string;
    readonly selectedTier: string;
    readonly explicitTier: boolean;
    readonly observation: NonNullable<ReturnType<typeof normalizeFailureObservation>>;
    readonly receipt?: AutoDispatchReceipt;
  }

  interface AllowanceRetryToken extends Omit<AutoUserBoundary, "message"> {
    readonly userMessage: WeakRef<object>;
    readonly failedModelKey: string;
    readonly failureCategory: "allowance_exhausted" | "billing_denied";
    readonly assistantEntryId: string;
    readonly approvedAssistantEntryIds: readonly string[];
    readonly requestedTier: string;
    readonly explicitTier: boolean;
    readonly candidateKey: string;
    readonly selectedTier: string;
    readonly randomValue: number;
    readonly expiresAt: number;
  }

  function findAutoUserBoundary(ctx: ExtensionContext, request: ModelRouteRequest): AutoUserBoundary | undefined {
    const branch = ctx.sessionManager.getBranch();
    const latestBranchUser = branch.filter((entry): entry is SessionMessageEntry =>
      entry.type === "message" && entry.message.role === "user").at(-1);
    const sessionId = ctx.sessionManager.getHeader()?.id;
    if (!latestBranchUser || !sessionId || !request.messages.some((message) => message === latestBranchUser.message)) return undefined;
    const matches = branch.filter((entry) => entry.type === "message" && entry.message === latestBranchUser.message);
    if (matches.length !== 1) return undefined;
    const owner = v2Receipts.forSession(ctx.sessionManager);
    return {
      sessionId,
      entryId: latestBranchUser.id,
      message: latestBranchUser.message,
      branchEpoch: owner.branchEpoch,
      manualGeneration: owner.manualGeneration,
      configGeneration: state.configGeneration ?? 0,
    };
  }

  const conversationContext = createPiClassifierContext({
    getState: () => state,
    getEpochs: (manager) => v2Receipts.forSession(manager),
    classifierEnabled: (ctx) => classifierEnablementFor(ctx).enabled,
    typeSafeCredentialAvailable: () => resolveTypeSafeApiKey().source !== "missing",
    classifierGeneration: (manager) => classifierSessionFor(manager).generation,
    lastProof: (manager) => autoRouteProofsBySession.get(manager)?.at(-1),
    trace: (manager, turn, event, reason, requestId) => debugLifecycle("classifier-context", event, manager, turn, { reason, request_correlation_id: requestId ?? null }),
  });

  function debugRequestTurn(ctx: ExtensionContext, request: ModelRouteRequest): object | undefined {
    if (!isDebugEnabled()) return undefined;
    try {
      const branch = ctx.sessionManager.getBranch();
      const latestUser = branch.filter((entry): entry is SessionMessageEntry =>
        entry.type === "message" && entry.message.role === "user").at(-1);
      if (!latestUser || !request.messages.some((message) => message === latestUser.message)) return undefined;
      const matches = branch.filter((entry) => entry.type === "message" && entry.message === latestUser.message);
      return matches.length === 1 ? latestUser.message : undefined;
    } catch { return undefined; }
  }

  function autoBoundarySessionManualBranchActive(ctx: ExtensionContext, boundary: AutoUserBoundary): boolean {
    if (ctx.sessionManager.getHeader()?.id !== boundary.sessionId) return false;
    const owner = v2Receipts.forSession(ctx.sessionManager);
    if (owner.branchEpoch !== boundary.branchEpoch || owner.manualGeneration !== boundary.manualGeneration || !state.enabled || state.pinned) return false;
    const branch = ctx.sessionManager.getBranch();
    const matches = branch.filter((entry) =>
      entry.type === "message" && entry.id === boundary.entryId && entry.message === boundary.message);
    const latestUser = branch.filter((entry): entry is SessionMessageEntry =>
      entry.type === "message" && entry.message.role === "user").at(-1);
    return matches.length === 1 && latestUser?.id === boundary.entryId && latestUser.message === boundary.message;
  }

  function autoBoundaryStillActive(ctx: ExtensionContext, boundary: AutoUserBoundary): boolean {
    return autoBoundarySessionManualBranchActive(ctx, boundary)
      && (state.configGeneration ?? 0) === boundary.configGeneration;
  }

  function turnUserBoundary(ctx: ExtensionContext, event: TurnEndEvent): { entryId: string; message: object } | undefined {
    const branch = ctx.sessionManager.getBranch();
    const assistantIndexes = branch.flatMap((entry, index) =>
      entry.type === "message" && entry.id === event.messageEntryId && entry.message === event.message
        ? [index] : []);
    if (assistantIndexes.length !== 1 || event.message.role !== "assistant") return undefined;
    for (let index = assistantIndexes[0]! - 1; index >= 0; index -= 1) {
      const entry = branch[index]!;
      if (entry.type === "message" && entry.message.role === "user") return { entryId: entry.id, message: entry.message };
    }
    return undefined;
  }

  function hasActiveAllowanceRetryAttempt(
    ctx: ExtensionContext,
    boundary: { entryId: string; message: object },
    failedModelKey: string,
  ): boolean {
    const attempt = allowanceRetryAttemptBySession.get(ctx.sessionManager);
    return !!attempt && attempt.userMessage.deref() === boundary.message && attempt.entryId === boundary.entryId
      && attempt.candidateKey === failedModelKey && attempt.candidateKey !== attempt.failedModelKey
      && attempt.expiresAt > Date.now() && !ctx.signal?.aborted && !ctx.hasPendingMessages?.()
      && autoBoundaryStillActive(ctx, {
        sessionId: attempt.sessionId,
        entryId: attempt.entryId,
        message: boundary.message,
        branchEpoch: attempt.branchEpoch,
        manualGeneration: attempt.manualGeneration,
        configGeneration: attempt.configGeneration,
      });
  }

  function allowanceFailureStopReason(
    ctx: ExtensionContext,
    event: TurnEndEvent,
    boundary: { entryId: string; message: object },
    failedModelKey: string,
    failureCategory: NonNullable<ReturnType<typeof normalizeFailureObservation>>["category"],
  ): string {
    const content = (event.message as { content?: unknown }).content;
    if ((Array.isArray(content) && content.length > 0)
      || event.toolResults.length > 0 || event.toolResultEntryIds.length > 0) {
      return "Automatic retry stopped because this turn produced output or used tools.";
    }
    if (hasActiveAllowanceRetryAttempt(ctx, boundary, failedModelKey)) {
      const failureLabel = failureCategory === "billing_denied" ? "a billing denial"
        : failureCategory === "allowance_exhausted" ? "a usage limit" : "another failure";
      return `The alternate also returned ${failureLabel}. Automatic retry limit reached.`;
    }
    return "Automatic retry stopped because this turn had other activity.";
  }

  function isSideEffectFreeAllowanceFailure(
    ctx: ExtensionContext,
    assistantMessage: IdentityObject,
    assistantEntryId: string,
    boundary: { entryId: string; message: object },
    failedModelKey: string,
    toolResults: readonly unknown[] = [],
    toolResultEntryIds: readonly unknown[] = [],
    approvedAssistantEntryIds?: readonly string[],
    requireCurrentOmitted = false,
  ): string[] | undefined {
    // Consumed steering is no longer pending and can appear as the latest user.
    const activity = allowanceActivityBySession.get(ctx.sessionManager);
    if (!activity || activity.multipleUsers || activity.firstUser !== boundary.message) return undefined;
    const failedMessage = assistantMessage as { role?: unknown; stopReason?: unknown; content?: unknown };
    if (failedMessage.role !== "assistant" || failedMessage.stopReason !== "error") return undefined;
    if (!Array.isArray(failedMessage.content) || failedMessage.content.length !== 0) return undefined;
    if (toolResults.length > 0 || toolResultEntryIds.length > 0) return undefined;
    // Pi computes canContinue before this event's context edits are applied. An empty
    // failed response is therefore marked non-continuable until we omit it below.
    if (ctx.signal?.aborted || ctx.hasPendingMessages?.()) return undefined;
    const branch = ctx.sessionManager.getBranch();
    const userIndexes = branch.flatMap((entry, index) => entry.type === "message"
      && entry.id === boundary.entryId && entry.message === boundary.message ? [index] : []);
    const assistantIndexes = branch.flatMap((entry, index) => entry.type === "message"
      && entry.id === assistantEntryId && entry.message === assistantMessage ? [index] : []);
    let latestAssistantIndex = -1;
    branch.forEach((entry, index) => {
      if (entry.type === "message" && entry.message.role === "assistant") latestAssistantIndex = index;
    });
    if (userIndexes.length !== 1 || assistantIndexes.length !== 1 || latestAssistantIndex !== assistantIndexes[0]) return undefined;
    const allowedRetryEntries = new Set<string>();
    const omittedRetryEntries = new Set<string>();
    // Pi applies the final context edit after its assistant entry. Inspect the
    // complete suffix so a later tool/result/custom entry cannot hide there.
    for (let index = userIndexes[0]! + 1; index < branch.length; index += 1) {
      const entry = branch[index]!;
      if (entry.type === "message" && entry.message.role === "assistant") {
        const message = entry.message as { provider?: unknown; model?: unknown; stopReason?: unknown; content?: unknown };
        if (`${String(message.provider)}/${String(message.model)}` !== failedModelKey
          || message.stopReason !== "error" || !Array.isArray(message.content) || message.content.length !== 0) return undefined;
        allowedRetryEntries.add(entry.id);
        continue;
      }
      if (entry.type === "context_edit" && entry.replacement === null
        && allowedRetryEntries.has(entry.targetId) && !omittedRetryEntries.has(entry.targetId)) {
        omittedRetryEntries.add(entry.targetId);
        continue;
      }
      return undefined;
    }
    if (!allowedRetryEntries.has(assistantEntryId)
      || [...allowedRetryEntries].some((id) => id !== assistantEntryId && !omittedRetryEntries.has(id))
      || (requireCurrentOmitted && !omittedRetryEntries.has(assistantEntryId))) return undefined;
    const approved = [...allowedRetryEntries];
    if (approvedAssistantEntryIds && (approved.length !== approvedAssistantEntryIds.length
      || approved.some((id, index) => id !== approvedAssistantEntryIds[index]))) return undefined;
    return approved;
  }

  function uniqueV1RouteProof(
    ctx: ExtensionContext,
    boundary: { entryId: string; message: object },
    model: string,
  ): AutoRouteProof | undefined {
    const matches = (autoRouteProofsBySession.get(ctx.sessionManager) ?? []).filter((proof) =>
      proof.modelKey === model && proof.entryId === boundary.entryId && proof.userMessage.deref() === boundary.message
      && autoBoundaryStillActive(ctx, { ...proof, message: boundary.message }));
    return matches.length === 1 ? matches[0] : undefined;
  }

  async function retryAllowanceFailure(
    ctx: ExtensionContext,
    pending: PendingAllowanceFailure,
    event: AgentBeforeSettleEvent,
  ): Promise<{ entries: TurnEndEvent["entries"]; continue: true } | undefined> {
    const boundaryMessage = pending.userMessage.deref();
    const assistantMessage = pending.assistantMessage.deref();
    if (!boundaryMessage || !assistantMessage) return undefined;
    const boundary = { entryId: pending.entryId, message: boundaryMessage };
    const { failedModelKey, requestedTier, observation, receipt } = pending;
    const reliability = state.config.reliability;
    if (!runtimeAllowanceEvidence(observation, {
      modelKey: failedModelKey, outcomeId: receipt?.outcomeId,
      attribution: ctx.signal?.aborted ? "unconfirmed" : "legacy-terminal", now: Date.now(),
    })) return undefined;
    if (observation.category !== "allowance_exhausted" && observation.category !== "billing_denied") return undefined;
    const failureCategory = observation.category;
    const approvedAssistantEntryIds = isSideEffectFreeAllowanceFailure(ctx, assistantMessage, pending.assistantEntryId, boundary, failedModelKey);
    if (reliability?.retryOnAllowanceExhausted !== true) {
      setAllowanceRetryStopReason(ctx, allowanceRetryOffNotice());
      return undefined;
    }
    if (reliability?.enabled === false || reliability?.cooldownOnAllowanceExhausted === false) {
      setAllowanceRetryStopReason(ctx, "Terminal allowance retry requires reliability and allowance cooldowns to be enabled.");
      return undefined;
    }
    if (!approvedAssistantEntryIds) {
      setAllowanceRetryStopReason(ctx, "The turn changed before retry; no request was sent.");
      return undefined;
    }
    if (!isBifrostAuto(ctx.model) || !state.enabled || state.pinned) {
      setAllowanceRetryStopReason(ctx, "Automatic retry stopped because Auto is no longer active.");
      return undefined;
    }
    if (event.context.pendingMessages.length > 0) {
      setAllowanceRetryStopReason(ctx, "Automatic retry stopped because this turn has queued work.");
      return undefined;
    }
    const nativeProof = uniqueV1RouteProof(ctx, boundary, failedModelKey);
    if ((nativeProof?.attemptedModels?.length ?? 0) > 1) {
      setAllowanceRetryStopReason(ctx, "Native failover already changed the model; no extra terminal retry was sent.");
      return undefined;
    }
    const previousAttempt = allowanceRetryAttemptBySession.get(ctx.sessionManager);
    if (previousAttempt?.entryId === boundary.entryId && previousAttempt.userMessage.deref() === boundary.message) {
      const failureLabel = failureCategory === "billing_denied" ? "a billing denial" : "a usage limit";
      setAllowanceRetryStopReason(ctx, `The alternate also returned ${failureLabel}. Automatic retry limit reached.`);
      return undefined;
    }
    const proof = receipt
      ? receipt.retryEligible && receipt.userEntryId === boundary.entryId && receipt.userMessage.deref() === boundary.message
        && receipt.configGeneration === (state.configGeneration ?? 0) ? receipt : undefined
      : uniqueV1RouteProof(ctx, boundary, failedModelKey);
    if (!proof) {
      setAllowanceRetryStopReason(ctx, "The original route could not be verified; no retry was sent.");
      return undefined;
    }
    const explicitTier = receipt?.explicitTier ?? pending.explicitTier;
    const initialSelectedTier = receipt?.tier ?? pending.selectedTier;
    if (explicitTier && initialSelectedTier !== requestedTier) {
      setAllowanceRetryStopReason(ctx, "The requested tier selected another tier before this failure; no retry was sent.");
      return undefined;
    }
    const ownerBoundary: AutoUserBoundary = receipt
      ? {
        sessionId: receipt.sessionId,
        entryId: receipt.userEntryId,
        message: boundary.message,
        branchEpoch: receipt.branchEpoch,
        manualGeneration: receipt.manualGeneration,
        configGeneration: receipt.configGeneration,
      }
      : {
        sessionId: (proof as AutoRouteProof).sessionId,
        entryId: (proof as AutoRouteProof).entryId,
        message: boundary.message,
        branchEpoch: (proof as AutoRouteProof).branchEpoch,
        manualGeneration: (proof as AutoRouteProof).manualGeneration,
        configGeneration: (proof as AutoRouteProof).configGeneration,
      };
    if (!autoBoundaryStillActive(ctx, ownerBoundary)) {
      setAllowanceRetryStopReason(ctx, "The turn changed before retry; no request was sent.");
      return undefined;
    }

    const userContent = (boundary.message as { content?: unknown }).content;
    const prompt = typeof userContent === "string"
      ? userContent
      : Array.isArray(userContent)
        ? userContent.flatMap((block) => block && typeof block === "object" && (block as { type?: unknown }).type === "text"
          && typeof (block as { text?: unknown }).text === "string" ? [(block as { text: string }).text] : []).join("\n")
        : "";
    if (!explicitTier && getPipeline(ctx).matchRule(prompt)?.includes("/")) {
      setAllowanceRetryStopReason(ctx, "Your explicit model route was preserved.");
      return undefined;
    }

    if (!receipt) return undefined;
    if (!await settleV2Receipt(ctx, receipt, "failure", "none")) return undefined;

    // V2 settlement is asynchronous. A user action, config reload, branch change,
    // or abort that happened while it settled must win over the prepared retry.
    if (ctx.signal?.aborted || ctx.hasPendingMessages?.() || event.context.pendingMessages.length > 0
      || !autoBoundaryStillActive(ctx, ownerBoundary)
      || state.config.reliability?.retryOnAllowanceExhausted !== true
      || !isSideEffectFreeAllowanceFailure(ctx, assistantMessage, pending.assistantEntryId, boundary,
        failedModelKey, [], [], approvedAssistantEntryIds)) {
      setAllowanceRetryStopReason(ctx, "The turn changed while saving its cooldown; no request was sent.");
      return undefined;
    }

    const randomValue = Math.random();
    const alternative = resolveAllowanceAlternative(ctx, requestedTier, failedModelKey, randomValue, explicitTier);
    if (!alternative) {
      const failureLabel = failureCategory === "billing_denied" ? "billing was denied for" : "usage limit reached for";
      log(ctx, `Bifrost: ${failureLabel} ${failedModelKey}. No eligible configured alternative is available for ${requestedTier}; no retry was sent. Run /model-router inspect before resubmitting.`, "warning");
      debugLifecycle("reliability", "allowance_retry_unavailable", ctx.sessionManager, boundary.message, {
        model: failedModelKey,
        tier: requestedTier,
        reason: "no_configured_alternative",
      });
      return undefined;
    }
    const token: AllowanceRetryToken = {
      sessionId: ownerBoundary.sessionId,
      entryId: boundary.entryId,
      userMessage: new WeakRef(boundary.message),
      branchEpoch: ownerBoundary.branchEpoch,
      manualGeneration: ownerBoundary.manualGeneration,
      configGeneration: ownerBoundary.configGeneration,
      failedModelKey,
      failureCategory,
      assistantEntryId: pending.assistantEntryId,
      approvedAssistantEntryIds,
      requestedTier,
      explicitTier,
      candidateKey: modelKey(alternative.model),
      selectedTier: alternative.selectedTier,
      randomValue,
      expiresAt: Date.now() + ALLOWANCE_RETRY_TTL_MS,
    };
    allowanceRetryBySession.set(ctx.sessionManager, token);
    const priorReference = allowanceRetrySessionRefs.get(ctx.sessionManager);
    if (priorReference) allowanceRetrySessions.delete(priorReference);
    const sessionReference = new WeakRef(ctx.sessionManager);
    allowanceRetrySessionRefs.set(ctx.sessionManager, sessionReference);
    allowanceRetrySessions.add(sessionReference);
    autoRouteProofsBySession.delete(ctx.sessionManager);
    debugLifecycle("reliability", "allowance_retry_prepared", ctx.sessionManager, boundary.message, {
      model: token.candidateKey,
      tier: token.selectedTier,
      reason: "zero_effect_initial_generation",
    });
    return {
      entries: [{ type: "context_edit", targetId: pending.assistantEntryId, replacement: null }],
      continue: true,
    };
  }

  async function settleV2Receipt(
    ctx: ExtensionContext,
    receipt: AutoDispatchReceipt,
    kind: "success" | "failure" | "cancelled",
    allowanceNotice: "terminal" | "native" | "none" = "terminal",
    requireFreshSettlement = false,
  ): Promise<boolean> {
    receipt.finalizing = true;
    const failureObservation = receipt.failureObservation;
    const budgetLimitFailure = currentReceiptAllowance(ctx, receipt);
    let settlementConfirmed = false;
    let releaseConfirmed = false;
    try {
      await serializeReceiptOperation(receipt, async () => {
        if (receipt.finalized) { releaseConfirmed = true; return; }
        if (receipt.providerTrialClaim) {
          try {
            await finishProviderDispatch(
              ctx,
              receipt.modelKey,
              kind === "failure" ? budgetLimitFailure : undefined,
              kind === "success",
              receipt.providerTrialClaim,
            );
            receipt.providerTrialClaim = undefined;
          } catch {
            setAllowanceRetryStopReason(ctx, "Provider cooldown could not be saved; no automatic retry was sent.");
            throw new Error("provider trial settlement was not confirmed");
          }
        }
        if (kind === "cancelled") {
          const result = await receipt.store.abandon({ ownerToken: receipt.ownerToken, dispatchId: receipt.dispatchId, outcomeId: receipt.outcomeId, leaseReferences: receipt.leases });
          debugLifecycle("reliability", "receipt_abandoned", ctx.sessionManager, receipt.userMessage.deref(), {
            model: receipt.modelKey,
            status: result.status === "abandoned" || result.status === "duplicate" ? "confirmed" : "rejected",
            category: result.status === "abandoned" || result.status === "duplicate" ? "receipt_released" : "receipt_release_unconfirmed",
          });
          releaseConfirmed = result.status === "abandoned" || result.status === "duplicate";
          if (!releaseConfirmed) {
            try { log(ctx, `Bifrost reliability v2 could not confirm receipt release (${result.status}); inspect local reliability state.`, "warning"); } catch { /* best effort */ }
          }
          return;
        }
        const policyAllowanceEvidence = state.config.reliability?.cooldownOnAllowanceExhausted !== false
          && state.config.reliability?.allowanceCooldownScope === "model"
          ? budgetLimitFailure : undefined;
        const recordedObservation = receipt.observationsEnabled ? failureObservation : undefined;
        const result = await receipt.store.settle({ ownerToken: receipt.ownerToken, dispatchId: receipt.dispatchId, outcomeId: receipt.outcomeId,
          settlement: kind === "success" ? { kind: "success" } : {
            kind: "failure",
            ...(recordedObservation ? { observation: recordedObservation } : {}),
            ...(policyAllowanceEvidence ? { allowanceExhaustion: policyAllowanceEvidence } : {}),
          } });
        releaseConfirmed = result.status === "settled" || result.status === "duplicate";
        settlementConfirmed = result.status === "settled" || (!requireFreshSettlement && result.status === "duplicate");
        debugLifecycle("reliability", "receipt_settled", ctx.sessionManager, receipt.userMessage.deref(), {
          model: receipt.modelKey,
          outcome: kind,
          status: settlementConfirmed ? "confirmed" : "rejected",
          category: kind === "failure" && budgetLimitFailure
            ? budgetLimitFailure.category : settlementConfirmed ? "receipt_settled" : "receipt_settlement_unconfirmed",
          ...(budgetLimitFailure ? {
            evidence: budgetLimitFailure.categoryEvidence,
            scope: state.config.reliability?.allowanceCooldownScope === "model" ? "model-only" : "provider",
          } : {}),
        });
        if (result.status !== "settled" && result.status !== "duplicate") {
          try { log(ctx, `Bifrost reliability v2 could not confirm receipt settlement (${result.status}); inspect local reliability state.`, "warning"); } catch { /* best effort */ }
        }
      });
      if (allowanceNotice !== "none" && kind === "failure" && settlementConfirmed && budgetLimitFailure) {
        const enabled = state.config.reliability?.enabled !== false;
        const cooldownEnabled = state.config.reliability?.cooldownOnAllowanceExhausted !== false;
        let openUntil: number | undefined;
        const providerScoped = state.config.reliability?.allowanceCooldownScope !== "model";
        try {
          openUntil = providerScoped
            ? state.providerCooldownStore?.read(receipt.modelKey.slice(0, receipt.modelKey.indexOf("/")), true).openUntil
            : receipt.store.readSnapshot().scopes[`model:${receipt.modelKey.length}:${receipt.modelKey}`]?.openUntil;
        } catch { /* warning remains best-effort */ }
        if (enabled && cooldownEnabled) {
          const notice = allowancePauseNotice(receipt.modelKey, providerScoped, openUntil, Date.now());
          try {
            const retryEnabled = state.config.reliability?.retryOnAllowanceExhausted === true;
            // Native settlement reports the pause without claiming the retry has ended.
            const action = allowanceNotice === "native" ? "" : takeAllowanceRetryStopReason(ctx)
              ?? (retryEnabled ? "No terminal allowance retry was available. Review the failed turn. Run /model-router inspect to check model availability." : allowanceRetryOffNotice());
            log(ctx, `${notice}${action ? ` ${action}` : ""}`, "warning");
          } catch { /* best effort */ }
        } else if (!cooldownEnabled) {
          try { log(ctx, `Bifrost: ${receipt.modelKey} returned a billing or usage limit. Terminal allowance retry requires reliability and allowance cooldowns to be enabled.`, "warning"); } catch { /* best effort */ }
        }
      }
      if (kind === "success" && settlementConfirmed) promoteV2ReceiptAffinity(ctx, receipt);
    } catch {
      debugLifecycle("reliability", kind === "cancelled" ? "receipt_abandoned" : "receipt_settled", ctx.sessionManager, receipt.userMessage.deref(), {
        model: receipt.modelKey,
        outcome: kind,
        status: "rejected",
        category: "receipt_store_error",
      });
      try { log(ctx, "Bifrost reliability v2 could not confirm receipt settlement; inspect local reliability state.", "warning"); } catch { /* no throw from receipt cleanup */ }
    } finally {
      // Keep an unconfirmed native settlement owned for terminal cleanup. It
      // cannot renew or authorize another dispatch while finalizing.
      if (releaseConfirmed || !requireFreshSettlement) v2Receipts.remove(ctx.sessionManager, receipt);
      else {
        if (receipt.timer) clearInterval(receipt.timer);
        receipt.timer = undefined;
      }
    }
    return settlementConfirmed;
  }

  function stopProviderTrialHeartbeat(session: IdentityObject, model: string): void {
    const timers = providerTrialTimersBySession.get(session);
    const timer = timers?.get(model);
    if (timer) clearInterval(timer);
    timers?.delete(model);
  }

  function startProviderTrialHeartbeat(ctx: ExtensionContext, model: string, claim: ProviderTrialClaim): void {
    let timers = providerTrialTimersBySession.get(ctx.sessionManager);
    if (!timers) {
      timers = new Map();
      providerTrialTimersBySession.set(ctx.sessionManager, timers);
    }
    stopProviderTrialHeartbeat(ctx.sessionManager, model);
    const timer = setInterval(() => {
      const stillOwned = providerClaimsBySession.get(ctx.sessionManager)?.get(model) === claim;
      if (!stillOwned || claim.finalizing || claim.finalized || claim.renewalFailed) return;
      void claim.ownerStore.renewTrial(claim).catch(() => {
        if (!stillOwned || claim.finalizing || claim.finalized) return;
        claim.renewalFailed = true;
        providerCooldownWriteFailed = true;
        stopProviderTrialHeartbeat(ctx.sessionManager, model);
        try { ctx.abort(); } catch { /* abort is best-effort after a failed lease renewal */ }
        try { log(ctx, "Bifrost provider recovery trial could not renew its lease; the active turn was stopped.", "warning"); } catch { /* best effort */ }
      });
    }, V2_RENEW_INTERVAL_MS);
    timer.unref?.();
    timers.set(model, timer);
  }

  async function cleanupProviderTrials(session: IdentityObject): Promise<void> {
    const claims = providerClaimsBySession.get(session);
    const sessionReference = providerTrialSessionRefBySession.get(session);
    for (const [model, claim] of claims ?? []) {
      if (providerClaimsBySession.get(session) === claims && claims?.get(model) === claim) {
        stopProviderTrialHeartbeat(session, model);
      }
      try { await claim.ownerStore.releaseTrial(claim); }
      catch { providerCooldownWriteFailed = true; }
      if (claims?.get(model) === claim) claims.delete(model);
    }
    if (claims && !claims.size && providerClaimsBySession.get(session) === claims) {
      providerClaimsBySession.delete(session);
      if (providerTrialSessionRefBySession.get(session) === sessionReference) {
        if (sessionReference) providerTrialSessionRefs.delete(sessionReference);
        providerTrialSessionRefBySession.delete(session);
      }
    }
  }

  async function cleanupAllProviderTrials(): Promise<void> {
    // Snapshot: this cleanup awaits per session, and claimProviderDispatch can
    // register a new session (over a fresh trial) while it is suspended. A
    // live iterator would visit that new ref and release its trial under the
    // old cleanup's authority; the snapshot bounds cleanup to refs at entry.
    for (const reference of Array.from(providerTrialSessionRefs)) {
      const session = reference.deref();
      if (session) await cleanupProviderTrials(session);
      else providerTrialSessionRefs.delete(reference);
    }
  }

  async function cleanupV2Receipts(session: IdentityObject, kind: "cancelled" = "cancelled"): Promise<void> {
    const owner = v2Receipts.forSession(session);
    // Snapshot, same rationale as cleanupAllProviderTrials: new receipts can
    // be registered for this session while a release is awaited.
    for (const receipt of Array.from(owner.receipts.values())) {
      receipt.finalizing = true;
      try {
        await serializeReceiptOperation(receipt, async () => {
          if (!receipt.finalized) {
            if (receipt.providerTrialClaim) {
              stopProviderTrialHeartbeat(session, receipt.modelKey);
              try { await receipt.providerTrialClaim.ownerStore.releaseTrial(receipt.providerTrialClaim); }
              catch { providerCooldownWriteFailed = true; }
              const pending = providerClaimsBySession.get(session);
              if (pending?.get(receipt.modelKey) === receipt.providerTrialClaim) pending.delete(receipt.modelKey);
              receipt.providerTrialClaim = undefined;
            }
            const result = await receipt.store.abandon({ ownerToken: receipt.ownerToken, dispatchId: receipt.dispatchId, outcomeId: receipt.outcomeId, leaseReferences: receipt.leases });
            debugLifecycle("reliability", "receipt_abandoned", session, receipt.userMessage.deref(), {
              model: receipt.modelKey,
              status: result.status === "abandoned" || result.status === "duplicate" ? "confirmed" : "rejected",
              category: result.status === "abandoned" || result.status === "duplicate" ? "receipt_released" : "receipt_release_unconfirmed",
            });
            if (result.status !== "abandoned" && result.status !== "duplicate") {
              logWarn(`[bifrost] reliability v2 could not confirm receipt release (${result.status}); inspect local reliability state.`);
            }
          }
        });
      } catch {
        debugLifecycle("reliability", "receipt_abandoned", session, receipt.userMessage.deref(), {
          model: receipt.modelKey,
          status: "rejected",
          category: "receipt_store_error",
        });
        /* lifecycle cleanup is best effort and never escapes Pi's hook */
      }
      v2Receipts.remove(session, receipt);
    }
    await cleanupProviderTrials(session);
    void kind;
  }

  async function renewV2Receipt(ctx: ExtensionContext, receipt: AutoDispatchReceipt): Promise<void> {
    if (receipt.leases.length === 0) return;
    try {
      const result = await serializeReceiptOperation(receipt, async () => {
        if (receipt.finalized || receipt.finalizing) return undefined;
        return receipt.store.renew({ ownerToken: receipt.ownerToken, dispatchId: receipt.dispatchId, outcomeId: receipt.outcomeId,
          leaseReferences: receipt.leases, ttlMs: V2_LEASE_TTL_MS });
      });
      if (!result) return;
      if (!result || result.status !== "renewed" || !result.leases) {
        receipt.renewalFailed = true;
        debugLifecycle("reliability", "lease_renewal_failed", ctx.sessionManager, receipt.userMessage.deref(), {
          model: receipt.modelKey,
          category: "lease_renewal_unconfirmed",
        });
        try { log(ctx, "Bifrost reliability v2 lease renewal failed; this Auto turn will stop before another provider request.", "error"); } catch { /* best effort */ }
        return;
      }
      receipt.leases = result.leases;
    } catch {
      receipt.renewalFailed = true;
      debugLifecycle("reliability", "lease_renewal_failed", ctx.sessionManager, receipt.userMessage.deref(), {
        model: receipt.modelKey,
        category: "lease_renewal_error",
      });
      try { log(ctx, "Bifrost reliability v2 lease renewal failed; this Auto turn will stop before another provider request.", "error"); } catch { /* best effort */ }
    }
  }

  function continuationReceiptActive(ctx: ExtensionContext, boundary: AutoUserBoundary, receipt: AutoDispatchReceipt): boolean {
    const owner = v2Receipts.forSession(ctx.sessionManager);
    return !receipt.finalizing && !receipt.finalized && !receipt.renewalFailed
      && !ctx.signal?.aborted && receipt.store === state.reliabilityV2Store
      && receipt.configGeneration === (state.configGeneration ?? 0)
      && receipt.branchEpoch === owner.branchEpoch && receipt.manualGeneration === owner.manualGeneration
      && owner.receipts.get(boundary.entryId) === receipt
      && receipt.userMessage.deref() === boundary.message
      && receipt.sessionId === boundary.sessionId && autoBoundaryStillActive(ctx, boundary)
      && Date.now() < receipt.proofUntil;
  }

  function startV2Heartbeat(ctx: ExtensionContext, receipt: AutoDispatchReceipt): void {
    if (receipt.leases.length === 0 || receipt.timer) return;
    receipt.timer = setInterval(() => { void renewV2Receipt(ctx, receipt).catch(() => { receipt.renewalFailed = true; }); }, V2_RENEW_INTERVAL_MS);
    receipt.timer.unref?.();
  }

  function reliabilityEnabled(config: BifrostConfig = state.config): boolean {
    return config.reliability?.enabled !== false;
  }

  function providerCooldownsEnabled(): boolean {
    return state.enabled && state.config.reliability?.enabled !== false && state.providerCooldownStore !== undefined;
  }

  function currentReceiptAllowance(ctx: ExtensionContext, receipt: AutoDispatchReceipt): ReturnType<typeof runtimeAllowanceEvidence> {
    const owner = v2Receipts.forSession(ctx.sessionManager);
    const current = !ctx.signal?.aborted && state.enabled && state.config.reliability?.enabled !== false
      && receipt.sessionId === ctx.sessionManager.getHeader()?.id
      && receipt.branchEpoch === owner.branchEpoch && receipt.manualGeneration === owner.manualGeneration
      && receipt.configGeneration === (state.configGeneration ?? 0) && receipt.store === state.reliabilityV2Store;
    return runtimeAllowanceEvidence(receipt.allowanceEvidence, {
      modelKey: receipt.modelKey, outcomeId: receipt.outcomeId,
      attribution: current ? "legacy-terminal" : "unconfirmed", now: Date.now(),
    });
  }

  function pauseIntentFor(
    model: string,
    source: "runtime" | "probe",
    observation: ReturnType<typeof normalizeFailureObservation>,
    attribution: "provider-response" | "legacy-terminal" | "unconfirmed",
    inferredRate: boolean,
    now: number,
  ): ProviderPauseIntent | undefined {
    return providerPauseIntent(observation, {
      modelKey: model, source, attribution, inferredRate, now,
      enabled: providerCooldownsEnabled(),
      allowanceEnabled: state.config.reliability?.cooldownOnAllowanceExhausted !== false,
      allowanceScope: state.config.reliability?.allowanceCooldownScope ?? "provider",
    });
  }

  async function applyProviderPause(provider: string, intent: ProviderPauseIntent, now: number): Promise<number> {
    const store = state.providerCooldownStore;
    if (!store || !providerCooldownsEnabled()) throw new Error("Provider cooldown state is unavailable.");
    return intent.kind === "usage" ? store.pauseUsage(provider, now)
      : store.pauseRate(provider, intent.observation.retryAt, now);
  }

  async function persistInferredRatePause(ctx: ExtensionContext, provider: string): Promise<boolean> {
    try {
      // Text inference authorizes only the existing short rate pause.
      await state.providerCooldownStore!.pauseRate(provider);
    } catch {
      providerCooldownWriteFailed = true;
      try { log(ctx, "Bifrost could not save the inferred provider cooldown; routing is blocked.", "warning"); } catch { /* best effort */ }
      return false;
    }
    try { log(ctx, `Bifrost paused provider ${provider} for 5 seconds: rate limit inferred from error text.`, "warning"); } catch { /* best effort */ }
    return true;
  }

  async function confirmNativeInferredRate(ctx: ExtensionContext, request: ModelRouteRequest): Promise<boolean> {
    const pending = pendingInferredRateBySession.get(ctx.sessionManager);
    pendingInferredRateBySession.delete(ctx.sessionManager);
    if (!pending || !request.failed || !providerCooldownsEnabled()
      || pending.configGeneration !== (state.configGeneration ?? 0)
      || pending.provider !== request.failed.model.provider) return true;
    const matched = ctx.sessionManager.getBranch().some(entry =>
      entry.type === "message" && entry.id === pending.entryId && entry.message === request.failed!.message);
    return !matched || persistInferredRatePause(ctx, pending.provider);
  }

  async function recordClassifierProviderFailure(
    model: Pick<Model<Api>, "provider" | "id">,
    httpStatus?: number,
    retryAfter?: string,
    errorText?: string,
    allowTextInference = false,
  ): Promise<ReturnType<typeof normalizeFailureObservation>> {
    if (!providerCooldownsEnabled()) return undefined;
    const observedAt = Date.now();
    const retryAt = typeof retryAfter === "string" ? classifierRetryAt(retryAfter, observedAt) : undefined;
    const observation = normalizeFailureObservation({
      outcomeId: randomUUID(),
      modelKey: `${model.provider}/${model.id}`,
      source: "runtime",
      ...(errorText === undefined ? {} : { errorText }),
      ...(httpStatus === undefined ? {} : { structured: { httpStatus, ...(retryAt === undefined ? {} : { retryAt }) } }),
      observedAt,
    }, { now: observedAt });
    const intent = pauseIntentFor(`${model.provider}/${model.id}`, "runtime", observation,
      httpStatus === undefined ? "legacy-terminal" : "provider-response",
      allowTextInference && hasExplicit429StatusText(errorText ?? ""), observedAt);
    if (!intent) return undefined;
    await applyProviderPause(model.provider, intent, observedAt);
    return observation;
  }

  async function claimProviderDispatch(ctx: ExtensionContext, model: Model<Api>): Promise<ProviderTrialClaim | undefined> {
    if (!providerCooldownsEnabled()) return undefined;
    if (providerCooldownWriteFailed) throw new Error("Bifrost provider cooldown state could not be saved; routing is blocked.");
    const session = ctx.sessionManager;
    const config = state.config;
    const configGeneration = state.configGeneration ?? 0;
    const lifecycle = autoBootstrapLifecycleBySession.get(session) ?? 0;
    const sessionId = session.getHeader?.()?.id;
    const branch = session.getBranch();
    const branchLength = branch.length;
    const branchHeadId = branch.at(-1)?.id;
    const manualGeneration = v2Receipts.forSession(session).manualGeneration;
    const allowPinnedModel = state.pinned && ctx.model === model;
    const signal = ctx.signal;
    const stillOwned = (): boolean => !signal?.aborted
      && providerCooldownsEnabled()
      && state.config === config
      && (state.configGeneration ?? 0) === configGeneration
      && (autoBootstrapLifecycleBySession.get(session) ?? 0) === lifecycle
      && session.getHeader?.()?.id === sessionId
      && session.getBranch().length === branchLength
      && session.getBranch().at(-1)?.id === branchHeadId
      && v2Receipts.forSession(session).manualGeneration === manualGeneration
      && (!state.pinned || allowPinnedModel);
    const key = modelKey(model);
    const pending = providerClaimsBySession.get(ctx.sessionManager)?.get(key);
    if (pending?.renewalFailed) throw new Error("Bifrost provider recovery-trial renewal failed; routing is blocked.");
    const store = state.providerCooldownStore;
    if (!store) throw new Error("Bifrost provider cooldown state is unavailable; the turn was not sent.");
    const includeUsagePause = state.config.reliability?.cooldownOnAllowanceExhausted !== false
      && state.config.reliability?.allowanceCooldownScope !== "model";
    const currentProvider = store.read(model.provider, includeUsagePause);
    if (currentProvider.openUntil !== undefined) throw new ProviderAdmissionBlocked(`Bifrost: provider ${model.provider} is paused; no request was sent.`);
    if (pending) return pending;
    const claim = await store.claimTrial(model.provider, includeUsagePause);
    if (!claim.allowed) throw new ProviderAdmissionBlocked(`Bifrost: provider ${model.provider} recovery admission was denied; no request was sent.`);
    if (!stillOwned()) {
      if (claim.claim) {
        try { await claim.claim.ownerStore.releaseTrial(claim.claim); }
        catch { providerCooldownWriteFailed = true; }
      }
      throw new ProviderAdmissionBlocked("Bifrost provider admission became stale; the request was not sent.");
    }
    if (claim.claim) {
      let pending = providerClaimsBySession.get(ctx.sessionManager);
      if (!pending) {
        pending = new Map();
        providerClaimsBySession.set(ctx.sessionManager, pending);
      }
      pending.set(key, claim.claim);
      let reference = providerTrialSessionRefBySession.get(ctx.sessionManager);
      if (!reference) {
        reference = new WeakRef(ctx.sessionManager);
        providerTrialSessionRefBySession.set(ctx.sessionManager, reference);
        providerTrialSessionRefs.add(reference);
      }
      startProviderTrialHeartbeat(ctx, key, claim.claim);
    }
    return claim.claim;
  }

  async function finishProviderDispatch(
    ctx: ExtensionContext,
    model: string,
    observation: ReturnType<typeof normalizeFailureObservation> | undefined,
    succeeded: boolean,
    claim = providerClaimsBySession.get(ctx.sessionManager)?.get(model),
  ): Promise<void> {
    const provider = model.slice(0, model.indexOf("/"));
    const store = state.providerCooldownStore;
    if (!provider || (!store && !claim)) return;
    const session = ctx.sessionManager;
    const pendingClaims = providerClaimsBySession.get(session);
    const sessionReference = providerTrialSessionRefBySession.get(session);
    if (claim && pendingClaims?.get(model) === claim) stopProviderTrialHeartbeat(session, model);
    try {
    const now = Date.now();
    const attribution = ctx.signal?.aborted ? "unconfirmed" : "legacy-terminal";
    const intent = pauseIntentFor(model, "runtime", observation, attribution, false, now);
    if (intent) await applyProviderPause(provider, intent, now);
    if (claim) {
      if (succeeded) await claim.ownerStore.settleTrial(claim);
      else await claim.ownerStore.releaseTrial(claim);
    }
    if (claim && pendingClaims?.get(model) === claim) pendingClaims.delete(model);
    if (pendingClaims && !pendingClaims.size && providerClaimsBySession.get(session) === pendingClaims) {
      providerClaimsBySession.delete(session);
      if (providerTrialSessionRefBySession.get(session) === sessionReference) {
        if (sessionReference) providerTrialSessionRefs.delete(sessionReference);
        providerTrialSessionRefBySession.delete(session);
      }
    }
    } catch (error) {
      providerCooldownWriteFailed = true;
      if (claim && pendingClaims?.get(model) === claim) pendingClaims.delete(model);
      if (pendingClaims && !pendingClaims.size && providerClaimsBySession.get(session) === pendingClaims) {
        providerClaimsBySession.delete(session);
        if (providerTrialSessionRefBySession.get(session) === sessionReference) {
          if (sessionReference) providerTrialSessionRefs.delete(sessionReference);
          providerTrialSessionRefBySession.delete(session);
        }
      }
      throw error;
    }
  }

  // ── Opt-in pre-dispatch sign-in eligibility (ADR 0026) ──────────────────
  // Resolving a credential may refresh an expired OAuth token, so the signal
  // is opt-in and cached per session: `signInEligibility: "exclude"` pays for
  // one resolution per configured provider per minute, and every other config
  // keeps dispatching exactly as before. A dead credential then excludes its
  // provider from candidate pools before admission, so a tier whose only model
  // is unreachable fails inside its own boundary instead of sending a request
  // that Pi rejects after the turn started.
  const SIGN_IN_ELIGIBILITY_TTL_MS = 60_000;
  interface SignInEligibilityEntry {
    readonly at: number;
    /** Configuration generation the answer describes. */
    readonly generation: number;
    /** Providers the answer looked at; a new pool provider makes it stale. */
    readonly checked: ReadonlySet<string>;
    readonly excluded: ReadonlySet<string>;
  }
  const signInEligibilityBySession = new WeakMap<object, SignInEligibilityEntry>();

  function signInEligibilityConfig(ctx: ExtensionContext): BifrostConfig {
    return bootstrapVerifiedSelectionConfig(ctx) ?? state.config;
  }

  /**
   * Providers the configured pools can select. Discovery goes through the same
   * `findCandidates` the router uses, so a bare entry that matches by substring
   * of a model id or provider name (`"dead"`) resolves to the providers it can
   * actually reach; matching only exact ids here would let an unchecked
   * provider through the exclusion.
   */
  function configuredPoolProviders(config: BifrostConfig, ctx: ExtensionContext): string[] {
    const scope = compileRoutingScope(config.routingScope);
    const providers = new Set<string>();
    for (const [tier, pool] of Object.entries(config.models ?? {})) {
      for (const entry of Array.isArray(pool) ? pool : [pool]) {
        if (typeof entry !== "string" || entry.trim() === "") continue;
        for (const model of findCandidates(ctx, entry)) {
          // A provider a hard scope forbids for this tier can never be selected
          // from it, so waiting on its sign-in only delays the turn.
          if (!checkProviderScope(scope, model.provider, { tier }).allowed) continue;
          providers.add(model.provider);
        }
      }
    }
    // Direct-model rules (a rule whose `model` is `provider/id`) bypass the tier
    // pools above, so their providers must be checked here too; otherwise a
    // provider sign-in eligibility excludes at runtime would never be resolved
    // and the model could be dispatched unchecked.
    //
    // Read the rules from the pipeline that will classify this turn, not from
    // `config.rules` and not from `loadRules` directly. A route file can replace
    // the inline rules without a reload: `loadRules` would then describe rules
    // the cached pipeline is not using, and a direct model the pipeline still
    // resolves could reach dispatch unchecked. The pipeline is the only source
    // that cannot disagree with classification.
    //
    // `compiledRules` is what classification actually matches. Raw rules would
    // include a pattern compilation drops, making the turn spend a credential
    // resolution on a model no prompt can select.
    const tierNames = new Set(Object.keys(config.models ?? {}));
    for (const rule of getPipeline(ctx).compiledRules) {
      if (typeof rule?.model !== "string" || !rule.model.includes("/")) continue;
      // A rule naming a tier is an alias, not a direct model.
      if (tierNames.has(rule.model)) continue;
      const [provider, ...idParts] = rule.model.split("/");
      const model = ctx.modelRegistry.find(provider, idParts.join("/"));
      if (!model) continue;
      // A direct model has no owning tier, so only the global scope governs.
      if (!checkProviderScope(scope, model.provider, {}).allowed) continue;
      providers.add(model.provider);
    }
    return [...providers];
  }

  /**
   * Refresh the per-session exclusion set when the configuration asks for it,
   * and return the answer this turn owns so selection can apply it without
   * reading the clock again.
   */
  async function prepareSignInEligibility(
    ctx: ExtensionContext,
    attempt = 0,
  ): Promise<ReadonlySet<string> | undefined> {
    const session = ctx.sessionManager;
    const config = signInEligibilityConfig(ctx);
    if (config.signInEligibility !== "exclude") {
      signInEligibilityBySession.delete(session);
      return undefined;
    }
    const generation = state.configGeneration ?? 0;
    const providers = configuredPoolProviders(config, ctx);
    const cached = signInEligibilityBySession.get(session);
    // A cached answer only describes the configuration and the pools it was
    // resolved from. A reload, or a registry refresh that makes a newly added
    // provider selectable, has to be checked before that provider is dispatched.
    if (cached
      && cached.generation === generation
      && Date.now() - cached.at < SIGN_IN_ELIGIBILITY_TTL_MS
      && providers.every((provider) => cached.checked.has(provider))) return cached.excluded;
    if (providers.length === 0) {
      const empty = new Set<string>();
      signInEligibilityBySession.set(session, { at: Date.now(), generation, checked: new Set(), excluded: empty });
      return empty;
    }
    const resolved = await resolveProviderAuth(ctx.modelRegistry, providers, { signal: ctx.signal });
    // A cancelled wait is not a result: caching it would pin an empty exclusion
    // set for the TTL and hide a dead provider the next turn could have found.
    if (ctx.signal?.aborted) return undefined;
    // The wait outlived the pools it described: a reload during resolution
    // invalidates the answer, and caching it would hide the new configuration.
    // The turn is still going to select from the reloaded pools, so check those
    // before it does instead of leaving it with no exclusions at all.
    if ((state.configGeneration ?? 0) !== generation) {
      if (attempt >= 2) {
        // Three generations moved while resolving: the answer never described
        // the pools the turn is about to select from. Continuing would dispatch
        // an unchecked provider whenever no fresh cache entry exists, so the
        // turn stops and asks for a retry instead.
        throw new Error("Bifrost: the configuration changed while provider sign-in was being resolved, so this turn was not dispatched without a completed check. Retry the turn.");
      }
      return prepareSignInEligibility(ctx, attempt + 1);
    }
    // An unresolved check is not proof: only a resolution Pi reports as dead
    // excludes, because a transient failure must not route away from a
    // provider that would have answered.
    const excluded = new Set(resolved
      .filter((entry) => entry.state === "invalid" || entry.state === "not_configured")
      .map((entry) => entry.provider));
    signInEligibilityBySession.set(session, { at: Date.now(), generation, checked: new Set(providers), excluded });
    return excluded;
  }

  /**
   * The answer routing applies: what this turn's `prepareSignInEligibility`
   * resolved, kept for the whole turn. Age is not a routing concern, because
   * prepare runs first and re-checks an entry that is close to its limit; a
   * wall-clock read here could instead drop a known-dead provider between
   * preparation and selection.
   */
  function sessionSignInExclusions(ctx: ExtensionContext): ReadonlySet<string> | undefined {
    if (signInEligibilityConfig(ctx).signInEligibility !== "exclude") return undefined;
    const entry = signInEligibilityBySession.get(ctx.sessionManager);
    if (!entry) return undefined;
    // Never apply an answer resolved from a configuration that has since been
    // replaced: it describes pools the reload may have changed.
    if (entry.generation !== (state.configGeneration ?? 0)) {
      signInEligibilityBySession.delete(ctx.sessionManager);
      return undefined;
    }
    return entry.excluded;
  }

  /**
   * The settled answer for everything that is not the current Auto turn: an
   * expired entry is not evidence, so physical routing and the preview report
   * both stop applying it once the next turn would re-check.
   */
  function cachedSignInExclusions(ctx: ExtensionContext): ReadonlySet<string> | undefined {
    const exclusions = sessionSignInExclusions(ctx);
    const entry = signInEligibilityBySession.get(ctx.sessionManager);
    if (!entry || exclusions === undefined) return undefined;
    if (Date.now() - entry.at >= SIGN_IN_ELIGIBILITY_TTL_MS) return undefined;
    return exclusions;
  }

  function signInExclusionFor(
    ctx: ExtensionContext,
    prepared?: ReadonlySet<string>,
  ): ((model: Model<Api>) => boolean) | undefined {
    // A turn passes the answer it just prepared: it describes the pools that
    // turn selects from, even if preparing them took the entry past the TTL.
    const cached = prepared ?? cachedSignInExclusions(ctx);
    if (!cached || cached.size === 0) return undefined;
    return (model) => cached.has(model.provider);
  }

  function latestUserInputs(ctx: ExtensionContext): SessionMessageEntry[] {
    return ctx.sessionManager.getBranch().filter((entry): entry is SessionMessageEntry => entry.type === "message" && entry.message.role === "user");
  }

  function recordDimoutInput(ctx: ExtensionContext, event: InputEvent): void {
    const session = ctx.sessionManager;
    if (!isBifrostAuto(ctx.model) || !state.dimoutPolicy?.enabled) return;
    const prompt = event.text.trim();
    const freshUserSource = event.source === "interactive" || event.source === "rpc";
    if (dimoutInputs.has(session) || !freshUserSource || event.streamingBehavior || !prompt || prompt.startsWith("/")) {
      dimoutInputs.set(session, null);
      return;
    }
    const { branchEpoch, manualGeneration } = v2Receipts.forSession(session);
    dimoutInputs.set(session, { prompt, precedingUserId: latestUserInputs(ctx).at(-1)?.id, generation: state.configGeneration ?? 0, branchEpoch, manualGeneration });
  }

  function consumeDimoutInput(ctx: ExtensionContext, request: ModelRouteRequest) {
    if (request.reason !== "user") return undefined;
    const handoff = dimoutInputs.get(ctx.sessionManager);
    dimoutInputs.delete(ctx.sessionManager);
    if (!handoff) return undefined;
    const users = latestUserInputs(ctx);
    const user = users.at(-1);
    if (user && users.at(-2)?.id === handoff.precedingUserId && request.messages.some((message) => message === user.message)) {
      return { ...handoff, userMessage: user.message };
    }
    return undefined;
  }

  function dimoutInputMatches(input: ReturnType<typeof consumeDimoutInput>, prompt: string, generation: number, boundary?: AutoUserBoundary): boolean {
    return !!input && !!boundary && input.prompt === prompt.trim() && input.generation === generation
      && input.userMessage === boundary.message && input.branchEpoch === boundary.branchEpoch && input.manualGeneration === boundary.manualGeneration;
  }

  function freshDimoutGeneration(classification: ClassificationResult, config: BifrostConfig, generation: number, bypass: boolean): number | undefined {
    if (bypass || config !== state.config || !dimoutGenerationCurrent(generation) || !state.dimoutPolicy?.enabled) return;
    if (classification.kind === "classified" && classification.source !== "inline"
      && Object.hasOwn(config.models ?? {}, classification.tier)) return generation;
    return undefined;
  }

  function dimoutGenerationCurrent(generation: number | undefined, signal?: AbortSignal): boolean {
    return generation === undefined || (generation === (state.configGeneration ?? 0) && state.enabled && !state.pinned && !signal?.aborted);
  }

  /**
   * 预算降档目标档位：优先 `general`；若配置里没有该档（自定义档名很常见），
   * 按 profiles 的 cost 分（5=省）选最省档位，并优先排除当前请求档位——
   * 不能回退 `config.default`，它很可能就是正在被降档的 frontier 档本身（那等于没降档）。
   *
   * 候选必须严格更省（cost 分更高）：请求档本身已最省时不把请求改派到更贵档位；
   * 没有任何 cost 评分时不静默落到任意池键（那可能选回更贵档位）：保留请求档（仍切 cheapest 策略）
   * 并返回 `resolved: false`，由调用方在日志/决策记录中显式留痕。
   */
  function resolveDowngradeTier(requested: string, config: BifrostConfig): { tier: string; resolved: boolean } {
    const pools = config.models ?? {};
    const has = (tier: string) => Object.prototype.hasOwnProperty.call(pools, tier);
    const tiers = Object.keys(pools).filter(has);
    if (tiers.length === 0) return { tier: requested, resolved: false };
    // 请求档本身就是 general（降档约定目标）时视为已到位。
    if (requested === "general" && has("general")) return { tier: "general", resolved: true };
    const others = tiers.filter(tier => tier !== requested);
    // 没有其他档位可降：保留请求档位但标记 unresolved（仅切 cheapest 策略，审计字段不谎报已换档）。
    if (others.length === 0) return { tier: requested, resolved: false };
    const profiles = loadModelProfiles(process.cwd());
    const avgCost = (tier: string): number | undefined => {
      const declared = pools[tier];
      const ids = Array.isArray(declared) ? declared : typeof declared === "string" ? [declared] : [];
      const scores = ids
        .map(id => profiles.models?.[id]?.scores?.cost)
        .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
      return scores.length > 0 ? scores.reduce((sum, value) => sum + value, 0) / scores.length : undefined;
    };
    const requestedCost = has(requested) ? avgCost(requested) : undefined;
    if (requestedCost === undefined) return { tier: requested, resolved: false };
    // 优先 general，但同样受「严格更省」约束：请求档已不贵于 general 时不改派到更贵档位。
    if (has("general")) {
      const generalCost = avgCost("general");
      if (generalCost !== undefined && generalCost > requestedCost) return { tier: "general", resolved: true };
    }
    let best: string | undefined;
    let bestCost = requestedCost;
    for (const tier of others) {
      const cost = avgCost(tier);
      if (cost !== undefined && cost > bestCost) {
        best = tier;
        bestCost = cost;
      }
    }
    if (best === undefined) return { tier: requested, resolved: false };
    return { tier: best, resolved: true };
  }

  function budgetGateFor(ctx: ExtensionContext, requestedTier: string) {
    const cfg = state.config.budget;
    if (!cfg?.enabled) return undefined;
    const gate = budgetDowngradeTier(ctx, cfg, { pinned: state.pinned, presetTakeover: presetTakesOverModel() !== null });
    // 状态栏每轮重设（不是一次性通知）：输入阶段会先写 classifying 覆盖同一 status key
    if (gate?.downgraded) {
      const target = resolveDowngradeTier(requestedTier, state.config);
      if (!target.resolved) {
        logRouteStage("warn", "budget-downgrade-unresolved", {
          requestedTier,
          configuredTiers: Object.keys(state.config.models ?? {}),
        });
      }
      setBifrostStatus(ctx, `预算降档 · ${target.tier}`, "warning");
    }
    if (gate?.notice) {
      markDegradedNotified(sessionKeyOf(ctx));
      log(ctx, gate.notice, "warning");
    }
    return gate;
  }

  function budgetAttributionFor(ctx: ExtensionContext, requestedTier: string): RouteDecisionSummary["budget"] | undefined {
    const cfg = state.config.budget;
    if (!cfg?.enabled) return undefined;
    const gate = budgetDowngradeTier(ctx, cfg, { pinned: state.pinned, presetTakeover: presetTakesOverModel() !== null });
    const ev = gate?.evaluation;
    if (!ev || ev.status === "ok") return undefined;
    const target = gate?.downgraded ? resolveDowngradeTier(requestedTier, state.config) : undefined;
    return {
      status: ev.status,
      dailyUsd: ev.dailyUsd,
      sessionUsd: ev.sessionUsd,
      ...(ev.reason ? { reason: ev.reason } : {}),
      // 实际降档目标档位（配置无 general 时可能与 general 不同），与 resolveForTier/状态栏同口径。
      ...(target ? { downgradedTo: target.tier } : {}),
      ...(target && !target.resolved ? { downgradeUnresolved: true } : {}),
    };
  }

  const loggedBudgetFailures = new Set<string>();

  async function recordBudgetFromTurn(
    event: { message?: { role?: string } },
    ctx: ExtensionContext,
  ): Promise<void> {
    if (event.message?.role !== "assistant") return;
    const usage = outcomeUsageOf(event.message);
    let evaluation: Awaited<ReturnType<typeof recordBudgetTurn>>;
    try {
      evaluation = await recordBudgetTurn(ctx, usage, state.config.budget);
    } catch (error) {
      // 边界：账本/锁 IO 失败（EACCES/EROFS/ENOSPC 等）不能打断 turn_end 后续的可靠性记账与重试。
      const detail = error instanceof Error ? error.message : String(error);
      const key = `${(error as NodeJS.ErrnoException)?.code ?? ""}:${detail}`;
      logError("[budget] failed to record turn spend; budget guardrail skipped this turn", {
        error: detail,
        code: (error as NodeJS.ErrnoException)?.code ?? null,
      });
      if (!loggedBudgetFailures.has(key) && loggedBudgetFailures.size < 20) {
        loggedBudgetFailures.add(key);
        try {
          log(ctx, "预算记账失败；本次回合跳过预算护栏，路由继续。请检查运行态账本目录的读写权限。", "warning");
        } catch { /* 告警失败不阻塞回合收尾 */ }
      }
      return;
    }
    if (!evaluation) return;
    if (evaluation.status === "warn" && shouldEmitBudgetWarn(sessionKeyOf(ctx))) {
      log(ctx, budgetNoticeText(evaluation), "warning");
    }
  }

  interface ExperimentArmBridge {
    armFor?: (sessionId: string) => string | undefined;
  }

  /** 在线实验策略臂桥（根层 lab-wiring 在 pi-lab 可用时挂载；缺失即按既有配置路由）。 */
  function experimentStrategyArm(ctx: ExtensionContext, config: BifrostConfig = state.config): EffectiveStrategyArm | undefined {
    const bridge = (globalThis as { __piModelRouterExperiment?: ExperimentArmBridge }).__piModelRouterExperiment;
    const sessionId = observedClassifierSessionId(ctx.sessionManager);
    if (!bridge?.armFor || !sessionId) return undefined;
    const assignedRaw = bridge.armFor(sessionId);
    const assigned = assignedRaw === "weighted" || assignedRaw === "in-pool-explore" || assignedRaw === "pool-judgment" ? assignedRaw : undefined;
    if (!assigned) return undefined;
    const authorityBlocked = !state.enabled || state.pinned || presetTakesOverModel() !== null;
    const budgetGate = config.budget?.enabled
      ? budgetDowngradeTier(ctx, config.budget, { pinned: state.pinned, presetTakeover: presetTakesOverModel() !== null })
      : undefined;
    return effectiveStrategyArm({
      assigned,
      authorityBlocked,
      budgetBlocked: budgetGate?.downgraded === true,
      poolJudgmentEnabled: config.poolSelection?.enabled === true,
    });
  }

  /** 任务信号（用于效果实验 tier:signal 分桶，取第一个命中的 promptSignal id，否则 general） */
  const loggedTaskSignalFailures = new Set<string>();
  function taskSignalFor(prompt: string | undefined): string {
    if (!prompt) return "general";
    try {
      const matched = matchedPromptBoosts(prompt, loadModelProfiles(process.cwd()).promptSignals).matched;
      return matched[0] ?? "general";
    } catch (error) {
      // 边界：分桶信号属遥测，失败不阻断路由，但必须留痕（区分「未命中信号」与「采集报错」）。
      const detail = error instanceof Error ? error.message : String(error);
      if (!loggedTaskSignalFailures.has(detail) && loggedTaskSignalFailures.size < 20) {
        loggedTaskSignalFailures.add(detail);
        logWarn("[pi-model-router] task signal resolution failed; falling back to general bucket", { error: detail });
      }
      return "general";
    }
  }

  /** 派发决策记录的归因附加字段（ADR-0193 预算 + ADR-0194 任务信号 / 实验臂）。
   *  虚拟（router/auto）与物理（input 切模型）两条派发路径共用，避免字段漂移。 */
  function dispatchAttributionFields(
    ctx: ExtensionContext,
    config: BifrostConfig,
    requestedTier: string,
    prompt: string | undefined,
  ): Pick<RouteDecisionSummary, "budget" | "taskSignal" | "experiment"> {
    const budgetAttr = budgetAttributionFor(ctx, requestedTier);
    const experimentArmInput = experimentStrategyArm(ctx, config);
    return {
      ...(budgetAttr ? { budget: budgetAttr } : {}),
      taskSignal: taskSignalFor(prompt),
      ...(experimentArmInput ? { experiment: { arm: experimentArmInput.arm, ...(experimentArmInput.blocked ? { blocked: true } : {}) } } : {}),
    };
  }

  /** 池内选模被实验分臂抑制的一次性留痕去重（见 poolSelectionRequested） */
  const poolSelectionSuppressedByExperiment = new Set<string>();

  /** 策略实验激活时由臂决定是否走池内选模；实验未激活时按配置（既有行为）。 */
  function poolSelectionRequested(ctx: ExtensionContext, config: BifrostConfig): boolean {
    const experiment = experimentStrategyArm(ctx, config);
    if (experiment) {
      // 用户显式开启池内选模但被实验分臂压成对照臂时留痕（不静默改变生效行为）。
      if (config.poolSelection?.enabled === true && !(experiment.arm === "pool-judgment" && !experiment.blocked)) {
        const key = `${experiment.arm}:${experiment.blocked ? "blocked" : "active"}`;
        if (!poolSelectionSuppressedByExperiment.has(key) && poolSelectionSuppressedByExperiment.size < 8) {
          poolSelectionSuppressedByExperiment.add(key);
          logWarn(
            `[bifrost] pool selection requested in config but suppressed by router-strategy experiment arm=${experiment.arm}${experiment.blocked ? " (blocked)" : ""}; only the pool-judgment arm enables pool selection this session`,
          );
        }
      }
      return experiment.arm === "pool-judgment" && !experiment.blocked;
    }
    return config.poolSelection?.enabled === true;
  }

  function resolveForTier(
    ctx: ExtensionContext,
    tier: string,
    affinityContext?: AffinityRoutingContext,
    bypassV2Snapshot = false,
    random?: () => number,
    preparedSignIn?: ReadonlySet<string>,
    excludedRequestModels?: ReadonlySet<string>,
    dimoutGeneration?: number,
    prompt?: string,
  ): ConfiguredTierResolution<Model<Api>> {
    let reliabilityState = bypassV2Snapshot ? reliabilityView(undefined, undefined) : reliabilityView(state.reliabilityV2Store, state.config.reliability);
    if (providerCooldownsEnabled()) {
      if (providerCooldownWriteFailed) throw new Error("Bifrost provider cooldown state could not be saved; routing is blocked.");
      if (!state.providerCooldownStore) throw new Error("Bifrost provider cooldown state is unavailable; routing is blocked.");
      const registryModels = typeof ctx.modelRegistry.getAll === "function"
        ? ctx.modelRegistry.getAll() : ctx.modelRegistry.getAvailable();
      reliabilityState = projectProviderCooldownsForRouting(
        reliabilityState,
        state.providerCooldownStore,
        registryModels,
        state.config.reliability?.cooldownOnAllowanceExhausted !== false
          && state.config.reliability?.allowanceCooldownScope !== "model",
      );
    }
    const bootstrap = bootstrapVerifiedSelectionConfig(ctx);
    const baseConfig = bootstrap ?? state.config;
    // ADR-0193 D2：预算降档时 router 放弃 frontier/高价模型，强制走 general 档最便宜可用模型。
    // pin/preset 权威优先（`budgetDowngradeTier` 已判），此处只约束 router 自己有权派发的自动路由。
    const budgetGate = budgetGateFor(ctx, tier);
    const downgradeTarget = budgetGate?.downgraded ? resolveDowngradeTier(tier, baseConfig) : undefined;
    const downgradedTier = downgradeTarget?.tier;
    const effectiveTier = downgradedTier ?? tier;
    const effectiveConfig = downgradedTier
      ? {
          ...baseConfig,
          strategy: "cheapest" as const,
          categoryStrategies: { ...(baseConfig.categoryStrategies ?? {}), [effectiveTier]: "cheapest" as const },
        }
      : baseConfig;
    if (downgradeTarget) {
      logRouteStage(downgradeTarget.resolved ? "info" : "warn", "budget-downgrade", {
        requestedTier: tier,
        downgradedTo: downgradeTarget.tier,
        resolved: downgradeTarget.resolved,
        strategy: "cheapest",
        dailyUsd: budgetGate?.evaluation.dailyUsd,
        sessionUsd: budgetGate?.evaluation.sessionUsd,
        reason: budgetGate?.evaluation.reason,
      });
    }
    return resolveConfiguredTier(
      ctx,
      effectiveTier,
      effectiveConfig,
      reliabilityState,
      state.config.reliability,
      undefined,
      state.config.economics && state.economicPolicyValid && state.economicPolicy && state.economicSnapshot
        ? { policy: state.economicPolicy, snapshot: state.economicSnapshot, dimout: state.dimoutPolicy,
          dimoutIntent: !bootstrap && dimoutGeneration !== undefined && dimoutGenerationCurrent(dimoutGeneration, ctx.signal)
            ? "automatic_classified_tier" : "bypass" }
        : undefined,
      random,
      affinityContext,
      signInExclusionFor(ctx, preparedSignIn),
      excludedRequestModels,
      (() => {
        const experiment = experimentStrategyArm(ctx, effectiveConfig);
        return {
          profiles: loadModelProfiles(process.cwd()),
          ...(prompt !== undefined ? { prompt } : {}),
          ...(experiment?.arm === "in-pool-explore" && !experiment.blocked ? { sample: random ?? Math.random } : {}),
        };
      })(),
    );
  }

  function resolveAllowanceAlternative(
    ctx: ExtensionContext,
    requestedTier: string,
    failedModelKey: string,
    randomValue: number,
    explicitTier = false,
    preparedSignIn?: ReadonlySet<string>,
  ): { model: Model<Api>; selectedTier: string; attempt: ReturnType<typeof resolveForTier> } | undefined {
    const random = () => randomValue;
    const firstAttempt = resolveForTier(ctx, requestedTier, undefined, false, random, preparedSignIn);
    const first = firstAttempt.resolution;
    if (first.selected && modelKey(first.selected) !== failedModelKey
      && (!explicitTier || first.selectedTier === requestedTier)) {
      return { model: first.selected, selectedTier: first.selectedTier ?? requestedTier, attempt: firstAttempt };
    }
    if (explicitTier) return undefined;
    if (hasExplicitTierPolicy(state.config, requestedTier)) return undefined;

    const orderedTiers = [state.config.default, ...Object.keys(state.config.models ?? {})]
      .filter((tier, index, tiers): tier is string => typeof tier === "string" && tier !== requestedTier && tiers.indexOf(tier) === index);
    for (const tier of orderedTiers) {
      const attempt = resolveForTier(ctx, tier, undefined, false, random, preparedSignIn);
      const result = attempt.resolution;
      if (!result.selected || modelKey(result.selected) === failedModelKey) continue;
      return { model: result.selected, selectedTier: result.selectedTier ?? tier, attempt };
    }
    return undefined;
  }

  function clearAllowanceRetry(session: IdentityObject, reason: string): void {
    const token = allowanceRetryBySession.get(session) ?? allowanceRetryAttemptBySession.get(session);
    if (reason === "agent_settled") allowanceRetryCancelledBySession.delete(session);
    else if (token && !["explicit_rule_matched", "explicit_tier_override"].includes(reason)) {
      allowanceRetryCancelledBySession.set(session, token);
    }
    allowanceRetryBySession.delete(session);
    allowanceRetryAttemptBySession.delete(session);
    pendingAllowanceFailureBySession.delete(session);
    autoRouteProofsBySession.delete(session);
    const sessionReference = allowanceRetrySessionRefs.get(session);
    if (sessionReference) allowanceRetrySessions.delete(sessionReference);
    allowanceRetrySessionRefs.delete(session);
    if (token) debugLifecycle("reliability", reason === "agent_settled" ? "allowance_retry_settled" : "allowance_retry_cancelled", session, token.userMessage.deref(), {
      model: token.candidateKey,
      tier: token.requestedTier,
      reason,
    });
  }

  function allowanceRetryOffNotice(): string {
    return "Terminal allowance retry is off. No terminal allowance retry was sent.";
  }

  function setAllowanceRetryStopReason(ctx: ExtensionContext, reason: string): void {
    allowanceRetryStopReasonBySession.set(ctx.sessionManager, reason);
  }

  function takeAllowanceRetryStopReason(ctx: ExtensionContext): string | undefined {
    const reason = allowanceRetryStopReasonBySession.get(ctx.sessionManager);
    allowanceRetryStopReasonBySession.delete(ctx.sessionManager);
    return reason;
  }

  function logUnconfirmedRuntimeFailure(ctx: ExtensionContext, model: string, allowanceObservation: ReturnType<typeof runtimeAllowanceEvidence>): void {
    const reason = allowanceObservation ? takeAllowanceRetryStopReason(ctx) : undefined;
    const notice = `Bifrost could not confirm failure state for ${model}; inspect local reliability state.`;
    log(ctx, reason ? `${notice} ${reason}` : notice, "warning");
  }

  function currentAllowanceRetry(ctx: ExtensionContext, boundary: AutoUserBoundary, now = Date.now()): AllowanceRetryToken | undefined {
    const token = allowanceRetryBySession.get(ctx.sessionManager);
    if (!token) return undefined;
    const valid = token.sessionId === boundary.sessionId
      && token.entryId === boundary.entryId
      && token.userMessage.deref() === boundary.message
      && token.branchEpoch === boundary.branchEpoch
      && token.manualGeneration === boundary.manualGeneration
      && token.configGeneration === boundary.configGeneration
      && now < token.expiresAt
      && state.enabled && !state.pinned
      && state.config.reliability?.retryOnAllowanceExhausted === true
      && allowanceRetryBoundaryStillSafe(ctx, token, boundary.message);
    if (!valid) {
      clearAllowanceRetry(ctx.sessionManager, now >= token.expiresAt ? "expired" : "ownership_changed");
      return undefined;
    }
    return token;
  }

  function matchesPreparedAllowanceBoundary(
    tokens: readonly (AllowanceRetryToken | undefined)[],
    boundary: AutoUserBoundary,
  ): boolean {
    return tokens.some(token => token?.entryId === boundary.entryId && token.userMessage.deref() === boundary.message);
  }

  function allowanceRetryBoundaryStillSafe(ctx: ExtensionContext, token: AllowanceRetryToken, message: IdentityObject): boolean {
    if (ctx.signal?.aborted || ctx.hasPendingMessages?.() || !state.enabled || state.pinned
      || state.config.reliability?.enabled === false || state.config.reliability?.cooldownOnAllowanceExhausted === false
      || state.config.reliability?.retryOnAllowanceExhausted !== true
      || !autoBoundaryStillActive(ctx, { ...token, message })) return false;
    const assistant = ctx.sessionManager.getBranch().find((entry) => entry.type === "message" && entry.id === token.assistantEntryId);
    return !!assistant && assistant.type === "message"
      && !!isSideEffectFreeAllowanceFailure(ctx, assistant.message, token.assistantEntryId,
        { entryId: token.entryId, message }, token.failedModelKey, [], [], token.approvedAssistantEntryIds, true);
  }

  function nativeFailoverCurrent(ctx: ExtensionContext, request: ModelRouteRequest, proof: AutoRouteProof, boundary: AutoUserBoundary): boolean {
    return state.config.reliability?.enabled !== false
      && !ctx.signal?.aborted && !request.signal?.aborted && !ctx.hasPendingMessages?.()
      && autoBoundaryStillActive(ctx, { ...proof, message: boundary.message })
      && !routingPolicyInvalid(state) && !providerCooldownWriteFailed;
  }

  function nativeRetryFacts(ctx: ExtensionContext, request: ModelRouteRequest, boundary: AutoUserBoundary): RetryLineageFact[] | undefined {
    const activity = allowanceActivityBySession.get(ctx.sessionManager);
    if (!activity || activity.multipleUsers || activity.firstUser !== boundary.message || !request.failed) return undefined;
    const branch = ctx.sessionManager.getBranch();
    const start = branch.findIndex(entry => entry.type === "message" && entry.id === boundary.entryId && entry.message === boundary.message);
    if (start < 0 || request.messages.some(message => message === request.failed!.message)) return undefined;
    return branch.slice(start + 1).map((entry): RetryLineageFact => {
      if (entry.type === "context_edit" && entry.replacement === null) return { kind: "omission", target: entry.targetId };
      if (entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"
        && Array.isArray(entry.message.content) && entry.message.content.length === 0) {
        return { kind: "failure", id: entry.id, model: `${entry.message.provider}/${entry.message.model}`,
          matchesLatest: entry.message === request.failed!.message };
      }
      return { kind: "other" };
    });
  }

  function nativeRetryProof(ctx: ExtensionContext, request: ModelRouteRequest, boundary: AutoUserBoundary): AutoRouteProof | undefined {
    if (!nativeFailoverEnabled(state.config.reliability)) return undefined;
    if (request.reason !== "retry" || !request.failed || isVirtualModel(request.failed.model)) return undefined;
    const failedKey = modelKey(request.failed.model);
    const proof = uniqueV1RouteProof(ctx, boundary, failedKey);
    if (!proof?.nativeFailoverOrigin || !proof.attemptedModels || !nativeFailoverCurrent(ctx, request, proof, boundary)) return undefined;
    if (proof.explicitTier && proof.selectedTier !== proof.requestedTier) return undefined;
    if (allowanceRetryAttemptBySession.has(ctx.sessionManager)) return undefined;
    const facts = nativeRetryFacts(ctx, request, boundary);
    return facts && provesNativeRetryLineage(facts, proof.attemptedModels) ? proof : undefined;
  }

  async function settleNativeFailure(ctx: ExtensionContext, proof: AutoRouteProof, receipt: AutoDispatchReceipt | undefined): Promise<boolean> {
    if (!receipt || receipt.modelKey !== proof.modelKey || receipt.outcome !== "failure" || receipt.finalizing || receipt.finalized
      || receipt.renewalFailed || receipt.configGeneration !== proof.configGeneration) return false;
    // Duplicate is not fresh settlement authority for a changed-model dispatch.
    return settleV2Receipt(ctx, receipt, "failure", "native", true);
  }

  function recordAutoRouteProof(session: IdentityObject, proof: AutoRouteProof): void {
    const proofs = (autoRouteProofsBySession.get(session) ?? []).filter((prior) =>
      prior.userMessage.deref() && prior.entryId !== proof.entryId);
    proofs.push(proof);
    while (proofs.length > 8) proofs.shift();
    autoRouteProofsBySession.set(session, proofs);
  }

  function saveClassifierDecision(prompt: string, result: ClassificationResult, cacheEligible: boolean): void {
    try {
      if (result.kind !== "classified" || result.source !== "classifier"
        || !cacheEligible) return;
      const maxEntries = state.config.cache?.maxEntries ?? DEFAULT_MAX_ENTRIES;
      state.cacheEntries = updateCache(state.cacheEntries, prompt, result.tier, maxEntries, activeClassifierCacheKey(state.config, detectionEngine));
      discardAllClassifierPipelines();
      saveCache(cachePath(process.cwd(), state.config.cache?.path), state.cacheEntries);
    } catch {
      // Cache persistence must never fail the route.
      debug("virtual", "cache.save_error", { category: "cache_write_failed" });
    }
  }

  state.selectPhysicalFromVirtual = async (ctx) => {
    if (!isBifrostAuto(ctx.model)) return true;
    // Prefer the last dispatched model; otherwise resolve the default tier —
    // without requiring v2's dispatch sidecar for this explicit manual exit.
    const physical = lastDispatchedPhysical(ctx)
      ?? (state.config.default ? resolveForTier(ctx, state.config.default, undefined, true).resolution.selected : undefined);
    if (!physical) {
      log(ctx, "Bifrost: no healthy physical model to fall back to; configure a default-tier model or select one in /model", "warning");
      return false;
    }
    selfSelect.claim(ctx.sessionManager, modelKey(physical));
    try {
      if (!(await pi.setModel(physical))) {
        log(ctx, `Bifrost: failed to activate ${modelKey(physical)}; select a physical model in /model`, "error");
        return false;
      }
      overrideFor(ctx).clear();
      return true;
    } catch {
      log(ctx, `Bifrost: cannot activate ${modelKey(physical)}`, "error");
      return false;
    } finally {
      // The key's safety comes from this finally: pi.setModel awaits its
      // model_select emission, but _emitModelSelect early-returns without an
      // event on same-model sets — either way the key dies here.
      selfSelect.release(ctx.sessionManager);
    }
  };

  // Virtual adapter for `bifrost/auto`: selecting it makes Pi dispatch each request
  // through route() below instead of Bifrost switching the active model at input time.
  // - `user` requests classify + select from configured pools (inline tier handoff applies);
  // - `continuation`/`retry` stay sticky so prompt caches and thinking signatures stay valid;
  // - `direct` requests use the last dispatched or default-tier model;
  // - the dispatched thinking level is clamped to the target model's capabilities;
  // - disabled/pinned never dispatches; unresolvable pools fail fresh sessions with an
  //   actionable error and visibly keep the last dispatched model afterwards.
  // Prompts are never replayed. Model identity stays visible in Pi's footer and messages.
  pi.registerVirtualModel({
    provider: BIFROST_AUTO_PROVIDER,
    id: BIFROST_AUTO_ID,
    name: "Bifrost Auto",
    thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    async route(request, ctx) {
      const dimoutInput = consumeDimoutInput(ctx, request);
      const v2Active = reliabilityEnabled();
      const requestReason = request.reason === "user" || request.reason === "retry" || request.reason === "continuation" || request.reason === "direct"
        ? request.reason : "unknown";
      let requestCorrelationId: string | undefined;
      if (isDebugEnabled()) {
        try { requestCorrelationId = randomUUID(); } catch { /* optional correlation */ }
      }
      let correlationTurn: object | undefined = debugRequestTurn(ctx, request);
      debugLifecycle("virtual", "request", ctx.sessionManager, correlationTurn, {
        request_correlation_id: requestCorrelationId ?? null,
        reason: requestReason,
        reliabilityMode: "reliability_v2",
      });
      let autoBoundary: AutoUserBoundary | undefined;
      let dispatchReceipt: AutoDispatchReceipt | undefined;
      // The answer prepared for this user turn. Selection applies this set
      // instead of re-reading the cache, so a slow turn cannot lose an
      // exclusion it already proved.
      let turnSignInExclusions: ReadonlySet<string> | undefined;
      let activeRouteTier: string | undefined;
      let activeRouteRequestedTier: string | undefined;
      let activeRouteExplicitTier = false;
      let dispatchRecoveryToken: AllowanceRetryToken | undefined;
      let nativeTransition: AutoRouteProof | undefined;
      let dimoutGeneration: number | undefined;
      const assertDimoutCurrent = () => {
        if (!dimoutGenerationCurrent(dimoutGeneration, request.signal) || !dimoutGenerationCurrent(dimoutGeneration, ctx.signal)) {
          throw new Error("Bifrost: Dimout routing became stale; the turn was not sent.");
        }
      };
      let nativeSource: AutoRouteProof | undefined;
      function assertNativeReserveCurrent(): void {
        if (!nativeTransition || !hasHardEconomicAdmission(state.economicPolicy)) return;
        const policy = state.economicPolicy!;
        const snapshot = state.economicSnapshot;
        const key = nativeTransition.modelKey;
        if (!state.economicPolicyValid || !snapshot || evaluateReserves({
          snapshot, policy, candidate: { model: key, provider: key.slice(0, key.indexOf("/")) },
          requestedTier: nativeTransition.requestedTier, evaluatedTier: nativeTransition.selectedTier,
          hostCapabilities: { accountDispatch: false }, now: Date.now(),
        }).disposition === "rejected") {
          throw new Error("Bifrost: native failover reserve evidence no longer admits the alternate; no alternate was dispatched.");
        }
      }
      const assertNativeTransitionCurrent = () => {
        if (!nativeSource) return;
        if (!autoBoundary || nativeRetryProof(ctx, request, autoBoundary) !== nativeSource) {
          throw new Error("Bifrost: native failover authority or projection changed; no alternate was dispatched.");
        }
        assertNativeReserveCurrent();
      };
      let rejectionCategory = "preflight_rejection";
      let terminalRouteCategory: string | undefined;
      let activeRouteOrigin = request.reason === "direct" ? "direct" : request.reason === "retry" ? "retry" : request.reason === "continuation" ? "continuation" : "automatic";
      let classifierDispatchGeneration: number | undefined;
      let poolDispatchToken: string | undefined;
      let poolJudgmentId: string | undefined;
      let pendingPoolDispatch: ReturnType<typeof buildRouteDecisionSummary> | undefined;
      let classifierDispatchSession: ClassifierSessionRuntime | undefined;
      let classifierDispatchGuardEnabled = false;
      let contextualRoute: TypeSafeContext | undefined;
      function assertV2RouteAvailable(): void {
        if (!state.reliabilityV2ConfigValid) {
          rejectionCategory = "reliability_config_invalid";
          throw new Error("Bifrost reliability v2 config is invalid; fix it and run /model-router reload.");
        }
        if (!state.reliabilityV2Store) {
          rejectionCategory = "reliability_state_unavailable";
          throw new Error("Bifrost reliability v2 is unavailable; run /model-router reliability migrate [--fresh] after reviewing the v2 config.");
        }
        try { state.reliabilityV2Store.readSnapshot(); }
        catch {
          rejectionCategory = "reliability_state_unavailable";
          throw new Error("Bifrost reliability v2 state is missing or unavailable; run /model-router reliability migrate [--fresh] or repair the sidecar before routing.");
        }
        if (!state.enabled || state.pinned) {
          rejectionCategory = "disabled_or_pinned";
          throw new Error("Bifrost Auto is disabled or pinned; turn it on or select Auto again before routing.");
        }
      }

      async function prepareV2RouteBoundary(): Promise<void> {
        assertV2RouteAvailable();
        autoBoundary = findAutoUserBoundary(ctx, request);
        if (!autoBoundary) {
          rejectionCategory = "boundary_unproven";
          throw new Error("Bifrost reliability v2 could not prove this Auto request belongs to one persisted user turn; the turn was not sent.");
        }
        correlationTurn = autoBoundary.message;
        debugLifecycle("virtual", "boundary", ctx.sessionManager, correlationTurn, { reason: requestReason, status: "proven" });
        const owner = v2Receipts.forSession(ctx.sessionManager);
        if (request.reason === "user") {
          if (v2Receipts.find(ctx.sessionManager, autoBoundary.entryId, autoBoundary.message)) {
            rejectionCategory = "duplicate_turn_receipt";
            throw new Error("Bifrost reliability v2 already owns this user turn; it will not create a second dispatch receipt.");
          }
          for (const previous of Array.from(owner.receipts.values())) {
            if (previous.userEntryId === autoBoundary.entryId) continue;
            const stale = previous.branchEpoch !== owner.branchEpoch
              || previous.configGeneration !== (state.configGeneration ?? 0)
              || previous.manualGeneration !== owner.manualGeneration;
            await settleV2Receipt(ctx, previous, stale ? "cancelled" : previous.outcome ?? "cancelled");
          }
          if (!autoBoundaryStillActive(ctx, autoBoundary)) {
            rejectionCategory = "boundary_changed";
            throw new Error("Bifrost reliability v2 routing boundary changed; resubmit the turn.");
          }
        } else {
          dispatchReceipt = v2Receipts.find(ctx.sessionManager, autoBoundary.entryId, autoBoundary.message);
          if (!dispatchReceipt) {
            rejectionCategory = "receipt_unowned";
            throw new Error("Bifrost reliability v2 has no owned receipt for this continuation or retry; it will not dispatch without one.");
          }
          if (dispatchReceipt.sessionId !== autoBoundary.sessionId
            || dispatchReceipt.branchEpoch !== autoBoundary.branchEpoch
            || dispatchReceipt.manualGeneration !== autoBoundary.manualGeneration
            || Date.now() >= dispatchReceipt.proofUntil) {
            await settleV2Receipt(ctx, dispatchReceipt, "cancelled");
            dispatchReceipt = undefined;
            rejectionCategory = "receipt_stale";
            throw new Error("Bifrost reliability v2 receipt is stale or expired; this continuation was not sent. Start a new user turn.");
          }
          if (!continuationReceiptActive(ctx, autoBoundary, dispatchReceipt)) {
            rejectionCategory = "receipt_invalid";
            throw new Error("Bifrost reliability v2 receipt is no longer valid; the continuation was not sent.");
          }
          if (request.reason !== "retry" || !nativeFailoverEnabled(state.config.reliability)) dispatchReceipt.outcome = undefined;
        }
      }

      try {
      if (requestReason === "user" && state.enabled && !state.pinned) await joinAutoBootstrap(ctx);
      // Cached: the first Auto request in a session pays for one resolution per
      // configured provider, later requests reuse it for the TTL. New user
      // turns prepare eligibility here. A proven changed-model retry refreshes
      // eligibility separately; sticky continuations do not select again.
      if (requestReason === "user" && state.enabled && !state.pinned) turnSignInExclusions = await prepareSignInEligibility(ctx);
      if (v2Active) await prepareV2RouteBoundary();
      const canProveAffinityBoundary = typeof ctx.sessionManager?.getHeader === "function"
        && typeof ctx.sessionManager?.getBranch === "function";
      if (request.reason === "user" && canProveAffinityBoundary && !autoBoundary) {
        autoBoundary = findAutoUserBoundary(ctx, request);
        if (autoBoundary) {
          correlationTurn = autoBoundary.message;
          debugLifecycle("reliability", "boundary", ctx.sessionManager, correlationTurn, { reason: requestReason, status: "proven" });
        }
      }
      if (request.reason === "user" && canProveAffinityBoundary
        && state.enabled && !state.pinned
        && affinityObservationEnabled(resolvePiAffinityMode(state.config.affinity?.mode, "auto").mode)
        && !affinityStore) affinityStore = createRuntimeAffinityStore();
      if (!v2Active && affinityStore && canProveAffinityBoundary && request.reason === "user") {
        autoBoundary = findAutoUserBoundary(ctx, request);
        if (autoBoundary) {
          correlationTurn = autoBoundary.message;
          debugLifecycle("virtual", "boundary", ctx.sessionManager, correlationTurn, { reason: requestReason, status: "proven" });
        }
        if (autoBoundary) finalizePriorAffinityProofs(ctx, autoBoundary.entryId);
      }
      } catch (error) {
        debugLifecycle("virtual", "route_rejected", ctx.sessionManager, correlationTurn, {
          request_correlation_id: requestCorrelationId ?? null,
          reason: requestReason,
          category: rejectionCategory,
          reliabilityMode: "reliability_v2",
        });
        throw error;
      }
      let routeFailure: { tier: string; pool: string | string[] | undefined; reason?: RoutedModelResolution["fallbackReason"]; skipped?: readonly SkippedCandidate[]; reserveExcluded?: ReserveExclusionSummary; explicitBoundary?: boolean; message?: string } | undefined;
      const ownership = createDispatchOwnership({
        // ADR-0167：可靠性只剩 v2（receipt 路径），v1 half-open trial 不再存在。
        claimTrial: () => ({ allowed: true, claimed: false }),
        abandonTrial: () => {},
        begin: (key) => trackerFor(ctx).begin(key),
        release: (key) => trackerFor(ctx).release(key),
      });
      function assertContinuationReceipt(): void {
        if (!autoBoundary || !dispatchReceipt || !continuationReceiptActive(ctx, autoBoundary, dispatchReceipt)) {
          terminalRouteCategory = "receipt_invalid";
          throw new Error("Bifrost reliability v2 receipt is no longer valid; the continuation was not sent.");
        }
      }

      function assertClassifierCurrent(): void {
        if (contextualRoute && !contextualRoute.isCurrent()) throw new Error("Bifrost classifier context changed; the turn was not sent.");
        if (classifierDispatchGuardEnabled
          && (classifierDispatchGeneration === undefined || !classifierDispatchSession
            || !classifierSessionIsCurrent(ctx.sessionManager, classifierDispatchSession, classifierDispatchGeneration))) {
          terminalRouteCategory = "classifier_state_changed";
          throw new Error("Bifrost classifier settings changed before dispatch; no model was sent. Resubmit after repair.");
        }
      }

      async function prepareV1Dispatch(model: Model<Api>, currentRequest: ModelRouteRequest): Promise<void> {
        if (!isVirtualModel(model)) await claimProviderDispatch(ctx, model);
        assertClassifierCurrent();
        assertNativeTransitionCurrent();
        if (affinityStore && state.enabled && !state.pinned && activeRouteOrigin === "automatic" && (currentRequest.reason === "user" || nativeTransition) && autoBoundary && !isVirtualModel(model)) {
          pendingAffinity(ctx.sessionManager, true)!.set(autoBoundary.entryId, {
            userEntryId: autoBoundary.entryId,
            userMessage: new WeakRef(autoBoundary.message),
            modelKey: modelKey(model),
            dispatchId: randomUUID(),
          });
        }
      }

      // A changed-model retry owns a new receipt. Never renew the failed model's receipt for its alternate.
      async function admitNewV2Receipt(model: Model<Api>, boundary: AutoUserBoundary, store: ReliabilityV2Store): Promise<void> {
        const key = modelKey(model);
        if (!activeRouteTier) throw new Error("Bifrost reliability v2 could not bind the selected model to a configured tier.");
        const receipt = v2Receipts.create({
          session: ctx.sessionManager,
          sessionId: boundary.sessionId,
          userEntryId: boundary.entryId,
          userMessage: boundary.message,
          configGeneration: boundary.configGeneration,
          modelKey: key,
          requestedTier: activeRouteRequestedTier ?? activeRouteTier,
          tier: activeRouteTier,
          explicitTier: activeRouteExplicitTier,
          affinityEligible: state.enabled && !state.pinned && activeRouteOrigin === "automatic",
          retryEligible: activeRouteOrigin === "automatic" || activeRouteOrigin === "explicit_tier",
          observationsEnabled: state.config.reliability?.observations?.enabled === true,
          admittedAt: Date.now(),
          proofUntil: Date.now() + V2_MAX_DISPATCH_LIFETIME_MS,
          leases: [],
          store,
        });
        dispatchReceipt = receipt;
        debugLifecycle("reliability", "admission_started", ctx.sessionManager, boundary.message, {
          request_correlation_id: requestCorrelationId ?? null,
          model: key,
          tier: receipt.tier,
          reason: requestReason,
        });
        const admission = await store.admit({
          ownerToken: receipt.ownerToken, dispatchId: receipt.dispatchId, outcomeId: receipt.outcomeId,
          modelKeys: [key],
        });
        if (admission.status !== "admitted") {
          terminalRouteCategory = "admission_rejected";
          v2Receipts.remove(ctx.sessionManager, receipt);
          dispatchReceipt = undefined;
          debugLifecycle("reliability", "admission_blocked", ctx.sessionManager, boundary.message, {
            request_correlation_id: requestCorrelationId ?? null,
            model: key,
            tier: receipt.tier,
            status: admission.status,
            category: "admission_rejected",
          });
          const reason = admission.status === "blocked" ? "a circuit is open or another trial owns it" : "reliability state rejected admission";
          throw new Error(`Bifrost reliability v2 blocked ${key}: ${reason}. No provider request was sent.`);
        }
        receipt.leases = admission.leases ?? [];
        receipt.proofUntil = admission.state.dispatches[receipt.dispatchId]?.proofUntil ?? receipt.proofUntil;
        assertClassifierCurrent();
        debugLifecycle("reliability", "admitted", ctx.sessionManager, boundary.message, {
          request_correlation_id: requestCorrelationId ?? null,
          model: key,
          tier: receipt.tier,
          status: "admitted",
        });
        if (!autoBoundaryStillActive(ctx, boundary) || state.reliabilityV2Store !== store) {
          terminalRouteCategory = "boundary_changed_during_admission";
          await settleV2Receipt(ctx, receipt, "cancelled");
          dispatchReceipt = undefined;
          throw new Error("Bifrost Auto boundary or configuration changed during admission; the turn was not sent.");
        }
        if (dispatchRecoveryToken && !allowanceRetryBoundaryStillSafe(ctx, dispatchRecoveryToken, boundary.message)) {
          terminalRouteCategory = "allowance_retry_boundary_changed_during_admission";
          await settleV2Receipt(ctx, receipt, "cancelled");
          dispatchReceipt = undefined;
          throw new Error("Bifrost: the prepared usage-limit retry was cancelled because the turn changed; no model was dispatched.");
        }
        assertNativeTransitionCurrent();
        receipt.providerTrialClaim = await claimProviderDispatch(ctx, model);
        assertNativeTransitionCurrent();
        if (receipt.providerTrialClaim?.renewalFailed) {
          terminalRouteCategory = "provider_trial_renewal_failed";
          throw new Error("Bifrost provider recovery-trial renewal failed; the continuation was not sent.");
        }
        assertClassifierCurrent();
        startV2Heartbeat(ctx, receipt);
      }

      async function renewOwnedV2Receipt(model: Model<Api>, boundary: AutoUserBoundary): Promise<void> {
        assertContinuationReceipt();
        const receipt = dispatchReceipt!;
        const pool = state.config.models?.[receipt.tier];
        const bindingStillConfigured = pool !== undefined && findCandidates(ctx, pool).some((candidate) => modelKey(candidate) === receipt.modelKey);
        if (receipt.modelKey !== modelKey(model) || !bindingStillConfigured) {
          terminalRouteCategory = "receipt_invalid";
          throw new Error("Bifrost reliability v2 receipt is no longer valid; the continuation was not sent.");
        }
        const claim = await claimProviderDispatch(ctx, model);
        if (!continuationReceiptActive(ctx, boundary, receipt)) {
          if (claim && receipt.providerTrialClaim !== claim) {
            try { await finishProviderDispatch(ctx, receipt.modelKey, undefined, false, claim); }
            catch { /* preserve the stale-receipt rejection */ }
          }
          assertContinuationReceipt();
        }
        receipt.providerTrialClaim = claim;
        if (receipt.providerTrialClaim?.renewalFailed) {
          terminalRouteCategory = "provider_trial_renewal_failed";
          throw new Error("Bifrost provider recovery-trial renewal failed; the continuation was not sent.");
        }
        await renewV2Receipt(ctx, receipt);
        assertContinuationReceipt();
        if (receipt.providerTrialClaim?.renewalFailed) {
          terminalRouteCategory = "provider_trial_renewal_failed";
          throw new Error("Bifrost provider recovery-trial renewal failed; the continuation was not sent.");
        }
        if (dispatchRecoveryToken && !allowanceRetryBoundaryStillSafe(ctx, dispatchRecoveryToken, boundary.message)) {
          terminalRouteCategory = "allowance_retry_boundary_changed_during_admission";
          throw new Error("Bifrost: the prepared usage-limit retry was cancelled because the turn changed; no model was dispatched.");
        }
        if (receipt.renewalFailed) {
          terminalRouteCategory = "lease_renewal_failed";
          throw new Error("Bifrost reliability v2 could not renew this turn's lease; the continuation was not sent.");
        }
        assertClassifierCurrent();
      }

      const route = createVirtualRoute({
        overrides: overrideFor(ctx),
        retryAlternate: async (currentRequest) => {
          if (!nativeFailoverEnabled(state.config.reliability)) return undefined;
          const boundary = autoBoundary ?? findAutoUserBoundary(ctx, currentRequest);
          const proof = boundary && nativeRetryProof(ctx, currentRequest, boundary);
          if (!boundary || !proof) { if (dispatchReceipt) dispatchReceipt.outcome = undefined; return undefined; }
          autoBoundary = boundary;
          correlationTurn = boundary.message;
          const settled = await settleNativeFailure(ctx, proof, dispatchReceipt);
          if (v2Active) dispatchReceipt = undefined;
          if (!settled || nativeRetryProof(ctx, currentRequest, boundary) !== proof) {
            throw new Error("Bifrost: native failover stopped; failed dispatch settlement or routing authority could not be confirmed.");
          }
          pendingAllowanceFailureBySession.delete(ctx.sessionManager);
          const pauseConfirmed = await confirmNativeInferredRate(ctx, currentRequest);
          if (!pauseConfirmed || nativeRetryProof(ctx, currentRequest, boundary) !== proof) {
            throw new Error("Bifrost: native failover stopped; provider pause or routing authority could not be confirmed.");
          }
          nativeSource = proof;
          const currentSignIn = await prepareSignInEligibility(ctx);
          assertNativeTransitionCurrent();
          turnSignInExclusions = new Set([...(proof.signInExclusions ?? []), ...(currentSignIn ?? [])]);
          const excluded = new Set(proof.attemptedModels);
          const resolved = resolveForTier(ctx, proof.requestedTier, undefined, false, undefined, turnSignInExclusions, excluded).resolution;
          const candidate = resolved.selected;
          const selectedTier = resolved.selectedTier ?? proof.requestedTier;
          if (!candidate || excluded.has(modelKey(candidate)) || (proof.explicitTier && selectedTier !== proof.requestedTier)) {
            throw new Error("Bifrost: No other eligible model for this turn. No alternate was sent for this retry. Review the failed turn. Run /model-router inspect before resubmitting.");
          }
          nativeTransition = { ...proof, modelKey: modelKey(candidate), selectedTier, attemptedModels: [...excluded, modelKey(candidate)], signInExclusions: turnSignInExclusions };
          activeRouteOrigin = proof.nativeFailoverOrigin!;
          activeRouteTier = selectedTier;
          activeRouteRequestedTier = proof.requestedTier;
          activeRouteExplicitTier = proof.explicitTier;
          return candidate;
        },
        fallback: () => routeFailure?.explicitBoundary || v2Active ? undefined : lastDispatchedPhysical(ctx) ?? (state.config.default ? resolveForTier(ctx, state.config.default, undefined, false, undefined, turnSignInExclusions).resolution.selected : undefined),
        sticky: () => routeFailure?.explicitBoundary || v2Active ? undefined : lastDispatchedPhysical(ctx),
        select: async (prompt, forcedTier, signal) => {
          let activeRecoveryToken: AllowanceRetryToken | undefined;
          dispatchRecoveryToken = undefined;
          let recoveryRuleTier: string | undefined;
          if (request.reason === "user" && autoBoundary) {
            const prepared = allowanceRetryBySession.get(ctx.sessionManager);
            const cancelled = allowanceRetryCancelledBySession.get(ctx.sessionManager);
            const token = currentAllowanceRetry(ctx, autoBoundary);
            if (token && (!forcedTier || forcedTier === token.requestedTier)) {
              const ruleTarget = token.explicitTier ? undefined : getPipeline(ctx).matchRule(prompt);
              recoveryRuleTier = ruleTarget?.includes("/") ? ruleTarget : undefined;
              if (recoveryRuleTier === undefined) {
                activeRecoveryToken = token;
                dispatchRecoveryToken = token;
                allowanceRetryBySession.delete(ctx.sessionManager);
                allowanceRetryAttemptBySession.set(ctx.sessionManager, token);
                debugLifecycle("reliability", "allowance_retry_consumed", ctx.sessionManager, token.userMessage.deref(), {
                  model: token.candidateKey,
                  tier: token.requestedTier,
                  reason: "internal_user_generation",
                });
              } else {
                clearAllowanceRetry(ctx.sessionManager, "explicit_rule_matched");
                forcedTier = recoveryRuleTier;
              }
            } else if (token && forcedTier) {
              clearAllowanceRetry(ctx.sessionManager, "explicit_tier_override");
              terminalRouteCategory = "allowance_retry_tier_changed";
              throw new Error("Bifrost: the prepared usage-limit retry was cancelled because the requested tier changed; no model was dispatched.");
            } else if (matchesPreparedAllowanceBoundary([prepared, cancelled], autoBoundary)) {
              terminalRouteCategory = "allowance_retry_boundary_changed";
              throw new Error("Bifrost: the prepared usage-limit retry was cancelled because the turn changed; no model was dispatched.");
            }
          } else if (request.reason === "user" && forcedTier) {
            clearAllowanceRetry(ctx.sessionManager, "explicit_tier_override");
          }
          activeRouteOrigin = activeRecoveryToken ? "recovery" : forcedTier ? "explicit_tier" : "automatic";
          if (routingPolicyInvalid(state)) {
            terminalRouteCategory = "routing_policy_invalid";
            const tier = state.config.default ?? "default";
            routeFailure = {
              tier,
              pool: state.config.models?.[tier],
              explicitBoundary: true,
              message: "Bifrost Auto is blocked by invalid routing policy config; fix it and run /model-router reload",
            };
            throw new Error(routeFailure.message);
          }
          if (!state.enabled || state.pinned) {
            terminalRouteCategory = "disabled_or_pinned";
            recordDispatchBlockedTransition(ctx);
            throw new Error("Bifrost: virtual auto is disabled or pinned; select a physical model");
          }
          // ADR-0166 D5 + ADR-0168 D10：路由被关掉时不得再花一次分类（可能是真实的
          // 分类器模型请求）——与物理路径一致，守卫排在分类与 registry refresh 之前。
          if (!isOptedIn() && !autoBootstrapBySession.has(ctx.sessionManager)) {
            terminalRouteCategory = "not_opted_in";
            recordNotOptedIn({ requestedModel: ctx.model ? modelKey(ctx.model) : undefined });
            setBifrostStatus(ctx, "已关闭（/model-router on 启用）", "warning");
            throw new Error("Bifrost: 路由已关闭（执行 /model-router on 启用），本轮不派发");
          }
          if (!activeRecoveryToken && classifierEnablementFor(ctx).enabled && shouldRefreshRegistry(state, Date.now(), REGISTRY_REFRESH_TTL_MS)) {
            try {
              const outcome = await waitForRegistryRefresh(
                (refreshSignal) => ctx.modelRegistry.refresh(refreshSignal ? { signal: refreshSignal } : undefined),
                signal,
                (result) => updateRegistryInventoryEvidence(state, ctx, result),
              );
              if (outcome === "aborted") {
                terminalRouteCategory = "request_cancelled";
                updateRegistryInventoryEvidence(state, ctx);
                throw new Error("Bifrost: model registry refresh aborted");
              }
              state.lastRegistryRefreshAt = Date.now();
              state.forceRegistryRefresh = false;
              discardAllClassifierPipelines();
            } catch (error) {
              updateRegistryInventoryEvidence(state, ctx);
              if (signal?.aborted) {
                terminalRouteCategory = "request_cancelled";
                throw error;
              }
              debug("virtual", "registry.refresh.error", { category: "registry_refresh_failure" });
            }
            // The refresh can make a configured provider selectable for the
            // first time, and the answer cached before it covered the pools as
            // they were. Ask again before those pools can pick it. This runs
            // outside the refresh catch: a preparation failure must stop the
            // turn, never become a dispatch with no completed check.
            turnSignInExclusions = await prepareSignInEligibility(ctx);
          }
          if (!state.enabled || state.pinned) {
            terminalRouteCategory = "disabled_or_pinned";
            throw new Error("Bifrost: virtual auto was disabled or pinned during routing; select a physical model");
          }
          const classificationConfig = state.config;
          const tierJudgmentStarted = performance.now();
          const poolDeadline = poolSelectionRequested(ctx, classificationConfig) && request.reason === "user" && !activeRecoveryToken
            ? performance.now() + (classificationConfig.classifier?.totalTimeoutMs ?? 6_000) : undefined;
          const classificationSignal = poolDeadline === undefined ? signal : AbortSignal.any([
            ...(signal ? [signal] : []), AbortSignal.timeout(Math.max(1, Math.floor(poolDeadline - performance.now()))),
          ]);
          const contextualDecision = conversationContext.eligibleForDecision(ctx, request);
          const cacheEligible = classifierCacheEnabled(classificationConfig, effectiveBackendOf(classificationConfig, detectionEngine).backend, contextualDecision);
          debugLifecycle("classifier-context", "cache_policy", ctx.sessionManager, correlationTurn, {
            request_correlation_id: requestCorrelationId ?? null, eligible: cacheEligible, reason: contextualDecision ? "contextual_decision" : "prompt_only_policy",
          });
          const classificationGeneration = state.configGeneration ?? 0;
          const classifierSession = classifierSessionFor(ctx.sessionManager);
          const classifierGeneration = classifierSession.generation;
          const classifierWasEnabled = classifierEnablementFor(ctx).enabled;
          classifierDispatchGeneration = classifierGeneration;
          classifierDispatchSession = classifierSession;
          classifierDispatchGuardEnabled = classifierWasEnabled;
          let classification: ClassificationResult = activeRecoveryToken
            ? { kind: "fallback", tier: activeRecoveryToken.requestedTier }
            : recoveryRuleTier !== undefined
              ? { kind: "classified", tier: recoveryRuleTier, source: "regex" }
              : forcedTier
            ? { kind: "classified", tier: forcedTier, source: "inline" }
            : await withDebugRequest(requestCorrelationId, () => {
                contextualRoute = conversationContext.forRoute(ctx, request, autoBoundary, requestCorrelationId);
                return classifyForSession(ctx, prompt, classificationSignal, { cacheEligible, directContext: contextualRoute });
              });
          assertClassifierCurrent();
          if (poolDeadline !== undefined && classificationSignal?.aborted && !signal?.aborted
            && !ctx.signal?.aborted && classification.classificationOutcome === "aborted") {
            contextualRoute = undefined;
            classification = await classifyForSession(ctx, prompt, signal, { offline: true, cacheEligible: false });
          }
          if (contextualRoute && classification.classificationOutcome === "aborted") {
            terminalRouteCategory = "request_cancelled";
            throw new Error("Bifrost: route aborted");
          }
          if (classifierWasEnabled && !classifierSessionIsCurrent(ctx.sessionManager, classifierSession, classifierGeneration)) {
            terminalRouteCategory = "classifier_state_changed";
            throw new Error("Bifrost classifier settings changed during routing; no model was dispatched. Resubmit after repair.");
          }
          const tierEvidence = tierJudgmentEvidence(classification, tierJudgmentStarted);
          if (poolDeadline !== undefined) {
            poolJudgmentId = randomUUID();
            recordTierJudgment(poolJudgmentId, classification, tierEvidence);
          }
          if (!signal?.aborted) reportClassifierAttempt(ctx, classification, correlationTurn, requestCorrelationId);
          const verifiedBootstrapConfig = bootstrapVerifiedSelectionConfig(ctx);
          if (classification.kind === "unclassified" && (hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config) || verifiedBootstrapConfig)
            && (verifiedBootstrapConfig?.default ?? state.config.default)) {
            classification = { kind: "fallback", tier: (verifiedBootstrapConfig?.default ?? state.config.default)!, ...(classification.classifierAttempt ? { classifierAttempt: classification.classifierAttempt } : {}) };
          }
          if (signal?.aborted) {
            terminalRouteCategory = "request_cancelled";
            throw new Error("Bifrost: route aborted");
          }
          if (!state.enabled || state.pinned) {
            terminalRouteCategory = "disabled_or_pinned";
            throw new Error("Bifrost: virtual auto was disabled or pinned during routing; select a physical model");
          }
          if (classification.kind !== "unclassified" && classification.tier.includes("/")) {
            activeRouteOrigin = "explicit_model";
          }
          if (!forcedTier && state.config !== classificationConfig) {
            terminalRouteCategory = "config_changed_during_route";
            throw new Error("Bifrost: configuration changed during routing; retry the turn");
          }
          if (classification.kind === "unclassified") {
          if (hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config)) {
              routeFailure = { tier: "default", pool: state.config.models?.[state.config.default ?? "default"], explicitBoundary: true };
            }
            terminalRouteCategory = "unclassified_request";
            throw new Error("Bifrost: no configured tier for virtual request");
          }
          const classifierIdentity = classification.kind === "classified" && classification.judgment
            ? { classifierBackend: classification.judgment.backend, classifierModel: classification.judgment.model }
            : {};
          // Resolve from current config on every attempt. A registry refresh
          // may overlap /model-router reload, so options cannot be captured ahead.
          let routeStart = performance.now();
          const affinityMode = resolvePiAffinityMode(
            state.config.affinity?.mode,
            state.enabled && !state.pinned ? "auto" : "physical",
          );
          const affinity: AffinityRoutingContext = {
            intrinsicOrigin: activeRouteOrigin,
            effectiveMode: affinityMode.mode,
            modeSource: affinityMode.source,
            ...(activeRouteOrigin === "automatic" && affinityStore ? (() => { const anchor = affinityAnchor(ctx); return anchor ? { anchor } : {}; })() : {}),
          };
          let recoveryResolution = activeRecoveryToken
            ? resolveAllowanceAlternative(ctx, activeRecoveryToken.requestedTier, activeRecoveryToken.failedModelKey, activeRecoveryToken.randomValue, activeRecoveryToken.explicitTier, turnSignInExclusions)
            : undefined;
          if (activeRecoveryToken && !recoveryResolution) {
            terminalRouteCategory = "allowance_retry_candidate_unavailable";
            debugLifecycle("reliability", "allowance_retry_cancelled", ctx.sessionManager, activeRecoveryToken.userMessage.deref(), {
              model: activeRecoveryToken.candidateKey,
              tier: activeRecoveryToken.requestedTier,
              reason: "candidate_unavailable",
            });
            throw new Error("Bifrost: the prepared usage-limit retry has no eligible configured model now; no model was dispatched. The failed turn was not replayed.");
          }
          dimoutGeneration = freshDimoutGeneration(classification, classificationConfig, classificationGeneration, [forcedTier, verifiedBootstrapConfig, activeRecoveryToken, !dimoutInputMatches(dimoutInput, prompt, classificationGeneration, autoBoundary)].some(Boolean));
          const resolveVirtual = () => resolveForTier(ctx, classification.tier, affinity, false, undefined, turnSignInExclusions, undefined, dimoutGeneration,
            poolDeadline === undefined ? undefined : prompt);
          let attempt = recoveryResolution?.attempt ?? resolveVirtual();
          let routingDurationMs = +(performance.now() - routeStart).toFixed(3);
          let resolved = attempt.resolution;
          // ADR-0171 D4：preset 声明 model 时 router 不派发、不 setModel。守卫必须与「池里有几个
          // 候选」无关——原先只写在下面「0 候选 → 刷新 registry」分支内，池非空时永不执行；而
          // preset 的 setModel 可能失败/未命中（缺 key），此时活动模型仍是 router/auto。
          const presetTakeoverVirtual = presetTakesOverModel();
          if (presetTakeoverVirtual) {
            recordPausedByPreset({
              preset: presetTakeoverVirtual.name,
              tier: classification.tier,
              requestedModel: ctx.model ? modelKey(ctx.model) : undefined,
            });
            setBifrostStatus(ctx, `preset:${presetTakeoverVirtual.label ?? presetTakeoverVirtual.name}`, "warning");
            throw new Error("Bifrost: model 由当前 preset 声明，路由本轮不派发（模型未改动）");
          }
          if (!activeRecoveryToken && !resolved.selected && resolved.primary.candidates.length === 0) {
            // Registry merge can lag the first request; one bounded refresh + re-resolve.
            try {
              const outcome = await waitForRegistryRefresh(
                (refreshSignal) => ctx.modelRegistry.refresh(refreshSignal ? { signal: refreshSignal } : undefined),
                signal,
                (result) => updateRegistryInventoryEvidence(state, ctx, result),
              );
              if (outcome === "aborted") {
                updateRegistryInventoryEvidence(state, ctx);
                throw new Error("Bifrost: model registry refresh aborted");
              }
              state.lastRegistryRefreshAt = Date.now();
              state.forceRegistryRefresh = false;
              discardAllClassifierPipelines();
            } catch (error) {
              updateRegistryInventoryEvidence(state, ctx);
              if (signal?.aborted) throw error;
              debug("virtual", "registry.refresh.error", { category: "registry_refresh_failure" });
            }
            // An empty pool can become selectable only because of this
            // refresh, so the pre-refresh sign-in answer cannot cover it. A
            // failed preparation stops the turn instead of selecting from an
            // unchecked pool.
            turnSignInExclusions = await prepareSignInEligibility(ctx);
            routeStart = performance.now();
            assertDimoutCurrent();
            attempt = resolveVirtual();
            routingDurationMs += +(performance.now() - routeStart).toFixed(3);
            resolved = attempt.resolution;
          }
          if (poolDeadline !== undefined && !verifiedBootstrapConfig && activeRouteOrigin !== "explicit_model") {
            const current = () => state.config === classificationConfig && state.enabled && !state.pinned && !presetTakesOverModel()
              && !signal?.aborted && !!autoBoundary && autoBoundaryStillActive(ctx, autoBoundary)
              && classifierSessionIsCurrent(ctx.sessionManager, classifierSession, classifierGeneration);
            attempt = await chooseInPool(ctx, { prompt, initial: attempt, deadline: poolDeadline, signal, current, judgmentId: poolJudgmentId!,
              onAccepted: token => { poolDispatchToken = token; },
              refresh: resolveVirtual,
            });
            resolved = attempt.resolution;
          }
          dimoutObservations.update(ctx, dimoutGeneration, resolved.requestedTier, resolved.primary.dimout,
            () => dimoutGenerationCurrent(dimoutGeneration, signal) && dimoutGenerationCurrent(dimoutGeneration, ctx.signal)
              && !!autoBoundary && autoBoundaryStillActive(ctx, autoBoundary)
              && state.dimoutPolicy?.mode === "observe" && !routingPolicyInvalid(state),
            state.config.dimoutWidget);
          dimoutGeneration = resolved.primary.dimout?.status === "preferred" ? dimoutGeneration : undefined;
          const routeDecision = {
            ...buildRouteDecisionSummary(classification, attempt),
            ...dispatchAttributionFields(ctx, classificationConfig, classification.tier, prompt),
          };
          let virtualDecisionId: string | undefined;
          if (poolDeadline !== undefined) pendingPoolDispatch = routeDecision;
          else virtualDecisionId = recordRouteDecision(routeDecision, undefined, undefined, tierEvidence);
          if (state.config.debug?.enabled) {
            debugLifecycle("virtual", "route_decision", ctx.sessionManager, correlationTurn, {
              request_correlation_id: requestCorrelationId ?? null,
              decision: routeDecision,
              routingDurationMs,
            });
          }
          const model = resolved.selected;
          if (virtualDecisionId && model) rememberDispatchOutcome(ctx.sessionManager, virtualDecisionId, modelKey(model));
          if (!model) {
            state.forceRegistryRefresh = true;
            const lastPhysical = request.reason === "user" && !v2Active ? lastDispatchedPhysical(ctx) : undefined;
            const configuredLastModel = lastPhysical && [...resolved.primary.candidates, ...(resolved.fallback?.candidates ?? [])]
              .some((candidate) => modelKey(candidate) === modelKey(lastPhysical));
            routeFailure = {
              tier: classification.tier,
              pool: state.config.models?.[classification.tier],
              reason: resolved.fallbackReason,
              skipped: resolved.skipped,
              reserveExcluded: reserveExclusionSummary(resolved),
              // A dead provider the sign-in check excluded must not be revived by
              // the keep-last-model path: that path exists to reuse a working
              // model, not to re-send a request the filter just ruled out.
              explicitBoundary: !!activeRecoveryToken || resolved.explicitBoundary || hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config) || v2Active
                || (!!lastPhysical && !configuredLastModel)
                || (lastPhysical !== undefined && !lastModelFallbackAllowed({
                  lastPhysical,
                  candidates: [...resolved.primary.candidates, ...(resolved.fallback?.candidates ?? [])],
                  // The same evidence the selection above used: a slow classifier
                  // can put the turn past the cache TTL, and reading the clock here
                  // would then revive the provider this turn already excluded.
                  excludedBySignIn: signInExclusionFor(ctx, turnSignInExclusions),
                })),

            };
            if (activeRecoveryToken) {
              routeFailure.message = "Bifrost: the prepared allowance retry no longer has an eligible configured model; no model was dispatched. The failed turn was not replayed.";
              debugLifecycle("reliability", "allowance_retry_cancelled", ctx.sessionManager, activeRecoveryToken.userMessage.deref(), {
                model: activeRecoveryToken.candidateKey,
                tier: activeRecoveryToken.requestedTier,
                reason: "candidate_unavailable",
              });
            }
            debug("virtual", "fail", { tier: classification.tier, reason: resolved.fallbackReason, pool: routeFailure.pool, skipped: resolved.skipped });
            debugLifecycle("virtual", "no_route", ctx.sessionManager, correlationTurn, {
              request_correlation_id: requestCorrelationId ?? null,
              reason: requestReason,
              tier: classification.tier,
              category: resolved.fallbackReason ?? "no_eligible_model",
              reliabilityMode: "reliability_v2",
            });
            return undefined;
          }
          activeRouteTier = resolved.selectedTier ?? classification.tier;
          activeRouteRequestedTier = classification.tier;
          activeRouteExplicitTier = activeRecoveryToken?.explicitTier ?? (activeRouteOrigin === "explicit_tier");
          if (!state.enabled || state.pinned) {
            recordDispatchBlockedTransition(ctx);
            throw new Error("Bifrost: virtual auto was disabled or pinned during routing; select a physical model");
          }
          debug("virtual", "select", { tier: classification.tier, model: modelKey(model), source: classification.kind === "classified" ? classification.source : "fallback", ...classifierIdentity, skipped: resolved.skipped, routingDurationMs });
          debugLifecycle("virtual", "selected", ctx.sessionManager, correlationTurn, {
            request_correlation_id: requestCorrelationId ?? null,
            reason: requestReason,
            model: modelKey(model),
            tier: activeRouteTier,
            origin: activeRouteOrigin,
            source: classification.kind === "classified" ? classification.source : "fallback",
            reliabilityMode: "reliability_v2",
          });
          if (request.reason === "user" && autoBoundary) {
            const { message: _userMessage, ...routeBoundary } = autoBoundary;
            recordAutoRouteProof(ctx.sessionManager, {
              ...routeBoundary,
              userMessage: new WeakRef(autoBoundary.message),
              modelKey: modelKey(model),
              requestedTier: classification.tier,
              selectedTier: activeRouteTier,
              explicitTier: activeRouteExplicitTier,
              ...(activeRouteOrigin === "automatic" || activeRouteOrigin === "explicit_tier"
                ? { nativeFailoverOrigin: activeRouteOrigin, attemptedModels: [modelKey(model)], signInExclusions: turnSignInExclusions } : {}),
            });
          }
          if (activeRecoveryToken) {
            debugLifecycle("reliability", "allowance_retry_selected", ctx.sessionManager, activeRecoveryToken.userMessage.deref(), {
              model: modelKey(model),
              tier: activeRouteTier,
              reason: modelKey(model) === activeRecoveryToken.candidateKey ? "prepared_candidate" : "revalidated_alternative",
            });
          }
          if (classifierWasEnabled && !classifierSessionIsCurrent(ctx.sessionManager, classifierSession, classifierGeneration)) {
            terminalRouteCategory = "classifier_state_changed";
            throw new Error("Bifrost classifier settings changed during routing; no model was dispatched. Resubmit after repair.");
          }
          assertClassifierCurrent();
          saveClassifierDecision(prompt, classification, cacheEligible);
          const dimoutDetail = dimoutRouteDetail(resolved);
          const classificationLabel = activeRecoveryToken
            ? "allowance recovery"
            : autoRouteClassificationLabel(classification, state.config.classifier?.fallback);
          log(ctx, `Bifrost auto: ${activeRouteTier ?? classification.tier} → ${modelKey(model)} (${classificationLabel}${resolved.fallbackReason ? `; ${resolved.fallbackReason}` : ""}${resolved.skipped.length > 0 ? `; ${resolved.skipped.length} skipped: ${resolved.skipped.map((s) => s.key).join(", ")}` : ""}${dimoutDetail ? `; ${dimoutDetail}` : ""})`);
          return model;
        },
        onDispatch: (model, thinkingLevel, intent) => {
          if (poolDispatchToken !== undefined && poolDecisionGate.token() !== poolDispatchToken) {
            throw new Error("Bifrost: pool selection authorization changed before dispatch.");
          }
          assertDimoutCurrent();
          if (v2Active && request.reason !== "user") assertContinuationReceipt();
          assertNativeTransitionCurrent();
          assertClassifierCurrent();
          const key = modelKey(model);
          if (pendingPoolDispatch) {
            const id = recordRouteDecision({ ...pendingPoolDispatch, selected: key }, undefined, poolJudgmentId);
            rememberDispatchOutcome(ctx.sessionManager, id, key);
          }
          if (nativeTransition) {
            recordAutoRouteProof(ctx.sessionManager, nativeTransition);
            log(ctx, `Bifrost: Pi retry selected ${key} after ${nativeSource!.modelKey} failed.`, "warning");
          }
          debugLifecycle("virtual", "dispatch", ctx.sessionManager, correlationTurn, {
            request_correlation_id: requestCorrelationId ?? null,
            model: key,
            reason: requestReason,
            intent,
            reliabilityMode: "reliability_v2",
          });
          if (v2Active) {
            debug("virtual", "dispatch", { model: key, thinkingLevel, reliabilityStateVersion: 2 });
            const retry = allowanceRetryAttemptBySession.get(ctx.sessionManager);
            if (activeRouteOrigin === "recovery" && retry) {
              const failureLabel = retry.failureCategory === "billing_denied" ? "billing was denied" : "usage limit reached";
              log(ctx, `Bifrost: ${failureLabel} for ${retry.failedModelKey}; retrying once with ${key} (${activeRouteTier ?? retry.selectedTier}).`, "warning");
            }
            return;
          }
          ownership.claim(key, intent, (trial) => debug("virtual", "trial", { model: key, allowed: trial.allowed, claimed: trial.claimed }));
          const retry = allowanceRetryAttemptBySession.get(ctx.sessionManager);
          if (activeRouteOrigin === "recovery" && retry) {
            const failureLabel = retry.failureCategory === "billing_denied" ? "billing was denied" : "usage limit reached";
            log(ctx, `Bifrost: ${failureLabel} for ${retry.failedModelKey}; retrying once with ${key} (${activeRouteTier ?? retry.selectedTier}).`, "warning");
          }
          debug("virtual", "dispatch", { model: key, thinkingLevel });
        },
        beforeDispatch: async (model, currentRequest) => {
          assertDimoutCurrent();
          assertClassifierCurrent();
          assertNativeTransitionCurrent();
          if (dispatchRecoveryToken) {
            const recoveryUser = dispatchRecoveryToken.userMessage.deref();
            if (!recoveryUser || !allowanceRetryBoundaryStillSafe(ctx, dispatchRecoveryToken, recoveryUser)) {
              terminalRouteCategory = "allowance_retry_boundary_changed";
              throw new Error("Bifrost: the prepared usage-limit retry was cancelled because the turn changed; no model was dispatched.");
            }
          }
          if (!v2Active) {
            await prepareV1Dispatch(model, currentRequest);
            return;
          }
          const boundary = autoBoundary;
          const store = state.reliabilityV2Store;
          if (!boundary || !store || currentRequest.reason === "direct") {
            terminalRouteCategory = currentRequest.reason === "direct" ? "direct_unsupported" : "dispatch_boundary_unavailable";
            throw new Error("Bifrost reliability v2 requires a proven Auto user-turn receipt; direct dispatch is unsupported.");
          }
          if (!autoBoundaryStillActive(ctx, boundary)) {
            terminalRouteCategory = "boundary_changed";
            throw new Error("Bifrost Auto boundary changed before admission; the turn was not sent.");
          }
          if (currentRequest.reason === "user" || nativeTransition) {
            await admitNewV2Receipt(model, boundary, store);
          } else {
            await renewOwnedV2Receipt(model, boundary);
          }
        },
        onDispatchFailed: async (model) => {
          const key = modelKey(model);
          debug("virtual", "dispatch.release", { model: key });
          if (v2Active) {
            if (dispatchReceipt) {
              if (dispatchReceipt.providerTrialClaim) {
                try { await finishProviderDispatch(ctx, key, undefined, false, dispatchReceipt.providerTrialClaim); }
                catch { log(ctx, `Bifrost could not confirm recovery-trial release for provider ${model.provider}.`, "warning"); }
                dispatchReceipt.providerTrialClaim = undefined;
              }
              await settleV2Receipt(ctx, dispatchReceipt, "cancelled");
            }
            dispatchReceipt = undefined;
            return;
          }
          try { await finishProviderDispatch(ctx, key, undefined, false); }
          catch { log(ctx, `Bifrost could not confirm recovery-trial release for provider ${model.provider}.`, "warning"); }
          // Release only the bookkeeping this dispatch owns.
          if ((nativeTransition || dimoutGeneration !== undefined) && autoBoundary) pendingAffinity(ctx.sessionManager)?.delete(autoBoundary.entryId);
          ownership.fail(key);
        },
        onDegrade: (model) => {
          const detail = routeFailure ? poolProblem(routeFailure.tier, routeFailure.pool, routeFailure.skipped) : "no configured model resolved";
          debug("virtual", "degrade", { model: modelKey(model), tier: routeFailure?.tier });
          log(ctx, `Bifrost: keeping ${modelKey(model)} (last dispatched) — ${detail}`, "warning");
        },
        routeError: (detail) => {
          if (routeFailure?.message) return new Error(routeFailure.message);
          if (!routeFailure) return new Error(`Bifrost: ${detail}`);
          const problem = noModelError(routeFailure.tier, routeFailure.pool, routeFailure.reason, routeFailure.skipped, routeFailure.reserveExcluded);
          return new Error(problem);
        },
      });
      try {
        return await route(request);
      } catch (error) {
        debugLifecycle("virtual", "route_rejected", ctx.sessionManager, correlationTurn, {
          request_correlation_id: requestCorrelationId ?? null,
          reason: requestReason,
          category: routeFailure?.explicitBoundary ? "policy_no_route" : routeFailure ? "model_unavailable" : terminalRouteCategory ?? "route_exception",
          reliabilityMode: "reliability_v2",
        });
        throw error;
      } finally {
        conversationContext.releaseRoute(ctx.sessionManager, contextualRoute);
      }
    },
  });

  const handleCommand = createCommandRouter(state);

  // Agent-facing configuration tool. The companion `configure-router` skill
  // teaches the agent how to compose a policy from the user's goal; this tool
  // owns inspection, validation, offline preview, and the approved write.
  if (typeof pi.registerTool === "function") {
    const configTool = createBifrostConfigTool({
      extensionDir,
      reload: (ctx) => reloadBifrostConfig(state, ctx),
      dimoutObservation: (ctx) => {
        const diagnostics = state.getAllowanceDiagnostics?.() ?? [];
        const { dimout } = inspectDimoutFields(state.dimoutPolicy, state.economicPolicy, state.economicSnapshot, Date.now(), diagnostics);
        return { ...dimoutObservations.inspect(ctx, state.configGeneration ?? 0), rules: dimout?.rules };
      },
      loadedEconomics: () => state.economicPolicyValid === false
        ? { configured: true, spendCap: false, mode: "invalid" }
        : summarizeEconomicConfig(state.config),
      // Opt-in live check for the configuration tool. `probe.ts` owns the
      // transport; this adapter only maps catalog keys to models and back, so
      // core policy never sends a provider request on its own.
      probeModels: async (models, ctx, signal) => {
        const wanted = new Set(models);
        const targets = ctx.modelRegistry.getAll()
          .filter((model) => wanted.has(`${model.provider}/${model.id}`));
        if (targets.length === 0) return [];
        // The check authorizes only the primary probe: an empty streamed answer
        // is reported as an error instead of falling back to a session-backed prompt.
        // Its results stay out of the init cache: they answer a narrower
        // question, and `/model-router init` must not inherit a failure for an hour.
        const { results } = await runProbe(ctx, {
          ...probeOptionsFromConfig(state.config.probe),
          models: targets,
          signal,
          sessionFallback: false,
          persist: false,
        });
        return results.map((result) => ({
          model: `${result.provider}/${result.model}`,
          status: result.status,
          ...(result.error ? { reason: result.error } : {}),
        }));
      },
      classifierRuntime: (targetConfig, ctx) => {
        const sessionOverride = classifierSessionFor(ctx.sessionManager).override;
        const projectedEnabled = targetConfig.classifier?.enabled !== false;
        const diskState = loadRuntimeState(runtimeStatePath(process.cwd()), {
          enabled: state.enabled, pinned: false, classifierEnabled: projectedEnabled, classifierSource: "configuration",
        });
        const projection = resolveClassifierEnablement(
          projectedEnabled,
          diskState.legacyClassifierEnabled,
          sessionOverride,
          diskState.runtimeStateIssue,
        );
        const activeEnabled = state.config.classifier?.enabled !== false;
        const actual = resolveClassifierEnablement(
          activeEnabled,
          state.legacyClassifierEnabled,
          sessionOverride,
          state.classifierRuntimeStateIssue,
        );
        return {
          enabled: projection.enabled,
          configuredEnabled: projectedEnabled,
          source: projection.source,
          backend: state.effectiveClassifierBackend(targetConfig, ctx).backend,
          criteriaTiers: Object.keys(targetConfig.classifier?.criteria ?? {}),
          ...(projection.legacyConflict ? { legacyConflict: projection.legacyConflict } : {}),
          ...(projection.runtimeStateIssue ? { runtimeStateIssue: projection.runtimeStateIssue } : {}),
          actual: {
            enabled: actual.enabled,
            configuredEnabled: activeEnabled,
            source: actual.source,
            backend: state.effectiveClassifierBackend(state.config, ctx).backend,
            criteriaTiers: Object.keys(state.config.classifier?.criteria ?? {}),
            ...(actual.legacyConflict ? { legacyConflict: actual.legacyConflict } : {}),
            ...(actual.runtimeStateIssue ? { runtimeStateIssue: actual.runtimeStateIssue } : {}),
          },
          loadedConfigDigest: configAgentConfigDigest(state.config),
          configGeneration: state.configGeneration,
          diskState: { enabled: diskState.enabled, legacyClassifierEnabled: diskState.legacyClassifierEnabled, runtimeStateIssue: diskState.runtimeStateIssue },
        };
      },
      render: reportText,
    });
    pi.registerTool({ ...configTool, renderResult: renderConfigAgentResult });
    pi.registerTool(createDiagnosticsTool(state, {
      signInEntry: ctx => signInEligibilityBySession.get(ctx.sessionManager),
      signInTtlMs: SIGN_IN_ELIGIBILITY_TTL_MS,
      bootstrapActive: ctx => autoBootstrapBySession.has(ctx.sessionManager),
      classifierSession: ctx => classifierSessions.get(ctx.sessionManager),
    }));

  }

  type ClassifierCatalogEntry = { provider: string; id: string };
  /** Pi 分类器目录：`getAll()/getAvailable()` 只返回 chat 模型，必须走按类型的目录 API。 */
  const registeredClassifierModels = (ctx: ExtensionContext): ClassifierCatalogEntry[] => {
    try {
      const registry = ctx.modelRegistry as unknown as {
        getModelsOfType?: (type: "classifier") => readonly ClassifierCatalogEntry[];
        getAll?: () => readonly unknown[];
        getAvailable?: () => readonly unknown[];
      };
      if (typeof registry.getModelsOfType === "function") {
        return registry.getModelsOfType("classifier").map((model) => ({ provider: model.provider, id: model.id }));
      }
      // 兼容旧宿主/测试桩：只有显式带 type=classifier 才收录。
      const models = [...(registry.getAll?.() ?? ctx.modelRegistry.getAvailable())];
      return models
        .filter((model) => (model as { type?: string }).type === "classifier")
        .map((model) => {
          const entry = model as { provider: string; id: string };
          return { provider: entry.provider, id: entry.id };
        });
    } catch {
      return [];
    }
  };
  /** 有凭据的 Pi 分类器目录，与 permission-gate 的 `getAvailableOfType("classifier")` 同口径。 */
  const classifierCatalogModels = (ctx: ExtensionContext): string[] => {
    const registry = ctx.modelRegistry as unknown as { hasConfiguredAuth?: (model: unknown) => boolean };
    return registeredClassifierModels(ctx)
      .filter((model) => {
        if (typeof registry.hasConfiguredAuth !== "function") return true;
        try {
          return registry.hasConfiguredAuth(model);
        } catch {
          return false;
        }
      })
      .map((model) => `${model.provider}/${model.id}`)
      .sort();
  };
  const findClassifierCatalogModel = (ctx: ExtensionContext, configured: string): ClassifierCatalogEntry | undefined => {
    const slash = configured.indexOf("/");
    if (slash <= 0 || slash === configured.length - 1) return undefined;
    const provider = configured.slice(0, slash);
    const id = configured.slice(slash + 1);
    try {
      const registry = ctx.modelRegistry as unknown as {
        findOfType?: (type: "classifier", provider: string, id: string) => ClassifierCatalogEntry | undefined;
        getModelOfType?: (type: "classifier", provider: string, id: string) => ClassifierCatalogEntry | undefined;
      };
      const found = registry.findOfType?.("classifier", provider, id) ?? registry.getModelOfType?.("classifier", provider, id);
      if (found) return found;
    } catch {
      // fall through to registered catalog
    }
    return registeredClassifierModels(ctx).find((model) => model.provider === provider && model.id === id);
  };

  /** 分类器后端可用性：Pi 管理 TypeSafe / 选定本地模型 / pi-native 目录。 */
  const classifierBackendAvailability = (
    ctx: ExtensionContext,
    config: BifrostConfig,
    effective: ReturnType<typeof effectiveClassifierFor>,
  ): { available: boolean; reason?: string } => {
    if (effective.backend === CLASSIFIER_BACKEND_IDS.typesafe) {
      return resolveTypeSafeApiKey().source === "missing"
        ? { available: false, reason: "缺少 TypeSafe 凭据" }
        : { available: true };
    }
    if (effective.backend === CLASSIFIER_BACKEND_IDS.piNative) {
      if (!piClassificationSupported(ctx.modelRegistry)) {
        return { available: false, reason: "当前 Pi 不支持原生分类器" };
      }
      const configured = config.classifier?.piNative?.model;
      if (configured) {
        const found = findClassifierCatalogModel(ctx, configured);
        if (!found) return { available: false, reason: `配置的判定模型不可用：${configured}` };
        const registry = ctx.modelRegistry as unknown as { hasConfiguredAuth?: (model: unknown) => boolean };
        if (typeof registry.hasConfiguredAuth === "function") {
          try {
            if (!registry.hasConfiguredAuth(found)) {
              return { available: false, reason: `配置的判定模型不可用：${configured}` };
            }
          } catch {
            return { available: false, reason: `配置的判定模型不可用：${configured}` };
          }
        }
        return { available: true };
      }
      return classifierCatalogModels(ctx).length > 0
        ? { available: true }
        : { available: false, reason: "没有可用的 classifier 模型" };
    }
    const promptModel = config.classifier?.model;
    if (!promptModel || (Array.isArray(promptModel) && promptModel.length === 0)) {
      return { available: false, reason: "未选择本地判定模型" };
    }
    try {
      return findCandidates(ctx, promptModel).length > 0
        ? { available: true }
        : { available: false, reason: "本地判定模型不在注册表中" };
    } catch {
      return { available: false, reason: "本地判定模型不可用" };
    }
  };

  const criteriaTextOf = (value: unknown): string | undefined => {
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && !Array.isArray(value) && typeof (value as { what?: unknown }).what === "string") {
      return (value as { what: string }).what;
    }
    return undefined;
  };

  const routerPanelClassifier = (ctx: ExtensionContext): PanelClassifierView => {
    const config = state.config;
    const classifier = config.classifier;
    const effective = effectiveClassifierFor(ctx, config);
    const enablement = classifierEnablementFor(ctx, config);
    const errors = classifierConfigErrors(config, effective.backend, enablement.enabled);
    const availability = classifierBackendAvailability(ctx, config, effective);
    const configuredEnabled = classifier?.enabled !== false;
    const routerEnabled = state.enabled && config.enabled !== false;
    const takeover = resolveClassifierTakeover({
      routerEnabled,
      configuredEnabled,
      enablement,
      backend: effective.backend,
      configErrors: errors,
      backendAvailable: availability.available,
    });
    const profiles = loadModelProfiles(process.cwd());
    const tierModels = Object.fromEntries(
      Object.entries(config.models ?? {}).map(([tier, value]) => [tier, Array.isArray(value) ? value : [value]]),
    );
    const generated = generateClassifierCriteria(profiles, tierModels);
    const rawCriteria = classifier?.criteria ?? {};
    const criteria: Record<string, string> = {};
    for (const tier of Object.keys(tierModels)) {
      criteria[tier] =
        criteriaTextOf(rawCriteria[tier]) ??
        generated[tier] ??
        DEFAULT_CLASSIFIER_CRITERIA[tier] ??
        "";
    }
    const promptModel = Array.isArray(classifier?.model)
      ? classifier.model.join(", ")
      : (classifier?.model ?? "");
    const piNativeModel = classifier?.piNative?.model ?? "";
    const modelBackend =
      effective.backend === CLASSIFIER_BACKEND_IDS.typesafe
        ? "typesafe"
        : effective.backend === CLASSIFIER_BACKEND_IDS.piNative
          ? "pi-native"
          : "prompt";
    const modelLabel =
      modelBackend === "typesafe"
        ? "固定（typesafe）"
        : modelBackend === "pi-native"
          ? (piNativeModel || "自动选择（Pi 分类器目录）")
          : (promptModel || "未选择本地模型");
    const usable = availability.available && errors.length === 0;
    return {
      configuredEnabled,
      effectiveEnabled: enablement.enabled,
      enablementSource: enablement.source,
      stateLabel: takeover.stateLabel,
      ready: takeover.modelTakeover,
      usable,
      ...(usable ? { usableLabel: "可用，点击启用" } : availability.reason ? { usableLabel: availability.reason } : {}),
      backend: {
        ...(classifier?.backend !== undefined ? { configured: classifier.backend } : {}),
        effective: effective.backend,
        auto: effective.auto,
        reason: effective.reason,
      },
      modelBackend,
      promptModel,
      piNativeModel,
      modelLabel,
      criteria,
      configErrors: errors,
      ...(enablement.legacyConflict ? { legacyConflict: enablement.legacyConflict } : {}),
      ...(enablement.runtimeStateIssue ? { runtimeStateIssue: enablement.runtimeStateIssue } : {}),
      takeover: takeover.modelTakeover ? "model" : "none",
      takeoverLabel: takeover.label,
      takeoverReason: takeover.reason,
      canRepairLegacy: enablement.legacyConflict !== undefined || state.legacyClassifierEnabled !== undefined,
    };
  };

  // 首屏面板的取数：只读 state / 决策记录 / 可靠性状态，不改变任何路由决策。
  const routerPanelStatus = (ctx: ExtensionContext): RouterPanelView => {
    const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown";
    const enabled = state.enabled && state.config.enabled !== false;
    const preset = presetTakesOverModel();
    const takeover: RouterPanelView["takeover"] = !enabled
      ? "off"
      : preset
        ? "preset"
        : state.pinned
          ? "pinned"
          : isBifrostAuto(ctx.model)
            ? "auto"
            : "physical";
    // 默认档位取当前配置（改完默认档位立即反映）；最近一条决策另列，避免旧记录冒充当前配置。
    // 最近判定只取真正的路由决策：状态转换（not-opted-in / pinned / disabled）不是「判定」，
    // 列在这里会把「最近判定」显示成「未开启 · 来源 opt-in:none」。
    const latest = readRecentDecisions(process.cwd(), 1, new Date(), ["dispatch", "paused-by-preset"])[0];
    return {
      enabled,
      takeover,
      model,
      tier: state.config.default ?? "unset",
      tierSource: "config",
      ...(latest
        ? { recent: { tier: latest.tier ?? "?", tierSource: latest.tierSource ?? "?" } }
        : {}),
      strategy: state.config.strategy ?? "first",
      classifier: routerPanelClassifier(ctx).stateLabel,
      pinned: state.pinned ? model : null,
      presetLabel: preset?.label ?? preset?.name ?? null,
    };
  };

  /** provider 级冷却（票 16）：模型行的 provider 在 providerCooldownStore 里处于 open 时给出剩余分钟。 */
  const providerCooldownMinutesFor = (pattern: string, now: number): number | null => {
    if (state.config.reliability?.enabled === false || !providerCooldownsEnabled()) return null;
    const slash = pattern.indexOf("/");
    if (slash <= 0) return null;
    const provider = pattern.slice(0, slash);
    // 池里的 `provider/*` 模式本身就是 provider 名；`provider/id` 取斜杠前段。
    const includeUsagePause =
      state.config.reliability?.cooldownOnAllowanceExhausted !== false
      && state.config.reliability?.allowanceCooldownScope !== "model";
    const view = state.providerCooldownStore?.read(provider, includeUsagePause, now);
    const until = view?.openUntil;
    return until !== undefined && until > now ? Math.ceil((until - now) / 60_000) : null;
  };

  /**
   * 池条目 → 具体模型键（`provider/id`）。
   *
   * 可靠性视图的键是具体派发模型键（`projectReliabilityV2ForRouting` 从 `model:len:key` 还原），
   * 而配置里的池条目是候选匹配式（精确 `provider/id`，或无斜杠的子串匹配）。直接拿条目查
   * `getCircuitState` / `clearScopeCooldown` 永远查不到（后者还会被 `modelKey()` 判成 invalid），
   * 所以先按模型注册表展开再查。
   */
  const poolConcreteKeys = (ctx: ExtensionContext, entry: string): string[] => {
    const expanded = findCandidates(ctx, entry).map(modelKey);
    // 注册表里查不到的精确键仍保留：诊断要如实显示这一行，而不是悄悄省略。
    if (entry.includes("/") && !expanded.includes(entry)) expanded.push(entry);
    return expanded;
  };

  /** 池健康结果区的读取窗口：同一次读取里同时收 dispatch 与 outcome，保证两边口径对齐。 */
  const POOL_RESULT_WINDOW = 2000;

  /** 池健康：尝试数来自决策记录，失败数来自可靠性状态，冷却来自 openUntil。 */
  const routerPanelPool = (ctx: ExtensionContext): { pool: PoolTier[]; issue?: string } => {
    const cwd = process.cwd();
    const now = Date.now();
    // 打开面板是安全的重建时机：损坏 sidecar 先隔离归档，页脚不再长期挂着故障提示（ticket 02）。
    healCorruptReliabilityV2(cwd, state.config.reliability);
    const { view: reliability, issue } = reliabilityViewWithIssue(state.reliabilityV2Store, state.config.reliability, now);
    // 结果区只认真实 outcome（ADR-0177 D4）：不再用 dispatch 计数 − recentFailures 派生「成功/尝试」。
    // 且必须能对上某条 dispatch（ADR-0177 D3：孤立 outcome 不计入成功统计）。
    // dispatch 与 outcome 必须来自**同一次**读取：两次独立截断会让较早的 dispatch 落选，
    // 其 outcome 被静默判为「对不上派发」并从成功/尝试里剔除（逐请求一条 dispatch 时很容易超过 N）。
    const nowDate = new Date();
    const recentResults = readRecentDecisions(cwd, POOL_RESULT_WINDOW, nowDate, ["dispatch", "outcome"]);
    const dispatchIds = new Set(
      recentResults
        .filter((record) => record.kind === "dispatch")
        .map((record) => decisionIdOf(record))
        .filter((id): id is string => !!id),
    );
    const outcomes = recentResults
      .filter((record) => record.kind === "outcome" && record.outcome && record.model
        && record.attribution !== "model-mismatch"
        && dispatchIds.has(decisionIdOf(record) ?? ""));
    const pool = Object.entries(state.config.models ?? {}).map(([tier, configured]) => {
      const patterns = Array.isArray(configured) ? configured : [configured];
      return {
        tier,
        rows: patterns.map((entry) => {
          const keys = poolConcreteKeys(ctx, entry);
          const circuits = keys.map((key) => getCircuitState(reliability, key, now, state.config.reliability));
          const recentFailures = circuits.reduce((sum, item) => sum + item.recentFailures, 0);
          const openUntil = circuits.reduce<number | undefined>(
            (max, item) => (item.openUntil !== undefined && (max === undefined || item.openUntil > max) ? item.openUntil : max),
            undefined,
          );
          const tagged = outcomes.filter((record) => keys.includes(record.model ?? ""));
          const result = tagged.length > 0
            ? { attempts: tagged.length, success: tagged.filter((record) => record.outcome === "success").length }
            : undefined;
          return {
            model: entry,
            recentFailures,
            ...(result ? { result } : {}),
            cooldownMinutes: openUntil !== undefined && openUntil > now ? Math.ceil((openUntil - now) / 60_000) : null,
            providerCooldownMinutes: providerCooldownMinutesFor(entry, now),
          };
        }),
      };
    });
    return { pool, ...(issue ? { issue } : {}) };
  };

  /** 成本：执行 = 活动分支，判定 = auxiliary，合计 = 全量保留条目。 */
  const routerPanelCost = (ctx: ExtensionContext): PanelData["cost"] => {
    const entries = ctx.sessionManager.getEntries();
    const report = getCostReportData(ctx.sessionManager.getBranch(), entries);
    // 无记录（count=0）与「有 unknown」都渲染成 unknown —— 绝不显示成 $0.00。
    const bucket = (cost: number, unknown: number, count: number) => ({
      cost: unknown > 0 || count === 0 ? null : cost,
      unknown,
    });
    const auxiliary = report.auxiliary.reduce(
      (acc, item) => ({ cost: acc.cost + item.usage.cost, unknown: acc.unknown + item.usage.unknownCost, count: acc.count + item.usage.count }),
      { cost: 0, unknown: 0, count: 0 },
    );
    return {
      execution: bucket(report.activeBranch.totals.cost, report.activeBranch.totals.unknownCost, report.activeBranch.totals.count),
      classifier: bucket(auxiliary.cost, auxiliary.unknown, auxiliary.count),
      total: bucket(report.allRetained.totals.cost, report.allRetained.totals.unknownCost, report.allRetained.totals.count),
    };
  };

  /** 配置视图：按配置顺序展示档位与模型池（用户级 config.json 的可视化）。 */
  const routerPanelConfig = (): PanelConfigView => {
    const models = state.config.models ?? {};
    const tiers = Object.entries(models).map(([tier, configured]) => ({
      tier,
      models: Array.isArray(configured) ? [...configured] : [configured],
    }));
    return {
      defaultTier: state.config.default ?? tiers[0]?.tier ?? "general",
      strategy: state.config.strategy ?? "first",
      tiers,
    };
  };

  const panelCatalogMeta = (ctx: ExtensionContext): PanelData["catalogMeta"] => {
    try {
      return Object.fromEntries(
        ctx.modelRegistry
          .getAvailable()
          .filter((model) => !isVirtualModel(model))
          .map((model) => {
            const cost = Number((model as { cost?: { input?: number; output?: number } }).cost?.input ?? 0)
              + Number((model as { cost?: { input?: number; output?: number } }).cost?.output ?? 0);
            const contextWindow = Number((model as { contextWindow?: number }).contextWindow ?? 0);
            return [`${model.provider}/${model.id}`, { cost, ...(contextWindow > 0 ? { contextWindow } : {}) }];
          }),
      );
    } catch {
      return {};
    }
  };

  let panelAbSummary: readonly string[] | undefined;
  const refreshAbSummary = async (): Promise<void> => {
    try {
      const state = loadTuningState();
      const lines = [...(await abSummaryLines({ since: state.since }))];
      if (state.loadWarning) lines.unshift(state.loadWarning);
      const suggestions = await collectTuningSuggestions({ state });
      const suggestionLines = tuningSuggestionLines(suggestions);
      if (suggestionLines.length > 0) lines.push("", ...suggestionLines);
      if (suggestions.length > 0) {
        try {
          saveTuningState(rememberPendingSuggestions(state, suggestions));
        } catch (error) {
          logWarn(`[pi-model-router] failed to record pending tuning suggestions: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      panelAbSummary = lines;
    } catch (error) {
      logWarn(`[pi-model-router] failed to refresh A/B summary: ${error instanceof Error ? error.message : String(error)}`);
      panelAbSummary = undefined;
    }
  };

  const loadPanelData = (ctx: ExtensionContext): PanelData => {
    const { pool, issue } = routerPanelPool(ctx);
    // 决策列表只列路由决策与状态转换；outcome 按 decisionId 并到对应 dispatch 行（ADR-0177 D6）。
    const outcomesByDecision = new Map<string, { status: string; durationMs?: number }>();
    for (const record of readRecentDecisions(process.cwd(), 500, new Date(), ["outcome"])) {
      const id = decisionIdOf(record);
      if (id && record.outcome && record.attribution !== "model-mismatch") {
        outcomesByDecision.set(id, {
          status: record.outcome,
          ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
        });
      }
    }
    return {
      status: routerPanelStatus(ctx),
      pool,
      ...(issue ? { poolHealthIssue: issue } : {}),
      decisions: readRecentDecisions(process.cwd(), 50, new Date(), ROUTING_DECISION_KINDS).map((record) => {
        const id = decisionIdOf(record);
        const outcome = id ? outcomesByDecision.get(id) : undefined;
        return {
          ts: record.ts,
          kind: record.kind,
          tier: record.tier ?? "?",
          tierSource: record.tierSource ?? "?",
          model: record.model ?? "?",
          skipped: record.skipped.map((skip) => ({ ...skip })),
          ...(record.selection ? { selection: record.selection } : {}),
          ...(outcome ? { outcome } : {}),
        };
      }),
      cost: routerPanelCost(ctx),
      config: routerPanelConfig(),
      catalog: panelCatalogModels(ctx),
      profiles: loadModelProfiles(process.cwd()),
      classifier: routerPanelClassifier(ctx),
      poolSelection: {
        enabled: state.config.poolSelection?.enabled === true,
        label: !state.config.poolSelection?.enabled ? "本地关闭"
          : poolDecisionGate.token() === null ? "总控禁用"
          : configuredPoolModel(ctx) ?? "判定模型不可用（配置 poolSelection.model）",
      },
      classifierCatalog: classifierCatalogModels(ctx),
      catalogMeta: panelCatalogMeta(ctx),
      budget: currentBudgetSnapshot(ctx, state.config.budget),
      ...(panelAbSummary ? { abSummary: panelAbSummary } : {}),
    };
  };

  /**
   * 恢复冷却：清选中行（其具体模型键）的 v2 scope cooldown。
   *
   * 只有真的写入了新状态（`settled` 且无 `reason`）才落 `cooldown-reset` 记录——
   * `already_clear` / `blocked`(trial_active) / `overflow` 都没清掉任何东西，
   * 记一条「已恢复」会让 bench 只读复算得到不存在的事实。
   */
  const recoverCooldown = async (ctx: ExtensionContext, entry: string): Promise<void> => {
    const cwd = process.cwd();
    const store = state.reliabilityV2Store;
    if (!store) return;
    let keys: string[];
    try {
      keys = poolConcreteKeys(ctx, entry);
    } catch (error) {
      // 边界：面板按键不得把 TUI 打崩；点名条目与原因后放弃本次恢复。
      logWarn(
        `[bifrost] cooldown reset for ${entry} skipped: pool expansion failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }
    let cleared = false;
    for (const key of keys) {
      let result: Awaited<ReturnType<typeof store.clearScopeCooldown>>;
      try {
        result = await store.clearScopeCooldown(key);
      } catch (error) {
        // 边界：面板按键不得因持久化失败把 TUI 打崩；点名模型与原因后停止本次恢复。
        logWarn(
          `[bifrost] cooldown reset for ${key} could not be persisted: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return;
      }
      if (result.status === "settled" && result.reason === undefined) cleared = true;
      else if (result.status !== "settled") {
        logWarn(
          `[bifrost] cooldown reset for ${key} not applied: ${result.status}${
            result.reason ? ` (${result.reason})` : ""
          }`,
        );
      }
    }
    if (!cleared) return;
    appendDecision(
      {
        ts: new Date().toISOString(),
        kind: "cooldown-reset",
        model: entry,
        candidatePool: [],
        skipped: [],
        classifierCostUsd: null,
        promptTokens: null,
      },
      cwd,
    );
  };

  // /ui-decision 分别管理档位判定和池内选模（ADR-0169 D2）。
  pi.events?.on?.("ui-decision:discover", (reply) => {
    const register = reply as (item: {
      plugin: string;
      id: string;
      label: string;
      description: string;
      takeover: (ctx: ExtensionContext) => Promise<string>;
    }) => void;
    register({
      plugin: "pi-model-router",
      id: CLASSIFIER_DECISION_CAPABILITY,
      label: "模型路由器 · 档位判定",
      description: "禁用后不发分类请求，回退规则/默认档位",
      takeover: async (ctx) => {
        const view = routerPanelClassifier(ctx);
        if (view.takeover === "model") return "模型接管";
        if (view.takeoverReason === "runtime_state_invalid") return "状态不可读取";
        if (view.takeoverReason === "backend_unavailable") {
          return view.modelBackend === "prompt" && view.promptModel.length === 0 ? "未选择判定模型" : "模型不可用";
        }
        if (view.takeoverReason === "config_error") return "模型不可用";
        return "本地关闭";
      },
    });
    register({
      plugin: "pi-model-router",
      id: POOL_CAPABILITY,
      label: "模型路由器 · 池内选模",
      description: "禁用后不询问模型，保留生效档的本地选择策略",
      takeover: async (ctx) => {
        const model = configuredPoolModel(ctx);
        return !state.config.poolSelection?.enabled ? "本地关闭" : model ? "按合规候选判定" : "模型不可用";
      },
    });
  });
  pi.events?.on?.("ui-decision:changed", (payload) => {
    const change = payload as { id?: string; allowed?: boolean } | undefined;
    if (change?.id === undefined || change.id === CLASSIFIER_DECISION_CAPABILITY) classifierDecisionGate.abortInFlight();
    if (change?.id === undefined || change.id === POOL_CAPABILITY) poolDecisionGate.abortInFlight();
  });

  pi.registerCommand("model-router", {
    description: "模型路由器（面板与子命令）",
    getArgumentCompletions: getBifrostCommandCompletions,
    // 无参 + TUI → 打开面板；其余参数形态（含非 TUI 的无参）走原命令路由——
    // 非 TUI 下无参由 handleCommand 打印一行状态，
    // 不能落到 openRouterPanel 的 `ctx.mode !== "tui"` 提前返回，那会变成静默无输出。
    handler: async (args, ctx) => {
      if (args.trim().length === 0 && ctx.mode === "tui") {
        if (hasLabExperimentManager()) {
          // pi-lab 可用时先等 A/B 摘要加载完成再开面板，避免首次打开时摘要区为空；等待期间给出进度提示。
          uiBusy(ctx, "正在加载 A/B 摘要…");
          try {
            await refreshAbSummary();
          } finally {
            uiDone(ctx);
          }
        } else {
          // pi-lab 缺失时无异步数据可等，同步给出降级提示并立即开面板（无进度提示等待）。
          panelAbSummary = [...AB_SUMMARY_UNAVAILABLE_LINES];
        }
        return openRouterPanel(ctx, () => loadPanelData(ctx), {
          recover: (model) => recoverCooldown(ctx, model),
          setEnabled: (enabled) => (enabled ? handleModeOn(ctx, state) : handleModeOff(ctx, state)),
          setPinned: (pinned) => (pinned ? handleModePin(ctx, state) : handleModeUnpin(ctx, state)),
          mutateConfig: (mutation) => applyPanelConfigMutation(ctx, state, mutation),
        });
      }
      return runBifrostCommand(args, ctx, handleCommand);
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    conversationContext.invalidate(ctx.sessionManager, "session_start");
    v2Receipts.advanceBranch(ctx.sessionManager);
    // Native RPC can bind the same replacement twice; do not cancel its startup read.
    const activateAllowance = allowanceSession !== ctx.sessionManager;
    allowanceSession = ctx.sessionManager;
    if (activateAllowance) retireAllowanceBinding();
    const activationEpoch = allowanceEpoch;
    dimoutObservations.reset(ctx.sessionManager);
    dimoutInputs.delete(ctx.sessionManager);
    pendingInferredRateBySession.delete(ctx.sessionManager);
    allowanceActivityBySession.delete(ctx.sessionManager);
    pendingOutcomeBySession.delete(ctx.sessionManager);
    clearPendingClassifierCost(ctx);
    // 新会话的 pinned 恒为 false（runtime-state：pinned 是 session-local、不继承）：
    // 上一次会话钉住留下的去重标记在这里清掉，否则再次 pin 会因「已标记」而不落记录。
    resetStateTransitions(["pinned"]);
    classifierSessionFor(ctx.sessionManager);
    advanceAutoBootstrapLifecycle(ctx.sessionManager, false, ctx);
    cancelAutoBootstrap(ctx.sessionManager, ctx);
    const branch = ctx.sessionManager.getBranch();
    const branchLength = branch.length;
    const branchHeadId = branch.at(-1)?.id;
    const lifecycle = autoBootstrapLifecycleBySession.get(ctx.sessionManager) ?? 0;
    await cleanupProviderTrials(ctx.sessionManager);
    clearAllowanceRetry(ctx.sessionManager, "session_start");
    const classifierRuntime = classifierEnablementFor(ctx);
    if (classifierRuntime.legacyConflict && ctx.hasUI) {
      const conflict = classifierRuntime.legacyConflict;
      const message = conflict.configured
        ? `Classifier paused: legacy classifierEnabled=false conflicts with classifier.enabled=true. /model-router classifier on or off affects only this session. To resume configured behavior after restart, back up ${RUNTIME_STATE_HINT}, remove only classifierEnabled, then run /model-router reload.`
        : "Classifier stays disabled: classifier.enabled=false overrides legacy classifierEnabled=true. Run /model-router classifier on only if you want to enable it for this session.";
      ctx.ui.notify(message, "warning");
    }
    if (classifierRuntime.runtimeStateIssue && ctx.hasUI) {
      ctx.ui.notify(`Classifier is paused because ${RUNTIME_STATE_HINT} is unreadable or invalid. Repair it as a JSON object with boolean enabled and classifierEnabled fields if present, then run /model-router reload.`, "warning");
    }
    debugLifecycle("bifrost", "session_start", ctx.sessionManager, undefined, { reliabilityMode: "reliability_v2" });
    classifierNoticeStates.delete(ctx.sessionManager);
    overrideFor(ctx).clear();
    affinityStore?.reset(ctx.sessionManager);
    pendingAffinityBySession.delete(ctx.sessionManager);
    if (reliabilityEnabled()) await cleanupV2Receipts(ctx.sessionManager);
    // ADR-0166 D5：默认开启（opt-out）。状态行直接反映 enabled/pinned；显式关掉由 /model-router off 负责。
    syncBifrostModeStatus(ctx, state);
    clearBifrostWidgets(ctx);
    const currentBranch = ctx.sessionManager.getBranch();
    if (lifecycle === (autoBootstrapLifecycleBySession.get(ctx.sessionManager) ?? 0)
      && currentBranch.length === branchLength && currentBranch.at(-1)?.id === branchHeadId) {
      startAutoBootstrap(ctx);
    }
    if (activateAllowance && activationEpoch === allowanceEpoch) startAllowanceAcquisition(ctx, true);
  });

  pi.on("session_before_tree", async (_event, ctx) => {
    conversationContext.invalidate(ctx.sessionManager, "branch_changed");
    v2Receipts.advanceBranch(ctx.sessionManager);
    retireAllowanceBinding();
    dimoutObservations.reset(ctx.sessionManager);
    pendingInferredRateBySession.delete(ctx.sessionManager);
    allowanceActivityBySession.delete(ctx.sessionManager);
    advanceAutoBootstrapLifecycle(ctx.sessionManager, false, ctx);
    cancelAutoBootstrap(ctx.sessionManager, ctx);
    await cleanupProviderTrials(ctx.sessionManager);
    clearAllowanceRetry(ctx.sessionManager, "branch_changed");
    affinityStore?.reset(ctx.sessionManager);
    pendingAffinityBySession.delete(ctx.sessionManager);
    if (reliabilityEnabled()) await cleanupV2Receipts(ctx.sessionManager);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    conversationContext.invalidate(ctx.sessionManager, "session_shutdown");
    allowanceSession = undefined;
    retireAllowanceBinding();
    dimoutObservations.reset(ctx.sessionManager);
    pendingInferredRateBySession.delete(ctx.sessionManager);
    allowanceActivityBySession.delete(ctx.sessionManager);
    clearPendingClassifierCost(ctx);
    const classifierSession = classifierSessions.get(ctx.sessionManager);
    classifierSession?.controller.abort(new Error("Classifier session ended"));
    classifierSessions.delete(ctx.sessionManager);
    advanceAutoBootstrapLifecycle(ctx.sessionManager);
    cancelAutoBootstrap(ctx.sessionManager);
    await cleanupProviderTrials(ctx.sessionManager);
    clearAllowanceRetry(ctx.sessionManager, "session_shutdown");
    debugLifecycle("bifrost", "session_shutdown", ctx.sessionManager, undefined, { category: "session_cleanup" });
    classifierNoticeStates.delete(ctx.sessionManager);
    affinityStore?.reset(ctx.sessionManager);
    pendingAffinityBySession.delete(ctx.sessionManager);
    if (reliabilityEnabled()) await cleanupV2Receipts(ctx.sessionManager);
    await flushDebug();
  });

  pi.on("agent_start", async (_event, ctx) => {
    if (!allowanceActivityBySession.has(ctx.sessionManager)) {
      allowanceActivityBySession.set(ctx.sessionManager, { multipleUsers: false });
    }
  });

  pi.on("message_start", async (event, ctx) => {
    if (event.message.role !== "user") return;
    const activity = allowanceActivityBySession.get(ctx.sessionManager);
    if (!activity) return;
    if (activity.firstUser) activity.multipleUsers = true;
    else activity.firstUser = event.message;
  });

  pi.on("agent_end", async (event, ctx) => {
    if (ctx.signal?.aborted) return;
    trackerFor(ctx).observe(event.messages, (model, message) => {
      const observedAt = Date.now();
      return normalizeFailureObservation({
        outcomeId: randomUUID(), modelKey: model, source: "runtime", observedAt,
        ...(typeof message.errorMessage === "string" ? { errorText: message.errorMessage } : {}),
      }, { now: observedAt });
    });
  });

  pi.on("turn_end", async (event, ctx) => {
    recordTurnOutcome(event, ctx);
    await recordBudgetFromTurn(event, ctx);
    pendingInferredRateBySession.delete(ctx.sessionManager);
    if (ctx.signal?.aborted) return;
    const allowanceRetryEnabled = state.config.reliability?.enabled !== false
      && state.config.reliability?.cooldownOnAllowanceExhausted !== false
      && state.config.reliability?.retryOnAllowanceExhausted === true;
    if ((!reliabilityEnabled() && !affinityStore && !allowanceRetryEnabled && !providerCooldownsEnabled()) || event.message.role !== "assistant") return;
    const boundary = turnUserBoundary(ctx, event);
    if (!boundary) return;
    if (providerCooldownsEnabled() && event.message.stopReason === "error"
      && typeof event.message.provider === "string" && typeof event.message.model === "string"
      && typeof event.message.errorMessage === "string" && hasExplicit429StatusText(event.message.errorMessage)) {
      const observation = normalizeFailureObservation({ outcomeId: randomUUID(),
        modelKey: `${event.message.provider}/${event.message.model}`, source: "runtime", errorText: event.message.errorMessage });
      if (observation?.category === "rate_limit" && observation.categoryEvidence === "text_heuristic") pendingInferredRateBySession.set(ctx.sessionManager, {
        provider: event.message.provider, entryId: event.messageEntryId, configGeneration: state.configGeneration ?? 0,
      });
    }
    if (!reliabilityEnabled()) {
      const proof = pendingAffinity(ctx.sessionManager)?.get(boundary.entryId);
      if (proof && proof.userMessage.deref() === boundary.message && (event.message.stopReason === "stop" || event.message.stopReason === "length")) {
        proof.outcome = "success";
        proof.assistantEntryId = event.messageEntryId;
        proof.successObservedAt = Date.now();
      } else if (proof && proof.userMessage.deref() === boundary.message && event.message.stopReason === "toolUse") {
        proof.outcome = undefined;
        proof.assistantEntryId = undefined;
        proof.successObservedAt = undefined;
      } else if (proof && proof.userMessage.deref() === boundary.message) {
        proof.outcome = event.message.stopReason === "error" ? "failure" : "unknown";
        proof.assistantEntryId = undefined;
        proof.successObservedAt = undefined;
      }
      const provider = event.message.provider;
      const model = event.message.model;
      if ((allowanceRetryEnabled || providerCooldownsEnabled()) && event.message.stopReason === "error"
        && typeof provider === "string" && typeof model === "string") {
        const failedModelKey = `${provider}/${model}`;
        const observation = normalizeFailureObservation({
          outcomeId: randomUUID(), modelKey: failedModelKey, source: "runtime", observedAt: Date.now(),
          ...(typeof (event.message as typeof event.message & { errorMessage?: unknown }).errorMessage === "string"
            ? { errorText: (event.message as typeof event.message & { errorMessage: string }).errorMessage } : {}),
        });
        const allowanceEvidence = runtimeAllowanceEvidence(observation, {
          modelKey: failedModelKey, attribution: "legacy-terminal", now: Date.now(),
        });
        try { await finishProviderDispatch(ctx, failedModelKey, allowanceEvidence, false); }
        catch {
          setAllowanceRetryStopReason(ctx, "Provider cooldown could not be saved; no automatic retry was sent.");
          if (allowanceRetryEnabled && allowanceEvidence) return;
        }
        const routeProof = uniqueV1RouteProof(ctx, boundary, failedModelKey);
        if (routeProof && allowanceEvidence) {
          const safeFailure = isSideEffectFreeAllowanceFailure(ctx, event.message, event.messageEntryId, boundary,
            failedModelKey, event.toolResults, event.toolResultEntryIds);
          if (safeFailure) pendingAllowanceFailureBySession.set(ctx.sessionManager, {
            sessionId: routeProof.sessionId,
            entryId: routeProof.entryId,
            userMessage: new WeakRef(boundary.message),
            branchEpoch: routeProof.branchEpoch,
            manualGeneration: routeProof.manualGeneration,
            configGeneration: routeProof.configGeneration,
            assistantEntryId: event.messageEntryId,
            assistantMessage: new WeakRef(event.message),
            failedModelKey,
            requestedTier: routeProof.requestedTier,
            selectedTier: routeProof.selectedTier,
            explicitTier: routeProof.explicitTier,
            observation: allowanceEvidence,
          });
          else {
            setAllowanceRetryStopReason(ctx, allowanceFailureStopReason(ctx, event, boundary, failedModelKey, allowanceEvidence.category));
          }
        }
      }
      if (providerCooldownsEnabled() && typeof provider === "string" && typeof model === "string"
        && (event.message.stopReason === "stop" || event.message.stopReason === "length" || event.message.stopReason === "toolUse")) {
        try { await finishProviderDispatch(ctx, `${provider}/${model}`, undefined, true); }
        catch { log(ctx, `Bifrost could not confirm recovery-trial settlement for provider ${provider}.`, "warning"); }
      }
      return;
    }
    const receipt = v2Receipts.find(ctx.sessionManager, boundary.entryId, boundary.message);
    if (!receipt) return;
    if (receipt.sessionId !== ctx.sessionManager.getHeader()?.id
      || receipt.branchEpoch !== v2Receipts.forSession(ctx.sessionManager).branchEpoch) return;
    const assistantProvider = event.message.provider;
    const assistantModel = event.message.model;
    if (typeof assistantProvider !== "string" || typeof assistantModel !== "string"
      || `${assistantProvider}/${assistantModel}` !== receipt.modelKey) return;
    let providerObservation: ReturnType<typeof normalizeFailureObservation> | undefined;
    if (event.message.stopReason === "error") {
      receipt.outcome = "failure";
      receipt.assistantEntryId = undefined;
      receipt.successObservedAt = undefined;
      if (receipt.observationsEnabled || state.config.reliability?.cooldownOnAllowanceExhausted !== false || providerCooldownsEnabled()) {
        const errorText = (event.message as typeof event.message & { errorMessage?: unknown }).errorMessage;
        const observation = normalizeFailureObservation({
          outcomeId: receipt.outcomeId,
          modelKey: receipt.modelKey,
          source: "runtime",
          ...(typeof errorText === "string" ? { errorText } : {}),
        });
        receipt.failureObservation = receipt.observationsEnabled ? observation : undefined;
        receipt.allowanceEvidence = runtimeAllowanceEvidence(observation, {
          modelKey: receipt.modelKey, outcomeId: receipt.outcomeId,
          attribution: "legacy-terminal", now: Date.now(),
        });
        providerObservation = currentReceiptAllowance(ctx, receipt);
      }
      try { await finishProviderDispatch(ctx, receipt.modelKey, providerObservation, false, receipt.providerTrialClaim); }
      catch {
        setAllowanceRetryStopReason(ctx, "Provider cooldown could not be saved; no automatic retry was sent.");
        receipt.providerTrialClaim = undefined;
        return;
      }
      receipt.providerTrialClaim = undefined;
      debugLifecycle("reliability", "outcome_observed", ctx.sessionManager, boundary.message, {
        model: receipt.modelKey,
        outcome: "failure",
        source: "turn_end",
        ...(receipt.allowanceEvidence?.category === "allowance_exhausted" ? {
          category: "allowance_exhausted",
          evidence: receipt.allowanceEvidence.categoryEvidence,
          scope: "model-only",
        } : {}),
      });
    }
    else if (event.message.stopReason === "stop" || event.message.stopReason === "length") {
      receipt.outcome = "success";
      receipt.failureObservation = undefined;
      receipt.allowanceEvidence = undefined;
      receipt.assistantEntryId = event.messageEntryId;
      receipt.successObservedAt = Date.now();
      debugLifecycle("reliability", "outcome_observed", ctx.sessionManager, boundary.message, {
        model: receipt.modelKey,
        outcome: "success",
        source: "turn_end",
      });
      try { await finishProviderDispatch(ctx, receipt.modelKey, undefined, true, receipt.providerTrialClaim); }
      catch { log(ctx, `Bifrost could not confirm recovery-trial settlement for provider ${assistantProvider}.`, "warning"); }
      receipt.providerTrialClaim = undefined;
    }
    else if (event.message.stopReason === "toolUse") {
      receipt.outcome = undefined;
      receipt.assistantEntryId = undefined;
      receipt.successObservedAt = undefined;
      receipt.failureObservation = undefined;
      receipt.allowanceEvidence = undefined;
      debugLifecycle("reliability", "outcome_observed", ctx.sessionManager, boundary.message, {
        model: receipt.modelKey,
        outcome: "provisional",
        source: "turn_end",
      });
      await renewV2Receipt(ctx, receipt);
    }
    const allowanceEvidence = currentReceiptAllowance(ctx, receipt);
    if (allowanceRetryEnabled && event.message.stopReason === "error" && allowanceEvidence
      && (receipt.retryEligible || hasActiveAllowanceRetryAttempt(ctx, boundary, receipt.modelKey))) {
      const safeFailure = receipt.retryEligible && isSideEffectFreeAllowanceFailure(ctx, event.message, event.messageEntryId, boundary,
        receipt.modelKey, event.toolResults, event.toolResultEntryIds);
      if (safeFailure) pendingAllowanceFailureBySession.set(ctx.sessionManager, {
        sessionId: receipt.sessionId,
        entryId: receipt.userEntryId,
        userMessage: new WeakRef(boundary.message),
        branchEpoch: receipt.branchEpoch,
        manualGeneration: receipt.manualGeneration,
        configGeneration: receipt.configGeneration,
        assistantEntryId: event.messageEntryId,
        assistantMessage: new WeakRef(event.message),
        failedModelKey: receipt.modelKey,
        requestedTier: receipt.requestedTier,
        selectedTier: receipt.tier,
        explicitTier: receipt.explicitTier,
        observation: allowanceEvidence,
        receipt,
      });
      else {
        setAllowanceRetryStopReason(ctx, allowanceFailureStopReason(ctx, event, boundary, receipt.modelKey, allowanceEvidence.category));
      }
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    conversationContext.remember(ctx, event);
    const inferredRate = pendingInferredRateBySession.get(ctx.sessionManager);
    pendingInferredRateBySession.delete(ctx.sessionManager);
    if (inferredRate && event.outcome === "error" && !ctx.signal?.aborted && providerCooldownsEnabled()
      && inferredRate.configGeneration === (state.configGeneration ?? 0)
      && event.context.contextEntries.some((entry) => entry.sourceEntry.id === inferredRate.entryId
        && entry.messages.some((message) => message.role === "assistant" && message.stopReason === "error"))) {
      await persistInferredRatePause(ctx, inferredRate.provider);
    }
    const pending = pendingAllowanceFailureBySession.get(ctx.sessionManager);
    if (!pending) return;
    pendingAllowanceFailureBySession.delete(ctx.sessionManager);
    const retry = await retryAllowanceFailure(ctx, pending, event);
    if (retry) return retry;
    return;
  });

  pi.on("agent_settled", async (_event, ctx) => {
    conversationContext.settle(ctx, _event.aborted);
    dimoutInputs.delete(ctx.sessionManager);
    pendingInferredRateBySession.delete(ctx.sessionManager);
    allowanceActivityBySession.delete(ctx.sessionManager);
    const settled = trackerFor(ctx).settle();
    clearAllowanceRetry(ctx.sessionManager, "agent_settled");
    // Clear at settle, not agent_end: agent_end handlers can queue fresh work
    // whose input-prepared tiers are still pending. Queued user input drains
    // before agent_end, so anything left here was abandoned.
    overrideFor(ctx).clear();
    const owner = v2Receipts.forSession(ctx.sessionManager);
    for (const receipt of Array.from(owner.receipts.values())) {
      const stale = receipt.sessionId !== ctx.sessionManager.getHeader()?.id
        || receipt.branchEpoch !== owner.branchEpoch
        || receipt.manualGeneration !== owner.manualGeneration;
      await settleV2Receipt(ctx, receipt, stale || ctx.signal?.aborted ? "cancelled" : receipt.outcome ?? "cancelled");
    }
    await cleanupProviderTrials(ctx.sessionManager);
  });

  pi.on("model_select", async (event, ctx) => {
    // Swallow only this session's own programmatic activation, matched by exact model.
    if (selfSelect.consume(ctx.sessionManager, event.source, modelKey(event.model))) {
      const branch = ctx.sessionManager.getBranch();
      const tail = branch.at(-1) as {
        type?: unknown; id?: unknown; parentId?: unknown; provider?: unknown; modelId?: unknown; thinkingLevel?: unknown;
      } | undefined;
      const previous = branch.at(-2) as {
        type?: unknown; id?: unknown; parentId?: unknown; provider?: unknown; modelId?: unknown;
      } | undefined;
      const hasThinkingChange = tail?.type === "thinking_level_change";
      const entry = hasThinkingChange ? previous : tail;
      if (entry?.type === "model_change" && typeof entry.id === "string"
        && (entry.parentId === undefined || typeof entry.parentId === "string")
        && entry.provider === event.model.provider && entry.modelId === event.model.id
        && (!hasThinkingChange || (tail?.parentId === entry.id
          && typeof tail.id === "string" && typeof tail.thinkingLevel === "string"
          && tail.thinkingLevel === ctx.thinkingLevel))) {
        selfSetModelChangeBySession.set(ctx.sessionManager, {
          entryId: entry.id,
          ...(typeof entry.parentId === "string" ? { parentId: entry.parentId } : {}),
          modelKey: modelKey(event.model),
          ...(hasThinkingChange && typeof tail?.id === "string" && typeof tail.thinkingLevel === "string"
            ? { thinkingEntryId: tail.id, thinkingLevel: tail.thinkingLevel } : {}),
        });
      }
      return;
    }
    // Session restore replays a recorded selection; it is not a user action.
    if (isPassiveModelSelection(event.source)) {
      debug("bifrost", "model_select.restore", { model: modelKey(event.model) });
      return;
    }
    conversationContext.invalidate(ctx.sessionManager, "model_selection");
    retireAllowanceBinding();
    dimoutObservations.hideAll();
    // Selecting the virtual profile is an explicit request for per-prompt routing.
    if (isBifrostAuto(ctx.model)) {
      advanceAutoBootstrapLifecycle(ctx.sessionManager, true, ctx);
      affinityStore?.reset(ctx.sessionManager);
      pendingAffinityBySession.delete(ctx.sessionManager);
      if (reliabilityEnabled()) {
        v2Receipts.advanceManual(ctx.sessionManager);
        await cleanupV2Receipts(ctx.sessionManager);
      }
      await cleanupProviderTrials(ctx.sessionManager);
      overrideFor(ctx).clear();
      state.pinned = false;
      resetStateTransitions(["pinned"]);
      state.enabled = true;
      startAutoBootstrap(ctx);
      state.saveModeState();
      debugLifecycle("bifrost", "manual_selection", ctx.sessionManager, undefined, { target: "auto", category: "user_selected_auto" });
      debug("bifrost", "model_select.virtual_auto");
      syncBifrostModeStatus(ctx, state);
      clearBifrostWidgets(ctx);
      const bootstrap = autoBootstrapBySession.get(ctx.sessionManager);
      if (bootstrap) renderAutoBootstrapProgress(ctx, bootstrap);
      log(ctx, "Bifrost Auto selected; routing each prompt to a physical model");
      return;
    }
    advanceAutoBootstrapLifecycle(ctx.sessionManager, false, ctx);
    cancelAutoBootstrap(ctx.sessionManager, ctx);
    if (!state.enabled) return;

    state.pinned = true;
    affinityStore?.reset(ctx.sessionManager);
    pendingAffinityBySession.delete(ctx.sessionManager);
    if (reliabilityEnabled()) {
      v2Receipts.advanceManual(ctx.sessionManager);
      await cleanupV2Receipts(ctx.sessionManager);
    }
    await cleanupProviderTrials(ctx.sessionManager);
    state.saveModeState();
    debugLifecycle("bifrost", "manual_selection", ctx.sessionManager, undefined, { target: modelKey(ctx.model), category: "physical_model_pinned" });
    debug("bifrost", "model_select", { model: modelKey(ctx.model) });
    syncBifrostModeStatus(ctx, state);
    clearBifrostWidgets(ctx);
    log(
      ctx,
      `Model manually changed to ${modelKey(ctx.model)}; Bifrost pinned.`,
    );
  });

  pi.on("input", async (event, ctx): Promise<InputEventResult> => {
    recordDimoutInput(ctx, event);
    // 新用户回合开始：上一回合没被 turn_end 消费的待归因派发已作废，不带进本轮。
    pendingOutcomeBySession.delete(ctx.sessionManager);
    clearPendingClassifierCost(ctx);
    installPendingBootstrapConfig(ctx.sessionManager);
    const admissionSession = ctx.sessionManager;
    selfSetModelChangeBySession.delete(admissionSession);
    const admissionSessionId = admissionSession.getHeader?.()?.id;
    const admissionLifecycle = autoBootstrapLifecycleBySession.get(admissionSession) ?? 0;
    const admissionBranch = admissionSession.getBranch();
    const admissionBranchLength = admissionBranch.length;
    const admissionBranchHeadId = admissionBranch.at(-1)?.id;
    const admissionBranchEntryIds = admissionBranch.map((entry) => entry.id);
    const admissionManualGeneration = v2Receipts.forSession(admissionSession).manualGeneration;
    const admissionSignal = ctx.signal;
    let admissionClassifier: { session: ClassifierSessionRuntime; generation: number } | undefined;
    let poolDispatchToken: string | undefined;
    let pendingPoolDispatch: ReturnType<typeof buildRouteDecisionSummary> | undefined;
    let poolRouteActivated = false;
    let poolJudgmentId: string | undefined;
    let admissionProviderClaim: { key: string; claim: ProviderTrialClaim } | undefined;
    let dimoutGeneration: number | undefined;
    let pressureModelKey: string | undefined;
    let deferredPressureDispatch: { key: string; releaseTrial?: () => void } | undefined;
    let pressureAccepted = false;
    const beginPhysicalDispatch = (key: string, releaseTrial: (() => void) | undefined) => {
      if (key === pressureModelKey) deferredPressureDispatch = { key, releaseTrial };
      else trackerFor(ctx).begin(key);
    };
    const physicalDimoutCurrent = () => dimoutGenerationCurrent(dimoutGeneration, admissionSignal);
    const physicalRouteCurrent = (enabled: boolean, session: ClassifierSessionRuntime, generation: number) =>
      physicalDimoutCurrent() && (!enabled || classifierSessionIsCurrent(ctx.sessionManager, session, generation));
    const physicalAdmissionCurrent = () => physicalDimoutCurrent() && !admissionSignal?.aborted;
    const recordPressureModel = (resolved: ConfiguredTierResolution<Model<Api>>["resolution"]) => {
      if (resolved.primary.dimout?.status !== "preferred") dimoutGeneration = undefined;
      if (dimoutGeneration !== undefined && resolved.selected) pressureModelKey = modelKey(resolved.selected);
    };
    const result = await (async (): Promise<InputEventResult> => {
    const originalText = event.text;
    const editorTextAtInput = readEditorText(ctx);
    let routeBoundary = routingPolicyInvalid(state) || hasExplicitTierPolicies(state.config) || hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config) || reliabilityEnabled();
    let strictBoundary = routeBoundary || providerCooldownsEnabled();
    let begunStrictModel: string | undefined;
    let claimedTrial: (() => void) | undefined;
    let claimedProviderTrial: ProviderTrialClaim | undefined;
    try {
    if (event.source === "extension") {
      routeBoundary = false;
      strictBoundary = false;
      return { action: "continue" };
    }
    // pi-subagents 0.77.0 was verified to set PI_SUBAGENT_CHILD=1 in its async
    // child runner (src/runs/background/subagent-runner.js). Treat that as the
    // child-host contract; do not infer it from run IDs. The bypass preserves a
    // child host's fixed physical model identity, but
    // an explicitly selected bifrost/auto child owns per-request virtual
    // dispatch (including the inline tier handoff below), so only physical
    // selections take the early return.
    const explicitSubagentChild = process.env.PI_SUBAGENT_CHILD === "1" && !isBifrostAuto(ctx.model);
    if (explicitSubagentChild) {
      debug("input", "subagent", {
        source: "PI-subagent",
        model: modelKey(ctx.model),
        thinkingLevel: ctx.thinkingLevel,
      });
      routeBoundary = false;
      strictBoundary = false;
      debug("input", "bypass", { enabled: state.enabled, pinned: state.pinned, reason: "subagent_child_host" });
      syncBifrostModeStatus(ctx, state);
      return { action: "continue" };
    }
    if (!state.enabled || state.pinned) {
      routeBoundary = false;
      strictBoundary = false;
    }
    clearBifrostWidgets(ctx);
    const activeBootstrap = autoBootstrapBySession.get(ctx.sessionManager);
    if (activeBootstrap) renderAutoBootstrapProgress(ctx, activeBootstrap);
    if (!state.enabled || state.pinned) {
      const pinnedModel = ctx.model;
      if (state.enabled && state.pinned && pinnedModel && !isVirtualModel(pinnedModel) && providerCooldownsEnabled()) {
        try { claimedProviderTrial = await claimProviderDispatch(ctx, pinnedModel); }
        catch (error) {
          return strictInputHandled(ctx, state, originalText, editorTextAtInput,
            providerAdmissionNotice(pinnedModel.provider, error));
        }
      }
      debug("input", "bypass", { enabled: state.enabled, pinned: state.pinned });
      syncBifrostModeStatus(ctx, state);
      // The accepted turn owns the claim until turn_end settles it.
      claimedProviderTrial = undefined;
      return { action: "continue" };
    }

    const text = event.text.trim();
    if (text.startsWith("/")) {
      routeBoundary = false;
      strictBoundary = false;
      return { action: "continue" };
    }
    await joinAutoBootstrap(ctx);
    if (affinityRetentionEnabled(state.config.affinity?.mode) && !isBifrostAuto(ctx.model)) {
      return strictInputHandled(ctx, state, originalText, editorTextAtInput, `Bifrost ${state.config.affinity?.mode} is supported for Auto user turns only; select bifrost/auto, or use affinity mode observe for physical routing. The turn was not sent.`);
    }
    if (routingPolicyInvalid(state)) {
      return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost routing is blocked by an invalid routing or economic policy config; fix the config and run /model-router reload.");
    }

    // Inline tier override: "frontier debug this" forces that tier for one prompt.
    // Pi reserves / for commands, ! for bash. Just type the tier name as first word.
    const { forcedTier, promptText } = parseInlineOverride(text, state.config.models);
    if (forcedTier) {
      routeBoundary = hasExplicitTierPolicy(state.config, forcedTier)
        || hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config);
      strictBoundary = routeBoundary || providerCooldownsEnabled();
    }
    if (forcedTier) {
      debug("input", "inline_override", { tier: forcedTier });
    }

    // Inline override should strip the tier keyword from what LLM sees.
    const defaultAction = forcedTier
      ? { action: "transform" as const, text: promptText }
      : { action: "continue" as const };

    // Virtual auto: Pi dispatches the physical model in route(); skip the
    // legacy input-time switch. Hand the stripped prompt + forced tier across.
    if (isBifrostAuto(ctx.model)) {
      routeBoundary = routeBoundary || (!!forcedTier && hasExplicitTierPolicy(state.config, forcedTier));
      strictBoundary = routeBoundary || providerCooldownsEnabled();
      overrideFor(ctx).prepare(forcedTier, promptText, event.streamingBehavior);
      debug("input", "virtual_auto", { forcedTier, streamingBehavior: event.streamingBehavior });
      syncBifrostModeStatus(ctx, state);
      return defaultAction;
    }

    const endInput = debugMeasure("input", "total");
    debug("input", "prompt", { length: promptText.length });

    const shouldRefresh = classifierEnablementFor(ctx).enabled
      ? shouldRefreshRegistry(state, Date.now(), REGISTRY_REFRESH_TTL_MS)
      : false;

    try {
      if (shouldRefresh) {
        setBifrostWorkingMessage(ctx, "Bifrost checking models...");
        const endRefresh = debugMeasure("input", "registry.refresh");
        let refreshOutcome: "success" | "error" | "aborted" = "error";
        try {
          const result = await waitForRegistryRefresh(
            (signal) => ctx.modelRegistry.refresh(signal ? { signal } : undefined),
            ctx.signal,
            (refreshResult) => updateRegistryInventoryEvidence(state, ctx, refreshResult),
          );
          if (result === "aborted") {
            updateRegistryInventoryEvidence(state, ctx);
            refreshOutcome = "aborted";
            endInput({ outcome: "aborted" });
            return routeBoundary
              ? strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost routing was cancelled; the turn was not sent. Resubmit after repair.")
              : defaultAction;
          }
          refreshOutcome = "success";
          state.lastRegistryRefreshAt = Date.now();
          state.forceRegistryRefresh = false;
          discardAllClassifierPipelines();
        } catch {
          updateRegistryInventoryEvidence(state, ctx);
          debug("input", "registry.refresh.error", { category: "registry_refresh_failure" });
          logError("[bifrost] model registry refresh failed");
        } finally {
          endRefresh({ outcome: refreshOutcome });
        }
      }

      if (!state.enabled || state.pinned) {
        recordDispatchBlockedTransition(ctx);
        return { action: "continue" };
      }
      if (routingPolicyInvalid(state)) {
        return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost routing is blocked by an invalid routing or economic policy config; fix the config and run /model-router reload.");
      }

      // ADR-0166 D5 + ADR-0168 D10：路由关闭时不派发，也不该先花一次分类
      // （分类器启用时那是一次真实的模型请求）。守卫必须排在分类之前，
      // 否则 `/model-router off` 之后每轮仍会被 classify 一遍才退出。
      if (!isOptedIn() && !autoBootstrapBySession.has(ctx.sessionManager)) {
        recordNotOptedIn({ requestedModel: ctx.model ? modelKey(ctx.model) : undefined });
        setBifrostStatus(ctx, "已关闭（/model-router on 启用）", "warning");
        endInput({ outcome: "not_opted_in" });
        return defaultAction;
      }

      // ADR-0171 D4：preset 声明 model 时 router 退避。与上面的 opt-in 守卫同型——必须排在分类
      // 之前，否则分类器启用时每轮先发一次真实模型请求才 bail（bail 早于分类，决策记录 tier 留空）。
      const presetTakeoverInput = presetTakesOverModel();
      if (presetTakeoverInput) {
        recordPausedByPreset({
          preset: presetTakeoverInput.name,
          requestedModel: ctx.model ? modelKey(ctx.model) : undefined,
        });
        setBifrostStatus(
          ctx,
          `preset:${presetTakeoverInput.label ?? presetTakeoverInput.name}`,
          "warning",
        );
        endInput({ outcome: "paused_by_preset" });
        return defaultAction;
      }

      setBifrostStatus(ctx, forcedTier ? `using ${forcedTier}...` : "classifying prompt...", "accent");
      uiBusy(ctx, forcedTier ? `Bifrost using ${forcedTier}...` : "Bifrost classifying...");
      setBifrostWorkingMessage(ctx, forcedTier ? `Bifrost using ${forcedTier}...` : "Bifrost classifying...");
      const endClassify = debugMeasure("input", "classify");
      const classificationConfig = state.config;
      const tierJudgmentStarted = performance.now();
      const routeJudgmentDeadline = poolSelectionRequested(ctx, classificationConfig)
        ? performance.now() + (classificationConfig.classifier?.totalTimeoutMs ?? 6_000) : undefined;
      const judgmentTimeLeft = () => Math.floor((routeJudgmentDeadline ?? Infinity) - performance.now());
      const cacheEligible = classifierCacheEnabled(classificationConfig, effectiveBackendOf(classificationConfig, detectionEngine).backend);
      const classificationGeneration = state.configGeneration ?? 0;
      const observationOwner = dimoutObservations.capture(ctx, classificationGeneration, state.dimoutPolicy?.mode, state.dimoutPolicy?.enabled);
      const classifierSession = classifierSessionFor(ctx.sessionManager);
      const classifierGeneration = classifierSession.generation;
      const classifierWasEnabled = classifierEnablementFor(ctx).enabled;
      if (classifierWasEnabled) admissionClassifier = { session: classifierSession, generation: classifierGeneration };
      let classification = forcedTier
        ? { kind: "classified" as const, tier: forcedTier, source: "inline" as const }
        : await classifyForSession(ctx, promptText, routeJudgmentDeadline === undefined ? ctx.signal : AbortSignal.any([
          ...(ctx.signal ? [ctx.signal] : []), AbortSignal.timeout(Math.max(1, judgmentTimeLeft())),
        ]));
      if (routeJudgmentDeadline !== undefined && judgmentTimeLeft() <= 0 && !ctx.signal?.aborted
        && classification.classificationOutcome === "aborted") {
        classification = await classifyForSession(ctx, promptText, ctx.signal, { offline: true, cacheEligible: false });
      }
      if (classifierWasEnabled && !classifierSessionIsCurrent(ctx.sessionManager, classifierSession, classifierGeneration)) {
        endClassify({ kind: "unclassified", outcome: "aborted" });
        endInput({ outcome: "classifier_state_changed" });
        return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Classifier settings changed during routing; the turn was not sent. Resubmit after repair.");
      }
      const tierEvidence = tierJudgmentEvidence(classification, tierJudgmentStarted);
      if (routeJudgmentDeadline !== undefined) {
        poolJudgmentId = randomUUID();
        recordTierJudgment(poolJudgmentId, classification, tierEvidence);
      }
      if (!ctx.signal?.aborted) reportClassifierAttempt(ctx, classification);
      const verifiedBootstrapConfig = bootstrapVerifiedSelectionConfig(ctx);
      if (classification.kind === "unclassified" && (hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config) || verifiedBootstrapConfig)
        && (verifiedBootstrapConfig?.default ?? state.config.default)) {
        classification = { kind: "fallback", tier: (verifiedBootstrapConfig?.default ?? state.config.default)!, ...(classification.classifierAttempt ? { classifierAttempt: classification.classifierAttempt } : {}) };
      }

      if (!state.enabled || state.pinned) return { action: "continue" };
      if (routingPolicyInvalid(state)) {
        return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost routing is blocked by an invalid routing or economic policy config; fix the config and run /model-router reload.");
      }
      if (!forcedTier && state.config !== classificationConfig) {
        routeBoundary = routeBoundary || hasExplicitTierPolicies(state.config) || hasHardProviderScope(state.config);
        strictBoundary = routeBoundary || providerCooldownsEnabled();
        return routeBoundary
          ? strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost configuration changed during routing; the turn was not sent. Resubmit after repair.")
          : { action: "continue" };
      }
      if (ctx.signal?.aborted) {
        endClassify({ kind: classification.kind, outcome: "aborted" });
        endInput({ outcome: "aborted" });
        return routeBoundary
          ? strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost routing was cancelled; the turn was not sent. Resubmit after repair.")
          : defaultAction;
      }

      if (classification.kind === "classified") {
        const tag = classification.source === "inline" ? "!" : classification.source;
        logError(`[bifrost] classify: ${classification.tier} [${tag}]`);
      }

      endClassify({ kind: classification.kind, tier: classification.kind !== "unclassified" ? classification.tier : undefined });
      uiDone(ctx);
      setBifrostWorkingMessage(ctx, undefined);

      if (classification.kind === "unclassified") {
        if (hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config)) {
          return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost routing policy could not resolve a tier; the turn was not sent. Configure a default tier or classify the request, then resubmit.");
        }
        routeBoundary = false;
        strictBoundary = providerCooldownsEnabled();
        log(ctx, "Bifrost: no tier matched — using default model", "warning");
        debug("input", "unclassified");
        syncBifrostModeStatus(ctx, state);
        endInput();
        if (ctx.model && !isVirtualModel(ctx.model) && providerCooldownsEnabled()) {
          try { claimedProviderTrial = await claimProviderDispatch(ctx, ctx.model); }
          catch (error) {
            return strictInputHandled(ctx, state, originalText, editorTextAtInput,
              providerAdmissionNotice(ctx.model.provider, error));
          }
          if (classifierWasEnabled && !classifierSessionIsCurrent(ctx.sessionManager, classifierSession, classifierGeneration)) {
            return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Classifier settings changed during routing; the turn was not sent. Resubmit after repair.");
          }
          claimedProviderTrial = undefined;
        }
        return defaultAction;
      }

      if (classifierWasEnabled && !classifierSessionIsCurrent(ctx.sessionManager, classifierSession, classifierGeneration)) {
        endInput({ outcome: "classifier_state_changed" });
        return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Classifier settings changed during routing; the turn was not sent. Resubmit after repair.");
      }
      const tier = classification.tier;
      routeBoundary = hasExplicitTierPolicy(state.config, tier)
        || hasHardEconomicAdmission(state.economicPolicy) || hasHardProviderScope(state.config) || !!verifiedBootstrapConfig;
      strictBoundary = routeBoundary || providerCooldownsEnabled();
      const routeStart = performance.now();
      const physicalAffinityMode = resolvePiAffinityMode(state.config.affinity?.mode, "physical");
      const physicalAffinity: AffinityRoutingContext = {
        intrinsicOrigin: forcedTier ? "explicit_tier" : "automatic",
        effectiveMode: physicalAffinityMode.mode,
        modeSource: physicalAffinityMode.source,
      };
      dimoutGeneration = freshDimoutGeneration(classification, classificationConfig, classificationGeneration, [forcedTier, verifiedBootstrapConfig].some(Boolean));
      const resolvePhysical = () => resolveForTier(ctx, tier, physicalAffinity, false, undefined, undefined, undefined, dimoutGeneration, promptText);
      let attempt = resolvePhysical();
      if (routeJudgmentDeadline !== undefined && !verifiedBootstrapConfig) {
        const current = () => state.config === classificationConfig && state.enabled && !state.pinned && !presetTakesOverModel()
          && ctx.sessionManager.getHeader?.()?.id === admissionSessionId
          && (autoBootstrapLifecycleBySession.get(admissionSession) ?? 0) === admissionLifecycle
          && v2Receipts.forSession(admissionSession).manualGeneration === admissionManualGeneration
          && physicalRouteCurrent(classifierWasEnabled, classifierSession, classifierGeneration) && !ctx.signal?.aborted;
        try {
          attempt = await chooseInPool(ctx, { judgmentId: poolJudgmentId!, prompt: promptText, initial: attempt, refresh: resolvePhysical,
            deadline: routeJudgmentDeadline, signal: ctx.signal, current,
            onAccepted: token => { poolDispatchToken = token; } });
        } catch (error) {
          if (current()) throw error;
          return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Routing settings changed; the turn was not sent. Resubmit after repair.");
        }
      }
      const routingDurationMs = +(performance.now() - routeStart).toFixed(3);
      const options = attempt.options;
      const strategy = options.requestedStrategy;
      const source = classification.kind === "classified"
        ? classification.source
        : "fallback";
      const classifierIdentity = classification.kind === "classified" && classification.judgment
        ? { classifierBackend: classification.judgment.backend, classifierModel: classification.judgment.model }
        : {};
      const resolved = attempt.resolution;
      dimoutObservations.update(ctx, dimoutGeneration, resolved.requestedTier, resolved.primary.dimout,
        () => physicalDimoutCurrent() && dimoutGenerationCurrent(dimoutGeneration, ctx.signal) && observationOwner()
          && state.dimoutPolicy?.mode === "observe" && !routingPolicyInvalid(state),
        state.config.dimoutWidget);
      recordPressureModel(resolved);
      const routeDecision = {
        ...buildRouteDecisionSummary(classification, attempt),
        ...dispatchAttributionFields(ctx, classificationConfig, tier, promptText),
      };
      let physicalDecisionId: string | undefined;
      if (routeJudgmentDeadline !== undefined) pendingPoolDispatch = routeDecision;
      else physicalDecisionId = recordRouteDecision(routeDecision, undefined, undefined, tierEvidence);
      if (state.config.debug?.enabled) {
        debug("input", "route_decision", { decision: routeDecision });
      }
      const model = resolved.selected;
      if (physicalDecisionId && model) rememberDispatchOutcome(ctx.sessionManager, physicalDecisionId, modelKey(model));
      const selectedTier = resolved.selectedTier ?? tier;

      // Claim the single half-open trial before using the selected model.
      if (model) {
        try { claimedProviderTrial = await claimProviderDispatch(ctx, model); }
        catch (error) {
          const message = providerAdmissionNotice(model.provider, error);
          endInput({ model: modelKey(model), outcome: "provider_cooldown_blocked" });
          return strictInputHandled(ctx, state, originalText, editorTextAtInput, message);
        }
        if (!physicalRouteCurrent(classifierWasEnabled, classifierSession, classifierGeneration)) {
          return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Routing settings changed; the turn was not sent. Resubmit after repair.");
        }
      }

      if (!model) {
        state.forceRegistryRefresh = true;
        debug("input", "no_model", { tier, fallbackReason: resolved.fallbackReason, skipped: resolved.skipped, cacheHit: source === "cache" });
        if (providerCooldownsEnabled() && ctx.model) {
          try {
            const paused = state.providerCooldownStore!.read(ctx.model.provider,
              state.config.reliability?.cooldownOnAllowanceExhausted !== false
              && state.config.reliability?.allowanceCooldownScope !== "model");
            if (paused.openUntil !== undefined || paused.trialActive) {
              return strictInputHandled(ctx, state, originalText, editorTextAtInput,
                `Bifrost: provider ${ctx.model.provider} ${providerBlockState(paused)}; no configured route can handle this turn. Run /model-router inspect.`);
            }
          } catch {
            return strictInputHandled(ctx, state, originalText, editorTextAtInput,
              "Bifrost provider cooldown state is unavailable; the turn was not sent.");
          }
        }
        const why = resolved.fallbackReason ? ` (${resolved.fallbackReason})` : "";
        const reserveExcluded = reserveExclusionSummary(resolved);
        const reserveDetail = reserveExcluded.count > 0
          ? `; reserve policy excluded ${reserveExcluded.count} candidate(s)${reserveExcluded.reasonCodes.length ? ` (reasons: ${reserveExcluded.reasonCodes.join(", ")})` : ""}`
          : "";
        const eligibility = resolved.fallbackReason === "requested_tier_excluded" || reserveExcluded.count > 0 ? "eligible" : "healthy";
        log(ctx, `Bifrost: tier "${tier}" matched but no ${eligibility} model available${why}${reserveDetail}`, "warning");
        syncBifrostModeStatus(ctx, state);
        endInput();
        if (!routeBoundary && ctx.model && !isVirtualModel(ctx.model) && providerCooldownsEnabled()) {
          try { claimedProviderTrial = await claimProviderDispatch(ctx, ctx.model); }
          catch (error) {
            return strictInputHandled(ctx, state, originalText, editorTextAtInput,
              providerAdmissionNotice(ctx.model.provider, error));
          }
          if (classifierWasEnabled && !classifierSessionIsCurrent(ctx.sessionManager, classifierSession, classifierGeneration)) {
            return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Classifier settings changed during routing; the turn was not sent. Resubmit after repair.");
          }
          claimedProviderTrial = undefined;
        }
        return routeBoundary
          ? strictInputHandled(ctx, state, originalText, editorTextAtInput, `Bifrost strict route for tier "${tier}" has no ${eligibility} model; the turn was not sent. Resubmit after repair.`)
          : defaultAction;
      }

      if (
        classification.kind === "classified" &&
        classification.source === "classifier"
      ) {
        const maxEntries = state.config.cache?.maxEntries ?? DEFAULT_MAX_ENTRIES;
        if (cacheEligible) {
          const endCacheSave = debugMeasure("input", "cacheSave");
          state.cacheEntries = updateCache(state.cacheEntries, promptText, tier, maxEntries, activeClassifierCacheKey(state.config, detectionEngine));
          discardAllClassifierPipelines();
          saveCache(cachePath(process.cwd(), state.config.cache?.path), state.cacheEntries);
          endCacheSave({ entries: state.cacheEntries.length });
        }
      }

      if (modelKey(model) === modelKey(ctx.model)) {
        uiDone(ctx);
        syncBifrostModeStatus(ctx, state);
        poolRouteActivated = true;
        const reason = [resolved.fallbackReason, dimoutRouteDetail(resolved)].filter(Boolean).join(", ");
        log(ctx, `Bifrost: ${selectedTier} → ${modelKey(model)} (already active, ${source}${reason ? `, ${reason}` : ""})`);
        debug("input", "model_unchanged", { model: modelKey(model), selectedTier, fallbackReason: resolved.fallbackReason, skipped: resolved.skipped, cacheHit: source === "cache", ...classifierIdentity, thinkingLevel: ctx.thinkingLevel });
        debug("input", "model_selected", { model: modelKey(model), tier: selectedTier, strategy, source, fallbackReason: resolved.fallbackReason, skipped: resolved.skipped, cacheHit: source === "cache", ...classifierIdentity, thinkingLevel: ctx.thinkingLevel });
        begunStrictModel = modelKey(model);
        beginPhysicalDispatch(begunStrictModel, claimedTrial);
        endInput({ model: modelKey(model), tier: selectedTier, strategy, source, thinkingLevel: ctx.thinkingLevel });
        if (claimedProviderTrial) admissionProviderClaim = { key: modelKey(model), claim: claimedProviderTrial };
        claimedProviderTrial = undefined;
        claimedTrial = undefined;
        begunStrictModel = undefined;
        return defaultAction;
      }

      uiBusy(ctx, `Bifrost routing to ${modelKey(model)}...`);
      setBifrostWorkingMessage(ctx, `Bifrost routing to ${modelKey(model)}...`);
      if (!state.enabled || state.pinned) return { action: "continue" };
      if (routingPolicyInvalid(state)) {
        return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost routing is blocked by an invalid routing or economic policy config; fix the config and run /model-router reload.");
      }
      selfSelect.claim(ctx.sessionManager, modelKey(model));
      const endSwitch = debugMeasure("input", "setModel");
      let ok = false;
      let setModelError: unknown;
      try {
        ok = await pi.setModel(model);
      } catch (err) {
        setModelError = err;
        debug("input", "setModel.throw", { model: modelKey(model), category: "set_model_failure" });
      } finally {
        // Key lives only inside the awaited setModel window (see selectPhysicalFromVirtual).
        selfSelect.release(ctx.sessionManager);
      }
      if (!physicalRouteCurrent(classifierWasEnabled, classifierSession, classifierGeneration)) {
        return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Routing settings changed; the turn was not sent. Resubmit after repair.");
      }
      try { endSwitch({ model: modelKey(model), ok }); } catch { /* optional timing output */ }
      try { uiDone(ctx); } catch { /* optional UI output must not suppress an activated turn */ }
      try { setBifrostWorkingMessage(ctx, undefined); } catch { /* optional UI output must not suppress an activated turn */ }
      if (!ok) {
        state.forceRegistryRefresh = true;
        const reason = setModelError
          ? "setModel threw"
          : "setModel returned false";
        await finishProviderDispatch(ctx, modelKey(model), undefined, false, claimedProviderTrial);
        claimedProviderTrial = undefined;
        claimedTrial = undefined;
        try { syncBifrostModeStatus(ctx, state); } catch { /* best effort */ }
        try { log(ctx, `Bifrost: no API key for ${modelKey(model)}`, "error"); } catch { /* best effort */ }
        try { endInput({ model: modelKey(model), ok: false }); } catch { /* optional timing output */ }
        return routeBoundary
          ? strictInputHandled(ctx, state, originalText, editorTextAtInput, `Bifrost strict route could not activate ${modelKey(model)}; the turn was not sent. Resubmit after repair.`)
          : defaultAction;
      }

      poolRouteActivated = true;
      const detail = [
        selectedTier !== tier ? `selected tier ${selectedTier}` : undefined,
        resolved.fallbackReason,
        dimoutRouteDetail(resolved),
        resolved.skipped.length > 0 ? `${resolved.skipped.length} skipped` : undefined,
      ].filter(Boolean).join(", ");
      const doneMsg = classification.kind === "classified"
        ? `Bifrost: ${tier} → ${modelKey(model)} (${classification.source}${detail ? `; ${detail}` : ""})`
        : `Bifrost: ${tier} → ${modelKey(model)} (fallback${detail ? `; ${detail}` : ""})`;
      begunStrictModel = modelKey(model);
      beginPhysicalDispatch(begunStrictModel, claimedTrial);
      if (claimedProviderTrial) admissionProviderClaim = { key: modelKey(model), claim: claimedProviderTrial };
      claimedProviderTrial = undefined;
      claimedTrial = undefined;
      begunStrictModel = undefined;
      try { syncBifrostModeStatus(ctx, state); } catch { /* optional status must not suppress an activated turn */ }
      try { log(ctx, doneMsg); } catch { /* optional notification must not suppress an activated turn */ }
      try { debug("input", "model_selected", { model: modelKey(model), tier: selectedTier, strategy, source, fallbackReason: resolved.fallbackReason, skipped: resolved.skipped, cacheHit: source === "cache", ...classifierIdentity, routingDurationMs, thinkingLevel: ctx.thinkingLevel }); } catch { /* optional trace output */ }
      try { endInput({ model: modelKey(model), tier: selectedTier, strategy, source, thinkingLevel: ctx.thinkingLevel }); } catch { /* optional timing output */ }
      return defaultAction;
    } finally {
      try {
        if (claimedProviderTrial) {
          const pending = providerClaimsBySession.get(ctx.sessionManager);
          for (const [key, claim] of pending ?? []) {
            if (claim !== claimedProviderTrial) continue;
            stopProviderTrialHeartbeat(ctx.sessionManager, key);
            pending?.delete(key);
          }
          await claimedProviderTrial.ownerStore.releaseTrial(claimedProviderTrial);
          if (!pending?.size) {
            providerClaimsBySession.delete(ctx.sessionManager);
            const reference = providerTrialSessionRefBySession.get(ctx.sessionManager);
            if (reference) providerTrialSessionRefs.delete(reference);
            providerTrialSessionRefBySession.delete(ctx.sessionManager);
          }
        }
      } catch { providerCooldownWriteFailed = true; }
      try { claimedTrial?.(); } catch { /* best effort */ }
      try { uiDone(ctx); } catch { /* best effort */ }
      try { setBifrostWorkingMessage(ctx, undefined); } catch { /* best effort */ }
      try { syncBifrostModeStatus(ctx, state); } catch { /* best effort */ }
    }
    } catch (error) {
      if (!strictBoundary) throw error;
      try { if (begunStrictModel) trackerFor(ctx).release(begunStrictModel); } catch { /* best effort */ }
      try { claimedTrial?.(); } catch { /* best effort */ }
      return strictInputHandled(ctx, state, originalText, editorTextAtInput, "Bifrost strict routing failed; the turn was not sent. Resubmit after repair.");
    }
    })();

    try {
    if (result?.action === "handled") dimoutInputs.delete(ctx.sessionManager);
    const isUserTurn = event.source !== "extension" && event.text.trim() !== "" && !event.text.trim().startsWith("/");
    const acceptedAction = result && typeof result === "object"
      && (result.action === "continue" || result.action === "transform");
    const activeModel = ctx.model;
    const selfSetModelChange = selfSetModelChangeBySession.get(admissionSession);
    selfSetModelChangeBySession.delete(admissionSession);
    if (isUserTurn && acceptedAction && state.enabled && providerCooldownsEnabled()
      && activeModel && !isVirtualModel(activeModel)) {
      const releaseAdmissionClaim = async (): Promise<void> => {
        const owned = admissionProviderClaim;
        if (!owned || providerClaimsBySession.get(admissionSession)?.get(owned.key) !== owned.claim) return;
        try { await finishProviderDispatch(ctx, owned.key, undefined, false, owned.claim); }
        catch { providerCooldownWriteFailed = true; }
      };
      const thinkingChangeMatches = (
        change:
          | { type?: unknown; id?: unknown; parentId?: unknown; thinkingLevel?: unknown }
          | undefined,
      ): boolean =>
        !!selfSetModelChange?.thinkingEntryId &&
        change?.type === "thinking_level_change" &&
        change.id === selfSetModelChange.thinkingEntryId &&
        change.parentId === selfSetModelChange.entryId &&
        change.thinkingLevel === selfSetModelChange.thinkingLevel &&
        selfSetModelChange.thinkingLevel === ctx.thinkingLevel;
      const branchMatchesOwnSetModel = (
        currentBranch: ReturnType<typeof admissionSession.getBranch>,
        modelChange:
          | { type?: unknown; id?: unknown; parentId?: unknown; provider?: unknown; modelId?: unknown }
          | undefined,
        thinkingChange:
          | { type?: unknown; id?: unknown; parentId?: unknown; thinkingLevel?: unknown }
          | undefined,
      ): boolean =>
        !!selfSetModelChange &&
        selfSetModelChange.modelKey === modelKey(activeModel) &&
        currentBranch.length === admissionBranchLength + (selfSetModelChange.thinkingEntryId ? 2 : 1) &&
        modelChange?.type === "model_change" &&
        modelChange.id === selfSetModelChange.entryId &&
        modelChange.parentId === admissionBranchHeadId &&
        modelChange.provider === activeModel.provider &&
        modelChange.modelId === activeModel.id &&
        (!selfSetModelChange.thinkingEntryId || thinkingChangeMatches(thinkingChange));
      const admissionContextCurrent = (): boolean =>
        physicalAdmissionCurrent() &&
        (!admissionClassifier || classifierSessionIsCurrent(admissionSession, admissionClassifier.session, admissionClassifier.generation)) &&
        ctx.sessionManager === admissionSession &&
        ctx.model === activeModel &&
        modelKey(ctx.model) === modelKey(activeModel) &&
        admissionSession.getHeader?.()?.id === admissionSessionId &&
        (autoBootstrapLifecycleBySession.get(admissionSession) ?? 0) === admissionLifecycle &&
        (state.pinned || v2Receipts.forSession(admissionSession).manualGeneration === admissionManualGeneration);
      const admissionIsCurrent = (): boolean => {
        const currentBranch = admissionSession.getBranch();
        const branchPrefixIsOriginal = admissionBranchEntryIds.every((id, index) => currentBranch[index]?.id === id);
        const branchIsOriginal = branchPrefixIsOriginal && currentBranch.length === admissionBranchLength
          && currentBranch.at(-1)?.id === admissionBranchHeadId;
        const modelChange = currentBranch[admissionBranchLength] as
          | { type?: unknown; id?: unknown; parentId?: unknown; provider?: unknown; modelId?: unknown }
          | undefined;
        const thinkingChange = currentBranch[admissionBranchLength + 1] as
          | { type?: unknown; id?: unknown; parentId?: unknown; thinkingLevel?: unknown }
          | undefined;
        return admissionContextCurrent()
          && (branchIsOriginal || (branchPrefixIsOriginal && branchMatchesOwnSetModel(currentBranch, modelChange, thinkingChange)));
      };
      if (!admissionIsCurrent()) {
        await releaseAdmissionClaim();
        return strictInputHandled(ctx, state, event.text, readEditorText(ctx),
          "Bifrost routing became stale before provider admission; the turn was not sent.");
      }
      const actualKey = modelKey(activeModel);
      const claims = providerClaimsBySession.get(admissionSession);
      const claimsReference = providerTrialSessionRefBySession.get(admissionSession);
      for (const [key, claim] of Array.from(claims ?? [])) {
        if (key === actualKey) continue;
        stopProviderTrialHeartbeat(admissionSession, key);
        try { await claim.ownerStore.releaseTrial(claim); }
        catch {
          providerCooldownWriteFailed = true;
          return strictInputHandled(ctx, state, event.text, readEditorText(ctx),
            "Bifrost could not release an unused provider recovery trial; the turn was not sent.");
        }
        if (claims?.get(key) === claim) claims.delete(key);
        if (!admissionIsCurrent()) {
          await releaseAdmissionClaim();
          if (claims && !claims.size && providerClaimsBySession.get(admissionSession) === claims) {
            providerClaimsBySession.delete(admissionSession);
            if (providerTrialSessionRefBySession.get(admissionSession) === claimsReference) {
              if (claimsReference) providerTrialSessionRefs.delete(claimsReference);
              providerTrialSessionRefBySession.delete(admissionSession);
            }
          }
          return strictInputHandled(ctx, state, event.text, readEditorText(ctx),
            "Bifrost routing became stale before provider admission; the turn was not sent.");
        }
      }
      if (claims && !claims.size && providerClaimsBySession.get(admissionSession) === claims) {
        providerClaimsBySession.delete(admissionSession);
        if (providerTrialSessionRefBySession.get(admissionSession) === claimsReference) {
          if (claimsReference) providerTrialSessionRefs.delete(claimsReference);
          providerTrialSessionRefBySession.delete(admissionSession);
        }
      }
      let finalClaim: ProviderTrialClaim | undefined;
      try { finalClaim = await claimProviderDispatch(ctx, activeModel); }
      catch (error) {
        return strictInputHandled(ctx, state, event.text, readEditorText(ctx),
          providerAdmissionNotice(activeModel.provider, error));
      }
      if (!admissionIsCurrent()) {
        const currentClaims = providerClaimsBySession.get(admissionSession);
        const currentReference = providerTrialSessionRefBySession.get(admissionSession);
        if (finalClaim && currentClaims?.get(actualKey) === finalClaim) {
          stopProviderTrialHeartbeat(admissionSession, actualKey);
          try { await finalClaim.ownerStore.releaseTrial(finalClaim); }
          catch { providerCooldownWriteFailed = true; }
          if (currentClaims.get(actualKey) === finalClaim) currentClaims.delete(actualKey);
          if (!currentClaims.size && providerClaimsBySession.get(admissionSession) === currentClaims) {
            providerClaimsBySession.delete(admissionSession);
            if (providerTrialSessionRefBySession.get(admissionSession) === currentReference) {
              if (currentReference) providerTrialSessionRefs.delete(currentReference);
              providerTrialSessionRefBySession.delete(admissionSession);
            }
          }
        }
        return strictInputHandled(ctx, state, event.text, readEditorText(ctx),
          "Bifrost routing became stale before provider admission; the turn was not sent.");
      }
    }
    if (acceptedAction && !physicalDimoutCurrent()) {
      return strictInputHandled(ctx, state, event.text, readEditorText(ctx), "Bifrost: Dimout routing became stale; the turn was not sent.");
    }
    if (acceptedAction && poolDispatchToken !== undefined && poolDecisionGate.token() !== poolDispatchToken) {
      return strictInputHandled(ctx, state, event.text, readEditorText(ctx), "Bifrost: pool selection authorization changed before dispatch.");
    }
    if (acceptedAction && poolRouteActivated && pendingPoolDispatch?.selected) {
      const id = recordRouteDecision(pendingPoolDispatch, undefined, poolJudgmentId);
      rememberDispatchOutcome(ctx.sessionManager, id, pendingPoolDispatch.selected);
    }
    if (acceptedAction && deferredPressureDispatch) trackerFor(ctx).begin(deferredPressureDispatch.key);
    pressureAccepted = acceptedAction === true;
    return result;
    } finally {
      if (!pressureAccepted) deferredPressureDispatch?.releaseTrial?.();
    }
  });
}
