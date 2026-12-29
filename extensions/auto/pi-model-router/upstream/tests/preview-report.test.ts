import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildPreviewReport,
  buildTracePreview,
  parsePreviewArgs,
  renderPreviewReport,
  renderTracePreview,
  serializePreviewReport,
  type BifrostPreviewSuccess,
} from "../ui/preview-report.ts";
import { displayPath, formatDiagnosticTimestamp } from "../ui/format.ts";

// Direct boundary tests for the extracted pure presentation module. Unlike
// tests/bifrost-commands.test.ts these do not load the Pi command adapter, so
// they exercise ui/preview-report.ts and ui/format.ts as host-neutral modules.

const LARGE_LIST = 200_001;

function unresolvedPool(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    pattern: `p${index}`,
    exclusion: "model_unavailable" as const,
    exclusionEvidence: [{ code: "model_unavailable" as const, source: "registry_snapshot" as const }],
  }));
}

function fallbackReport(overrides: Partial<BifrostPreviewSuccess> = {}): BifrostPreviewSuccess {
  return {
    ok: true,
    prompt: "p",
    source: "fallback",
    tier: "general",
    strategy: "first",
    requestedCandidates: [],
    fallbackCandidates: [],
    ...overrides,
  };
}

describe("preview arg parsing", () => {
  it("consumes leading flags once and keeps the prompt", () => {
    assert.deepEqual(
      parsePreviewArgs("preview --json --offline review this", "preview"),
      { prompt: "review this", json: true, offline: true },
    );
  });

  it("stops at a duplicate flag and leaves the rest as prompt text", () => {
    const parsed = parsePreviewArgs("preview --json --json --offline x", "preview");
    assert.equal(parsed.json, true);
    assert.equal(parsed.offline, undefined);
    assert.equal(parsed.prompt, "--json --offline x");
  });
});

describe("preview report construction and rendering", () => {
  it("builds, renders and serializes a success report, omitting absent keys", () => {
    const report = buildPreviewReport({
      prompt: "p",
      classification: { kind: "fallback", tier: "general" },
      display: {
        strategy: "first",
        selected: "fake/chat",
        selectedTier: "general",
        requestedCandidateLines: ["  fake/chat"],
        fallbackCandidateLines: [],
        defaultTier: "general",
      },
    });

    const text = renderPreviewReport(report).join("\n");
    assert.match(text, /--- 预览 ---/u);
    assert.match(text, /能力档：\s+general/u);
    assert.match(text, /fake\/chat/u);

    const parsed = JSON.parse(serializePreviewReport(report)) as Record<string, unknown>;
    assert.equal(parsed.ok, true);
    assert.equal(parsed.prompt, "p");
    assert.equal("fallbackReason" in parsed, false);
    assert.equal("signInNote" in parsed, false);
  });

  it("restores the truthiness fallback predicate: empty defaultTier omits the block", () => {
    const withEmptyTier = renderPreviewReport(fallbackReport({
      requestedCandidates: ["  model-a"],
      fallbackCandidates: ["  model-b"],
      defaultTier: "",
      selected: "model-a",
    }));
    assert.ok(withEmptyTier.includes("请求候选（general）："));
    assert.ok(!withEmptyTier.some((line) => line.includes("回退候选")));

    const withOtherTier = renderPreviewReport(fallbackReport({
      requestedCandidates: [],
      fallbackCandidates: ["  model-b"],
      defaultTier: "other",
    }));
    assert.ok(withOtherTier.includes("回退候选（other）："));
  });

  it("renders classifier disclosure from the trace summary", () => {
    const summary = {
      version: 1 as const,
      kind: "route-decision" as const,
      outcome: "unresolved" as const,
      classification: { source: "fallback" as const, tier: "general" },
    };
    const enabled = renderTracePreview(buildTracePreview(summary, true)).join("\n");
    const disabled = renderTracePreview(buildTracePreview(summary, false)).join("\n");
    assert.match(enabled, /判定披露：已启用/u);
    assert.match(disabled, /判定披露：已关闭/u);
  });
});

describe("large preview pools", () => {
  it("renders every trace pool row in exact order without overflowing the argument limit", () => {
    const unresolvedPatterns = unresolvedPool(LARGE_LIST);
    const lines = renderTracePreview(buildTracePreview({
      version: 1,
      kind: "route-decision",
      outcome: "unresolved",
      classification: { source: "fallback", tier: "general" },
      requested: { tier: "general", strategy: "first", patterns: [], candidates: [], unresolvedPatterns },
    }, false));

    const headerIdx = lines.findIndex((line) => line.startsWith("请求池: general"));
    assert.ok(headerIdx >= 0);

    const expectedPool = [
      "请求池: general (first)",
      ...unresolvedPatterns.map(
        (entry) =>
          `  已剔除：${entry.pattern}（${entry.exclusion}）；证据：${entry.exclusionEvidence[0].code} from ${entry.exclusionEvidence[0].source}`,
      ),
    ];

    // Full ordered equality of the header + every row, not just first/last.
    assert.deepEqual(lines.slice(headerIdx, headerIdx + expectedPool.length), expectedPool);
    // Exact tail immediately after the pool.
    assert.equal(lines[headerIdx + expectedPool.length], "选中：无");
  });

  it("renders every fallback candidate in exact order without overflowing the argument limit", () => {
    const fallbackCandidates = Array.from({ length: LARGE_LIST }, (_, index) => `  model-${index}`);
    const lines = renderPreviewReport(fallbackReport({
      requestedCandidates: [],
      fallbackCandidates,
      defaultTier: "default",
      selected: "chosen",
    }));

    const reqIdx = lines.indexOf("请求候选（general）：");
    assert.ok(reqIdx >= 0);

    const expectedBlock = [
      "请求候选（general）：",
      "回退候选（default）：",
      ...fallbackCandidates,
    ];

    assert.deepEqual(lines.slice(reqIdx, reqIdx + expectedBlock.length), expectedBlock);
    // Boundary renders nothing here, so the selection line directly follows.
    assert.equal(lines[reqIdx + expectedBlock.length], "选中模型：chosen");
  });
});

describe("pure text formatters", () => {
  it("formats timestamps and escapes paths for one-line terminal output", () => {
    assert.equal(formatDiagnosticTimestamp(Number.NaN), "未知");
    assert.match(formatDiagnosticTimestamp(0), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u);
    assert.equal(displayPath("a\\b"), "a\\\\b");
    assert.equal(displayPath("line\nbreak"), "line\\u000abreak");
  });
});
