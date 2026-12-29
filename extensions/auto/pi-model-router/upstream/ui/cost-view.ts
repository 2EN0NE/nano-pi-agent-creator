import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, sliceByColumn } from "@earendil-works/pi-tui";
import { ExpandableRows, type ExpandableRow } from "./expandable-rows.ts";
import type { CostReportData, CostTotals } from "../cost-report.ts";
import { wrapApprovalLines } from "../config-approval.ts";
import { renderPanel } from "./panel.ts";

type CostTheme = Pick<ExtensionContext["ui"]["theme"], "fg">;

function cost(usage: CostTotals): string {
  if (!usage.count || usage.count === usage.unknownCost) return "不可用";
  const known = `$${usage.cost.toFixed(6)}`;
  return usage.unknownCost ? `${known} 已知 + 未知（${usage.unknownCost} 条未定价）` : known;
}

function summary(usage: CostTotals, malformed = 0): string {
  return `${cost(usage)}${malformed ? " + 未知" : ""}${usage.incomplete ? " · 部分数据" : ""}`;
}

function details(id: string, usage: CostTotals): ExpandableRow[] {
  const suffix = usage.usageValid ? "" : "（部分数据）";
  return [
    { id: `${id}-records`, label: `${usage.count} 条记录${usage.unknownCost ? ` · ${usage.unknownCost} 条费用未知` : ""}` },
    { id: `${id}-input`, label: `输入 ${usage.input.toLocaleString()} · 输出 ${usage.output.toLocaleString()}${suffix}` },
    { id: `${id}-cache`, label: `供应商缓存 读 ${usage.cacheRead.toLocaleString()} · 写 ${usage.cacheWrite.toLocaleString()}${suffix}` },
  ];
}

function modelRow(id: string, model: string, usage: CostTotals): ExpandableRow {
  return { id, label: model, detail: cost(usage), children: details(id, usage) };
}

function about(): ExpandableRow {
  return { id: "about", label: "关于这些数字", children: [
    { id: "about-scope", label: "请求按用户消息划分；部分活动可能落在划分范围之外。" },
    { id: "about-history", label: "历史可能包含复制的分叉与其他分支。" },
    { id: "about-estimate", label: "费用是估算值而非账单；显示为零不能证明用量免费。" },
    { id: "about-routing", label: "路由原因不可用；判定与探测成本可能缺失。" },
    { id: "about-savings", label: "缺少基线时无法得知节省金额。" },
  ] };
}

function requestRows(data: CostReportData): ExpandableRow[] {
  const groups = data.activeBranch.groups.map((group, index) => {
    const id = `request-${index}`;
    return { id, label: `请求 ${index + 1}* · ${group.totals.count} 条记录`, detail: cost(group.totals), children: group.responses.map((response, n) => modelRow(`${id}-model-${n}`, response.model, response.usage)) };
  }).reverse();
  const rows: ExpandableRow[] = [...groups];
  if (data.unassigned.count) rows.push(modelRow("unassigned", "未归属的助手用量", data.unassigned));
  rows.push(...data.activeBranch.auxiliary.map(({ label, usage }, n) => modelRow(`other-${n}`, `其他：${label}`, usage)));
  rows.push(about());
  return rows;
}

function modelRows(data: CostReportData): ExpandableRow[] {
  return [...data.activeBranch.responses.map(({ model, usage }, n) => modelRow(`model-${n}`, model, usage)),
    ...data.activeBranch.auxiliary.map(({ label, usage }, n) => modelRow(`other-${n}`, `其他：${label}`, usage)), about()];
}

export function formatCostText(data: CostReportData): string[] {
  const lines = ["会话用量 · Pi 记录估算", `当前分支：${summary(data.activeBranch.totals, data.activeBranch.malformed)}`, `全部保留：${summary(data.allRetained.totals)}`, "", "请求（按用户消息边界推导）"];
  const append = (rows: readonly ExpandableRow[], depth = 0) => {
    for (const row of rows) {
      lines.push(`${"  ".repeat(depth)}${row.label}${row.detail ? ` · ${row.detail}` : ""}`);
      if (row.children) append(row.children, depth + 1);
    }
  };
  append(requestRows(data).filter((row) => row.id !== "about"));
  lines.push("", "模型（当前分支）");
  append(data.activeBranch.responses.map(({ model, usage }, n) => modelRow(`model-${n}`, model, usage)));
  lines.push("");
  append([about()]);
  return lines;
}

export class CostView {
  private view: "requests" | "models" = "requests";
  private readonly requests: ExpandableRows;
  private readonly models: ExpandableRows;
  private readonly data: CostReportData;
  private readonly size: () => { columns: number; rows: number };
  private readonly theme: CostTheme;
  private readonly done: () => void;
  private readonly requestRender: () => void;
  private bodyHeight = 1;

  constructor(data: CostReportData, size: () => { columns: number; rows: number }, theme: CostTheme, done: () => void, requestRender: () => void) {
    this.data = data; this.size = size; this.theme = theme; this.done = done; this.requestRender = requestRender;
    const available = () => ({ ...this.size(), rows: this.bodyHeight + 2 });
    this.requests = new ExpandableRows(requestRows(data), theme, available, () => {}, requestRender);
    this.models = new ExpandableRows(modelRows(data), theme, available, () => {}, requestRender);
  }

  invalidate(): void { this.requests.invalidate(); this.models.invalidate(); }

  render(width: number): string[] {
    const contentWidth = Math.max(0, width - 4);
    return renderPanel(this.renderContent(contentWidth), width, this.theme);
  }

  private renderContent(width: number): string[] {
    const fit = (text: string) => sliceByColumn(text, 0, Math.max(0, width), true);
    if (width < 20 || this.size().rows < 9) return [fit("请调整终端尺寸 · Esc 关闭")];
    const selected = this.view === "requests" ? this.requests : this.models;
    const header = ["会话用量 · Pi 记录估算", `当前分支  ${summary(this.data.activeBranch.totals, this.data.activeBranch.malformed)}`, `全部保留    ${summary(this.data.allRetained.totals)}`, this.view === "requests" ? "[请求]  模型" : " 请求  [模型]"].flatMap((line) => wrapApprovalLines(line, width));
    const footer = wrapApprovalLines("↑↓ 移动 · Enter 展开 · Tab 切换视图 · Esc 关闭", width);
    this.bodyHeight = Math.floor(this.size().rows * 0.8) - header.length - footer.length - 4;
    if (this.bodyHeight < 1) return [fit("请调整终端尺寸 · Esc 关闭")];
    return [this.theme.fg("accent", header[0]!), ...header.slice(1), ...selected.render(width), ...footer];
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) { this.done(); return; }
    if (matchesKey(data, "tab")) { this.view = this.view === "requests" ? "models" : "requests"; this.requestRender(); return; }
    (this.view === "requests" ? this.requests : this.models).handleInput(data);
  }
}

export async function showCostView(ctx: ExtensionContext, data: CostReportData): Promise<boolean> {
  if (!ctx.hasUI || ctx.mode !== "tui") return false;
  // dialog-source: human 成本视图：命令 /model-router cost 触发，仅人类
  await ctx.ui.custom<void>((tui, theme, _keys, done) => new CostView(data, () => tui.terminal, theme, done, () => tui.requestRender()),
    { overlay: true, overlayOptions: { width: "90%", maxHeight: "80%", anchor: "top-center", margin: 1 } });
  return true;
}
