import { test } from "node:test";
import assert from "node:assert/strict";
import { InspectView, showInspectView } from "../ui/inspect-view.ts";
import type { InspectDiagnosticsReport } from "../diagnostics.ts";

const report = {
  observedAt: 1000, registry: { knownModelCount: 1, availableModelCount: 1, bifrostRegistryRefreshTtlMs: 100, forceRegistryRefresh: true },
  reliabilityPolicy: { enabled: true, cooldownOnAllowanceExhausted: true, allowanceCooldownScope: "model" },
  diagnostics: [{ severity: "warning", tier: "quick", repair: "Check model." }],
  tiers: [{ tier: "quick", configuredEntryCount: 1, candidates: [{ model: "provider/model", available: true, auth: "configured", circuit: "closed" }] }],
  classifier: { enabled: true, configuredEnabled: true, source: "configuration", readiness: "ready", errors: [] },
} as unknown as InspectDiagnosticsReport;
const theme = { fg: (_role: string, text: string) => text };

test("inspect shows warnings and expands diagnostic report", () => {
  const view = new InspectView(report, () => ({ columns: 100, rows: 40 }), theme, () => {}, () => {});
  const render = () => view.render(100).join("\n");
  assert.match(render(), /警告 · quick：Check model/);
  assert.match(render(), /需要刷新模型目录/);
  assert.doesNotMatch(render(), /Tier: quick/);
  for (let i = 0; i < 4; i++) view.handleInput("j");
  view.handleInput("\r");
  assert.match(render(), /模型目录 · 已知 1 · 可用 1/);
  assert.doesNotMatch(render(), /inspection \(local snapshot\)/);
});

test("inspect keeps navigation hints visible at narrow widths", () => {
  const view = new InspectView(report, () => ({ columns: 24, rows: 40 }), theme, () => {}, () => {});
  const output = view.render(24).join("\n");
  assert.match(output, /Esc 关闭/);
  assert.match(output, /Enter/);
});

test("inspect declines non-TUI contexts", async () => {
  assert.equal(await showInspectView({ hasUI: false, mode: "rpc" } as never, report), false);
});

test("classifier warnings use structured state rather than report lines", () => {
  const classifier = { ...report.classifier, errors: ["Check classifier backend."], legacyConflict: { saved: false, configured: true } };
  const view = new InspectView({ ...report, classifier }, () => ({ columns: 100, rows: 40 }), theme, () => {}, () => {});
  const output = view.render(100).join("\n");
  assert.match(output, /Check classifier backend/);
  assert.match(output, /保存的判定开关与配置冲突/);
  assert.doesNotMatch(output, /stale text/);
  assert.doesNotMatch(output, /各能力档模型/);
});

test("inspect grows with expanded rows and caps height on resize", () => {
  let height = 40;
  const view = new InspectView(report, () => ({ columns: 100, rows: height }), theme, () => {}, () => {});
  const closed = view.render(100);
  assert.match(closed.join("\n"), /分类链/);
  assert.ok(closed.length < 15);
  view.handleInput("j"); view.handleInput("j"); view.handleInput("\r");
  assert.ok(view.render(100).length > closed.length);
  height = 12;
  assert.ok(view.render(100).length <= height);
});

test("inspect reports runtime state issue and actionable constraints", () => {
  const classifier = { ...report.classifier, runtimeStateIssue: "invalid-json" as const };
  const view = new InspectView({ ...report, classifier }, () => ({ columns: 120, rows: 40 }), theme, () => {}, () => {});
  const output = view.render(120).join("\n");
  assert.match(output, /invalid-json/);
  assert.match(output, /JSON 对象/);
  assert.doesNotMatch(output, /\[object Object\]/);
});

test("inspect shows strategy and hides only top-level schema", () => {
  const config = { $schema: "top-schema", strategy: "cheapest", nested: { $schema: "nested-schema" } };
  const view = new InspectView(report, () => ({ columns: 120, rows: 80 }), theme, () => {}, () => {}, config);
  for (let i = 0; i < 3; i++) view.handleInput("j");
  view.handleInput("\r");
  const output = view.render(120).join("\n");
  assert.match(output, /"strategy": "cheapest"/);
  assert.doesNotMatch(output, /top-schema|\$schema/);
  view.handleInput("j"); view.handleInput("j"); view.handleInput("\r");
  assert.match(view.render(120).join("\n"), /nested-schema/);
});

