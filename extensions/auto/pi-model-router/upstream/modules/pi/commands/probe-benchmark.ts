import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProbeResult } from "../../../probe.ts";
import type { PreviewTierDisplay } from "../../../ui/preview-report.ts";
import { REPORT_NONE, reportFooter, reportHeader, reportIndented, reportRow, reportRows } from "../../../ui/report-format.ts";
import { log as logNotice } from "../../../ui/notice.ts";
import { setBifrostStatus } from "../../../ux-status.ts";
import type { BifrostState } from "../state.ts";
import { clearBifrostWidgets, log, syncBifrostModeStatus, uiBusy, uiDone, uiOutput, uiResult } from "./host-ops.ts";

// Pi adapter handlers for the probe result rendering and /model-router benchmark.
// They own the host effects (widgets, notices, result emission); probe transport
// stays in probe.ts and tier resolution stays with resolveTierDisplay in the
// root adapter, injected by the caller.

/** The state subset the benchmark handler reads. */
export type BenchmarkState = Pick<
  BifrostState,
  | "config"
  | "enabled"
  | "pinned"
  | "economicPolicyValid"
  | "dimoutPolicy"
  | "getClassifierEnablementForSession"
  | "getPipeline"
>;

/** Tier display, owned by the root adapter and injected here. */
export type BenchmarkTierDisplay = (
  tier: string,
) => PreviewTierDisplay;

/**
 * Same precondition as `parsePreviewArgs`: `args` carries the `benchmark`
 * subcommand word, which `BENCHMARK_SUB.length` characters are removed before
 * the default prompt is substituted.
 */
const BENCHMARK_SUB = "benchmark";

const DEFAULT_BENCHMARK_PROMPT =
  "Write a short Python function to reverse a string and explain it briefly.";

export function renderProbeResults(
  ctx: ExtensionContext,
  results: ProbeResult[],
  path: string,
  persisted: boolean,
): void {
  const ok = results.filter((r) => r.status === "ok");
  const errs = results.filter((r) => r.status === "error");
  const timeouts = results.filter((r) => r.status === "timeout");
  const skipped = results.filter((r) => r.status === "skipped");

  const lines = [
    reportHeader(`探测结果（${results.length} 个模型）`),
    ...reportRows(
      [
        ["  可用", String(ok.length)],
        ["  错误", String(errs.length)],
        ["  超时", String(timeouts.length)],
        ["  跳过", String(skipped.length)],
      ],
      { align: true },
    ),
    "",
  ];

  if (errs.length > 0) {
    lines.push("错误：");
    for (const e of errs.slice(0, 10)) {
      lines.push(reportIndented(`${e.provider}/${e.model} — 错误`));
    }
    if (errs.length > 10) lines.push(reportIndented(`… 另有 ${errs.length - 10} 个`));
  }

  if (timeouts.length > 0) {
    lines.push("超时：");
    for (const t of timeouts) {
      lines.push(reportIndented(`${t.provider}/${t.model}`));
    }
  }

  lines.push(
    "",
    persisted ? `完整结果 → ${path}` : "当前探测结果无法保存。",
  );
  uiOutput(ctx, lines);

  renderProbeNotice(ctx, ok.length, results.length, path, persisted);
}

/** Rich notices are TUI-only; every other mode uses the plain command log. */
function usesNoticeEntry(ctx: ExtensionContext): boolean {
  return ctx.hasUI && ctx.mode === "tui";
}

function renderProbeNotice(
  ctx: ExtensionContext,
  okCount: number,
  total: number,
  path: string,
  persisted: boolean,
): void {
  if (okCount < total) {
    const message = persisted
      ? `${okCount}/${total} 个模型响应。详情见 ${path}。`
      : `${okCount}/${total} 个模型响应。当前探测结果无法保存。`;
    if (usesNoticeEntry(ctx)) logNotice(ctx, "探测", message, "warning");
    else log(ctx, message, "warning");
    return;
  }
  if (okCount === 0) return;
  const message = persisted
    ? `全部 ${okCount} 个模型均响应成功。`
    : `全部 ${okCount} 个模型均响应成功。当前探测结果无法保存。`;
  if (usesNoticeEntry(ctx)) logNotice(ctx, "探测", message, persisted ? "success" : "warning");
  else log(ctx, message, persisted ? "info" : "warning");
}

function tierLines(tierName: string, display: PreviewTierDisplay): string[] {
  const lines = [reportIndented(`${tierName} (${display.strategy} → ${display.selectedTier ?? REPORT_NONE}):`)];
  if (display.fallbackReason) lines.push(reportIndented(`回退原因：${display.fallbackReason}`, 2));
  lines.push(...display.requestedCandidateLines.map((line) => reportIndented(line, 2)));
  if (
    display.fallbackCandidateLines.length > 0 &&
    display.defaultTier &&
    display.defaultTier !== tierName
  ) {
    lines.push(reportIndented(`回退候选（${display.defaultTier}）：`, 2));
    lines.push(...display.fallbackCandidateLines.map((line) => reportIndented(line, 2)));
  }
  return lines;
}

export async function handleBenchmark(
  args: string,
  ctx: ExtensionContext,
  state: BenchmarkState,
  resolveTierDisplay: BenchmarkTierDisplay,
): Promise<void> {
  const prompt = args.slice(BENCHMARK_SUB.length).trim() || DEFAULT_BENCHMARK_PROMPT;
  const categories = Object.keys(state.config.models ?? {});

  if (categories.length === 0) {
    log(ctx, "尚未配置任何能力档；请先运行 /model-router init", "warning");
    return;
  }

  clearBifrostWidgets(ctx);
  setBifrostStatus(ctx, "正在基准测试提示词…", "accent");
  uiBusy(ctx, "正在判定基准提示词的能力档…");
  let classification;
  try {
    classification = await state.getPipeline(ctx).classify(prompt);
  } finally {
    uiDone(ctx);
    syncBifrostModeStatus(ctx, state);
  }
  const tier = classification.kind !== "unclassified" ? classification.tier : undefined;
  const source = classification.kind === "classified" ? classification.source : "fallback";

  const lines = [
    reportHeader("基准测试"),
    reportRow("提示词", prompt),
    reportRow("能力档", tier ?? REPORT_NONE),
    reportRow("来源", source),
    "各档位选择结果：",
  ];

  for (const tierName of categories) lines.push(...tierLines(tierName, resolveTierDisplay(tierName)));

  lines.push(reportFooter());
  await uiResult(ctx, "模型路由基准测试", lines);
}
