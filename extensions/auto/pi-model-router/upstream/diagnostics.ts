import type { Api, Model } from "@earendil-works/pi-ai";
import { classifierConfigErrors, validateConfig, type BifrostConfig } from "./config.ts";
import type { ClassifierBackend } from "./classifier-backends.ts";
import { validateEffectiveConfigStructure } from "./config-schema.ts";
import { findCandidates, modelKey, type RoutingHostContext } from "./routing.ts";
import { getCircuitState, type ReliabilityConfig, type ReliabilityState } from "./reliability.ts";
import { REGISTRY_REFRESH_TTL_MS } from "./registry-refresh.ts";
import { isVirtualModel } from "./virtual-model.ts";
import { classifierReadiness, type ClassifierReadiness, type RuntimeStateIssue } from "./runtime-state.ts";
import type { AffinityInspectEvidence } from "./modules/affinity/evidence.ts";
import type { ReliabilityV2InspectEvidence } from "./reliability-v2-inspect.ts";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface BifrostDiagnostic {
  readonly code: string;
  readonly severity: DiagnosticSeverity;
  readonly repair: string;
  readonly path?: string;
  readonly tier?: string;
  readonly entryIndex?: number;
  readonly ruleIndex?: number;
  readonly model?: string;
}

export interface DiagnosticRegistry {
  getAll(): Model<Api>[];
  getAvailable(): Model<Api>[];
  find(provider: string, modelId: string): Model<Api> | undefined;
  getProviderAuthStatus(provider: string): { configured: boolean; source?: string; label?: string };
}

export interface ValidateDiagnosticsInput {
  /** The effective, already-loaded config. Disk edits appear after reload. */
  readonly config: BifrostConfig;
  readonly registry?: DiagnosticRegistry;
  readonly classifierEnabled?: boolean;
  readonly classifierEnablementSource?: ClassifierDiagnosticStatus["source"];
  readonly effectiveClassifierBackend?: ClassifierBackend;
  readonly classifierConflict?: { readonly saved: boolean; readonly configured: boolean };
  readonly classifierRuntimeStateIssue?: RuntimeStateIssue;
}

export interface ValidateDiagnosticsReport {
  readonly version: 1;
  readonly kind: "validation";
  readonly configSource: "loaded-effective-config";
  readonly diagnostics: readonly BifrostDiagnostic[];
  readonly classifier: ClassifierDiagnosticStatus;
}

export interface ClassifierDiagnosticStatus {
  readonly enabled: boolean;
  readonly configuredEnabled: boolean;
  readonly source: "configuration" | "session" | "legacy-conflict" | "runtime-state-invalid" | "diagnostic";
  readonly backend?: ClassifierBackend;
  readonly readiness: ClassifierReadiness;
  readonly errors: readonly string[];
  readonly legacyConflict?: { readonly saved: boolean; readonly configured: boolean };
  readonly runtimeStateIssue?: RuntimeStateIssue;
}

export type AuthObservability = "configured" | "not_configured" | "unknown";
export type CandidateCircuit = "disabled" | "open" | "trial_active" | "half_open" | "closed" | "unknown";

export interface InspectedCandidate {
  readonly model: string;
  readonly available: boolean | "unknown";
  readonly auth: AuthObservability;
  readonly circuit: CandidateCircuit;
  readonly openUntil?: number;
  readonly failureEvidence?: {
    readonly category: "allowance_exhausted";
    readonly evidence: "structured" | "text_heuristic";
    readonly scope: "model-only";
  };
}

export interface InspectedTier {
  readonly tier: string;
  readonly configuredEntryCount: number;
  readonly candidates: readonly InspectedCandidate[];
}

export interface InspectDiagnosticsInput {
  readonly config: BifrostConfig;
  readonly registry: DiagnosticRegistry;
  readonly reliabilityState: ReliabilityState;
  readonly reliabilityConfig?: ReliabilityConfig;
  readonly now?: number;
  /** Bifrost's local refresh completion time, not a provider-data timestamp. */
  readonly lastRegistryRefreshAt?: number;
  /** True when a refresh is still required; not proof that one completed. */
  readonly forceRegistryRefresh?: boolean;
  readonly classifierEnabled?: boolean;
  readonly classifierEnablementSource?: ClassifierDiagnosticStatus["source"];
  readonly effectiveClassifierBackend?: ClassifierBackend;
  readonly classifierConflict?: { readonly saved: boolean; readonly configured: boolean };
  readonly classifierRuntimeStateIssue?: RuntimeStateIssue;
}