test("inspect renders loaded nested config safely without mutation", () => {
  const config = { $schema: "top-schema", nested: { $schema: "nested-schema", items: ["secret\x1b[31m", { value: "\u009bcontrol" }], empty: [] } };
  const before = structuredClone(config);
  const view = new InspectView(report, () => ({ columns: 120, rows: 80 }), theme, () => {}, () => {}, config);
  const render = () => view.render(120).join("\n");
  for (let i = 0; i < 3; i++) view.handleInput("j");
  assert.match(render(), /完整配置/);
  view.handleInput("\r"); view.handleInput("j"); view.handleInput("\r");
  assert.match(render(), /nested-schema/);
  assert.doesNotMatch(render(), /top-schema/);
  view.handleInput("j"); view.handleInput("j"); view.handleInput("\r");
  assert.match(render(), /secret\\u001b\[31m/);
  view.handleInput("j"); view.handleInput("j"); view.handleInput("\r");
  assert.match(render(), /\\u009bcontrol/);
  assert.doesNotMatch(render(), /\x1b/);
  assert.deepEqual(config, before);
});

test("diagnostics show unknown catalog and disabled reliability without stale lines", () => {
  const edge = { ...report, diagnostics: [], tiers: [], registry: { ...report.registry, knownModelCount: "unknown" as const, availableModelCount: "unknown" as const, forceRegistryRefresh: false }, reliabilityPolicy: { ...report.reliabilityPolicy, enabled: false } };
  const view = new InspectView(edge, () => ({ columns: 120, rows: 40 }), theme, () => {}, () => {});
  view.handleInput("j"); view.handleInput("j"); view.handleInput("\r");
  let text = view.render(120).join("\n");
  assert.match(text, /已知 unknown · 可用 unknown/);
  assert.match(text, /各能力档模型 · 0 个能力档/);
  assert.match(text, /健康熔断 · 关闭/);
  assert.doesNotMatch(text, /stale report|refresh needed/);
  view.handleInput("j"); view.handleInput("\r");
  text = view.render(120).join("\n");
  assert.match(text, /模型路由上次刷新距今：未知/);
  assert.match(text, /不代表供应商健康或凭据校验/);
});

test("extended diagnostics expose reserve, unavailable reliability, affinity and pool source", () => {
  const extended = {
    ...report, diagnostics: [], registry: { ...report.registry, forceRegistryRefresh: false },
    economics: { mode: "observe" as const, sources: [{ source: "estimate", scope: "provider", authority: "estimated", freshness: "missing" as const, periods: [] }], diagnostics: [] },
    reliabilityV2: { version: 2 as const, status: "unavailable" as const, observationsEnabled: false, cooldownOnAllowanceExhausted: true, reasonCode: "state_unavailable" },
    affinity: { mode: "observe" as const, source: "config" as const, status: "locality_unknown" as const },
    modelPoolSource: "session_catalog_in_memory" as const,
  };
  const view = new InspectView(extended, () => ({ columns: 150, rows: 80 }), theme, () => {}, () => {});
  const text = () => view.render(150).join("\n");
  view.handleInput("j"); view.handleInput("j"); view.handleInput("\r");
  view.handleInput("j"); view.handleInput("\r");
  assert.match(text(), /Pi 内存目录/);
  view.handleInput("\x1b[D");
  view.handleInput("j"); view.handleInput("j"); view.handleInput("j"); view.handleInput("\r");
  assert.match(text(), /来源：estimate · 范围：provider · 权威：estimated/);
  view.handleInput("\x1b[D"); view.handleInput("j"); view.handleInput("\r");
  assert.match(text(), /"reasonCode": "state_unavailable"/);
  view.handleInput("\x1b[D"); view.handleInput("j"); view.handleInput("\r");
  assert.match(text(), /"status": "locality_unknown"/);
});

test("diagnostic counts use singular and plural labels", () => {
  for (const count of [0, 1, 2]) {
    const tier = report.tiers[0]!;
    const sample = { ...report, diagnostics: [], registry: { ...report.registry, forceRegistryRefresh: false }, tiers: Array.from({ length: count }, () => ({ ...tier, configuredEntryCount: count, candidates: Array.from({ length: count }, () => tier.candidates[0]!) })) };
    const view = new InspectView(sample, () => ({ columns: 120, rows: 40 }), theme, () => {}, () => {});
    view.handleInput("j"); view.handleInput("j"); view.handleInput("\r");
    assert.match(view.render(120).join("\n"), new RegExp(`各能力档模型 · ${count} 个能力档`));
    if (count) {
      view.handleInput("j"); view.handleInput("j"); view.handleInput("\r");
      assert.match(view.render(120).join("\n"), new RegExp(`${count} 个配置项 · ${count} 个匹配`));
    }
  }
});

test("classifier row distinguishes enabled runtime from blocked readiness", async () => {
  const { classifierRow } = await import("../ui/inspect-diagnostics.ts");
  const row = classifierRow({ ...report, classifier: { ...report.classifier, enabled: true, readiness: "blocked" } });
  assert.match(row.label, /已暂停/);
  assert.ok(row.children?.some((child) => child.label === "运行时设置：开启"));
});

test("diagnostic tree retains formatter facts and filters unsafe paths", async () => {
  const { diagnosticsRow, warningRows, classifierRow } = await import("../ui/inspect-diagnostics.ts");
  const full = {
    ...report,
    registry: { ...report.registry, bifrostLastRefreshAgeMs: 42 },
    classifier: { ...report.classifier, backend: "prompt", errors: ["backend error"] },
    tiers: [{ ...report.tiers[0], candidates: [{ model: "p/m", available: true, auth: "configured", circuit: "open", openUntil: 123, failureEvidence: { category: "allowance_exhausted", evidence: "structured", scope: "model-only" } }] }],
    diagnostics: [
      { severity: "warning", code: "safe-code", path: "tierPolicies", tier: "quick", entryIndex: 2, ruleIndex: 3, model: "p/m", repair: "fix" },
      { severity: "info", code: "info-code", path: "private-canary", repair: "note" },
    ],
    economics: { mode: "advisory", sources: [{ source: "source-a", scope: "scope-a", authority: "authoritative", freshness: "current", observedAgeMs: 55, periods: [{ window: "daily", period: "day", applicability: "current" }] }], diagnostics: [{ severity: "warning", code: "reserve-code" }] },
    reliabilityV2: { status: "initialized", revision: 9, observationsEnabled: true, cooldownOnAllowanceExhausted: true, observationCount: 201, scopes: [{ model: "p/m", generation: 4, recentFailureCount: 2 }], observations: [{ model: "p/m", category: "rate_limit", categoryEvidence: "structured", observedAt: 100, source: "test" }] },
    affinity: { mode: "on", status: "active", source: "session", anchor: { model: "p/m", provider: "p", lastSuccessfulAt: 5, ageMs: 6 } },
  } as never;
  const flatten = (rows: readonly any[]): string => rows.map((r) => `${r.label}\n${flatten(r.children ?? [])}`).join("\n");
  const output = flatten([...warningRows(full), classifierRow(full), diagnosticsRow(full)]);
  for (const fact of ["42 ms", "safe-code", "tierPolicies", "entryIndex", "ruleIndex", "allowance_exhausted", "structured", "source-a", "scope-a", "freshness", "daily", "reserve-code", "revision", "observationCount", "201", "generation", "categoryEvidence", "lastSuccessfulAt", "backend error", "info-code", "信息：note"]) assert.ok(output.includes(fact), fact);
  assert.match(output, /观测时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  assert.match(output, /熔断打开至：\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  assert.doesNotMatch(output, /private-canary/);
  assert.match(flatten([diagnosticsRow({ ...report, diagnostics: [] })]), /诊断：无/);
});

test("dimout row reports configuration with correct tier plural", async () => {
  const { diagnosticsRow } = await import("../ui/inspect-diagnostics.ts");
  const flatten = (rows: readonly any[]): string => rows.map((row) => `${row.label}\n${flatten(row.children ?? [])}`).join("\n");
  const economics = { mode: "policy", dimout: { enabled: true, tierCount: 1, mode: "observe", modeSource: "explicit" }, sources: [], diagnostics: [] };
  assert.match(flatten([diagnosticsRow({ ...report, economics } as never)]), /Dimout 降档偏好：已启用（1 个已配置能力档）/);
  const many = { ...economics, dimout: { enabled: false, tierCount: 2, mode: "policy", modeSource: "inherited" } };
  assert.match(flatten([diagnosticsRow({ ...report, economics: many } as never)]), /Dimout 降档偏好：已关闭（2 个已配置能力档）/);
});


test("reserve evidence is not disabled merely because Dimout is disabled", async () => {
  const { diagnosticsRow } = await import("../ui/inspect-diagnostics.ts");
  const economics = {
    mode: "observe" as const,
    dimout: { enabled: false, tierCount: 1, mode: "observe" as const, modeSource: "inherited" as const },
    sources: [{ source: "source", scope: "scope", authority: "authoritative", freshness: "current" as const, periods: [] }],
    diagnostics: [],
  };
  const rows = diagnosticsRow({ ...report, economics }).children!;
  const reserve = rows.find(row => row.id === "reserve")!;
  const rendered = reserve.children?.map(child => `${child.label}\n${child.children?.map(grandchild => grandchild.label).join("\n") ?? ""}`).join("\n") ?? "";
  assert.match(rendered, /证据：partial/);
  assert.doesNotMatch(rendered, /证据：disabled/);
});

test("diagnostic sections use domain-owned evidence for status, source, state and limitation", async () => {
  const { diagnosticsRow, classifierRow } = await import("../ui/inspect-diagnostics.ts");
  const sample = { ...report,
    reliabilityV2: { version: 2 as const, status: "unavailable" as const, observationsEnabled: false, cooldownOnAllowanceExhausted: true, reasonCode: "state_unavailable" },
    affinity: { mode: "observe" as const, source: "config" as const, status: "locality_unknown" as const } };
  const rows = diagnosticsRow(sample).children!;
  const labels = (row: { readonly children?: readonly { readonly label: string }[] }) => row.children?.map(child => child.label) ?? [];
  const expected = [
    [classifierRow(sample), ["证据：partial", "来源：classifier", "原因：backend_not_observed"]],
    [rows.find(r => r.id === "reliability")!, ["证据：available", "来源：reliability", "状态：enabled"]],
    [rows.find(r => r.id === "reliability-v2")!, ["证据：unavailable", "来源：reliability_v2", "状态：unavailable", "原因：state_unavailable"]],
    [rows.find(r => r.id === "affinity")!, ["证据：unknown", "来源：affinity", "状态：locality_unknown", "原因：anchor_not_collected"]],
  ] as const;
  for (const [row, wanted] of expected) {
    const present = labels(row);
    for (const label of wanted) assert.ok(present.includes(label), `missing ${label}: ${present.join(" | ")}`);
  }
});

test("disabled affinity omits an inapplicable anchor reason", async () => {
  const { diagnosticsRow } = await import("../ui/inspect-diagnostics.ts");
  const sample = { ...report, affinity: { mode: "off" as const, source: "config" as const, status: "disabled" as const } };
  const rows = diagnosticsRow(sample).children!;
  const affinity = rows.find(r => r.id === "affinity")!;
  assert.ok(affinity.children?.some(r => r.label === "证据：disabled"));
  assert.ok(!affinity.children?.some(r => r.label === "原因：anchor_not_collected"));
});

test("diagnostic sections share explicit evidence status and read time without changing legacy facts", async () => {
  const { diagnosticsRow, classifierRow } = await import("../ui/inspect-diagnostics.ts");
  const sample = { ...report, reliabilityV2: { version: 2 as const, status: "unavailable" as const, observationsEnabled: false, cooldownOnAllowanceExhausted: true, reasonCode: "state_unavailable" },
    affinity: { mode: "observe" as const, source: "config" as const, status: "locality_unknown" as const } };
  const rows = diagnosticsRow(sample).children!;
  for (const [row, status] of [[classifierRow(sample), "partial"], [rows.find(r => r.id === "reliability")!, "available"], [rows.find(r => r.id === "reliability-v2")!, "unavailable"], [rows.find(r => r.id === "affinity")!, "unknown"]] as const) {
    assert.ok(row.children?.some(r => r.label === "证据：" + status));
    assert.ok(row.children?.some(r => /^读取时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u.test(r.label)));
  }
});
