/**
 * [pi-model-router patch-37] 模型型分类器「是否真的模型接管」的共享纯函数（ADR-0168 D9/D10）。
 *
 * 面板分类器页、状态视图与 /ui-decision 能力位必须用同一判定，不得只看 config.classifier.enabled。
 */
import type { ClassifierEnablement } from "./runtime-state.ts";

export type ClassifierTakeoverReason =
  | "model"
  | "router_off"
  | "config_off"
  | "legacy_conflict"
  | "runtime_state_invalid"
  | "session_off"
  | "config_error"
  | "backend_unavailable";

export interface ClassifierTakeoverFacts {
  readonly routerEnabled: boolean;
  readonly configuredEnabled: boolean;
  readonly enablement: Pick<ClassifierEnablement, "enabled" | "source" | "legacyConflict" | "runtimeStateIssue">;
  readonly backend: string;
  readonly configErrors: readonly string[];
  readonly backendAvailable: boolean;
}

export interface ClassifierTakeoverResult {
  readonly modelTakeover: boolean;
  readonly reason: ClassifierTakeoverReason;
  /** 状态视图用的短句（关/开 + 原因）。 */
  readonly stateLabel: string;
  /** 分类器页/总控用的接管标签（只有 model 才是「模型接管」）。 */
  readonly label: string;
}

const REASON_TEXT: Record<ClassifierTakeoverReason, string> = {
  model: "模型接管",
  router_off: "路由已关闭",
  config_off: "配置关闭",
  legacy_conflict: "旧状态冲突",
  runtime_state_invalid: "运行态不可读",
  session_off: "会话关闭",
  config_error: "配置不完整",
  backend_unavailable: "后端不可用",
};

export function resolveClassifierTakeover(facts: ClassifierTakeoverFacts): ClassifierTakeoverResult {
  const { enablement } = facts;
  let reason: ClassifierTakeoverReason;
  if (enablement.source === "runtime-state-invalid" || enablement.runtimeStateIssue) {
    reason = "runtime_state_invalid";
  } else if (!enablement.enabled) {
    if (enablement.source === "legacy-conflict" || enablement.legacyConflict) reason = "legacy_conflict";
    else if (enablement.source === "session") reason = "session_off";
    // 其余（`source: "configuration"`）= 配置侧关闭；`enablement` 是生效判定，
    // 与 `configuredEnabled` 重复判一次只会得到同一个 `config_off`（原实现两个分支同值）。
    else reason = "config_off";
  } else if (facts.configErrors.length > 0) {
    reason = "config_error";
  } else if (!facts.backendAvailable) {
    reason = "backend_unavailable";
  } else if (!facts.routerEnabled) {
    reason = "router_off";
  } else {
    reason = "model";
  }
  const modelTakeover = reason === "model";
  const detail = REASON_TEXT[reason];
  return {
    modelTakeover,
    reason,
    stateLabel: modelTakeover ? `开（${detail}）` : `关（${detail}）`,
    label: modelTakeover ? "模型接管" : `未接管（${detail}）`,
  };
}
