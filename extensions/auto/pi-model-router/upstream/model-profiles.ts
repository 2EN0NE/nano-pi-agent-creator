/**
 * [pi-model-router patch-34] 离线模型评分档案（ADR-0168 D2/D3/D6）。
 *
 * 事实源：用户级 `extensions-data/pi-model-router/model-profiles.json`（version 1，不设项目级覆盖）。
 * 7 维 1–5 评分按模型键（`provider/id`）全局保存；档位权重 0–5 整数；内置 promptSignals 可开关/调 boost。
 * 文件损坏/缺字段/越界时读取侧按默认/中性 3 处理而不抛错（ADR-0168 D2）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { logWarn } from "./logging.ts";
import { routerConfigFiles } from "./router-paths.ts";

export const MODEL_PROFILE_DIMENSIONS = [
  "reasoning",
  "coding",
  "longContext",
  "contextWindow",
  "toolUse",
  "cost",
  "speed",
] as const;

export type ModelProfileDimension = (typeof MODEL_PROFILE_DIMENSIONS)[number];
export type DimensionScores = Record<ModelProfileDimension, number>;

export const DIMENSION_LABELS: Record<ModelProfileDimension, string> = {
  reasoning: "推理",
  coding: "编码",
  longContext: "长上下文·大海捞针",
  contextWindow: "上下文窗口",
  toolUse: "工具调用·指令遵循",
  cost: "成本",
  speed: "速度",
};

export const PROMPT_SIGNAL_MATCHES = ["code", "long_context", "short_query"] as const;
export type PromptSignalMatch = (typeof PROMPT_SIGNAL_MATCHES)[number];

export interface PromptSignal {
  id: string;
  label: string;
  enabled: boolean;
  match: PromptSignalMatch;
  boost: DimensionScores;
}

export interface ModelProfileEntry {
  scores: DimensionScores;
  note?: string;
  updatedAt: string;
}

export interface TierWeightEntry {
  weights: DimensionScores;
}

export interface ModelProfiles {
  version: 1;
  dimensions: readonly ModelProfileDimension[];
  models: Record<string, ModelProfileEntry>;
  tiers: Record<string, TierWeightEntry>;
  promptSignals: PromptSignal[];
}

export const DEFAULT_MODEL_SCORE = 3;

const NEUTRAL_WEIGHTS: DimensionScores = Object.freeze({
  reasoning: 3,
  coding: 3,
  longContext: 3,
  contextWindow: 3,
  toolUse: 3,
  cost: 3,
  speed: 3,
}) as DimensionScores;

export const DEFAULT_WEIGHT_TEMPLATES: Readonly<Record<string, DimensionScores>> = Object.freeze({
  quick: Object.freeze({
    reasoning: 2,
    coding: 2,
    longContext: 1,
    contextWindow: 1,
    toolUse: 2,
    cost: 5,
    speed: 5,
  }) as DimensionScores,
  // general 默认偏成本/速度（ADR-0168 D4 部分修订 2026-12-27：避免与 frontier criteria 逐字相同）。
  general: Object.freeze({
    reasoning: 2,
    coding: 3,
    longContext: 3,
    contextWindow: 3,
    toolUse: 4,
    cost: 5,
    speed: 4,
  }) as DimensionScores,
  frontier: Object.freeze({
    reasoning: 5,
    coding: 5,
    longContext: 4,
    contextWindow: 4,
    toolUse: 4,
    cost: 1,
    speed: 2,
  }) as DimensionScores,
});

export function defaultPromptSignals(): PromptSignal[] {
  return [
    {
      id: "code",
      label: "代码/调试",
      enabled: true,
      match: "code",
      boost: { ...NEUTRAL_WEIGHTS, reasoning: 0, coding: 2, longContext: 0, contextWindow: 0, toolUse: 0, cost: 0, speed: 0 },
    },
    {
      id: "long-context",
      label: "长文/大海捞针",
      enabled: true,
      match: "long_context",
      boost: { ...NEUTRAL_WEIGHTS, reasoning: 0, coding: 0, longContext: 2, contextWindow: 1, toolUse: 0, cost: 0, speed: 0 },
    },
    {
      id: "short-query",
      label: "简短问答",
      enabled: true,
      match: "short_query",
      boost: { ...NEUTRAL_WEIGHTS, reasoning: 0, coding: 0, longContext: 0, contextWindow: 0, toolUse: 0, cost: 1, speed: 1 },
    },
  ];
}

export function emptyWeightScores(value = 0): DimensionScores {
  return {
    reasoning: value,
    coding: value,
    longContext: value,
    contextWindow: value,
    toolUse: value,
    cost: value,
    speed: value,
  };
}

export function neutralModelScores(): DimensionScores {
  return { ...NEUTRAL_WEIGHTS };
}

export function defaultWeightsForTier(tier: string): DimensionScores {
  const template = DEFAULT_WEIGHT_TEMPLATES[tier];
  return template ? { ...template } : { ...NEUTRAL_WEIGHTS };
}

export function emptyProfiles(): ModelProfiles {
  return {
    version: 1,
    dimensions: [...MODEL_PROFILE_DIMENSIONS],
    models: {},
    tiers: {},
    promptSignals: defaultPromptSignals(),
  };
}

export function modelProfilesPath(cwd = process.cwd()): string {
  const files = routerConfigFiles(cwd);
  return join(dirname(files.userFile), "model-profiles.json");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validScore(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function normalizeScores(raw: unknown, fallback: DimensionScores, min: number, max: number): DimensionScores {
  const source = isPlainRecord(raw) ? raw : {};
  const scores = { ...fallback };
  for (const dim of MODEL_PROFILE_DIMENSIONS) {
    if (validScore(source[dim], min, max)) scores[dim] = source[dim] as number;
  }
  return scores;
}

function normalizeSignal(raw: unknown, fallback: PromptSignal): PromptSignal {
  if (!isPlainRecord(raw)) return { ...fallback, boost: { ...fallback.boost } };
  const match = typeof raw.match === "string" && (PROMPT_SIGNAL_MATCHES as readonly string[]).includes(raw.match)
    ? (raw.match as PromptSignalMatch)
    : fallback.match;
  return {
    id: typeof raw.id === "string" && raw.id.length > 0 ? raw.id : fallback.id,
    label: typeof raw.label === "string" && raw.label.length > 0 ? raw.label : fallback.label,
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : fallback.enabled,
    match,
    boost: normalizeScores(raw.boost, emptyWeightScores(0), 0, 5),
  };
}

/** 读取并宽容归一化；文件不存在返回空档案；损坏不抛错但**必须告警**（ADR-0168 D2 容错 ≠ 静默）。 */
export function loadModelProfiles(cwd = process.cwd()): ModelProfiles {
  const file = modelProfilesPath(cwd);
  if (!existsSync(file)) return emptyProfiles();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    logWarn(
      `[bifrost] model profiles ${file} could not be parsed (${
        error instanceof Error ? error.message : String(error)
      }); reading as empty profiles — 评分/权重回落中性默认，保存前会拒绝覆盖该文件`,
    );
    return emptyProfiles();
  }
  if (!isPlainRecord(parsed)) {
    logWarn(`[bifrost] model profiles ${file} is not a JSON object; reading as empty profiles`);
    return emptyProfiles();
  }
  const profiles = emptyProfiles();
  if (isPlainRecord(parsed.models)) {
    for (const [key, value] of Object.entries(parsed.models)) {
      if (!isPlainRecord(value)) continue;
      const scores = isPlainRecord(value.scores)
        ? normalizeScores(value.scores, neutralModelScores(), 1, 5)
        : neutralModelScores();
      const entry: ModelProfileEntry = {
        scores,
        updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : new Date(0).toISOString(),
      };
      if (typeof value.note === "string" && value.note.trim().length > 0) entry.note = value.note;
      profiles.models[key] = entry;
    }
  }
  if (isPlainRecord(parsed.tiers)) {
    for (const [tier, value] of Object.entries(parsed.tiers)) {
      if (!isPlainRecord(value)) continue;
      const weights = normalizeScores(value.weights, defaultWeightsForTier(tier), 0, 5);
      if (Object.values(weights).every((score) => score === 0)) continue;
      profiles.tiers[tier] = { weights };
    }
  }
  if (Array.isArray(parsed.promptSignals)) {
    // 内置 3 条按 id 归一化；**其余 id 原样保留**——`validateModelProfiles` 允许自定义 signal，
    // 这里丢掉就等于「读一次 → 任意保存（如改一条评分）把用户条目永久写没」。
    // 保留的前提是形态可用（id 唯一 + match 受支持）；不可用的点名告警后丢弃，不静默。
    const builtin = defaults();
    const builtinIds = new Set(builtin.map((signal) => signal.id));
    const byId = new Map<string, unknown>();
    for (const item of parsed.promptSignals) {
      if (isPlainRecord(item) && typeof item.id === "string") byId.set(item.id, item);
    }
    const kept: PromptSignal[] = builtin.map((fallback) => normalizeSignal(byId.get(fallback.id), fallback));
    const seen = new Set(kept.map((signal) => signal.id));
    for (const item of parsed.promptSignals) {
      if (!isPlainRecord(item) || typeof item.id !== "string" || builtinIds.has(item.id) || seen.has(item.id)) continue;
      const match = typeof item.match === "string" && (PROMPT_SIGNAL_MATCHES as readonly string[]).includes(item.match)
        ? (item.match as PromptSignalMatch)
        : undefined;
      if (match === undefined) {
        logWarn(
          `[bifrost] model profiles promptSignal ${item.id} has unsupported match; dropped on read — 本次读取不改写文件，但下一次保存（如改一条评分）会把整份档案写回、该条目随之永久消失；要保留请先把它的 match 改成受支持值之一（${PROMPT_SIGNAL_MATCHES.join("/")}）`,
        );
        continue;
      }
      kept.push(
        normalizeSignal(item, {
          id: item.id,
          label: item.id,
          enabled: false,
          match,
          boost: emptyWeightScores(0),
        }),
      );
      seen.add(item.id);
    }
    profiles.promptSignals = kept;
  }
  return profiles;
}

