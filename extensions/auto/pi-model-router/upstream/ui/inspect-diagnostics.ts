import { safeInteractiveDiagnosticPath } from "../diagnostics.ts";
import type {
  InspectDiagnosticsReport,
  InspectReport,
} from "../diagnostics.ts";
import { classifierEvidence } from "../runtime-state.ts";
import { affinityInspectEvidence } from "../modules/affinity/evidence.ts";
import { reliabilityPolicyEvidence } from "../reliability.ts";
import { reliabilityV2SectionEvidence } from "../reliability-v2-inspect.ts";
import { economicsSectionEvidence } from "../modules/dimout/diagnostics.ts";
import type { ExpandableRow } from "./expandable-rows.ts";
import { jsonTreeRow } from "./json-tree.ts";
import { dimoutRuleLine } from "./dimout-diagnostics.ts";
import { diagnosticSection } from "./diagnostic-section.ts";
import { historySummary, lastHistorySummary } from "./classifier-status.ts";
import { RUNTIME_STATE_HINT } from "../router-paths.ts";

export type { InspectReport } from "../diagnostics.ts";

export function warningRows(report: InspectDiagnosticsReport): ExpandableRow[] {
  const warnings: ExpandableRow[] = report.diagnostics
    .filter((d) => d.severity !== "info")
    .map((d, i) => ({
      id: `warning-${i}`,
      warning: true,
      label: `${d.severity === "error" ? "错误" : "警告"}${d.tier ? ` · ${d.tier}` : ""}：${d.repair}`,
      children: [
        jsonTreeRow(
          "诊断详情",
          {
            code: d.code,
            ...(safeInteractiveDiagnosticPath(d.path) ? { path: d.path } : {}),
            entryIndex: d.entryIndex,
            ruleIndex: d.ruleIndex,
            model: d.model,
          },
          `warning-details-${i}`,
        ),
      ],
    }));
  if (report.registry.forceRegistryRefresh)
    warnings.push({
      id: "refresh",
      warning: true,
      label: "警告：需要刷新模型目录。",
    });
  const classifier = report.classifier;
  if (classifier.runtimeStateIssue)
    warnings.push({
      id: "classifier-state-warning",
      warning: true,
      label: `警告：判定状态无效（${classifier.runtimeStateIssue}）；档位判定已暂停。请检查 ${RUNTIME_STATE_HINT}：须为 JSON 对象，若含 enabled 与 classifierEnabled 字段须为布尔值，然后运行 /model-router reload。`,
    });
  if (classifier.legacyConflict)
    warnings.push({
      id: "classifier-conflict-warning",
      warning: true,
      label: `警告：保存的判定开关与配置冲突（saved：${classifier.legacyConflict.saved}，config：${classifier.legacyConflict.configured}）。`,
      children: [
        {
          id: "classifier-conflict-detail",
          label:
            classifier.source === "session"
              ? "显式会话级覆盖已生效。"
              : !classifier.legacyConflict.configured && classifier.legacyConflict.saved
                ? "配置的关闭项优先；/model-router classifier on 仅覆盖本次会话。"
                : `档位判定已暂停。/model-router classifier on 或 off 仅影响本次会话。重启后若要恢复配置行为，请备份 ${RUNTIME_STATE_HINT}，仅删除 classifierEnabled，然后运行 /model-router reload。`,
        },
      ],
    });
  for (const [i, error] of classifier.errors.entries())
    warnings.push({ id: `classifier-error-${i}`, warning: true, label: `错误：${error}` });
  return warnings;
}

