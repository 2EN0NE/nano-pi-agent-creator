import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  classifierStatusPanel,
  type ClassifierStatusFacts,
} from "../ui/classifier-status.ts";
import { summaryPanel, summaryText } from "../ui/summary-panel.ts";

const theme = {
  fg: (_role: string, text: string) => text,
  bg: (_role: string, text: string) => text,
  bold: (text: string) => text,
} as never;

function facts(overrides: Partial<ClassifierStatusFacts> = {}): ClassifierStatusFacts {
  return {
    enablement: { enabled: true, source: "configuration" },
    configured: true,
    readiness: "ready",
    backend: {
      name: "typesafe",
      auto: true,
      reason: "env key detected",
      model: "jev-1.13.0",
      endpoint: "https://api.typesafe.ai/v1/systemone",
      minConfidence: 0.8,
      credential: "environment",
      fallback: "prompt",
      fallbackModel: "fixture/classifier",
    },
    activity: { observations: 12, outcomes: { success: 10, low_confidence: 2 }, averageLatencyMs: 850, attempts: 14 },
    ...overrides,
  };
}

describe("classifier status panel", () => {
  it("shows the answer first, then settings, then persisted activity", () => {
    const lines = summaryText(classifierStatusPanel(facts()));
    // Label width follows the longest label ("Minimum confidence"), plus the
    // two-column gap from docs/ui-design-system.md.
    const column = Math.max(visibleWidth("状态"), visibleWidth("配置"), visibleWidth("后端"), visibleWidth("模型"), visibleWidth("端点"), visibleWidth("最低置信度"), visibleWidth("凭据"), visibleWidth("回退"), visibleWidth("回退模型"), visibleWidth("活动"), visibleWidth("结果分布"), visibleWidth("平均延迟"));
    const row = (label: string, value: string) => label + " ".repeat(2 + column - visibleWidth(label)) + value;
    assert.deepEqual(lines, [
      row("状态", "开启 · ready（configuration）"),
      "",
      row("配置", "开启"),
      row("后端", "auto: typesafe (env key detected)"),
      row("模型", "jev-1.13.0"),
      row("端点", "https://api.typesafe.ai/v1/systemone"),
      row("最低置信度", "0.8"),
      row("凭据", "environment"),
      row("回退", "prompt"),
      row("回退模型", "fixture/classifier"),
      "",
      row("活动", "12 次观测（持久化聚合）"),
      row("结果分布", "low_confidence 2 · success 10"),
      row("平均延迟", "850 ms（14 次尝试）"),
    ]);
  });

  it("keeps prompt-backend settings and omits direct-backend-only rows", () => {
    const lines = summaryText(
      classifierStatusPanel(
        facts({
          backend: {
            name: "prompt",
            auto: false,
            reason: "explicit config",
            model: "fixture/classifier",
            endpoint: "registry",
            method: "auto",
          },
          activity: undefined,
        }),
      ),
    );
    assert(lines.includes("后端  prompt"));
    assert(lines.includes("模型  fixture/classifier"));
    assert(lines.includes("端点  registry"));
    assert(lines.includes("方法  auto"));
    assert(!lines.some((line) => line.startsWith("最低置信度")));
    assert(!lines.some((line) => line.startsWith("活动")));
  });

  it("names the legacy conflict and the fail-closed runtime state", () => {
    const conflict = summaryText(
      classifierStatusPanel(
        facts({
          enablement: {
            enabled: false,
            source: "legacy-conflict",
            legacyConflict: { saved: true, configured: false },
          },
          conflictNote: "configured off takes precedence; /model-router classifier on overrides only this session",
          configured: false,
          readiness: "inactive",
        }),
      ),
    );
    assert.match(conflict[0]!, /^状态\s+关闭 · inactive（legacy-conflict）$/);
    assert.equal(
      conflict[1],
      "! 旧版保存的 classifierEnabled=true 与配置值 false 冲突；configured off takes precedence; /model-router classifier on overrides only this session",
    );

    const invalid = summaryText(
      classifierStatusPanel(
        facts({
          enablement: { enabled: false, source: "runtime-state-invalid", runtimeStateIssue: "invalid-json" },
          readiness: "blocked",
        }),
      ),
    );
    assert.match(invalid[0]!, /^状态\s+关闭 · blocked（runtime-state-invalid）$/);
    assert.match(
      invalid[1]!,
      /^✗ 档位判定已暂停：extensions-data\/pi-model-router\/runtime\/state\.json 不可读或无效（invalid-json）。/,
    );
    assert.match(invalid[1]!, /然后运行 \/model-router reload。$/);
  });

  it("labels the latency sample and keeps a bare average without one", () => {
    const one = summaryText(
      classifierStatusPanel(facts({ activity: { observations: 1, outcomes: { success: 1 }, averageLatencyMs: 640, attempts: 1 } })),
    );
    assert(one.includes("平均延迟" + " ".repeat(4) + "640 ms（1 次尝试）"));

    const unlabelled = summaryText(
      classifierStatusPanel(facts({ activity: { observations: 1, outcomes: { success: 1 }, averageLatencyMs: 640 } })),
    );
    assert(unlabelled.includes("平均延迟" + " ".repeat(4) + "640 ms"));
  });

  it("uses the theme roles the design system assigns to each part", () => {
    const roles: Array<[string, string]> = [];
    const recording = {
      fg: (role: string, text: string) => {
        roles.push([role, text]);
        return text;
      },
      bg: (role: string, text: string) => {
        roles.push([`bg:${role}`, text]);
        return text;
      },
      bold: (text: string) => text,
    } as never;
    summaryPanel(
      recording,
      classifierStatusPanel(
        facts({
          enablement: { enabled: false, source: "runtime-state-invalid", runtimeStateIssue: "invalid-json" },
          readiness: "blocked",
        }),
      ),
    ).render(120);

    assert(roles.some(([role, text]) => role === "accent" && text.includes("判定后端状态")));
    assert(roles.some(([role, text]) => role === "dim" && /^─+$/.test(text)));
    assert(roles.some(([role, text]) => role === "muted" && text === "状态"));
    assert(roles.some(([role, text]) => role === "text" && text.startsWith("关闭 · blocked")));
    // The error marker carries the severity; the sentence stays body-colored.
    assert(roles.some(([role, text]) => role === "error" && text === "✗ "));
    assert(roles.some(([role, text]) => role === "text" && text.startsWith("档位判定已暂停")));
    assert(roles.some(([role]) => role === "bg:toolPendingBg"));
  });

  it("wraps the title instead of overflowing a narrow panel", () => {
    const wide = summaryPanel(theme, classifierStatusPanel(facts())).render(40);
    assert(wide.filter((line) => line.includes("模型路由 · 判定后端状态")).length === 1);

    const narrow = summaryPanel(theme, classifierStatusPanel(facts())).render(27);
    for (const line of narrow) {
      assert.ok(visibleWidth(line) <= 27, `27-wide render overflowed: ${JSON.stringify(line)}`);
    }
    // Box pads each line, so compare the trimmed heading lines.
    assert.equal(narrow[1]?.trim(), "模型路由 · 判定后端状态");
    
  });

  it("keeps a message and its marker inside a very narrow panel", () => {
    for (const outer of [24, 18]) {
      const lines = summaryPanel(theme, classifierStatusPanel(
        facts({
          enablement: { enabled: false, source: "runtime-state-invalid", runtimeStateIssue: "invalid-shape" },
          readiness: "blocked",
        }),
      )).render(outer);
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= outer, `${outer}-wide render overflowed: ${JSON.stringify(line)}`);
      }
      // The body is narrower than "Classification", so the word may break; the
      // marker and the sentence must still survive the wrap.
      const text = lines.join("\n").replace(/\s+/g, "");
      assert.match(text, /✗/);
      assert.match(text, /档位判定已暂停/);
    }
  });

  it("renders every line inside the available width", () => {
    for (const width of [120, 60, 40]) {
      const lines = summaryPanel(theme, classifierStatusPanel(facts())).render(width);
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width, `${width}-wide render overflowed: ${JSON.stringify(line)}`);
      }
      const text = lines.join("\n");
      assert.match(text, /模型路由 · 判定后端状态/);
      assert.match(text, /状态/);
      assert.match(text, /开启 · ready/);
    }
  });

  it("keeps the narrow render readable after wrapping", () => {
    const lines = summaryPanel(
      theme,
      classifierStatusPanel(
        facts({ enablement: { enabled: false, source: "configuration", runtimeStateIssue: "invalid-shape" }, readiness: "blocked" }),
      ),
    ).render(40);
    const text = lines.join("\n");
    assert.match(text, /状态/);
    assert.match(text, /关闭 ·/);
    assert.match(text, /blocked（configuration）/);
    assert.match(text, /档位判定已暂停/);
    assert.match(text, /端点/);
  });
});

it("summarizes context without repeating machine states", () => {
  const panel = classifierStatusPanel(facts({
    contextEvidence: [
      { source: "classifier_context", status: "available", facts: { configured: true, availability: "eligible", witness: "settled" } },
      { source: "classifier_context_last", status: "available", facts: { history: "captured", guard: "blocked", outcome: "aborted", freshness: "previous_configuration" } },
    ],
  }));
  const text = summaryText(panel).join("\n");
  assert.match(text, /历史\s+可在 Auto 下使用/);
  assert.match(text, /上一轮交互\s+已结算/);
  assert.match(text, /最近判定\s+历史记录：历史已捕获；发送被阻断；判定 aborted/);
  assert.doesNotMatch(text, /Context setting|Context availability|previous_configuration/);
  for (const width of [120, 60]) {
    assert.ok(summaryPanel(theme, panel).render(width).every(line => visibleWidth(line) <= width));
  }
});
