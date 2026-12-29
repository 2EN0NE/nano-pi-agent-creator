import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { stripConfigMetadata } from "../config-schema.ts";
import { CLASSIFIER_BACKEND_IDS } from "../classifier-backends.ts";

type InitTheme = ExtensionContext["ui"]["theme"];

function stylePreviewLine(theme: InitTheme, line: string): string {
  const match = /^(\S+(?:\s+\S+)?)(\s{2,})(.*)$/.exec(line);
  if (!match) {
    return line.replace(
      /^(\s+)(global|workspace)(?= \()/,
      (_text, space: string, layer: string) => space + theme.fg("accent", layer),
    );
  }
  const [, label, spacing, rawValue] = match;
  let value = rawValue!;
  if (label === "模型") {
    value = value.replace(/\b\d+ 个可用模型\b/, (count) => theme.fg("success", count));
  }
  if (label === "较低层") {
    value = value.replace(/\b(global|workspace)\b/g, (layer) => theme.fg("accent", layer));
  }
  return theme.fg("muted", label!) + spacing + value;
}

export function initSummaryPanel(theme: InitTheme, lines: readonly string[]): Box {
  const box = new Box(2, 1, (text) => theme.bg("toolPendingBg", text));
  const [title = "", ...body] = lines;
  const styled = [
    theme.fg("accent", theme.bold(title)),
    theme.fg("dim", "─".repeat(title.length)),
    ...body.map((line) => stylePreviewLine(theme, line)),
  ];
  box.addChild(new Text(styled.join("\n"), 0, 0));
  return box;
}

type Config = Record<string, unknown>;

function poolModels(pool: unknown): string[] {
  if (typeof pool === "string") return [pool];
  return Array.isArray(pool) ? pool.filter((key): key is string => typeof key === "string") : [];
}

function memberships(config: Config): Set<string> {
  const pools = (stripConfigMetadata(config).models ?? {}) as Config;
  return new Set(
    Object.entries(pools).flatMap(([tier, pool]) =>
      poolModels(pool).map((model) => JSON.stringify([tier, model])),
    ),
  );
}

function membershipChanges(from: Set<string>, to: Set<string>): string[] {
  return [...to].filter((key) => !from.has(key)).map((key) => (JSON.parse(key) as string[])[0]!);
}

function tierSummary(pools: Config, added: string[], removed: string[]): string {
  const tiers = [...new Set([...Object.keys(pools), ...removed])];
  if (!tiers.length) return "";
  return `Model tiers  ${tiers
    .map((tier) => {
      const pool = pools[tier];
      const count = typeof pool === "string" ? 1 : Array.isArray(pool) ? pool.length : 0;
      const plus = added.filter((name) => name === tier).length;
      const minus = removed.filter((name) => name === tier).length;
      const delta = [plus ? `+${plus}` : "", minus ? `-${minus}` : ""].filter(Boolean).join(", ");
      return `${tier} ${count}${delta ? ` (${delta})` : ""}`;
    })
    .join(" · ")}`;
}

export function initSaveSummary(
  configBytes: Uint8Array | null,
  nextConfigBytes: Uint8Array,
  probeVerified: Set<string>,
) {
  const before =
    configBytes === null ? {} : (JSON.parse(Buffer.from(configBytes).toString("utf8")) as Config);
  const after = JSON.parse(Buffer.from(nextConfigBytes).toString("utf8")) as Config;
  const fieldsAdded = Object.keys(after).filter((key) => !Object.hasOwn(before, key));
  const fieldsChanged = Object.keys(before).filter(
    (key) => !isDeepStrictEqual(before[key], after[key]),
  );
  const previous = memberships(before);
  const next = memberships(after);
  const savedPools = (stripConfigMetadata(after).models ?? {}) as Config;
  const unverifiedSavedCount = Object.values(savedPools)
    .flatMap(poolModels)
    .filter((key) => !probeVerified.has(key)).length;
  return {
    modelTiers: tierSummary(
      savedPools,
      membershipChanges(previous, next),
      membershipChanges(next, previous),
    ),
    fieldsAdded,
    fieldsChanged,
    unverifiedSavedCount,
  };
}

export function initSavePreviewLines(input: {
  sourceLabel: string;
  workingCount: number;
  ranProbe: boolean;
  probeAge: string;
  summary: ReturnType<typeof initSaveSummary>;
  receiptOnly: boolean;
  classifier: string;
  inheritedLines: string[];
  uncategorizedCount: number;
}): string[] {
  const {
    sourceLabel,
    workingCount,
    ranProbe,
    probeAge,
    summary,
    receiptOnly,
    classifier,
    inheritedLines,
    uncategorizedCount,
  } = input;
  const { modelTiers, fieldsAdded, fieldsChanged, unverifiedSavedCount } = summary;
  return [
    "模型路由 · 准备保存",
    `保存到      ${sourceLabel}`,
    `模型       ${workingCount} 个可用模型${ranProbe ? "" : ` · 缓存于 ${probeAge} 前`}`,
    modelTiers,
    receiptOnly ? "初始化     将保存模型管理信息" : "",
    fieldsAdded.length ? `新增字段   ${fieldsAdded.join(", ")}` : "",
    fieldsChanged.length ? `变更字段   ${fieldsChanged.join(", ")}` : "",
    `判定后端  ${classifier}`,
    ...inheritedLines,
    uncategorizedCount ? `未归类  ${uncategorizedCount}` : "",
    uncategorizedCount ? "未归类模型不会进入生成的模型池。" : "",
    unverifiedSavedCount
      ? `${unverifiedSavedCount} 条已保存的模型分档条目未被本次检查验证；手写条目已保留。`
      : "",
  ].filter(Boolean);
}

export function initClassifierSummary(
  enabled: boolean,
  detected: { backend: string; auto: boolean },
  configuredModel: string | string[] | undefined,
  detectedModel: string | undefined,
): string {
  if (!enabled) return "已关闭";
  if (detected.backend !== CLASSIFIER_BACKEND_IDS.prompt) {
    return `${detected.backend} (${detected.auto ? "检测到的默认值" : "配置指定"})`;
  }
  if (configuredModel) return `prompt (${configuredModel}, 配置指定)`;
  if (detectedModel) return `prompt (${detectedModel}, 检测到的默认值)`;
  return "prompt (没有可用模型；使用正则回退)";
}
