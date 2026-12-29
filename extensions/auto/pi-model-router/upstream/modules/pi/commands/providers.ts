import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { uiBusy, uiDone, uiOutput } from "./host-ops.ts";

// Pi adapter handler for /model-router providers: a read-only model-registry query
// rendered through the host output helpers. No routing or session-state effect.

export function handleProviders(ctx: ExtensionContext): void {
  uiBusy(ctx, "正在加载供应商…");
  const available = ctx.modelRegistry.getAvailable();
  const counts = new Map<string, number>();
  for (const m of available) {
    counts.set(m.provider, (counts.get(m.provider) ?? 0) + 1);
  }
  uiDone(ctx);
  uiOutput(ctx, [
    "可用供应商：",
    ...Array.from(counts.entries()).map(
      ([provider, count]) => `  ${provider}：${count} 个模型`,
    ),
  ]);
}
