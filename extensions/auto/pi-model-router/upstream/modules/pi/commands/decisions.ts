import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readRecentDecisions, MAX_LOOKBACK_DAYS } from "../../../router-decisions.ts";
import { decisionsCsv, formatAuditText, summarizeDecisions } from "../../../decision-audit.ts";
import { BIFROST_JSON_PREFIX } from "../../../ui/preview-report.ts";
import { uiResult } from "./host-ops.ts";

// Pi adapter handler for the hidden `/model-router decisions` command (ADR-0177 D6).
// Read-only with respect to routing and BifrostState; the only effect is the
// optional --export files.

interface DecisionsArgs {
  readonly days: number;
  readonly json: boolean;
  readonly exportDir?: string;
}

function parseDecisionsArgs(args: string): DecisionsArgs | { error: string } {
  const tokens = args.split(/\s+/).slice(1).filter(Boolean);
  let days = MAX_LOOKBACK_DAYS;
  let json = false;
  let exportDir: string | undefined;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token === "--json") { json = true; continue; }
    if (token === "--days") {
      const value = Number(tokens[index + 1]);
      if (!Number.isInteger(value) || value < 1 || value > 365) return { error: "--days 需要 1–365 的整数" };
      days = value;
      index += 1;
      continue;
    }
    if (token === "--export") {
      const value = tokens[index + 1];
      if (!value) return { error: "--export 需要一个目标目录" };
      exportDir = value;
      index += 1;
      continue;
    }
    return { error: `未知参数：${token}（支持 --days N / --json / --export <dir>）` };
  }
  return { days, json, ...(exportDir ? { exportDir } : {}) };
}

export async function handleDecisions(ctx: ExtensionContext, args: string): Promise<void> {
  const parsed = parseDecisionsArgs(args);
  if ("error" in parsed) {
    await uiResult(ctx, "决策汇总", [parsed.error]);
    return;
  }
  const now = new Date();
  // 时间升序给 CSV，汇总与顺序无关。
  const records = readRecentDecisions(process.cwd(), 1_000_000, now, undefined, parsed.days).reverse();
  const summary = summarizeDecisions(records, { days: parsed.days, now });
  // 导出是显式请求的副作用，`--json` 只是换输出通道：两者同用时都要落盘。
  const exported: string[] = [];
  if (parsed.exportDir) {
    const dir = resolve(process.cwd(), parsed.exportDir);
    mkdirSync(dir, { recursive: true });
    const csvPath = join(dir, "decisions.csv");
    const summaryPath = join(dir, "summary.json");
    writeFileSync(csvPath, decisionsCsv(records));
    writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
    exported.push(`已导出：${csvPath}`, `已导出：${summaryPath}`);
  }
  if (parsed.json) {
    console.error(`${BIFROST_JSON_PREFIX}${JSON.stringify(summary)}`);
    return;
  }
  await uiResult(ctx, "决策汇总", [...formatAuditText(summary), ...exported]);
}
