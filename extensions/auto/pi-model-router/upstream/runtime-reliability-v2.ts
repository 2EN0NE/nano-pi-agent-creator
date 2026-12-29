import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync } from "node:fs";
import { resolveStoragePath } from "./storage.ts";
import { logWarn } from "./logging.ts";
import type { ReliabilityConfig } from "./reliability.ts";
import type { ReliabilityV2Config, ReliabilityV2LeaseReference } from "./reliability-v2.ts";
import { validateReliabilityV2State } from "./reliability-v2.ts";
import { ReliabilityV2Store } from "./reliability-v2-store.ts";
import { ProviderCooldownStore } from "./provider-cooldowns.ts";
import type { FailureObservation } from "./failure-observations.ts";

export const V2_LEASE_TTL_MS = 120_000;
export const V2_RENEW_INTERVAL_MS = 40_000;
export const V2_MAX_DISPATCH_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const V2_STATE_RELATIVE_PATH = ".pi/bifrost-reliability-v2.json";
export const PROVIDER_STATE_RELATIVE_PATH = ".pi/bifrost-provider-reliability.json";

export function reliabilityV2Path(cwd: string): string {
  return resolveStoragePath(cwd, undefined, V2_STATE_RELATIVE_PATH);
}

export function providerReliabilityPath(cwd: string): string {
  return resolveStoragePath(cwd, undefined, PROVIDER_STATE_RELATIVE_PATH);
}

export function reliabilityV2Config(config?: ReliabilityConfig): ReliabilityV2Config {
  return {
    failureThreshold: config?.failureThreshold ?? 3,
    windowMs: (config?.windowMinutes ?? 5) * 60_000,
    cooldownMs: (config?.cooldownMinutes ?? 60) * 60_000,
    cooldownOnAllowanceExhausted: config?.allowanceCooldownScope === "model"
      && config.cooldownOnAllowanceExhausted !== false,
    leaseTtlMs: V2_LEASE_TTL_MS,
    maxDispatchLifetimeMs: V2_MAX_DISPATCH_LIFETIME_MS,
    dedupRetentionMs: V2_MAX_DISPATCH_LIFETIME_MS,
    maxDedupEntries: 50_000,
    maxDispatchReceipts: 10_000,
  };
}

/**
 * [pi-model-router patch-23] 损坏 sidecar 自愈（ticket 02）。
 *
 * 只在**安全的重建时机**隔离（建 store / 打开面板、可靠性命令前）：坏文件改名归档为
 * `<path>.corrupt-<YYYY-MM-DD>[-n]`，之后的读取按空状态继续、首次写入重建。
 * **不挂在读路径上**：路由进行中发现 sidecar 损坏仍按上游契约 `corrupt_state` fail-closed
 * （否则一次视图读取会把坏文件删掉，后续事务误以为状态完好继续派发）。
 *
 * 副作用（已登记）：`createReliabilityV2Store` 会 heal，因而 `/model-router reliability migrate`
 * 在坏 sidecar 上不再拒绝，而是「隔离归档后当作空状态导入 v1」（坏文件仍保留在 `.corrupt-*`）。
 */
const warnedQuarantine = new Set<string>();

/** 与 store 的 `MAX_STATE_BYTES` 同口径：超过就不读入内存，直接按损坏隔离。 */
const MAX_HEAL_BYTES = 32 * 1024 * 1024;

