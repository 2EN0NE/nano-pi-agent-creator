import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { validateConfig } from "../../../config.ts";
import { emptyReliabilityState } from "../../../reliability.ts";
import {
  migrationMarkerPath,
  noteLegacyMigrationComplete,
  noteLegacyMigrationFailure,
  selectMigrationSource,
  v1ReliabilitySourcePath,
} from "../../../legacy-reliability-migration.ts";
import {
  createProviderCooldownStore,
  createReliabilityV2Store,
  reliabilityV2Path,
} from "../../../runtime-reliability-v2.ts";
import type { ProviderCooldownStore } from "../../../provider-cooldowns.ts";
import { providerScopeModelKey } from "../../../provider-cooldowns.ts";
import { ReliabilityV2StoreError, type ReliabilityV2Store } from "../../../reliability-v2-store.ts";
import type { BifrostState } from "../state.ts";
import { log } from "./host-ops.ts";
import { formatLocalTime } from "../../../zh-copy.ts";

// Pi adapter handler for /model-router reliability: list provider cooldowns, reset
// one provider, or import a legacy v1 reliability file into the v2 sidecar.
// [pi-model-router patch-22 / ADR-0167] 只剩 v2：不再有 v1 store，也不再需要「v1 → v2 迁移」才能派发 ——
// v2 sidecar 缺失时按空状态工作（首次写入自动落盘）；`migrate` 仅用于一次性导入旧 v1 文件（票 09）。

/**
 * The BifrostState subset the handler reads or writes. Unlike read-only
 * families this cannot be `Readonly<>`: reset/v2 stores are assignable at
 * runtime and the v2 migration records the prepared store on success.
 */
export type ReliabilityState = Pick<
  BifrostState,
  "config" | "providerCooldownStore" | "reliabilityV2ConfigValid" | "reliabilityV2Store"
>;

const RELIABILITY_SUB = "reliability";

function cooldownLine(item: {
  readonly providerId: string;
  readonly openUntil?: number;
  readonly trialActive?: boolean;
  readonly recoveryPending?: boolean;
}): string {
  const until =
    item.openUntil === undefined ? "冷却已结束" : `暂停至 ${formatLocalTime(item.openUntil)}`;
  const trial = item.trialActive ? "；恢复试验进行中" : item.recoveryPending ? "；可开始恢复试验" : "";
  return `  ${item.providerId}: ${until}${trial}`;
}

function cooldownStore(state: ReliabilityState): ProviderCooldownStore {
  return state.providerCooldownStore ?? createProviderCooldownStore(process.cwd(), state.config.reliability);
}

function showCooldowns(ctx: ExtensionContext, state: ReliabilityState): void {
  try {
    const paused = cooldownStore(state).list();
    if (paused.length === 0) {
      log(ctx, "当前没有生效的供应商冷却或恢复试验。");
      return;
    }
    log(ctx, ["供应商冷却：", ...paused.map(cooldownLine)].join("\n"));
  } catch {
    log(
      ctx,
      "供应商冷却状态无效或不可用；请检查项目 .pi 下的可靠性状态文件。",
      "error",
    );
  }
}

/** Provider IDs from the registry (best effort) plus every configured model key. */
function knownProviders(state: ReliabilityState, ctx: ExtensionContext): Set<string> {
  const known = new Set<string>();
  try {
    for (const model of ctx.modelRegistry.getAll()) known.add(model.provider);
  } catch {
    /* configured provider IDs remain available below */
  }
  for (const tiers of Object.values(state.config.models ?? {})) {
    for (const key of tiers ?? []) known.add(key.slice(0, key.indexOf("/")));
  }
  if (state.config.default) {
    for (const key of state.config.models?.[state.config.default] ?? []) known.add(key.slice(0, key.indexOf("/")));
  }
  return known;
}