function defaults(): PromptSignal[] {
  return defaultPromptSignals();
}

/** 严格校验（保存前）：返回第一条中文错误，或 undefined 表示合法。 */
export function validateModelProfiles(value: unknown): string | undefined {
  if (!isPlainRecord(value)) return "评分档案必须是 JSON 对象";
  if (value.version !== 1) return "评分档案 version 必须为 1";
  if (!isPlainRecord(value.models)) return "评分档案缺少 models 对象";
  if (!isPlainRecord(value.tiers)) return "评分档案缺少 tiers 对象";
  if (!Array.isArray(value.promptSignals)) return "评分档案缺少 promptSignals 数组";
  for (const [key, entry] of Object.entries(value.models)) {
    if (!key.includes("/")) return `模型键必须是 provider/id：${key}`;
    if (!isPlainRecord(entry) || !isPlainRecord(entry.scores)) return `模型 ${key} 缺少 scores`;
    for (const dim of MODEL_PROFILE_DIMENSIONS) {
      if (!validScore(entry.scores[dim], 1, 5)) return `模型 ${key} 的 ${DIMENSION_LABELS[dim]} 分数必须是 1–5 整数`;
    }
    if (entry.note !== undefined && typeof entry.note !== "string") return `模型 ${key} 的备注必须是字符串`;
    if (typeof entry.updatedAt !== "string") return `模型 ${key} 缺少 updatedAt`;
  }
  for (const [tier, entry] of Object.entries(value.tiers)) {
    if (!tier.trim()) return "档位名不能为空";
    if (!isPlainRecord(entry) || !isPlainRecord(entry.weights)) return `档位 ${tier} 缺少 weights`;
    let sum = 0;
    for (const dim of MODEL_PROFILE_DIMENSIONS) {
      if (!validScore(entry.weights[dim], 0, 5)) return `档位 ${tier} 的 ${DIMENSION_LABELS[dim]} 权重必须是 0–5 整数`;
      sum += entry.weights[dim] as number;
    }
    if (sum === 0) return `档位 ${tier} 的 7 维权重不能全为 0`;
  }
  const seen = new Set<string>();
  for (const signal of value.promptSignals) {
    if (!isPlainRecord(signal)) return "promptSignals 条目必须是对象";
    if (typeof signal.id !== "string" || !signal.id.trim()) return "promptSignals 缺少 id";
    if (seen.has(signal.id)) return `promptSignals id 重复：${signal.id}`;
    seen.add(signal.id);
    if (typeof signal.label !== "string" || !signal.label.trim()) return `promptSignals ${signal.id} 缺少 label`;
    if (typeof signal.enabled !== "boolean") return `promptSignals ${signal.id} 的 enabled 必须是布尔值`;
    if (typeof signal.match !== "string" || !(PROMPT_SIGNAL_MATCHES as readonly string[]).includes(signal.match)) {
      return `promptSignals ${signal.id} 的 match 不受支持`;
    }
    if (!isPlainRecord(signal.boost)) return `promptSignals ${signal.id} 缺少 boost`;
    for (const dim of MODEL_PROFILE_DIMENSIONS) {
      if (!validScore(signal.boost[dim], 0, 5)) return `promptSignals ${signal.id} 的 ${DIMENSION_LABELS[dim]} boost 必须是 0–5 整数`;
    }
  }
  return undefined;
}

