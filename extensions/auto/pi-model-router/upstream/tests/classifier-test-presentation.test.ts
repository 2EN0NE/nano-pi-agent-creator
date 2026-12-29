import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildClassifierTestReport, type ClassifierTestReportInput } from "../ui/classifier-test-report.ts";
import { showBifrostResult } from "../result-viewer.ts";

const emptyMetrics = {
  version: 1 as const, model: "fixture", total: 0, outcomes: {}, tiers: {},
  confidenceBands: {}, latencyBuckets: {}, totalLatencyMs: 0, totalAttempts: 0,
};
const base = {
  classifier: { backend: "pi-native" as const, piNative: { model: "fixture/configured" } },
  before: emptyMetrics, after: emptyMetrics, mode: "context" as const, requestId: "req-1",
};

function report(result: ClassifierTestReportInput["result"], mode: "prompt" | "context" = "context") {
  return buildClassifierTestReport({ ...base, result, mode });
}

describe("classifier test presentation", () => {
  it("puts the mode and transport-only scope first for both modes", () => {
    for (const mode of ["prompt", "context"] as const) {
      const lines = report({ kind: "classified", tier: "quick", source: "classifier", judgment: { tier: "quick", backend: "pi-native", model: "fixture/observed" } }, mode);
      assert.equal(lines[0], "已接受：quick");
      assert(lines.includes("判定回退：none"));
      assert.equal(lines[1], mode === "context" ? "模式：合成上下文" : "模式：仅合成提示词");
      assert.equal(lines[2], "范围：仅测试判定传输；不使用真实 Auto 历史或生成");
    }
  });

  it("distinguishes an unobserved model from the configured model", () => {
    const lines = report({ kind: "unclassified", diagnosticTermination: { reason: "context_denied", sends: 0 } });
    assert(lines.includes("模型：未知"));
    assert(lines.includes("配置模型：fixture/configured"));
    assert(lines.includes("已发送次数：0"));
  });

  it("does not claim a send occurred when revocation has zero or unknown sends", () => {
    for (const sends of [0, undefined, 1]) {
      const lines = report({ kind: "unclassified", diagnosticTermination: { reason: "authority_revoked", sends } });
      assert.doesNotMatch(lines[0]!, /发送后/);
      assert.match(lines[0]!, /路由权威已变化/);
      assert(lines.includes(`已发送次数：${sends ?? "未知"}`));
    }
  });

  it("reports the default tier even when no direct attempt was recorded", () => {
    const lines = report({ kind: "fallback", tier: "general" }, "prompt");
    assert.equal(lines[0], "无已确认的判定结果 — 使用 general（默认能力档）");
    assert(lines.includes("最终来源：fallback"));
    assert(lines.includes("判定回退：default"));
    assert(lines.includes("已发送次数：未知"));
  });

  it("keeps the default tier label when a correlated attempt is available", () => {
    const lines = report({
      kind: "fallback", tier: "general",
      classifierAttempt: { backend: "pi-native", outcome: "timeout", fallbackKind: "default", requestId: "req-1" },
    }, "prompt");
    assert.match(lines[0]!, /使用 general（默认能力档）$/);
    assert(lines.includes("判定回退：default"));
    assert(lines.includes("原因：timeout"));
  });

  it("rejects every foreign or uncorrelated attempt fact, not only probabilities", () => {
    for (const requestId of [undefined, "foreign"]) {
      const lines = report({
        kind: "fallback", tier: "general",
        classifierAttempt: {
          backend: "pi-native", outcome: "low_confidence", fallbackKind: "prompt",
          requestId, model: "fixture/foreign", tier: "quick", confidence: 0.6,
          traceId: "foreign-trace", delegatedSends: 2, historyObservation: "included",
          credentialSource: "unknown", rejectedProbabilities: { quick: 0.6, general: 0.4 },
        },
      });
      assert(lines.includes("建议能力档：未知"));
      assert(lines.includes("置信度：未知"));
      assert(lines.includes("模型：未知"));
      assert(lines.includes("概率分布：未知"));
      assert(lines.includes("已发送次数：未知"));
      assert(lines.includes("历史：未知（未观测到）"));
      assert(lines.includes("原因：未知"));
      assert.equal(lines[0], "无已确认的判定结果 — 使用 general（默认能力档）");
      assert(lines.includes("最终来源：fallback"));
      assert(lines.includes("判定回退：default"));
      assert(lines.includes("关联键：req-1"));
      assert(!lines.join("\n").includes("foreign"));
    }
  });

  it("checks authority after a resize hint, suppresses stale output once, and permits a new viewer", async () => {
    let viewer: { render(width: number): string[]; handleInput(data: string): void } | undefined;
    let current = true;
    let closed = 0;
    const ctx = { hasUI: true, mode: "tui", ui: { custom: async (factory: Function) => {
      viewer = factory({ terminal: { rows: 24 }, requestRender() {} },
        { fg: (_color: string, text: string) => text }, {}, () => { closed++; });
    } } };
    await showBifrostResult(ctx as never, "Inspection", ["report fact"], () => current);
    assert(viewer);
    assert.equal(viewer.render(1).join(""), "");
    current = false;
    assert.deepEqual(viewer.render(40), []);
    assert.equal(closed, 1);
    current = true;
    assert.deepEqual(viewer.render(40), []);
    viewer.handleInput("\x1b");
    assert.equal(closed, 1);
    await showBifrostResult(ctx as never, "Inspection", ["fresh fact"], () => current);
    assert(viewer.render(40).some((line) => line.includes("fresh fact")));
    current = false;
    assert(viewer.render(40).some((line) => line.includes("fresh fact")));
  });
});
