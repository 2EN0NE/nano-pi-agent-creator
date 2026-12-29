// [pi-model-router patch-33/36] 面板「配置/分类器」视图的持久化：
// 增删模型/档位、默认档位、策略、从 Pi 可用模型一键生成池；评分/权重/信号写用户级 model-profiles.json；
// 分类器开关/后端/模型/criteria 写用户级 config.json；写前快照、写后校验 + 重载，失败自动恢复原文件。
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { buildBootstrapPools } from "../../../auto-setup.ts";
import { ALL_STRATEGIES, classifierTotalTimeoutIssue, validateTierPolicyConfig, type BifrostConfig } from "../../../config.ts";
import { loadConfigForReload } from "../../../config-load.ts";
import { logWarn } from "../../../logging.ts";
import { routerConfigFiles } from "../../../router-paths.ts";
import { generateClassifierCriteria, loadModelProfiles, saveModelProfiles } from "../../../model-profiles.ts";
import { clearLegacyClassifierEnabled, runtimeStatePath } from "../../../runtime-state.ts";
import { isGenerativeModel, isVirtualModel } from "../../../virtual-model.ts";
import { reloadBifrostConfig } from "../../../commands.ts";
import type { BifrostState } from "../state.ts";
import type { PanelActionResult, PanelConfigMutation } from "../../../router-panel.ts";

type RawConfig = Record<string, unknown>;

function isPlainRecord(value: unknown): value is RawConfig {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * 两棵配置树之间发生变化的叶子路径（数组与原始值视为叶子）。
 * 一侧缺失、另一侧是对象时按空对象展开，否则「新增 classifier.enabled」会被报成
 * `classifier` 整块变化，把仅声明了别的子键的项目级配置也算成压过。
 */
function changedLeafPaths(
  before: unknown,
  after: unknown,
  path: readonly string[] = [],
  out: Array<readonly string[]> = [],
): Array<readonly string[]> {
  if (isPlainRecord(before) || isPlainRecord(after)) {
    const left = isPlainRecord(before) ? before : {};
    const right = isPlainRecord(after) ? after : {};
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      changedLeafPaths(left[key], right[key], [...path, key], out);
    }
    return out;
  }
  if (JSON.stringify(before) !== JSON.stringify(after)) out.push(path);
  return out;
}

