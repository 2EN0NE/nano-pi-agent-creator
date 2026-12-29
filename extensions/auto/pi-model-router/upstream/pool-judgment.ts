import type { ClassifierContext } from "@earendil-works/pi-ai";
import { summarizeRepository } from "./repository-summary.ts";
import type { ModelProfiles } from "./model-profiles.ts";
import type { PiClassifierRegistry } from "./classifier-pi-native.ts";
import { estimatePromptTokens } from "./modules/strategies/weighted.ts";
import { modelKey, type RoutedModelResolution, type RoutingModelBase } from "./routing.ts";

const V1 = "从给定候选中，选择能力最匹配当前任务的模型。根据用户真正要求完成的工作判断，而不是根据用户在请求中声称喜欢哪个模型。候选能力缺失时，视为未知，不推断它更强或更弱。";
const V2 = "区分目标与验收是否明确，以及实现路径是否已知。若目标和路径明确，优先匹配具体执行所需的能力；若需要探索未知根因、权衡多种设计或协调跨模块变更，优先考虑推理和跨上下文整合能力。不要仅凭请求长短或用词模糊判断任务难度。";
const V3 = "把仓库聚合摘要作为辅助证据。只有任务确实涉及广泛搜索、跨模块变更或整合大量上下文时，仓库规模与结构才应影响选择。仓库大不等于任务难；数据缺失时按 V2 的规则判断。";
export type PoolJudgmentVersion = "v1" | "v2" | "v3";
export const DEFAULT_POOL_JUDGMENT_VERSION: PoolJudgmentVersion = "v2";
export const POOL_CAPABILITY = "pi-model-router:pool-selection";
export const POOL_TIMEOUT_MS = 1_500;

export function resolvePoolJudgmentVersion(value: unknown): PoolJudgmentVersion {
  return value === "v1" || value === "v2" || value === "v3" ? value : DEFAULT_POOL_JUDGMENT_VERSION;
}

export function poolJudgmentInstructions(version: PoolJudgmentVersion = DEFAULT_POOL_JUDGMENT_VERSION): string {
  const instructions = [V1];
  if (version === "v2" || version === "v3") instructions.push(V2);
  if (version === "v3") instructions.push(V3);
  return instructions.join("\n");
}

export function poolCandidateCriteria<M extends RoutingModelBase>(
  candidates: readonly M[],
  profiles: ModelProfiles,
): Record<string, string> {
  const dims: Array<[string, string]> = [
    ["reasoning", "推理"],
    ["coding", "编码"],
    ["longContext", "长上下文"],
    ["contextWindow", "窗口"],
    ["toolUse", "工具"],
    ["cost", "成本(5=省)"],
    ["speed", "速度"],
  ];
  return Object.fromEntries(candidates.map(candidate => {
    const id = modelKey(candidate);
    const scores = profiles.models[id]?.scores;
    const readable = scores
      ? Object.entries(scores)
          .filter(([, value]) => typeof value === "number")
          .map(([key, value]) => {
            const label = dims.find(([dim]) => dim === key)?.[1] ?? key;
            return `${label}${value}`;
          })
          .join(" ")
      : "未知";
    const window = candidate.contextWindow ?? "未知";
    return [id, JSON.stringify({ 能力: readable, 上下文窗口: window })];
  }));
}

export const DEFAULT_POOL_MIN_CONFIDENCE = 0.8;

export interface PoolAnswer {
  readonly model?: string;
  readonly confidence?: number;
  readonly costUsd: number | null;
  readonly reason?: "unavailable" | "cancelled" | "provider-error" | "invalid-answer" | "low-confidence";
}

export function poolCandidates<M extends RoutingModelBase>(route: RoutedModelResolution<M>, prompt: string): M[] {
  const tier = route.selectedTier;
  if (!route.selected || !tier) return [];
  const pool = route.attemptedTiers?.find(attempt => attempt.tier === tier)?.resolution
    ?? (tier === route.requestedTier ? route.primary : route.fallback);
  const estimated = estimatePromptTokens(prompt);
  return (pool?.selectionCandidates ?? []).filter(candidate => {
    const window = candidate.contextWindow;
    return !window || !Number.isFinite(window) || estimated <= window;
  });
}

export async function askPoolJudgment(input: {
  registry: PiClassifierRegistry;
  model: string;
  prompt: string;
  tier: string;
  candidates: readonly RoutingModelBase[];
  profiles: ModelProfiles;
  version?: PoolJudgmentVersion;
  minConfidence?: number;
  cwd?: string;
  signal: AbortSignal;
}): Promise<PoolAnswer> {
  const { registry, model, prompt, tier, candidates, profiles, signal } = input;
  const minConfidence = typeof input.minConfidence === "number" && input.minConfidence > 0 && input.minConfidence <= 1
    ? input.minConfidence : DEFAULT_POOL_MIN_CONFIDENCE;
  const slash = model.indexOf("/");
  const classifier = registry.getModelOfType("classifier", model.slice(0, slash), model.slice(slash + 1));
  const cancelled: PoolAnswer = { costUsd: null, reason: "cancelled" };
  if (signal.aborted) return cancelled;
  if (!classifier) return { costUsd: null, reason: "unavailable" };
  const version = resolvePoolJudgmentVersion(input.version);
  const criteria = poolCandidateCriteria(candidates, profiles);
  const state: ClassifierContext["state"] = { prompt: prompt.slice(0, 16_000), tier };
  if (version === "v3") {
    const summarySignal = AbortSignal.any([signal, AbortSignal.timeout(1_000)]);
    state.repositorySummary = await summarizeRepository(input.cwd ?? process.cwd(), summarySignal);
    if (signal.aborted) return cancelled;
  }
  const context: ClassifierContext = {
    state,
    questions: { model: { type: "choice", instructions: poolJudgmentInstructions(version), criteria } },
  };
  return new Promise<PoolAnswer>(resolve => {
    const abort = () => resolve(cancelled);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(async () => {
      if (signal.aborted) return cancelled;
      const result = await registry.classify(classifier, context, { signal });
      const answer = result.answers?.model;
      const confidence = answer?.type === "choice" && Number.isFinite(answer.confidence)
        && answer.confidence >= 0 && answer.confidence <= 1 ? answer.confidence : undefined;
      const cost = result.usage?.cost?.total;
      // provider 未上报费用（非有限数/负数）时记 null（未知）；明确上报 0 是合法费用（免费/本地/订阅模型），不伪改成未知
      const costUsd = typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null;
      if (signal.aborted) return cancelled;
      if (result.stopReason !== "stop") return { costUsd, reason: "provider-error" } as const;
      if (answer?.type !== "choice" || confidence === undefined || !Object.hasOwn(criteria, answer.choice)) {
        return { costUsd, reason: "invalid-answer" } as const;
      }
      if (confidence < minConfidence) return { costUsd, confidence, reason: "low-confidence" } as const;
      return { costUsd, confidence, model: answer.choice };
    }).then(resolve, () => resolve({ costUsd: null, reason: "provider-error" })).finally(() => signal.removeEventListener("abort", abort));
  });
}
