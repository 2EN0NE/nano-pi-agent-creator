import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { REGISTRY_REFRESH_TTL_MS } from "./registry-refresh.ts";

export { REGISTRY_REFRESH_TTL_MS };

export interface RegistryRefreshState {
  lastRegistryRefreshAt?: number;
  forceRegistryRefresh?: boolean;
}

export interface BifrostModeState {
  enabled: boolean;
  pinned: boolean;
  classifierEnabled: boolean;
  economicMode?: "observe" | "policy";
  economicPolicyValid?: boolean;
  /** 当日预算护栏已触发软降档（ADR-0193 D2 状态栏可见降档提示） */
  budgetDegraded?: boolean;
}

export function shouldRefreshRegistry(
  state: RegistryRefreshState,
  now = Date.now(),
  ttlMs = REGISTRY_REFRESH_TTL_MS,
): boolean {
  if (state.forceRegistryRefresh) return true;
  if (state.lastRegistryRefreshAt === undefined) return true;
  return now - state.lastRegistryRefreshAt >= ttlMs;
}

function statusText(ctx: ExtensionContext, tone: "dim" | "accent" | "success" | "warning" | "error", message: string): string {
  // [pi-model-router patch-2] 本仓 TUI 硬规范：状态栏文本必须以 `| <key>:` 开头，
  // 且不得使用宽度不确定的符号（`●` 属 ambiguous width）。语义色只作用在值上。
  const textColor = tone === "success"
    ? "success"
    : tone === "warning"
      ? "warning"
      : tone === "error"
        ? "error"
        : tone === "accent"
          ? "accent"
          : "dim";

  return `| ${ctx.ui.theme.fg("dim", "router:")}${ctx.ui.theme.fg(textColor, message)}`;
}

export function setBifrostStatus(
  ctx: ExtensionContext,
  message?: string,
  tone: "dim" | "accent" | "success" | "warning" | "error" = "dim",
): void {
  if (!ctx.hasUI) return;
  if (!message) {
    ctx.ui.setStatus("router", undefined);
    return;
  }

  const text = statusText(ctx, tone, message);
  ctx.ui.setStatus("router", text);
}

export function setBifrostWorkingMessage(ctx: ExtensionContext, message?: string): void {
  if (!ctx.hasUI) return;
  ctx.ui.setWorkingMessage(message);
}

function economicStatus(state: BifrostModeState): string {
  return state.economicMode ? ` · reserve ${state.economicMode}` : "";
}

function modeLabel(state: BifrostModeState): { tone: "warning" | "success" | "error"; text: string } {
  if (!state.enabled) return { tone: "warning", text: "off" };
  if (state.pinned) return { tone: "warning", text: "pinned" };
  if (state.economicPolicyValid === false) return { tone: "error", text: "routing policy invalid" };
  const reserve = economicStatus(state);
  const budget = state.budgetDegraded ? " · 预算降档" : "";
  if (!state.classifierEnabled) return { tone: "warning", text: `on · classifier off${reserve}${budget}` };
  return { tone: "success", text: `on${reserve}${budget}` };
}

export function setBifrostModeStatus(ctx: ExtensionContext, state: BifrostModeState): void {
  if (!ctx.hasUI) return;

  const label = modeLabel(state);
  const text = statusText(ctx, label.tone, label.text);
  ctx.ui.setStatus("router", text);
}
