/**
 * [pi-model-router patch-35] 内建 `weighted` 策略（ADR-0168 D4–D6）。
 *
 * 纯函数：不读写文件、不发网络请求。总分 = Σ(评分ᵢ × 权重ᵢ) / Σ(权重ᵢ)，
 * 权重 = 档位基础权重 + 命中 promptSignals 的 boost；同分按候选池顺序；
 * 未评分模型按各维中性 3；上下文窗口未知不硬过滤，全部超窗时回退原池并留下标记。
 */
import {
  MODEL_PROFILE_DIMENSIONS,
  emptyWeightScores,
  matchedPromptBoosts,
  scoresForModel,
  weightsForTier,
  type DimensionScores,
  type ModelProfiles,
} from "../../model-profiles.ts";

export const PROMPT_TOKEN_OVERHEAD_RATIO = 0.1;
export const PROMPT_TOKEN_RESERVE = 1024;

export interface WeightedCandidate {
  readonly provider: string;
  readonly id: string;
  readonly contextWindow: number;
}

export interface WeightedSelectionOptions<M extends WeightedCandidate> {
  readonly tier: string;
  readonly prompt?: string;
  readonly profiles: ModelProfiles;
  readonly keyOf?: (model: M) => string;
}

export interface WeightedSelectionRecord {
  readonly strategy: "weighted";
  readonly tier: string;
  readonly weights: DimensionScores;
  readonly boosts: DimensionScores;
  readonly scores: Record<string, DimensionScores>;
  readonly contextWindowFallback?: boolean;
  readonly estimatedPromptTokens?: number;
}

export interface WeightedSkippedCandidate {
  readonly model: string;
  readonly reason: "context_window" | "weighted_score";
  readonly evidence: string;
}

export interface WeightedSelectionResult<M extends WeightedCandidate> {
  readonly selected: M | undefined;
  readonly skipped: WeightedSkippedCandidate[];
  readonly selection: WeightedSelectionRecord;
}

export function defaultCandidateKey(model: WeightedCandidate): string {
  return `${model.provider}/${model.id}`;
}

/**
 * 保守 token 估算：按字符数一半作为基数，再预留 10% 与 1024 tokens 输出/系统开销。
 * 口径固定在此，决策记录/测试与 preview 共用同一函数。
 */
export function estimatePromptTokens(prompt: string): number {
  const chars = [...prompt].length;
  const base = Math.ceil(chars / 2);
  return Math.ceil(base * (1 + PROMPT_TOKEN_OVERHEAD_RATIO)) + PROMPT_TOKEN_RESERVE;
}

function effectiveWeights(base: DimensionScores, boosts: DimensionScores): DimensionScores {
  const result = { ...base };
  for (const dim of MODEL_PROFILE_DIMENSIONS) result[dim] = base[dim] + boosts[dim];
  return result;
}

export function weightedTotal(scores: DimensionScores, weights: DimensionScores): number | undefined {
  let sum = 0;
  let totalWeight = 0;
  for (const dim of MODEL_PROFILE_DIMENSIONS) {
    sum += scores[dim] * weights[dim];
    totalWeight += weights[dim];
  }
  if (totalWeight <= 0) return undefined;
  return sum / totalWeight;
}

export function selectWeightedModel<M extends WeightedCandidate>(
  candidates: readonly M[],
  options: WeightedSelectionOptions<M>,
): WeightedSelectionResult<M> {
  const keyOf = options.keyOf ?? defaultCandidateKey;
  const baseWeights = weightsForTier(options.profiles, options.tier);
  const prompt = options.prompt ?? "";
  const matched = matchedPromptBoosts(prompt, options.profiles.promptSignals);
  const weights = effectiveWeights(baseWeights, matched.boosts);

  const scores: Record<string, DimensionScores> = {};
  const knownWindow = new Map<string, number>();
  for (const candidate of candidates) {
    const key = keyOf(candidate);
    scores[key] = scoresForModel(options.profiles, key).scores;
    const window = candidate.contextWindow;
    if (typeof window === "number" && Number.isFinite(window) && window > 0) knownWindow.set(key, window);
  }

  const estimatedPromptTokens = options.prompt !== undefined ? estimatePromptTokens(prompt) : undefined;
  const windowExcluded = new Map<string, string>();
  if (estimatedPromptTokens !== undefined) {
    for (const candidate of candidates) {
      const key = keyOf(candidate);
      const window = knownWindow.get(key);
      if (window === undefined) continue;
      if (estimatedPromptTokens > window) {
        windowExcluded.set(key, `prompt≈${estimatedPromptTokens} > window ${window}`);
      }
    }
  }

  let eligible = candidates.filter((candidate) => !windowExcluded.has(keyOf(candidate)));
  const contextWindowFallback = eligible.length === 0 && candidates.length > 0;
  if (contextWindowFallback) eligible = [...candidates];

  const totals = new Map<string, number | undefined>();
  for (const candidate of eligible) {
    const key = keyOf(candidate);
    totals.set(key, weightedTotal(scores[key]!, weights));
  }

  let selected: M | undefined;
  let bestKey: string | undefined;
  let bestTotal: number | undefined;
  for (const candidate of eligible) {
    const key = keyOf(candidate);
    const total = totals.get(key);
    if (selected === undefined) {
      selected = candidate;
      bestKey = key;
      bestTotal = total;
      continue;
    }
    if (total !== undefined && bestTotal !== undefined && total > bestTotal) {
      selected = candidate;
      bestKey = key;
      bestTotal = total;
    } else if (total !== undefined && bestTotal === undefined) {
      selected = candidate;
      bestKey = key;
      bestTotal = total;
    }
  }

  const skipped: WeightedSkippedCandidate[] = [];
  // 回退时（全部超窗）没有候选被窗口剔除：它们全部进了加权打分，只能记 `weighted_score`。
  // 两段循环同时跑会给同一模型写两条互相矛盾的 skipped 记录。
  if (!contextWindowFallback) {
    for (const candidate of candidates) {
      const key = keyOf(candidate);
      const windowEvidence = windowExcluded.get(key);
      if (windowEvidence !== undefined && key !== bestKey) {
        skipped.push({ model: key, reason: "context_window", evidence: windowEvidence });
      }
    }
  }
  for (const candidate of eligible) {
    const key = keyOf(candidate);
    if (key === bestKey) continue;
    const total = totals.get(key);
    if (total === undefined || bestTotal === undefined) continue;
    skipped.push({
      model: key,
      reason: "weighted_score",
      // 同分按池序保留前者：写成 `3.5 < 3.5` 会得到自相矛盾的审计字段。
      evidence:
        total === bestTotal
          ? `${total.toFixed(1)} tied with ${bestKey} (pool order)`
          : `${total.toFixed(1)} < ${bestTotal.toFixed(1)}`,
    });
  }

  const selection: WeightedSelectionRecord = {
    strategy: "weighted",
    tier: options.tier,
    weights: baseWeights,
    boosts: { ...matched.boosts },
    scores,
    ...(contextWindowFallback ? { contextWindowFallback: true } : {}),
    ...(estimatedPromptTokens !== undefined ? { estimatedPromptTokens } : {}),
  };
  return { selected, skipped, selection };
}

export function emptyWeightSelectionRecord(tier: string): WeightedSelectionRecord {
  return {
    strategy: "weighted",
    tier,
    weights: emptyWeightScores(0),
    boosts: emptyWeightScores(0),
    scores: {},
  };
}
