import { it } from "node:test";
import assert from "node:assert/strict";
import { initClassifierSummary, initSavePreviewLines, initSaveSummary } from "../ui/init-save-summary.ts";

const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));

it("summarizes unique membership changes while counting duplicate saved entries", () => {
  const summary = initSaveSummary(bytes({ models: { old: ["a", "a"], keep: ["x"] }, gone: true }),
    bytes({ models: { keep: ["x", "y", "y", 3], new: "z" }, added: true }), new Set(["x"]));
  assert.deepEqual(summary, {
    modelTiers: "Model tiers  keep 4 (+1) · new 1 (+1) · old 0 (-1)",
    fieldsAdded: ["added"], fieldsChanged: ["models", "gone"], unverifiedSavedCount: 3,
  });
});

it("renders conditional preview lines exactly", () => {
  const summary = initSaveSummary(null, bytes({ models: { fast: "a" } }), new Set());
  assert.deepEqual(initSavePreviewLines({ sourceLabel: "project", workingCount: 1, ranProbe: false, probeAge: "2h",
    summary, receiptOnly: true, classifier: "已关闭", inheritedLines: ["Also uses    global (~/.pi)"], uncategorizedCount: 2 }), [
    "模型路由 · 准备保存", "保存到      project", "模型       1 个可用模型 · 缓存于 2h 前",
    "Model tiers  fast 1 (+1)", "初始化     将保存模型管理信息", "新增字段   models",
    "判定后端  已关闭", "Also uses    global (~/.pi)", "未归类  2",
    "未归类模型不会进入生成的模型池。",
    "1 条已保存的模型分档条目未被本次检查验证；手写条目已保留。",
  ]);
  assert.deepEqual(initSavePreviewLines({ sourceLabel: "global", workingCount: 0, ranProbe: true, probeAge: "",
    summary: initSaveSummary(null, bytes({}), new Set()), receiptOnly: false, classifier: "已关闭", inheritedLines: [], uncategorizedCount: 0 }), [
    "模型路由 · 准备保存", "保存到      global", "模型       0 个可用模型", "判定后端  已关闭",
  ]);
});

it("preserves classifier fallback and configured display", () => {
  assert.equal(initClassifierSummary(true, { backend: "prompt", auto: true }, undefined, undefined), "prompt (没有可用模型；使用正则回退)");
  assert.equal(initClassifierSummary(true, { backend: "prompt", auto: false }, ["a", "b"], undefined), "prompt (a,b, 配置指定)");
});

it("ignores v3 model description metadata while retaining legacy description tiers", () => {
  const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
  const v3 = initSaveSummary(null, bytes({ schemaVersion: 3, models: { description: "notes", general: ["p/m"] } }), new Set(["p/m"]));
  assert.doesNotMatch(v3.modelTiers, /description/);
  const legacy = initSaveSummary(null, bytes({ schemaVersion: 2, models: { description: "p/m" } }), new Set(["p/m"]));
  assert.match(legacy.modelTiers, /description 1/);
});
