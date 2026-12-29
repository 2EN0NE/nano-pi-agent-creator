import type { Evidence } from "../modules/diagnostics/contracts.ts";
import type { ExpandableRow } from "./expandable-rows.ts";

export interface DiagnosticSectionInput {
  readonly row: ExpandableRow;
  readonly evidence: Evidence;
  readonly domainState?: string;
  readonly observedAt: number;
}

function timestamp(value: number): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "未知";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Shared presentation only. Status, source, state and limitation come from domain-owned evidence. */
export function diagnosticSection(input: DiagnosticSectionInput): ExpandableRow {
  const { row, evidence, domainState, observedAt } = input;
  const children = [...(row.children ?? []),
    { id: row.id + "-evidence-status", label: "证据：" + evidence.status },
    { id: row.id + "-evidence-source", label: "来源：" + evidence.source }];
  if (domainState) children.push({ id: row.id + "-domain-state", label: "状态：" + domainState });
  if (evidence.reason) children.push({ id: row.id + "-evidence-reason", label: "原因：" + evidence.reason });
  if (evidence.sourceObservedAt !== undefined) children.push({ id: row.id + "-source-observed", label: "来源观测时间：" + timestamp(evidence.sourceObservedAt) });
  children.push({ id: row.id + "-read-at", label: "读取时间：" + timestamp(observedAt) });
  return { ...row, children };
}
