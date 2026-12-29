/**
 * [pi-model-router patch-22] 可靠性**视图**层（票 10：仅保留 v2）。
 *
 * 历史上本文件同时是 v1 模型熔断的账本（写/读 `cwd/.pi/bifrost-reliability.json`）。
 * 按 ADR-0167 决定只保留 v2（receipt-owned store）后：
 *   · v1 的写入/持久化函数（recordModelFailure/…/loadReliability/saveReliability/reliabilityPath）已删除；
 *   · 本文件只剩**类型与纯视图函数**：`ReliabilityState` 是 v2 状态投影（projectReliabilityV2ForRouting）
 *     与 provider 冷却叠加后的「只读电路视图」，路由候选过滤、诊断与面板都基于它判断。
 */
import type { Evidence } from "./modules/diagnostics/report.ts";
import type { ReliabilityV2State } from "./reliability-v2.ts";
import { projectReliabilityV2ForRouting } from "./reliability-v2-routing.ts";
import { reliabilityV2Config } from "./runtime-reliability-v2.ts";
import { logWarn } from "./logging.ts";

export interface ReliabilityConfig {
  enabled?: boolean;
  /** Explicitly opt into the experimental receipt-owned runtime (requires schemaVersion 2). */
  stateVersion?: 1 | 2;
  /** Store only allowlisted failure categories in reliability v2. Disabled by default. */
  observations?: { enabled?: boolean };
  /** Scope usage-limit cooldowns to the provider by default, or retain the legacy model-only scope. */
  allowanceCooldownScope?: "provider" | "model";
  /** Open a cooldown immediately for a normalized allowance-exhaustion failure. */
  cooldownOnAllowanceExhausted?: boolean;
  /** Opt in to one proven side-effect-free Auto generation retry on a different configured model after allowance exhaustion. */
  retryOnAllowanceExhausted?: boolean;
  /** Allow a different model at a proven host-owned Auto retry boundary. */
  failover?: boolean;
  failureThreshold?: number;
  windowMinutes?: number;
  cooldownMinutes?: number;
  path?: string;
}

export interface ReliabilityRecord {
  failures: number[];
  openUntil?: number;
  trialActive?: boolean;
  cooldownMultiplier?: number;
  lastFailureAt?: number;
  lastFailureSource?: string;
  lastFailureReason?: string;
  lastSuccessAt?: number;
  lastSuccessSource?: string;
}

export interface ReliabilityState {
  version: 1;
  models: Record<string, ReliabilityRecord>;
}

export interface CircuitState {
  open: boolean;
  halfOpen: boolean;
  trialActive: boolean;
  openUntil?: number;
  recentFailures: number;
}

export const DEFAULT_RELIABILITY: Required<Omit<ReliabilityConfig, "path" | "stateVersion" | "observations">> = {
  enabled: true,
  cooldownOnAllowanceExhausted: true,
  allowanceCooldownScope: "provider",
  retryOnAllowanceExhausted: false,
  failover: true,
  failureThreshold: 3,
  windowMinutes: 5,
  cooldownMinutes: 60,
};

/** Native model substitution is enabled unless reliability or failover is disabled. */
export function nativeFailoverEnabled(config?: ReliabilityConfig): boolean {
  return (config?.enabled ?? DEFAULT_RELIABILITY.enabled) && (config?.failover ?? DEFAULT_RELIABILITY.failover);
}

