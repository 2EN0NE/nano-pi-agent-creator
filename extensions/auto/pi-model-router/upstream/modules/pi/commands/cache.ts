import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BifrostState } from "../state.ts";
import { log } from "./host-ops.ts";
import {
  cachePath,
  loadCache,
  saveCache,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_THRESHOLD,
} from "../../../cache.ts";

// Pi adapter handlers for the classification cache commands
// (/model-router cache stats | clear). They own the host filesystem and session
// cache-state effects; cache policy and storage stay with the cache owner.

export function handleCacheStats(ctx: ExtensionContext, state: BifrostState): void {
  const path = cachePath(process.cwd(), state.config.cache?.path);
  const entries = loadCache(path);
  log(
    ctx,
    `分类缓存：${entries.length} 条（上限 ${state.config.cache?.maxEntries ?? DEFAULT_MAX_ENTRIES}，保留 ${state.config.cache?.ttlHours ?? 720} 小时，阈值 ${state.config.cache?.threshold ?? DEFAULT_THRESHOLD}）`,
  );
}

export function handleCacheClear(ctx: ExtensionContext, state: BifrostState): void {
  const path = cachePath(process.cwd(), state.config.cache?.path);
  saveCache(path, []);
  state.cacheEntries = [];
  state.invalidatePipeline();
  log(ctx, "分类缓存已清空");
}
