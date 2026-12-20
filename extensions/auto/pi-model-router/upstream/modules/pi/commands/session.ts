import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BifrostState } from "../state.ts";
import { clearBifrostWidgets, log, syncBifrostModeStatus } from "./host-ops.ts";
import { presetTakesOverModel } from "../../../preset-bridge.ts";
import { writeOptIn } from "../../../opt-in.ts";
import { recordStateTransition, resetStateTransitions } from "../../../router-decisions.ts";
import { modelKey } from "../../../routing.ts";

// Pi adapter handlers for the session mode commands (/model-router on|off|pin|unpin).
// They own the host effects: manual-control attribution, virtual-model
// hand-off, mode persistence, footer status and output widgets. Routing policy
// and state ownership stay with BifrostState and its existing owners.

function requestedModelOf(ctx: ExtensionContext): string | undefined {
  return ctx.model ? modelKey(ctx.model) : undefined;
}

export function handleModeOn(ctx: ExtensionContext, state: BifrostState): void {
  state.onManualControl?.(ctx.sessionManager, "on");
  state.enabled = true;
  writeOptIn(true);
  resetStateTransitions(["not-opted-in", "disabled"]);
  state.saveModeState();
  syncBifrostModeStatus(ctx, state);
  clearBifrostWidgets(ctx);
  log(ctx, "Bifrost enabled");
}

export async function handleModeOff(ctx: ExtensionContext, state: BifrostState): Promise<void> {
  if (state.selectPhysicalFromVirtual && !(await state.selectPhysicalFromVirtual(ctx))) return;
  state.onManualControl?.(ctx.sessionManager, "off");
  state.enabled = false;
  writeOptIn(false);
  recordStateTransition("disabled", { requestedModel: requestedModelOf(ctx) });
  state.saveModeState();
  syncBifrostModeStatus(ctx, state);
  clearBifrostWidgets(ctx);
  log(ctx, "Bifrost disabled");
}

export async function handleModePin(ctx: ExtensionContext, state: BifrostState): Promise<void> {
  // ADR-0171 D4：preset 声明 model 时模型由 preset 决定，pin 必须被拒且不改模型。
  const preset = presetTakesOverModel();
  if (preset) {
    log(ctx, `Pin refused: preset「${preset.label ?? preset.name}」declares model; routing stepped aside`, "warning");
    return;
  }
  if (state.selectPhysicalFromVirtual && !(await state.selectPhysicalFromVirtual(ctx))) return;
  state.onManualControl?.(ctx.sessionManager, "pin");
  state.pinned = true;
  recordStateTransition("pinned", { requestedModel: requestedModelOf(ctx) });
  syncBifrostModeStatus(ctx, state);
  clearBifrostWidgets(ctx);
  log(ctx, "Bifrost pinned");
}

export function handleModeUnpin(ctx: ExtensionContext, state: BifrostState): void {
  state.onManualControl?.(ctx.sessionManager, "unpin");
  state.pinned = false;
  resetStateTransitions(["pinned"]);
  syncBifrostModeStatus(ctx, state);
  clearBifrostWidgets(ctx);
  log(ctx, "Bifrost unpinned");
}