export function quarantineCorruptSidecar(path: string, now = new Date(), reason?: string): string | undefined {
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink() || !stats.isFile()) return undefined;
    const day = now.toISOString().slice(0, 10);
    let target = `${path}.corrupt-${day}`;
    for (let index = 1; existsSync(target) && index < 1000; index += 1) {
      target = `${path}.corrupt-${day}-${index}`;
    }
    renameSync(path, target);
    if (!warnedQuarantine.has(path)) {
      warnedQuarantine.add(path);
      logWarn(`[bifrost] reliability sidecar corrupt${reason ? ` (${reason})` : ""}; quarantined to ${target}`);
    }
    return target;
  } catch (error) {
    logWarn(
      `[bifrost] corrupt reliability sidecar could not be quarantined (${path}): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

/** 校验 sidecar 内容；非法 JSON / schema 不符时隔离归档，返回归档路径；合法或不可读时返回 undefined。 */
export function healCorruptSidecar(path: string, config?: ReliabilityConfig, now = new Date()): string | undefined {
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink() || !stats.isFile()) return undefined;
    // 有界：超过 store 上限的文件不读入内存，直接隔离（rename 不动内容）。
    if (stats.size > MAX_HEAL_BYTES) return quarantineCorruptSidecar(path, now, "sidecar exceeds size limit");
    const text = readFileSync(path, "utf8");
    let valid = false;
    try {
      valid = validateReliabilityV2State(JSON.parse(text), reliabilityV2Config(config));
    } catch {
      valid = false;
    }
    return valid ? undefined : quarantineCorruptSidecar(path, now, "invalid reliability state");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    logWarn(
      `[bifrost] reliability sidecar could not be checked (${path}): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

/** 按 cwd 定位并修复本插件的可靠性 sidecar（面板/启动/可靠性命令前调用）。 */
export function healCorruptReliabilityV2(cwd: string, config?: ReliabilityConfig, now = new Date()): string | undefined {
  return healCorruptSidecar(reliabilityV2Path(cwd), config, now);
}

/** 测试用：清掉「已告警路径」记忆。 */
export function resetQuarantineWarnings(): void {
  warnedQuarantine.clear();
}

export function createReliabilityV2Store(cwd: string, config?: ReliabilityConfig): ReliabilityV2Store {
  // [pi-model-router patch-22 / ADR-0167] v2 是**唯一**可靠性实现：sidecar 缺失视为空状态
  // （requireInitialized: false），首次写入时自动落盘；不再要求先跑 `/model-router reliability migrate`。
  // `migrate` 仍保留，用于把旧 v1 文件一次性导入（票 09）。
  const path = reliabilityV2Path(cwd);
  healCorruptSidecar(path, config);
  return new ReliabilityV2Store({
    path,
    config: reliabilityV2Config(config),
    requireInitialized: false,
  });
}

export function createProviderCooldownStore(cwd: string, config?: ReliabilityConfig): ProviderCooldownStore {
  // The shared provider sidecar stores cooldown scopes and trial leases only.
  // Model failure thresholds/windows are irrelevant here, and valid v1 configs
  // permit values above the v2 store's model-policy bounds.
  const configuredCooldown = config?.cooldownMinutes ?? 60;
  const cooldownMinutes = Number.isSafeInteger(configuredCooldown) && configuredCooldown >= 1
    ? Math.min(configuredCooldown, 1_000_000)
    : 60;
  const providerPath = providerReliabilityPath(cwd);
  healCorruptSidecar(providerPath, { cooldownMinutes });
  return new ProviderCooldownStore(
    new ReliabilityV2Store({
      path: providerPath,
      config: reliabilityV2Config({ cooldownMinutes }),
      requireInitialized: false,
    }),
    cooldownMinutes * 60_000,
  );
}

export type V2ReceiptOutcome = "success" | "failure" | "cancelled" | undefined;

export interface AutoDispatchReceipt {
  readonly store: ReliabilityV2Store;
  readonly ownerToken: string;
  readonly dispatchId: string;
  readonly outcomeId: string;
  readonly sessionId: string;
  readonly userEntryId: string;
  readonly userMessage: WeakRef<object>;
  readonly branchEpoch: number;
  readonly configGeneration: number;
  readonly manualGeneration: number;
  readonly modelKey: string;
  readonly requestedTier: string;
  readonly tier: string;
  readonly explicitTier: boolean;
  readonly observationsEnabled: boolean;
  readonly affinityEligible: boolean;
  readonly retryEligible: boolean;
  readonly admittedAt: number;
  proofUntil: number;
  leases: ReliabilityV2LeaseReference[];
  providerTrialClaim?: import("./provider-cooldowns.ts").ProviderTrialClaim;
  outcome: V2ReceiptOutcome;
  failureObservation?: FailureObservation;
  allowanceEvidence?: FailureObservation;
  assistantEntryId?: string;
  successObservedAt?: number;
  renewalFailed: boolean;
  finalizing: boolean;
  finalized: boolean;
  timer?: ReturnType<typeof setInterval>;
  operation: Promise<unknown>;
}

export interface SessionReceipts {
  readonly ownerToken: string;
  readonly receipts: Map<string, AutoDispatchReceipt>;
  branchEpoch: number;
  manualGeneration: number;
}

/** Content-free in-memory receipt ownership. Prompt objects are held through WeakRef only. */
export class AutoDispatchReceiptBook {
  private readonly sessions = new WeakMap<object, SessionReceipts>();
  private readonly known = new Set<WeakRef<object>>();

  forSession(session: object): SessionReceipts {
    let current = this.sessions.get(session);
    if (!current) {
      current = { ownerToken: randomUUID(), receipts: new Map(), branchEpoch: 0, manualGeneration: 0 };
      this.sessions.set(session, current);
      this.known.add(new WeakRef(session));
    }
    return current;
  }

  advanceBranch(session: object): void {
    this.forSession(session).branchEpoch += 1;
  }

  advanceManual(session: object): void {
    this.forSession(session).manualGeneration += 1;
  }

  create(input: {
    session: object;
    sessionId: string;
    userEntryId: string;
    userMessage: object;
    configGeneration: number;
    modelKey: string;
    requestedTier: string;
    tier: string;
    explicitTier: boolean;
    observationsEnabled: boolean;
    affinityEligible: boolean;
    retryEligible: boolean;
    admittedAt: number;
    proofUntil: number;
    leases: ReliabilityV2LeaseReference[];
    store: ReliabilityV2Store;
  }): AutoDispatchReceipt {
    const owner = this.forSession(input.session);
    const receipt: AutoDispatchReceipt = {
      store: input.store,
      ownerToken: owner.ownerToken,
      dispatchId: randomUUID(),
      outcomeId: randomUUID(),
      sessionId: input.sessionId,
      userEntryId: input.userEntryId,
      userMessage: new WeakRef(input.userMessage),
      branchEpoch: owner.branchEpoch,
      configGeneration: input.configGeneration,
      manualGeneration: owner.manualGeneration,
      modelKey: input.modelKey,
      requestedTier: input.requestedTier,
      tier: input.tier,
      explicitTier: input.explicitTier,
      observationsEnabled: input.observationsEnabled,
      affinityEligible: input.affinityEligible,
      retryEligible: input.retryEligible,
      admittedAt: input.admittedAt,
      proofUntil: input.proofUntil,
      leases: input.leases,
      outcome: undefined,
      renewalFailed: false,
      finalizing: false,
      finalized: false,
      operation: Promise.resolve(),
    };
    owner.receipts.set(input.userEntryId, receipt);
    return receipt;
  }

  find(session: object, entryId: string, message: object): AutoDispatchReceipt | undefined {
    const receipt = this.forSession(session).receipts.get(entryId);
    if (!receipt || receipt.userMessage.deref() !== message || receipt.finalized) return undefined;
    return receipt;
  }

  receipts(session: object): AutoDispatchReceipt[] {
    return [...this.forSession(session).receipts.values()];
  }

  knownSessions(): object[] {
    const live: object[] = [];
    for (const reference of this.known) {
      const session = reference.deref();
      if (session) live.push(session);
      else this.known.delete(reference);
    }
    return live;
  }

  remove(session: object, receipt: AutoDispatchReceipt): void {
    const owner = this.forSession(session);
    if (owner.receipts.get(receipt.userEntryId) === receipt) owner.receipts.delete(receipt.userEntryId);
    receipt.finalized = true;
    if (receipt.timer) clearInterval(receipt.timer);
    receipt.timer = undefined;
  }

  clearSession(session: object): AutoDispatchReceipt[] {
    const owner = this.forSession(session);
    const receipts = [...owner.receipts.values()];
    owner.receipts.clear();
    owner.branchEpoch += 1;
    for (const receipt of receipts) {
      receipt.finalized = true;
      if (receipt.timer) clearInterval(receipt.timer);
      receipt.timer = undefined;
    }
    return receipts;
  }
}

/** Queue lease transitions so heartbeat, continuation and settlement never race stale refs. */
export function serializeReceiptOperation<T>(receipt: AutoDispatchReceipt, operation: () => Promise<T>): Promise<T> {
  const next = receipt.operation.then(operation, operation);
  receipt.operation = next.then(() => undefined, () => undefined);
  return next;
}