export function resolveReliabilityConfig(config?: ReliabilityConfig): Required<Omit<ReliabilityConfig, "path" | "stateVersion" | "observations">> & Pick<ReliabilityConfig, "path"> {
  return {
    enabled: config?.enabled ?? DEFAULT_RELIABILITY.enabled,
    cooldownOnAllowanceExhausted: config?.cooldownOnAllowanceExhausted ?? DEFAULT_RELIABILITY.cooldownOnAllowanceExhausted,
    allowanceCooldownScope: config?.allowanceCooldownScope ?? DEFAULT_RELIABILITY.allowanceCooldownScope,
    retryOnAllowanceExhausted: config?.retryOnAllowanceExhausted ?? DEFAULT_RELIABILITY.retryOnAllowanceExhausted,
    failover: config?.failover ?? DEFAULT_RELIABILITY.failover,
    failureThreshold: config?.failureThreshold ?? DEFAULT_RELIABILITY.failureThreshold,
    windowMinutes: config?.windowMinutes ?? DEFAULT_RELIABILITY.windowMinutes,
    cooldownMinutes: config?.cooldownMinutes ?? DEFAULT_RELIABILITY.cooldownMinutes,
    path: config?.path,
  };
}

/** Exact persisted, content-free marker for a still-active runtime allowance cooldown. */
export function hasActiveAllowanceCooldown(state: ReliabilityState, model: string, now: number): boolean {
  const record = state.models[model];
  return !!record
    && typeof record.openUntil === "number" && Number.isFinite(record.openUntil) && record.openUntil > now
    && (record.lastFailureReason === "allowance_exhausted:structured:model-only"
      || record.lastFailureReason === "allowance_exhausted:text_heuristic:model-only"
      || record.lastFailureReason === "billing_denied:http_status:model-only"
      || record.lastFailureReason === "billing_denied:structured:model-only"
      || record.lastFailureReason === "billing_denied:text_heuristic:model-only");
}

export function emptyReliabilityState(): ReliabilityState {
  return { version: 1, models: {} };
}

function pruneFailures(failures: unknown, now: number, windowMinutes: number): number[] {
  if (!Array.isArray(failures)) return [];
  const cutoff = now - windowMinutes * 60_000;
  return failures.filter((ts): ts is number => typeof ts === "number" && Number.isFinite(ts) && ts >= cutoff);
}

export function getCircuitState(
  state: ReliabilityState,
  model: string,
  now: number,
  config: ReliabilityConfig | undefined,
): CircuitState {
  const resolved = resolveReliabilityConfig(config);
  const record = state.models[model];
  const failures = pruneFailures(record?.failures ?? [], now, resolved.windowMinutes);
  const openUntil = record?.openUntil;
  return {
    open: !!openUntil && openUntil > now,
    halfOpen: !!openUntil && openUntil <= now && !record?.trialActive,
    trialActive: !!record?.trialActive,
    openUntil,
    recentFailures: failures.length,
  };
}

/** Presentation evidence derived by the reliability owner, not by the UI. */
export function reliabilityPolicyEvidence(enabled: boolean): Evidence {
  return { source: "reliability", status: enabled ? "available" : "disabled", facts: { enabled } };
}

/** 只读视图 + 投影故障原因：池健康要能区分「读不到」与「没模型在冷却」。 */
export function reliabilityViewWithIssue(
  store: { readSnapshot(): Readonly<ReliabilityV2State> } | undefined,
  config: ReliabilityConfig | undefined,
  now = Date.now(),
): { view: ReliabilityState; issue?: string } {
  if (!store) return { view: emptyReliabilityState() };
  try {
    return { view: projectReliabilityV2ForRouting(store.readSnapshot(), reliabilityV2Config(config), now) };
  } catch (error) {
    const issue = error instanceof Error ? error.message : String(error);
    logWarn(
      `[bifrost] reliability v2 snapshot could not be projected; circuit view is empty for this read: ${issue}`,
    );
    return { view: emptyReliabilityState(), issue };
  }
}

/**
 * v2 store → 只读电路视图（ADR-0167：只剩 v2）。
 *
 * store 缺失（还没建过）返回空视图是正常路径；**快照无法投影**则是故障——返回空视图会让
 * 路由把「读不到」读成「没有任何模型在冷却」，所以这里必须告警点名，不能静默。
 */
export function reliabilityView(
  store: { readSnapshot(): Readonly<ReliabilityV2State> } | undefined,
  config: ReliabilityConfig | undefined,
  now = Date.now(),
): ReliabilityState {
  return reliabilityViewWithIssue(store, config, now).view;
}