export function classifierRow(report: InspectDiagnosticsReport): ExpandableRow {
  const classifier = report.classifier;
  // Diagnostic-provenance backend still reflects the configured enablement source.
  const source = classifier.source === "diagnostic" ? "configuration" : classifier.source;
  const row = diagnosticSection({
    row: {
      id: "classifier",
      label: `分类链 · ${classifier.readiness === "blocked" ? "已暂停" : classifier.enabled ? "开启" : "关闭"}`,
      children: [
        { id: "classifier-enabled", label: `运行时设置：${classifier.enabled ? "开启" : "关闭"}` },
        { id: "classifier-source", label: `设置来源：${classifier.source}` },
        {
          id: "classifier-config",
          label: `配置设置：${classifier.configuredEnabled ? "开启" : "关闭"}`,
        },
        { id: "classifier-readiness", label: `就绪状态：${classifier.readiness}` },
        ...(classifier.backend
          ? [{ id: "classifier-backend", label: `后端：${classifier.backend}` }]
          : []),
      ],
    },
    evidence: classifierEvidence(classifier.configuredEnabled, { enabled: classifier.enabled, source }, classifier.backend),
    domainState: classifier.readiness,
    observedAt: report.observedAt,
  });
  return appendContextRows(row, report);
}

function appendContextRows(row: ExpandableRow, report: InspectDiagnosticsReport): ExpandableRow {
  const contextRows = (report.classifierContext ?? []).map(evidence => diagnosticSection({
    row: {
      id: evidence.source,
      label: evidence.source === "classifier_context"
        ? "会话上下文：" + historySummary(evidence)
        : "最近上下文决策：" + lastHistorySummary(evidence),
      children: Object.entries(evidence.facts ?? {}).map(([key, value]) => ({ id: evidence.source + "-" + key, label: key + ": " + value })),
    },
    evidence, observedAt: report.observedAt,
  }));
  return { ...row, children: [...(row.children ?? []), ...contextRows] };
}

function diagnosticTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "未知";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function catalogRow(report: InspectReport): ExpandableRow {
  return {
    id: "catalog",
    label: `模型目录 · 已知 ${report.registry.knownModelCount} · 可用 ${report.registry.availableModelCount}`,
    children: [
      { id: "observed", label: `观测时间：${diagnosticTimestamp(report.observedAt)}` },
      {
        id: "refresh-age",
        label: `模型路由上次刷新距今：${report.registry.bifrostLastRefreshAgeMs === undefined ? "未知" : `${report.registry.bifrostLastRefreshAgeMs} ms`}`,
      },
      {
        id: "refresh-interval",
        label: `刷新间隔：${report.registry.bifrostRegistryRefreshTtlMs} ms`,
      },
      {
        id: "refresh-pending",
        label: `需要刷新：${report.registry.forceRegistryRefresh ? "是" : "否"}`,
      },
      ...(report.modelPoolSource
        ? [
            {
              id: "pool-source",
              label:
                report.modelPoolSource === "configured"
                  ? "模型池来源：配置"
                  : "模型池来源：Pi 内存目录 · 运行 /model-router init 可刷新并保存",
            },
          ]
        : []),
      {
        id: "catalog-note",
        label: "可用性来自 Pi 的本地快照，不代表供应商健康或凭据校验。",
      },
    ],
  };
}

function tiersRow(report: InspectReport): ExpandableRow {
  return {
    id: "tiers",
    label: `各能力档模型 · ${report.tiers.length} 个能力档`,
    children: report.tiers.map((tier, i) => ({
      id: `tier-${i}`,
      label: `${tier.tier} · ${tier.configuredEntryCount} 个配置项 · ${tier.candidates.length} 个匹配`,
      children: tier.candidates.map((candidate, j) => ({
        id: `candidate-${i}-${j}`,
        label: candidate.model,
        children: [
          { id: `available-${i}-${j}`, label: `Pi 内可用：${candidate.available}` },
          {
            id: `auth-${i}-${j}`,
            label: `凭据设置：${candidate.auth}（未验证）`,
          },
          { id: `circuit-${i}-${j}`, label: `健康熔断：${candidate.circuit}` },
          ...(candidate.openUntil === undefined
            ? []
            : [{ id: `until-${i}-${j}`, label: `熔断打开至：${diagnosticTimestamp(candidate.openUntil)}` }]),
          ...(candidate.failureEvidence
            ? [jsonTreeRow("失败证据", candidate.failureEvidence, `evidence-${i}-${j}`)]
            : []),
        ],
      })),
    })),
  };
}