export interface InspectDiagnosticsReport {
  readonly classifierContext?: readonly import("./modules/diagnostics/contracts.ts").Evidence[];
  readonly version: 1;
  readonly kind: "inspection";
  readonly observedAt: number;
  readonly registry: {
    readonly knownModelCount: number | "unknown";
    readonly availableModelCount: number | "unknown";
    readonly bifrostLastRefreshAgeMs?: number;
    /** Fixed internal interval; present even when no refresh age is known. */
    readonly bifrostRegistryRefreshTtlMs: number;
    /** True when a refresh is still pending; not proof that one completed. */
    readonly forceRegistryRefresh: boolean;
  };
  readonly tiers: readonly InspectedTier[];
  readonly reliabilityPolicy: {
    readonly enabled: boolean;
    readonly cooldownOnAllowanceExhausted: boolean;
    readonly allowanceCooldownScope: "provider" | "model";
  };
  readonly classifier: ClassifierDiagnosticStatus;
  readonly diagnostics: readonly BifrostDiagnostic[];
}

const CONFIG_REPAIR = "请检查当前生效配置并重新运行校验。";
const REFERENCE_REPAIR = "请对照 Pi 当前模型注册表核对本模型池条目。";

const configIssueMap: Readonly<Record<string, { code: string; repair: string }>> = {
  "config.schema_version_unsupported": { code: "config.schema_version_unsupported", repair: "将 schemaVersion 设为受支持的版本。" },
  "config.requirements_unsupported": { code: "config.requirements_unsupported", repair: "移除能力强制或不受支持的需求字段；本版本仅支持建议模式。" },
  "config.tier_policies_requires_v2": { code: "config.tier_policies_requires_v2", repair: "将 schemaVersion 设为 2 或更高版本，或移除 tierPolicies。" },
  "config.v3_reserved_description": { code: "config.v3_reserved_description", repair: "重命名该用户自定义键，或保持 schemaVersion 2 使其仍为用户自定义键。" },
  "config.tier_policies_invalid": { code: "config.tier_policies_invalid", repair: "将 tierPolicies 设为以已配置能力档为键的对象。" },
  "config.tier_policy_invalid": { code: "config.tier_policy_invalid", repair: "将每个能力档策略设为含 fallbackTiers 数组的对象。" },
  "config.tier_policy_unknown_field": { code: "config.tier_policy_unknown_field", repair: "从该能力档策略中移除不受支持的字段。" },
  "config.tier_policy_unknown_tier": { code: "config.tier_policy_unknown_tier", repair: "使用 models 中已存在的能力档名。" },
  "config.tier_policy_fallback_invalid": { code: "config.tier_policy_fallback_invalid", repair: "将 fallbackTiers 设为能力档名数组。" },
  "config.tier_policy_unknown_fallback": { code: "config.tier_policy_unknown_fallback", repair: "使用 models 中已存在的回退能力档名。" },
  "config.tier_policy_self_fallback": { code: "config.tier_policy_self_fallback", repair: "从自身的回退列表中移除该能力档。" },
  "config.tier_policy_duplicate_fallback": { code: "config.tier_policy_duplicate_fallback", repair: "回退能力档不要重复列出。" },
  "config.tier_policy_cycle": { code: "config.tier_policy_cycle", repair: "移除一条回退边以打破循环。" },
  "config.routing_scope_requires_v2": { code: "config.routing_scope_requires_v2", repair: "将 schemaVersion 设为 2 或移除 routingScope。" },
  "config.routing_scope_invalid": { code: "config.routing_scope_invalid", repair: "将 routingScope 设为含可选 providers 与 tiers 的对象。" },
  "config.routing_scope_unknown_field": { code: "config.routing_scope_unknown_field", repair: "移除 routingScope 中不受支持的字段。" },
  "config.routing_scope_providers_invalid": { code: "config.routing_scope_providers_invalid", repair: "将每个供应商白名单设为供应商 id 数组。" },
  "config.routing_scope_provider_invalid": { code: "config.routing_scope_provider_invalid", repair: "使用精确的供应商 id（不含空白或「/」）。" },
  "config.routing_scope_duplicate_provider": { code: "config.routing_scope_duplicate_provider", repair: "每个供应商 id 只列出一次。" },
  "config.routing_scope_tier_invalid": { code: "config.routing_scope_tier_invalid", repair: "将每个能力档范围设为含 providers 数组的对象。" },
  "config.routing_scope_unknown_tier": { code: "config.routing_scope_unknown_tier", repair: "使用 models 中已存在的能力档名。" },
  "config.routing_scope_conflict": { code: "config.routing_scope_conflict", repair: "让全局与能力档的供应商白名单存在交集。" },
};