/** 损坏的既有档案不能被「读成空档案后再写回默认值」覆盖掉（用户手改的评分会永久丢失）。 */
function existingProfileDamage(file: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return isPlainRecord(parsed) ? undefined : "不是 JSON 对象";
}

/** 原子写回用户级 profiles；返回可展示结果。 */
export function saveModelProfiles(
  cwd: string,
  profiles: ModelProfiles,
): { ok: true } | { ok: false; message: string } {
  const error = validateModelProfiles(profiles);
  if (error !== undefined) return { ok: false, message: error };
  const file = modelProfilesPath(cwd);
  if (existsSync(file)) {
    const damage = existingProfileDamage(file);
    if (damage !== undefined) {
      return {
        ok: false,
        message: `评分档案 ${file} 已损坏（${damage}），未覆盖；请先修复或删除该文件后重试`,
      };
    }
  }
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(profiles, null, 2)}\n`);
    renameSync(tmp, file);
    return { ok: true };
  } catch (caught) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // 清理临时文件失败不改变保存结果语义
    }
    return { ok: false, message: `写入评分档案失败：${caught instanceof Error ? caught.message : String(caught)}` };
  }
}

export function scoresForModel(
  profiles: ModelProfiles,
  model: string,
): { scores: DimensionScores; rated: boolean } {
  const entry = profiles.models[model];
  if (!entry) return { scores: neutralModelScores(), rated: false };
  const scores = { ...neutralModelScores() };
  let rated = true;
  for (const dim of MODEL_PROFILE_DIMENSIONS) {
    const value = entry.scores?.[dim];
    if (validScore(value, 1, 5)) scores[dim] = value;
    else rated = false;
  }
  return { scores, rated };
}

export function weightsForTier(profiles: ModelProfiles, tier: string): DimensionScores {
  const weights = profiles.tiers[tier]?.weights;
  if (!weights) return defaultWeightsForTier(tier);
  const normalized = { ...emptyWeightScores(0) };
  for (const dim of MODEL_PROFILE_DIMENSIONS) {
    const value = weights[dim];
    if (validScore(value, 0, 5)) normalized[dim] = value;
  }
  return Object.values(normalized).some((value) => value > 0) ? normalized : defaultWeightsForTier(tier);
}

const CODE_SIGNAL_RE =
  /\b(fix|bug|debug|refactor|implement|code|coding|function|class|typescript|javascript|python|error|exception|compile|test|tests|patch|diff)\b|代码|函数|调试|重构|实现|报错|编译|测试/i;
const LONG_SIGNAL_RE = /大海捞针|长文|全文|整个仓库|needle|entire|whole file|full text|long context/i;

/** 内置 prompt signal 的确定性匹配规则（v1 不接受任意正则编辑）。 */
export function matchPromptSignal(prompt: string, match: PromptSignalMatch): boolean {
  const text = prompt.trim();
  if (text.length === 0) return false;
  switch (match) {
    case "code":
      return CODE_SIGNAL_RE.test(text);
    case "long_context":
      return text.length >= 6000 || LONG_SIGNAL_RE.test(text);
    case "short_query":
      return text.length <= 80 && !CODE_SIGNAL_RE.test(text) && !LONG_SIGNAL_RE.test(text);
  }
}

export function matchedPromptBoosts(
  prompt: string,
  signals: readonly PromptSignal[],
): { boosts: DimensionScores; matched: string[]; effectiveSignals: PromptSignal[] } {
  const boosts = emptyWeightScores(0);
  const matched: string[] = [];
  const effectiveSignals: PromptSignal[] = [];
  for (const signal of signals) {
    if (!signal.enabled) continue;
    if (!matchPromptSignal(prompt, signal.match)) continue;
    matched.push(signal.id);
    effectiveSignals.push(signal);
    for (const dim of MODEL_PROFILE_DIMENSIONS) {
      const value = signal.boost?.[dim];
      if (validScore(value, 0, 5)) boosts[dim] += value;
    }
  }
  return { boosts, matched, effectiveSignals };
}

/** 按档位权重 + 模型备注生成中文分类器 criteria 模板（ADR-0168 D9）。 */
export function generateClassifierCriteria(
  profiles: ModelProfiles,
  tierModels: Record<string, readonly string[]> = {},
): Record<string, string> {
  const tiers = [...new Set([...Object.keys(tierModels), ...Object.keys(profiles.tiers), "quick", "general", "frontier"])];
  const criteria: Record<string, string> = {};
  for (const tier of tiers) {
    const weights = weightsForTier(profiles, tier);
    const ranked = [...MODEL_PROFILE_DIMENSIONS].sort((a, b) => weights[b] - weights[a]);
    const top = ranked.slice(0, 3).map((dim) => DIMENSION_LABELS[dim]);
    const notes = (tierModels[tier] ?? [])
      .map((model) => profiles.models[model]?.note)
      .filter((note): note is string => typeof note === "string" && note.trim().length > 0);
    const noteText = notes.length > 0 ? ` 可用模型备注：${notes.slice(0, 3).join("；")}。` : "";
    criteria[tier] = `档位「${tier}」偏好维度：${top.join("、")}（越高越优先）。适合在 ${top[0]} 上更有优势的任务；不把明显属于更高或更低档位的问题归到本档。${noteText}`;
  }
  return criteria;
}