function reliabilityRow(report: InspectReport): ExpandableRow {
  return diagnosticSection({
    row: {
      id: "reliability",
      label: `健康熔断 · ${report.reliabilityPolicy.enabled ? "开启" : "关闭"}`,
      children: [
        {
          id: "allowance-cooldown",
          label: `额度冷却：${report.reliabilityPolicy.cooldownOnAllowanceExhausted ? "开启" : "关闭"}`,
        },
        {
          id: "cooldown-scope",
          label: `冷却范围：${report.reliabilityPolicy.allowanceCooldownScope}`,
        },
        { id: "rate-limits", label: "供应商限流节流：开启" },
      ],
    },
    evidence: reliabilityPolicyEvidence(report.reliabilityPolicy.enabled),
    domainState: report.reliabilityPolicy.enabled ? "enabled" : "disabled",
    observedAt: report.observedAt,
  });
}

function dimoutRows(dimout: NonNullable<InspectReport["economics"]>["dimout"]): ExpandableRow[] {
  if (!dimout) return [];
  const state = dimout.enabled ? "已启用" : "已关闭";
  return [{ id: "dimout", label: `Dimout 降档偏好：${state}（${dimout.tierCount} 个已配置能力档） · ${dimout.mode}（${dimout.modeSource}）` },
    ...(dimout.enabled ? (dimout.rules ?? []).map((rule, i) => ({ id: `dimout-rule-${i}`, label: dimoutRuleLine(rule) })) : [])];
}

function economicPolicyLabel(economics: NonNullable<InspectReport["economics"]>): string {
  return `${economics.dimout ? "经济策略" : "预留策略"} · ${economics.mode}`;
}

export function diagnosticsRow(report: InspectReport): ExpandableRow {
  return {
    id: "diagnostics",
    label: "诊断 · 本地快照",
    children: [
      catalogRow(report),
      tiersRow(report),
      reliabilityRow(report),
      ...(report.economics
        ? [
            diagnosticSection({
              row: {
                id: "reserve",
                label: economicPolicyLabel(report.economics),
                children: [
                  ...dimoutRows(report.economics.dimout),
                  ...report.economics.sources.map((source, i) => ({
                    id: `reserve-source-${i}`,
                    label: `来源：${source.source} · 范围：${source.scope} · 权威：${source.authority}`,
                    children: [
                      jsonTreeRow(
                        "证据",
                        {
                          freshness: source.freshness,
                          observedAgeMs: source.observedAgeMs,
                          periods: source.periods,
                        },
                        `reserve-evidence-${i}`,
                      ),
                    ],
                  })),
                  ...report.economics.diagnostics.map((diagnostic, i) =>
                    jsonTreeRow("预留诊断", diagnostic, `reserve-diagnostic-${i}`),
                  ),
                ],
              },
              evidence: economicsSectionEvidence(report.economics.mode, report.economics.dimout, report.economics),
              domainState: report.economics.dimout?.enabled ? report.economics.dimout.mode : report.economics.mode,
              observedAt: report.observedAt,
            }),
          ]
        : []),
      ...(report.reliabilityV2
        ? [diagnosticSection({ row: jsonTreeRow("健康熔断状态", report.reliabilityV2, "reliability-v2"),
          evidence: reliabilityV2SectionEvidence(report.reliabilityV2), domainState: report.reliabilityV2.status, observedAt: report.observedAt })]
        : []),
      ...(report.affinity ? [diagnosticSection({ row: jsonTreeRow("模型亲和", report.affinity, "affinity"),
        evidence: affinityInspectEvidence(report.affinity), domainState: report.affinity.status, observedAt: report.observedAt })] : []),
      ...(report.diagnostics.length === 0
        ? [{ id: "no-diagnostics", label: "诊断：无" }]
        : []),
      ...report.diagnostics
        .filter((d) => d.severity === "info")
        .map((d, i) => ({
          id: `info-${i}`,
          label: `信息：${d.repair}`,
          children: [
            jsonTreeRow(
              "诊断详情",
              {
                code: d.code,
                ...(safeInteractiveDiagnosticPath(d.path) ? { path: d.path } : {}),
                tier: d.tier,
                entryIndex: d.entryIndex,
                ruleIndex: d.ruleIndex,
                model: d.model,
              },
              `info-details-${i}`,
            ),
          ],
        })),
    ],
  };
}