function resetOutcomeMessage(providerId: string, result: "reset" | "trial_active" | "already_clear"): string {
  if (result === "trial_active") return `供应商 ${providerId} 正在恢复试验中；已停止清除冷却。`;
  if (result === "reset") return `已清除供应商 ${providerId} 的冷却。`;
  return `供应商 ${providerId} 当前没有生效的冷却。`;
}

async function resetProvider(
  ctx: ExtensionContext,
  state: ReliabilityState,
  rest: string,
): Promise<void> {
  const match = /^reset\s+--provider\s+([A-Za-z0-9][A-Za-z0-9._:+@-]{0,200})$/u.exec(rest);
  if (!match) {
    log(ctx, "用法：/model-router reliability reset --provider <provider-id>", "warning");
    return;
  }
  const providerId = match[1]!;
  const known = knownProviders(state, ctx);
  try {
    providerScopeModelKey("usage", providerId);
  } catch {
    log(ctx, "供应商 ID 不在支持的可靠性命名空间内。", "warning");
    return;
  }
  try {
    const store = cooldownStore(state);
    if (!known.has(providerId) && !store.list().some((item) => item.providerId === providerId)) {
      log(ctx, `供应商 ${providerId} 未配置或不在冷却状态中；未做任何修改。`, "warning");
      return;
    }
    log(ctx, resetOutcomeMessage(providerId, await store.reset(providerId)));
  } catch {
    log(ctx, `无法清除供应商 ${providerId} 的冷却；供应商状态保持不变。`, "error");
  }
}

/** Config preconditions for the v2 migration; logs the repair message when unmet. */
function migrationAllowed(ctx: ExtensionContext, state: ReliabilityState): boolean {
  const errors = validateConfig(state.config).filter(
    (issue) => issue.severity === "error" && issue.code?.startsWith("config.reliability_"),
  );
  const allowed = errors.length === 0 && Boolean(state.reliabilityV2ConfigValid);
  if (!allowed) {
    log(ctx, "导入 v1 可靠性文件前，请先修复可靠性设置并通过配置校验。", "error");
  }
  return allowed;
}

/** Prepare the v2 sidecar for a legacy import. Returns the store to import into, or undefined when done. */
function prepareV2Store(ctx: ExtensionContext, state: ReliabilityState): ReliabilityV2Store | undefined {
  let store: ReliabilityV2Store;
  try {
    store = createReliabilityV2Store(process.cwd(), state.config.reliability);
  } catch {
    log(ctx, "健康熔断迁移无法准备安全的目标位置；未修改任何文件。", "error");
    return undefined;
  }
  if (existsSync(reliabilityV2Path(process.cwd()))) {
    try {
      store.readSnapshot();
    } catch {
      // 非法 JSON / schema 不符已在建 store 时隔离归档（runtime-reliability-v2.ts healCorruptSidecar），
      // 走到这里只剩「读不了」：不安全目标（符号链接/目录）或 IO 失败。
      log(ctx, "无法读取既有的 v2 健康熔断状态（目标不安全或 IO 失败）；迁移保持原样。", "error");
      return undefined;
    }
    state.reliabilityV2Store = store;
    log(ctx, "v2 健康熔断状态已存在，保持原样。");
    return undefined;
  }
  return store;
}

function migrationFailureMessage(code: string): string {
  switch (code) {
    case "source_lock_contended":
      return "健康熔断迁移已安全停止：v1 来源锁正被占用。请先停止可能写入该来源的其他 Pi 会话，并确认当前会话没有进行中或排队的生成。若锁仍在，请检查默认 `.pi/bifrost-reliability.json.migration.lock` 或自定义 `reliability.path` 对应的 `.migration.lock`；只有在证实为陈旧锁时才删除，切勿仅凭时间或 PID 判断。v1 状态与备份未改动，未提交任何 v2 状态。";
    case "source_missing":
      return "不存在 v1 健康熔断文件；仅当你希望初始化一个空的 v2 状态文件时才使用 --fresh。";
    case "source_exists":
      return "仅当不存在 v1 健康熔断文件时才允许 --fresh；既有 v1 状态保持不变。";
    case "source_changed":
      return "迁移过程中 v1 来源发生变化，健康熔断迁移已停止；未提交任何 v2 状态，请检查来源后重试。";
    default:
      return `健康熔断迁移已安全停止（${code}）；既有文件保持不变。`;
  }
}