/** 取文档在给定路径上的值，返回 JSON 序列化形态（数组/原始值即叶子）；未声明返回 undefined。 */
function serializedLeafAt(doc: unknown, path: readonly string[]): string | undefined {
  let current: unknown = doc;
  for (const key of path) {
    if (!isPlainRecord(current) || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  const serialized = JSON.stringify(current);
  return typeof serialized === "string" ? serialized : undefined;
}

/**
 * 面板只写用户级 `config.json`，读侧却是双层合并（项目级压过用户级）。项目级若在同一叶子
 * 路径上声明了不同的值，本次写入就是静默空操作——不能回报成功（实测：`/model-router
 * classifier on` 写了项目级后，面板按 `o` 写用户级 `false`，面板说「已关闭」而项目级仍压着
 * `true`）。返回被压过的路径名（仓库相对/逐字键路径）。
 */
export function projectShadowedPaths(cwd: string, before: RawConfig, after: RawConfig): string[] {
  const projectFile = routerConfigFiles(cwd).projectFile;
  if (!existsSync(projectFile)) return [];
  let declared: unknown;
  try {
    declared = JSON.parse(readFileSync(projectFile, "utf8"));
  } catch (error) {
    // 判断不了就不写：往一个会被项目层改写的键上报「已保存」比拒写更坑。
    throw new Error(
      `项目级配置 ${projectFile} 无法解析，无法判断本次写入是否会被覆盖：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!isPlainRecord(declared)) {
    throw new Error(`项目级配置 ${projectFile} 不是 JSON 对象，无法判断本次写入是否会被覆盖`);
  }
  return changedLeafPaths(before, after)
    .filter((path) => {
      const shadow = serializedLeafAt(declared, path);
      if (shadow === undefined) return false;
      return shadow !== serializedLeafAt(after, path);
    })
    .map((path) => path.join("."));
}

/** Pi 当前可用（已登录/可解析凭证）的生成模型键，按字母序。 */
export function panelCatalogModels(ctx: ExtensionContext): string[] {
  try {
    return ctx.modelRegistry
      .getAvailable()
      .filter((model) => !isVirtualModel(model) && isGenerativeModel(model))
      .map((model) => `${model.provider}/${model.id}`)
      .sort();
  } catch (error) {
    // 读不到 ≠ 没配：空列表会让面板提示「Pi 当前没有可用模型（请先配置/登录 provider）」，
    // 把 registry 故障说成用户没配。返回值契约是 `string[]`（面板数据面共用），本次只补告警；
    // 要彻底分开得给面板数据加「目录不可读」字段（已登记为待办）。
    logWarn(
      `[bifrost] model catalog could not be read; panel will show an empty pool: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return [];
  }
}

function modelPoolOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function tierModelMap(next: RawConfig): Record<string, string[]> {
  const models = isPlainRecord(next.models) ? next.models : {};
  return Object.fromEntries(Object.entries(models).map(([tier, value]) => [tier, modelPoolOf(value)]));
}

function criteriaText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (isPlainRecord(value) && typeof value.what === "string") return value.what;
  return undefined;
}

function ensureGeneratedCriteria(next: RawConfig, overwrite = false): void {
  if (!isPlainRecord(next.classifier)) return;
  const tiers = Object.keys(tierModelMap(next));
  if (tiers.length === 0) return;
  const existing = isPlainRecord(next.classifier.criteria) ? next.classifier.criteria : {};
  const missing = tiers.filter((tier) => overwrite || criteriaText(existing[tier]) === undefined);
  if (missing.length === 0) return;
  const generated = generateClassifierCriteria(loadModelProfiles(process.cwd()), tierModelMap(next));
  next.classifier.criteria = {
    ...existing,
    ...Object.fromEntries(missing.map((tier) => [tier, generated[tier]])),
  };
}

const CLASSIFIER_BACKENDS = new Set(["auto", "pi-native", "typesafe", "prompt"]);

function syncCategoryStrategies(next: RawConfig, sync: (strategies: RawConfig, tierKeys: string[], fallback: string) => void): void {
  const strategies = next.categoryStrategies;
  if (!isPlainRecord(strategies)) return;
  const tierKeys = Object.keys((next.models as RawConfig | undefined) ?? {});
  const fallback = typeof next.strategy === "string" && ALL_STRATEGIES.includes(next.strategy as never) ? next.strategy : "first";
  sync(strategies, tierKeys, fallback);
}

function applyMutation(
  raw: RawConfig,
  mutation: PanelConfigMutation,
  ctx: ExtensionContext,
): { value: RawConfig } | { error: string } {
  const next = structuredClone(raw) as RawConfig;
  if (!isPlainRecord(next.models)) next.models = {};
  const models = next.models as RawConfig;

  const validTier = (tier: string): boolean => tier.trim().length > 0 && !/\s/.test(tier);

  switch (mutation.kind) {
    case "add-models": {
      if (!validTier(mutation.tier)) return { error: "档位名不能为空或包含空白" };
      if (mutation.models.length === 0) return { error: "没有选择任何模型" };
      const pool = modelPoolOf(models[mutation.tier]);
      for (const model of mutation.models) {
        if (!pool.includes(model)) pool.push(model);
      }
      models[mutation.tier] = pool;
      break;
    }
    case "create-tier": {
      if (!validTier(mutation.tier)) return { error: "档位名不能为空或包含空白" };
      if (Object.hasOwn(models, mutation.tier)) return { error: `档位已存在：${mutation.tier}` };
      models[mutation.tier] = [];
      break;
    }
    case "remove-model": {
      const pool = modelPoolOf(models[mutation.tier]);
      if (!Object.hasOwn(models, mutation.tier) || !pool.includes(mutation.model)) {
        return { error: "模型不存在于该档位" };
      }
      models[mutation.tier] = pool.filter((entry) => entry !== mutation.model);
      break;
    }
    case "remove-tier": {
      if (!Object.hasOwn(models, mutation.tier)) return { error: `档位不存在：${mutation.tier}` };
      delete models[mutation.tier];
      // categoryStrategies 里残留已删除档位会让配置校验报错，必须一起清。
      if (isPlainRecord(next.categoryStrategies)) delete next.categoryStrategies[mutation.tier];
      if (next.default === mutation.tier) {
        const remaining = Object.keys(models);
        if (remaining.length > 0) next.default = remaining[0];
        else delete next.default;
      }
      break;
    }
    case "set-default": {
      if (!Object.hasOwn(models, mutation.tier)) return { error: `档位不存在：${mutation.tier}` };
      next.default = mutation.tier;
      break;
    }
    case "set-strategy": {
      if (!ALL_STRATEGIES.includes(mutation.strategy as never)) return { error: `未知策略：${mutation.strategy}` };
      next.strategy = mutation.strategy;
      syncCategoryStrategies(next, (strategies, tierKeys) => {
        for (const tier of tierKeys) strategies[tier] = mutation.strategy;
      });
      break;
    }
    case "generate-from-catalog": {
      const available = ctx.modelRegistry.getAvailable().filter((model) => !isVirtualModel(model) && isGenerativeModel(model));
      const pools = buildBootstrapPools(available);
      if (!pools) return { error: "Pi 当前没有可用模型（请先配置/登录 provider）" };
      next.models = Object.fromEntries(Object.entries(pools.models).map(([tier, pool]) => [tier, [...pool]]));
      next.default = pools.default;
      // 新生成配置默认 weighted（ADR-0168 D4）：显式写 strategy 与各档 categoryStrategies，
      // 避免被随包模板的 quick/general/frontier 旧策略覆盖。
      next.strategy = "weighted";
      next.categoryStrategies = Object.fromEntries(Object.keys(pools.models).map((tier) => [tier, "weighted"]));
      // 新生成完整配置：分类器默认关闭（ADR-0168 D9），criteria 由 profiles 生成中文模板。
      const classifier = isPlainRecord(next.classifier) ? next.classifier : {};
      next.classifier = { ...classifier, enabled: false };
      ensureGeneratedCriteria(next, true);
      break;
    }
    case "set-pool-selection-enabled": {
      const selection = isPlainRecord(next.poolSelection) ? next.poolSelection : {};
      next.poolSelection = { ...selection, enabled: mutation.enabled };
      break;
    }
    case "set-classifier-enabled": {
      const classifier = isPlainRecord(next.classifier) ? next.classifier : {};
      next.classifier = { ...classifier, enabled: mutation.enabled };
      break;
    }
    case "set-classifier-backend": {
      if (!CLASSIFIER_BACKENDS.has(mutation.backend)) return { error: `未知分类器后端：${mutation.backend}` };
      const classifier = isPlainRecord(next.classifier) ? next.classifier : {};
      if (mutation.backend === "auto") delete classifier.backend;
      else classifier.backend = mutation.backend;
      next.classifier = classifier;
      break;
    }
    case "set-classifier-model": {
      const classifier = isPlainRecord(next.classifier) ? next.classifier : {};
      next.classifier = classifier;
      if (mutation.backend === "prompt") {
        if (mutation.model === null) delete classifier.model;
        else classifier.model = mutation.model;
      } else {
        const piNative = isPlainRecord(classifier.piNative) ? classifier.piNative : {};
        if (mutation.model === null) delete piNative.model;
        else piNative.model = mutation.model;
        classifier.piNative = piNative;
      }
      break;
    }
    case "set-classifier-criteria": {
      const text = mutation.text.trim();
      if (text.length === 0) return { error: "criteria 不能为空" };
      const classifier = isPlainRecord(next.classifier) ? next.classifier : {};
      const existing = isPlainRecord(classifier.criteria) ? classifier.criteria : {};
      classifier.criteria = { ...existing, [mutation.tier]: text };
      next.classifier = classifier;
      break;
    }
    case "regenerate-classifier-criteria": {
      const classifier = isPlainRecord(next.classifier) ? next.classifier : {};
      next.classifier = classifier;
      ensureGeneratedCriteria(next, true);
      break;
    }
    case "set-budget": {
      const budget: RawConfig = { ...(isPlainRecord(next.budget) ? next.budget : {}) };
      budget.enabled = mutation.enabled;
      if (mutation.dailyUsdLimit !== undefined) {
        if (mutation.dailyUsdLimit === null) delete budget.dailyUsdLimit;
        else if (!Number.isFinite(mutation.dailyUsdLimit) || mutation.dailyUsdLimit < 0) {
          return { error: "自然日预算上限必须是非负数字" };
        } else budget.dailyUsdLimit = mutation.dailyUsdLimit;
      }
      if (mutation.sessionUsdLimit !== undefined) {
        if (mutation.sessionUsdLimit === null) delete budget.sessionUsdLimit;
        else if (!Number.isFinite(mutation.sessionUsdLimit) || mutation.sessionUsdLimit < 0) {
          return { error: "单会话预算上限必须是非负数字" };
        } else budget.sessionUsdLimit = mutation.sessionUsdLimit;
      }
      next.budget = budget;
      break;
    }
    case "repair-legacy-classifier-state":
    case "save-model-profile":
    case "save-tier-weights":
    case "save-prompt-signals":
      break;
    default: {
      // 其它 profile 修改由 applyPanelConfigMutation 早期分流，此处不应到达。
      const unreachable: never = mutation;
      return { error: `未知配置修改：${String(unreachable)}` };
    }
  }
  // 默认档位必须在 models 里，否则配置校验会报未知 default；新建的第一个档位自动接管。
  const finalModels = isPlainRecord(next.models) ? next.models : {};
  const tierKeys = Object.keys(finalModels);
  if (tierKeys.length > 0 && (typeof next.default !== "string" || !tierKeys.includes(next.default))) {
    next.default = tierKeys[0];
  }
  if (isPlainRecord(next.categoryStrategies)) {
    // 删除已不存在档位的策略条目（避免未知档位报错）。
    for (const tier of Object.keys(next.categoryStrategies)) {
      if (!tierKeys.includes(tier)) delete next.categoryStrategies[tier];
    }
  }
  ensureGeneratedCriteria(next);
  return { value: next };
}

function writeAtomic(path: string, value: RawConfig): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

export function restoreFile(
  path: string,
  previousText: string | null,
): { ok: true } | { ok: false; message: string } {
  try {
    if (previousText === null) {
      if (existsSync(path)) unlinkSync(path);
      return { ok: true };
    }
    const tmp = `${path}.${process.pid}.${Date.now()}.restore`;
    writeFileSync(tmp, previousText);
    renameSync(tmp, path);
    return { ok: true };
  } catch (error) {
    // 回滚失败**必须**让调用方知道：磁盘上留下的可能是刚被校验拒绝的配置，
    // 这时回报「已恢复原值」会让用户带着坏配置继续。
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export function panelConfigError(loaded: ReturnType<typeof loadConfigForReload>): string | undefined {
  const errors = [
    ...loaded.diagnostics.map((diagnostic) => diagnostic.message),
    ...validateTierPolicyConfig(loaded.config).filter((issue) => issue.severity === "error").map((issue) => issue.message),
  ];
  const timeoutIssue = classifierTotalTimeoutIssue(loaded.config as BifrostConfig);
  if (timeoutIssue) errors.push(timeoutIssue.message);
  return errors[0];
}

function applyProfileMutation(mutation: PanelConfigMutation): PanelActionResult | undefined {
  if (
    mutation.kind !== "save-model-profile" &&
    mutation.kind !== "save-tier-weights" &&
    mutation.kind !== "save-prompt-signals"
  ) {
    return undefined;
  }
  const cwd = process.cwd();
  const profiles = loadModelProfiles(cwd);
  if (mutation.kind === "save-model-profile") {
    profiles.models[mutation.model] = {
      scores: mutation.scores,
      ...(mutation.note && mutation.note.trim().length > 0 ? { note: mutation.note.trim() } : {}),
      updatedAt: new Date().toISOString(),
    };
    const saved = saveModelProfiles(cwd, profiles);
    return saved.ok ? { ok: true, message: "评分已保存" } : { ok: false, message: saved.message };
  }
  if (mutation.kind === "save-tier-weights") {
    profiles.tiers[mutation.tier] = { weights: mutation.weights };
    const saved = saveModelProfiles(cwd, profiles);
    return saved.ok ? { ok: true, message: "档位权重已保存" } : { ok: false, message: saved.message };
  }
  profiles.promptSignals = mutation.signals;
  const saved = saveModelProfiles(cwd, profiles);
  return saved.ok ? { ok: true, message: "信号规则已保存" } : { ok: false, message: saved.message };
}

/**
 * 应用一次面板修改：读用户级配置 → 变更 → 原子写 → 校验 → 重载；
 * 任一失败恢复原文件并返回可展示的中文原因。profile/旧状态修改走独立持久化。
 */
export function applyPanelConfigMutation(
  ctx: ExtensionContext,
  state: BifrostState,
  mutation: PanelConfigMutation,
): PanelActionResult {
  if (mutation.kind === "repair-legacy-classifier-state") {
    const cleared = clearLegacyClassifierEnabled(runtimeStatePath(process.cwd()));
    if (!cleared) return { ok: false, message: "清理旧运行态失败：state.json 形态无效或写入失败" };
    state.legacyClassifierEnabled = undefined;
    state.setClassifierSessionOverride(ctx.sessionManager, undefined);
    state.invalidatePipeline(ctx.sessionManager);
    return { ok: true, message: "已清理旧 state 冲突" };
  }
  const profileResult = applyProfileMutation(mutation);
  if (profileResult !== undefined) return profileResult;
  const file = routerConfigFiles(process.cwd()).userFile;
  let previousText: string | null = null;
  try {
    previousText = existsSync(file) ? readFileSync(file, "utf8") : null;
  } catch (error) {
    return { ok: false, message: `读取配置失败：${error instanceof Error ? error.message : String(error)}` };
  }
  let raw: RawConfig = {};
  if (previousText !== null) {
    try {
      const parsed: unknown = JSON.parse(previousText);
      if (!isPlainRecord(parsed)) return { ok: false, message: "用户配置不是 JSON 对象" };
      raw = parsed;
    } catch {
      return { ok: false, message: "用户配置不是合法 JSON，未做修改" };
    }
  }
  const applied = applyMutation(raw, mutation, ctx);
  if ("error" in applied) return { ok: false, message: applied.error };
  const projectFile = routerConfigFiles(process.cwd()).projectFile;
  let shadowed: string[];
  try {
    shadowed = projectShadowedPaths(process.cwd(), raw, applied.value);
  } catch (error) {
    return { ok: false, message: `保存被拒：${error instanceof Error ? error.message : String(error)}` };
  }
  if (shadowed.length > 0) {
    return {
      ok: false,
      message: `保存被拒：项目级 ${projectFile} 声明了 ${shadowed.join("、")}，会压过用户级写入；请改项目级配置或先删掉该键`,
    };
  }
  try {
    writeAtomic(file, applied.value);
  } catch (error) {
    return { ok: false, message: `写入配置失败：${error instanceof Error ? error.message : String(error)}` };
  }
  const firstError = panelConfigError(loadConfigForReload(process.cwd(), state.extensionDir));
  if (firstError !== undefined) {
    const restored = restoreFile(file, previousText);
    return {
      ok: false,
      message: restored.ok
        ? `保存被拒：${firstError}`
        : `保存被拒：${firstError}；回滚失败（${restored.message}），请手工检查 ${file}`,
    };
  }
  if (!reloadBifrostConfig(state, ctx)) {
    const restored = restoreFile(file, previousText);
    reloadBifrostConfig(state, ctx);
    return {
      ok: false,
      message: restored.ok
        ? '保存被拒：配置未通过校验，已恢复原值'
        : `保存被拒：配置未通过校验；回滚失败（${restored.message}），请手工检查 ${file}`,
    };
  }
  if (mutation.kind === "set-classifier-enabled") {
    state.setClassifierSessionOverride(ctx.sessionManager, undefined);
    let legacyNote = "";
    if (mutation.enabled && state.legacyClassifierEnabled !== undefined) {
      if (clearLegacyClassifierEnabled(runtimeStatePath(process.cwd()))) {
        state.legacyClassifierEnabled = undefined;
      } else {
        legacyNote = "；旧 state.json 清理失败，可稍后重试修复";
      }
    }
    state.invalidatePipeline(ctx.sessionManager);
    return { ok: true, message: mutation.enabled ? `分类器已开启${legacyNote}` : "分类器已关闭" };
  }
  return { ok: true };
}