export function safeInteractiveDiagnosticPath(value: unknown): string | undefined {
  return value === "schemaVersion" || value === "tierPolicies" || value === "tierPolicies.*" || value === "tierPolicies.*.fallbackTiers" ? value : undefined;
}

function safeConfigIssuePath(value: unknown): string | undefined {
  const interactivePath = safeInteractiveDiagnosticPath(value);
  if (interactivePath) return interactivePath;
  if (value === "requirements") return value;
  if (value === "routingScope" || value === "routingScope.providers" || value === "routingScope.tiers") return value;
  if (value === "routingScope.tiers.*" || value === "routingScope.tiers.*.providers") return value;
  if (typeof value !== "string" || value.length > 280) return undefined;
  const match = /^tierPolicies\.([A-Za-z0-9_-][A-Za-z0-9._-]{0,127})(?:\.fallbackTiers)?$/.exec(value);
  return match ? value : undefined;
}

function modelPoolEntries(config: BifrostConfig, tier: string): readonly string[] {
  const raw = config.models?.[tier];
  const entries = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  return entries.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

function registryContext(registry: DiagnosticRegistry): RoutingHostContext<Model<Api>> {
  return { modelRegistry: registry };
}

function knownModelSnapshot(registry: DiagnosticRegistry, knownModels: readonly Model<Api>[]): DiagnosticRegistry {
  const models = [...knownModels];
  return {
    getAll: () => models,
    // Routing's existing substring expander uses `getAvailable`. For offline
    // inventory, give it the frozen known-model set and report availability
    // separately; this does not change runtime routing semantics.
    getAvailable: () => models,
    find: (provider, modelId) => models.find((model) => model.provider === provider && model.id === modelId),
    getProviderAuthStatus: (provider) => registry.getProviderAuthStatus(provider),
  };
}

function uniqueDiagnostics(items: readonly BifrostDiagnostic[]): BifrostDiagnostic[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = [item.severity, item.code, item.path, item.tier, item.entryIndex, item.ruleIndex, item.model, item.repair].join("\u0000");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function safeClassifierErrors(config: BifrostConfig, effectiveClassifierBackend?: ClassifierBackend, classifierEnabled?: boolean): string[] {
  try {
    return [...new Set(classifierConfigErrors(config, effectiveClassifierBackend, classifierEnabled).map((message) => {
      const lower = message.toLowerCase();
      if (lower.includes("criteria missing for tier")) return "已配置的能力档缺少判定规则（criteria）。";
      if (lower.includes("criteria") || lower.includes("criterion")) return "判定规则格式或能力档引用无效。";
      if (lower.includes("unknown classifier backend")) return "不支持该判定后端。";
      if (lower.includes("minconfidence")) return "判定置信度超出支持范围。";
      if (lower.includes("timeout")) return "判定超时设置无效。";
      return "判定配置无效。";
    }))];
  } catch {
    return ["判定校验暂不可用。"];
  }
}

function issueDiagnostics(config: BifrostConfig, effectiveClassifierBackend?: ClassifierBackend, classifierEnabled?: boolean): BifrostDiagnostic[] {
  try {
    return validateConfig(config, { effectiveClassifierBackend, classifierEnabled }).map((issue) => {
      // Messages can contain user regexes, names, or arbitrary invalid values.
      // Only consume static codes and separately sanitized field paths.
      const metadata = issue as typeof issue & { readonly code?: unknown; readonly path?: unknown };
      const mapped = typeof metadata.code === "string" ? configIssueMap[metadata.code] : undefined;
      const path = mapped ? safeConfigIssuePath(metadata.path) : undefined;
      return {
        code: mapped?.code ?? (issue.severity === "error" ? "config.invalid" : "config.warning"),
        severity: issue.severity,
        repair: mapped?.repair ?? CONFIG_REPAIR,
        ...(path ? { path } : {}),
      };
    });
  } catch {
    return [{ code: "config.validation_unavailable", severity: "error", repair: CONFIG_REPAIR }];
  }
}

function registryPoolDiagnostics(config: BifrostConfig, registry: DiagnosticRegistry): BifrostDiagnostic[] {
  const diagnostics: BifrostDiagnostic[] = [];
  const ctx = registryContext(registry);
  for (const [tier, rawPool] of Object.entries(config.models ?? {})) {
    const rawEntries = Array.isArray(rawPool) ? rawPool : rawPool === undefined ? [] : [rawPool];
    const entries = modelPoolEntries(config, tier);
    if (entries.length === 0) {
      diagnostics.push({ code: "pool.empty", severity: "warning", tier, repair: "为该能力档添加模型匹配模式，或保留它作为有意留空的档位。" });
      continue;
    }
    for (let entryIndex = 0; entryIndex < rawEntries.length; entryIndex += 1) {
      const pattern = rawEntries[entryIndex];
      if (typeof pattern !== "string" || pattern.trim().length === 0) continue;
      const candidates = findCandidates(ctx, pattern);
      if (candidates.length > 0) continue;
      const exact = pattern.includes("/");
      diagnostics.push({
        code: exact ? "model.reference_unresolved" : "pool.pattern_unresolved",
        severity: "warning",
        tier,
        entryIndex,
        repair: REFERENCE_REPAIR,
      });
    }
  }
  for (let ruleIndex = 0; ruleIndex < (config.rules ?? []).length; ruleIndex += 1) {
    const model = config.rules?.[ruleIndex]?.model;
    if (typeof model !== "string" || model.trim().length === 0) continue;
    if (Object.hasOwn(config.models ?? {}, model) || findCandidates(ctx, model).length > 0) continue;
    diagnostics.push({
      code: "rule.target_unresolved",
      severity: "warning",
      ruleIndex,
      repair: "对照已配置能力档与 Pi 当前模型注册表核对规则目标。",
    });
  }
  return diagnostics;
}

/** Structural findings for the loaded effective config. They are warnings
 * here for the same reason they are warnings at load: an unknown field or an
 * invalid value does not by itself make routing unsafe, and the semantic
 * issues below decide the fail-closed cases. Users and agents checking a
 * configuration must still see them, so they travel with the report and its
 * JSON form. */
function structuralDiagnostics(config: BifrostConfig): BifrostDiagnostic[] {
  return validateEffectiveConfigStructure(config).map((issue) => ({
    code: issue.code ?? "config.schema_invalid",
    severity: "warning" as const,
    repair: "按随包 schema.json 修正该路径，然后重新加载配置。",
    ...(typeof issue.path === "string" && issue.path.length > 0 && issue.path.length <= 280 ? { path: issue.path } : {}),
  }));
}

/** Validate only the active merged snapshot and synchronous registry reads. */
export function validateDiagnostics(input: ValidateDiagnosticsInput): ValidateDiagnosticsReport {
  const classifierEnabled = input.classifierEnabled ?? input.config.classifier?.enabled !== false;
  const classifierErrors = safeClassifierErrors(input.config, input.effectiveClassifierBackend, classifierEnabled);
  const diagnostics = [...issueDiagnostics(input.config, input.effectiveClassifierBackend, classifierEnabled), ...structuralDiagnostics(input.config)];
  if (!input.registry) {
    diagnostics.push({ code: "registry.unavailable", severity: "info", repair: "Pi 暴露本地注册表快照前，注册表引用检查暂不可用。" });
  } else {
    try {
      const knownModels = input.registry.getAll().filter((model) => !isVirtualModel(model));
      diagnostics.push(...registryPoolDiagnostics(input.config, knownModelSnapshot(input.registry, knownModels)));
    } catch {
      diagnostics.push({ code: "registry.snapshot_unavailable", severity: "warning", repair: "Refresh Pi's model registry explicitly, then validate again." });
    }
  }
  return {
    version: 1,
    kind: "validation",
    configSource: "loaded-effective-config",
    classifier: {
      enabled: classifierEnabled,
      configuredEnabled: input.config.classifier?.enabled !== false,
      source: input.classifierEnablementSource ?? (input.classifierConflict ? "legacy-conflict" : input.classifierEnabled === undefined ? "diagnostic" : "configuration"),
      ...(input.effectiveClassifierBackend ? { backend: input.effectiveClassifierBackend } : {}),
      readiness: classifierReadiness(
        { enabled: classifierEnabled, runtimeStateIssue: input.classifierRuntimeStateIssue },
        classifierErrors,
      ),
      errors: classifierErrors,
      ...(input.classifierConflict ? { legacyConflict: input.classifierConflict } : {}),
      ...(input.classifierRuntimeStateIssue ? { runtimeStateIssue: input.classifierRuntimeStateIssue } : {}),
    },
    diagnostics: uniqueDiagnostics(diagnostics),
  };
}

function authStatus(registry: DiagnosticRegistry, provider: string): AuthObservability {
  try {
    const status = registry.getProviderAuthStatus(provider);
    if (!status || typeof status.configured !== "boolean") return "unknown";
    return status.configured ? "configured" : "not_configured";
  } catch {
    return "unknown";
  }
}

function circuitStatus(
  reliabilityState: ReliabilityState,
  reliabilityConfig: ReliabilityConfig | undefined,
  key: string,
  now: number,
): { status: CandidateCircuit; openUntil?: number } {
  if (reliabilityConfig?.enabled === false) return { status: "disabled" };
  try {
    const state = getCircuitState(reliabilityState, key, now, reliabilityConfig);
    if (state.open) return { status: "open", ...(state.openUntil ? { openUntil: state.openUntil } : {}) };
    if (state.trialActive) return { status: "trial_active" };
    if (state.halfOpen) return { status: "half_open", ...(state.openUntil ? { openUntil: state.openUntil } : {}) };
    return { status: "closed" };
  } catch {
    return { status: "unknown" };
  }
}

function allowanceFailureEvidence(reason: unknown): InspectedCandidate["failureEvidence"] {
  if (reason === "allowance_exhausted:structured:model-only") {
    return { category: "allowance_exhausted", evidence: "structured", scope: "model-only" };
  }
  if (reason === "allowance_exhausted:text_heuristic:model-only") {
    return { category: "allowance_exhausted", evidence: "text_heuristic", scope: "model-only" };
  }
  return undefined;
}

/** Build an offline snapshot without route selection, random ranking, or reservation. */
export function inspectDiagnostics(input: InspectDiagnosticsInput): InspectDiagnosticsReport {
  const now = input.now ?? Date.now();
  const classifierEnabled = input.classifierEnabled ?? input.config.classifier?.enabled !== false;
  const classifierErrors = safeClassifierErrors(input.config, input.effectiveClassifierBackend, classifierEnabled);
  let knownModels: Model<Api>[] | undefined;
  let availableModels: Model<Api>[] | undefined;
  const diagnostics: BifrostDiagnostic[] = [];
  try {
    knownModels = input.registry.getAll().filter((model) => !isVirtualModel(model));
    availableModels = input.registry.getAvailable().filter((model) => !isVirtualModel(model));
  } catch {
    diagnostics.push({ code: "registry.snapshot_unavailable", severity: "warning", repair: "Refresh Pi's model registry explicitly, then inspect again." });
  }
  const availableKeys = new Set(availableModels?.map(modelKey) ?? []);
  const snapshot = knownModelSnapshot(input.registry, knownModels ?? []);
  const authByProvider = new Map<string, AuthObservability>();
  const tiers: InspectedTier[] = [];
  for (const [tier, pattern] of Object.entries(input.config.models ?? {})) {
    let candidates: Model<Api>[] = [];
    try {
      candidates = findCandidates(registryContext(snapshot), pattern);
    } catch {
      diagnostics.push({ code: "registry.snapshot_unavailable", severity: "warning", tier, repair: "Refresh Pi's model registry explicitly, then inspect again." });
    }
    const inspected: InspectedCandidate[] = candidates.map((model) => {
      const key = modelKey(model);
      const circuit = circuitStatus(input.reliabilityState, input.reliabilityConfig, key, now);
      const failureEvidence = allowanceFailureEvidence(input.reliabilityState.models[key]?.lastFailureReason);
      let auth = authByProvider.get(model.provider);
      if (auth === undefined) {
        auth = authStatus(input.registry, model.provider);
        authByProvider.set(model.provider, auth);
      }
      return {
        model: key,
        available: availableModels ? availableKeys.has(key) : "unknown",
        auth,
        circuit: circuit.status,
        ...(circuit.openUntil !== undefined ? { openUntil: circuit.openUntil } : {}),
        ...(failureEvidence ? { failureEvidence } : {}),
      };
    });
    tiers.push({ tier, configuredEntryCount: modelPoolEntries(input.config, tier).length, candidates: inspected });
  }
  return {
    version: 1,
    kind: "inspection",
    observedAt: now,
    registry: {
      knownModelCount: knownModels?.length ?? "unknown",
      availableModelCount: availableModels?.length ?? "unknown",
      ...(input.lastRegistryRefreshAt !== undefined && Number.isFinite(input.lastRegistryRefreshAt)
        ? { bifrostLastRefreshAgeMs: Math.max(0, now - input.lastRegistryRefreshAt) }
        : {}),
      bifrostRegistryRefreshTtlMs: REGISTRY_REFRESH_TTL_MS,
      forceRegistryRefresh: input.forceRegistryRefresh === true,
    },
    tiers,
    reliabilityPolicy: {
      enabled: input.config.reliability?.enabled !== false,
      cooldownOnAllowanceExhausted: input.config.reliability?.cooldownOnAllowanceExhausted ?? true,
      allowanceCooldownScope: input.config.reliability?.allowanceCooldownScope ?? "provider",
    },
    classifier: {
      enabled: classifierEnabled,
      configuredEnabled: input.config.classifier?.enabled !== false,
      source: input.classifierEnablementSource ?? (input.classifierConflict ? "legacy-conflict" : input.classifierEnabled === undefined ? "diagnostic" : "configuration"),
      ...(input.effectiveClassifierBackend ? { backend: input.effectiveClassifierBackend } : {}),
      readiness: classifierReadiness(
        { enabled: classifierEnabled, runtimeStateIssue: input.classifierRuntimeStateIssue },
        classifierErrors,
      ),
      errors: classifierErrors,
      ...(input.classifierConflict ? { legacyConflict: input.classifierConflict } : {}),
      ...(input.classifierRuntimeStateIssue ? { runtimeStateIssue: input.classifierRuntimeStateIssue } : {}),
    },
    diagnostics: uniqueDiagnostics(diagnostics),
  };
}

export type { AffinityInspectEvidence } from "./modules/affinity/evidence.ts";

export interface EconomicInspectEvidence {
  readonly mode: "off" | "observe" | "policy" | "invalid";
  readonly dimout?: { readonly enabled: boolean; readonly tierCount: number; readonly mode: "observe" | "policy"; readonly modeSource: "inherited" | "explicit"; readonly rules?: readonly {
    readonly tier: string; readonly scopeRef?: string; readonly state: "pressure" | "healthy" | "incomplete" | "inactive"; readonly reason: string; readonly acquisitionReason?: string;
    readonly threshold: number; readonly windowIds: readonly string[]; readonly triggeringWindowIds: readonly string[];
    readonly windowFacts: readonly { readonly windowId: string; readonly remainingRatio: number; readonly observedAt: number; readonly validUntil: number; readonly resetsAt?: number }[];
    readonly omittedWindowFacts?: number;
  }[] };
  readonly sources: readonly {
    readonly source: string;
    readonly scope: string;
    readonly authority: string;
    readonly freshness: "missing" | "current" | "expired" | "future";
    readonly observedAgeMs?: number;
    readonly periods: readonly {
      readonly window: string;
      readonly period: string;
      readonly unit: string;
      readonly applicability: "current" | "reset" | "expired" | "future";
    }[];
  }[];
  readonly diagnostics: readonly {
    readonly code: string;
    readonly severity: string;
    readonly source?: string;
    readonly scope?: string;
  }[];
}

export type { ReliabilityV2InspectEvidence } from "./reliability-v2-inspect.ts";

export type InspectReport = InspectDiagnosticsReport & {
  economics?: EconomicInspectEvidence;
  reliabilityV2?: ReliabilityV2InspectEvidence;
  affinity?: AffinityInspectEvidence;
  modelPoolSource?: "configured" | "session_catalog_in_memory";
};