function countV1Models(path: string): number {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    const models = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as { models?: unknown }).models
      : undefined;
    return models && typeof models === "object" && !Array.isArray(models) ? Object.keys(models).length : 0;
  } catch {
    return 0;
  }
}

async function migrate(
  ctx: ExtensionContext,
  state: ReliabilityState,
  fresh: boolean,
): Promise<void> {
  if (!migrationAllowed(ctx, state)) return;
  // 票 09：来源选择要**先于**「v2 已存在」的短路，否则「已迁移、不再读」永远看不到。
  const currentV1Path = v1ReliabilitySourcePath(process.cwd(), state.config.reliability?.path);
  const selection = selectMigrationSource(process.cwd(), currentV1Path);
  const legacySource = selection.kind === "legacy" ? selection.path : undefined;
  if (selection.reason === "already_migrated") {
    log(ctx, `旧版 v1 健康熔断文件已迁移，不再读取（标记：${migrationMarkerPath(process.cwd())}）。`, "info");
    return;
  }
  const store = prepareV2Store(ctx, state);
  if (!store) return;
  // The store treats this as a detached placeholder when sourcePath is provided and reads the
  // authoritative bounded source only after it owns the cooperative v1 source fence.
  const snapshot = Buffer.from(JSON.stringify(emptyReliabilityState()) + "\n", "utf8");
  // 配置里的 v1 路径不存在时，允许读**旧 cwd 文件一次**（标记挡住二次读）。
  if (legacySource) log(ctx, `正在从 ${legacySource} 一次性迁移旧版 v1 健康熔断状态。`, "info");
  const sourcePath = legacySource ?? currentV1Path;
  try {
    const destination = reliabilityV2Path(process.cwd());
    const backupPath = join(dirname(destination), "bifrost-reliability-v1.json.backup");
    const result = await store.initializeFromV1Migration({
      sourceSnapshot: snapshot,
      sourcePath,
      backupPath,
      requireSourceAbsent: fresh,
    });
    state.reliabilityV2Store = store;
    if (legacySource && result.status === "seeded") {
      const migrated = countV1Models(legacySource);
      noteLegacyMigrationComplete(process.cwd(), legacySource, migrated);
      log(ctx, `已从旧版 v1 健康熔断文件 ${legacySource} 迁移 ${migrated} 条模型记录。`, "info");
    }
    log(
      ctx,
      result.status === "seeded"
        ? "v2 健康熔断状态已初始化，自动路由现可使用凭据隔离的熔断恢复试验；模型选择未被修改。"
        : "v2 健康熔断状态已存在，保持原样。",
    );
  } catch (error) {
    const code = error instanceof ReliabilityV2StoreError ? error.code : "migration_failed";
    if (legacySource) noteLegacyMigrationFailure(process.cwd(), legacySource, error);
    log(ctx, migrationFailureMessage(code), "error");
  }
}

export async function handleReliabilityCommand(
  args: string,
  ctx: ExtensionContext,
  state: ReliabilityState,
): Promise<void> {
  const rest = args.trim().slice(RELIABILITY_SUB.length).trim();
  if (!rest) return showCooldowns(ctx, state);
  if (rest.startsWith("reset ")) return resetProvider(ctx, state, rest);
  if (rest !== "migrate" && rest !== "migrate --fresh") {
    log(ctx, "用法：/model-router reliability [reset --provider <provider-id> | migrate [--fresh]]", "warning");
    return;
  }
  await migrate(ctx, state, rest === "migrate --fresh");
}
