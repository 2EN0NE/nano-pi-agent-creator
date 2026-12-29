/** Stable reason codes stay in inspection; user-facing text belongs here. */
const REASON_TEXT: Readonly<Record<string, string>> = {
  "allowance.scope_unsupported": "该范围不支持自动获取额度；请让代理配置手动额度事实。",
  "allowance.unsupported_provider": "该范围不支持自动获取额度；请让代理配置手动额度事实。",
  "allowance.unsupported_host": "该主机不支持自动获取额度；请让代理配置手动额度事实。",
  "allowance.unsupported_binding": "该绑定不支持自动获取额度；请让代理配置手动额度事实。",
  "allowance.scope_mixed_consumers": "自动获取要求仅由 Dimout 使用经济模块；请改用手动额度事实。",
  "allowance.scope_explicit_source_order": "已配置的来源顺序排除了自动获取；请改用手动额度事实。",
  "allowance.scope_source_capacity": "没有空间容纳自动额度来源；请让代理检查配置。",
  "allowance.scope_observer_fault": "额度获取失败；请检查诊断或使用手动额度事实。",
  "allowance.observer_fault": "额度获取失败；请检查诊断或使用手动额度事实。",
  "allowance.sample_expired": "额度证据已过期，需要重新读取。",
  "stale_fact": "额度证据已过期，需要重新读取。",
  "allowance.metadata_unavailable": "上次响应中没有可用的额度元数据，等待新证据。",
  "allowance.attribution_unavailable": "无法校验额度响应，等待新证据。",
  "allowance.publication_unavailable": "额度证据未被接受，请检查诊断。",
  "missing_fact": "正在等待可用的额度证据。",
  "conflicting_fact": "额度事实存在冲突；请让代理检查来源。",
  "insufficient_authority": "额度事实不满足已配置的权威要求。",
  "invalid_fact": "额度证据无效；请让代理检查事实。",
  "unsupported_fact": "不支持该额度证据；请检查已配置的范围。",
};

export function dimoutReasonText(reason: string): string {
  return Object.hasOwn(REASON_TEXT, reason) ? REASON_TEXT[reason]! : "请在 inspect 中检查额度证据。";
}

export function escapeDimoutId(value: string, max = 256): string {
  const bounded = value.length > max ? value.slice(0, max - 1) + "…" : value;
  // Escape rather than replace unsafe characters; distinct canonical IDs
  // must remain distinguishable in the bounded agent report.
  return bounded.replace(/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
}

type DimoutRuleLineInput = {
  tier: string;
  state: string;
  reason: string;
  acquisitionReason?: string;
  threshold?: number;
  windowFacts?: readonly { windowId: string; remainingRatio: number }[];
  omittedWindowFacts?: number;
};

function ruleDetail(rule: DimoutRuleLineInput): string {
  const cause = rule.reason === "missing_fact" ? rule.acquisitionReason ?? rule.reason : rule.reason;
  let detail = dimoutReasonText(cause);
  if (rule.state === "pressure") detail = "额度压力。";
  else if (rule.state === "healthy") detail = "高于阈值。";

  const acquisition = rule.acquisitionReason && cause !== rule.acquisitionReason
    ? ` 获取：${dimoutReasonText(rule.acquisitionReason)}`
    : "";
  return `${detail}${acquisition}`;
}

function percent(ratio: number): string {
  return `${Math.round(ratio * 10_000) / 100}%`;
}

export function dimoutRuleLine(rule: DimoutRuleLineInput): string {
  const threshold = rule.threshold === undefined ? "" : ` 阈值：${percent(rule.threshold)}。`;
  const readings = (rule.windowFacts ?? []).map(({ windowId, remainingRatio }) =>
    `${escapeDimoutId(windowId, 64)}=${percent(remainingRatio)}`).join(", ");
  const windows = readings ? ` 窗口：${readings}。` : "";
  const omitted = rule.omittedWindowFacts
    ? ` 另有 ${rule.omittedWindowFacts} 个窗口省略。`
    : "";
  return `${escapeDimoutId(rule.tier)} · ${rule.state}：${ruleDetail(rule)}${threshold}${windows}${omitted}`;
}
