/** The `preview` subcommand word, as it appears in `args` and in the registry. Single source so the parser, the completion row, and the menu row cannot drift. */
export const PREVIEW_SUB = "preview";

export interface CommandSpec {
  readonly value: string;
  readonly description: string;
  readonly argumentHint?: string;
  readonly aliases?: readonly string[];
  // Orders the dashboard and never hides a command. An entry with no `menu`
  // still appears, after the common ones. That is what makes a new registry
  // command show up in /model-router without a second edit.
  readonly menu?: "common";
  // Marks a member of an on/off-style pair, and carries everything the
  // dashboard needs to place it: which bit of state it mirrors, which way it
  // pushes that bit, and the note it shows while pushing it is a no-op. One
  // registry entry, so a new reflected command cannot half-register.
  readonly reflects?: {
    readonly state: "enabled" | "pinned";
    readonly sets: boolean;
    readonly note: string;
  };
}

/** 可见集上限：dashboard 与补全都最多显示这么多行，其余命令仍可按完整名执行。 */
export const DASHBOARD_LIMIT = 10;

export const BIFROST_COMMAND_OPTIONS: readonly CommandSpec[] = [
  // Reflected pairs first. The dashboard puts a reflected pair ahead of every
  // other row, in the order these states are first mentioned here.
  {
    value: "on",
    description: "启用路由",
    reflects: { state: "enabled", sets: true, note: "已开启" },
  },
  {
    value: "off",
    description: "关闭路由",
    reflects: { state: "enabled", sets: false, note: "已关闭" },
  },
  {
    value: "pin",
    description: "钉住当前模型",
    reflects: { state: "pinned", sets: true, note: "已钉住" },
  },
  {
    value: "unpin",
    description: "恢复路由（取消钉住）",
    reflects: { state: "pinned", sets: false, note: "未钉住" },
  },
  // Common commands, in menu order. The two prompt commands lead because both
  // prefill the editor rather than run: keep them adjacent.
  {
    value: PREVIEW_SUB,
    description: "预览某条提示词的路由结果",
    argumentHint: `[--offline] [--trace] [--json] <prompt>`,
    menu: "common",
  },
  {
    value: "benchmark",
    description: "对基准提示词做路由分类",
    argumentHint: "<prompt>",
    menu: "common",
  },
  { value: "providers", description: "列出可用 provider", menu: "common" },
  { value: "probe", description: "探测可用模型", menu: "common" },
  {
    value: "init",
    description: "刷新模型清单并保存配置（加 -f 先探测）",
    aliases: ["init -f"],
    menu: "common",
  },
  { value: "classifier status", description: "查看分类器状态", menu: "common" },
  { value: "reload", description: "编辑后重载配置", menu: "common" },
  {
    value: "validate",
    description: "校验已加载配置与模型引用",
    argumentHint: "[--json]",
    menu: "common",
  },
  {
    value: "inspect",
    description: "查看已配置模型与本地健康度",
    argumentHint: "[--json]",
    menu: "common",
  },
  {
    value: "config reconcile",
    description: "预览或应用精确生成的模型成员",
    argumentHint: "[flags]",
  },
  {
    value: "config migrate",
    description: "预览或应用显式的 schema 迁移",
    argumentHint: "[--source project|workspace|user] [--apply --proposal <digest>]",
  },
  { value: "reliability", description: "查看 provider 冷却" },
  {
    value: "reliability reset",
    description: "清除某个 provider 的冷却",
    argumentHint: "--provider <provider-id>",
  },
  {
    value: "reliability migrate",
    description: "一次性导入旧 v1 可靠性文件到 v2",
    argumentHint: "[--fresh]",
  },
  // Everything else, in declaration order.
  { value: "cache stats", description: "查看分类缓存统计" },
  { value: "cost", description: "查看本会话用量与成本估算" },
  { value: "ab", description: "查看 A/B 效果摘要与调优建议", argumentHint: "[apply|dismiss|undo <id>]" },
  {
    value: "decisions",
    description: "查看路由决策汇总（窗口/派发/结果）",
    argumentHint: "[--days N] [--json] [--export <dir>]",
  },
  // Reachable from the dashboard now that the menu is derived from the
  // registry, and still unconfirmed: this writes the cache file immediately.
  // docs/ui-enhancements.md lists "Destructive confirmation - Confirm cache
  // clear/config overwrite/long probe" as a Next item. Deliberately left as is
  // here; confirmation is a separate behavior change.
  { value: "cache clear", description: "清空分类缓存" },
  { value: "classifier", description: "选择分类器后端" },
  { value: "classifier on", description: "本会话启用 LLM 分类器" },
  { value: "classifier off", description: "本会话关闭 LLM 分类器" },
  { value: "classifier inherit", description: "清除本会话的分类器覆盖" },
  { value: "classifier test", description: "测试选定的分类器后端" },
  { value: "classifier test context", description: "用固定合成对话测试分类器传输" },
  { value: "debug", description: "查看配置与路由状态" },
] as const;

export function getBifrostCommandCompletions(prefix: string) {
  const normalized = prefix.trim().toLowerCase();
  // Aliases are completion-only: dispatch reaches them through the parent's
  // matcher, never through this list. Flattening here also keeps the exact-match
  // early return below alias-aware.
  const entries = BIFROST_COMMAND_OPTIONS.flatMap((command) => [
    { value: command.value, description: command.description },
    ...(command.aliases ?? []).map((alias) => ({ value: alias, description: command.description })),
  ]);
  // Exact commands should submit on first Enter. Returning a completion for
  // an already-complete command makes Pi accept the suggestion first and
  // leave the command text stuck in the editor until a second Enter.
  if (entries.some((entry) => entry.value === normalized)) return null;
  const items = entries
    .filter((entry) => entry.value.startsWith(normalized))
    .map((entry) => ({
      value: entry.value,
      label: entry.value,
      description: entry.description,
    }));
  // [pi-model-router patch-14] 候选列表与 dashboard 同口径：最多 10 条
  // （票 19「命令可见集收敛」）。完整名仍可直接键入执行——补全只是提示，不是白名单。
  const capped = items.slice(0, DASHBOARD_LIMIT);
  return capped.length > 0 ? capped : null;
}

type CommandModeState = Readonly<{ enabled: boolean; pinned: boolean }>;
type CommandGroup = "state" | "common" | "other";

interface SurfaceRow {
  readonly spec: CommandSpec;
  readonly group: CommandGroup;
  readonly inert: boolean;
  readonly note: string | null;
}

export function bifrostModePhrase(state: CommandModeState): "off" | "pinned" | "on" {
  return !state.enabled ? "off" : state.pinned ? "pinned" : "on";
}

function groupOf(spec: CommandSpec): CommandGroup {
  return spec.reflects ? "state" : spec.menu === "common" ? "common" : "other";
}

// Preserve declaration order within a group; actionable reflected commands
// lead their own pair. Keep the bare description separate from the state note.
export function commandSurface(
  state: CommandModeState,
  catalog: readonly CommandSpec[] = BIFROST_COMMAND_OPTIONS,
): SurfaceRow[] {
  const reflectedStates = catalog.map((spec) => spec.reflects?.state);
  const groups: readonly CommandGroup[] = ["state", "common", "other"];
  const rows = catalog.map((spec) => {
    const inert = spec.reflects ? spec.reflects.sets === state[spec.reflects.state] : false;
    return {
      spec,
      group: groupOf(spec),
      inert,
      note: inert ? spec.reflects?.note ?? null : null,
    };
  });
  const pairOrder = (row: SurfaceRow): number =>
    row.spec.reflects ? reflectedStates.indexOf(row.spec.reflects.state) : 0;
  rows.sort((a, b) =>
    groups.indexOf(a.group) - groups.indexOf(b.group)
    || pairOrder(a) - pairOrder(b)
    || Number(a.inert) - Number(b.inert),
  );
  return rows;
}

type MatchKind = "exact" | "prefix" | "spaced";

// The adapter supplies a trimmed, lower-cased subcommand for matching and
// retains the original argument text for execution.
export function matchesCommand(kind: MatchKind, word: string, sub: string): boolean {
  switch (kind) {
    case "exact": return sub === word;
    case "prefix": return sub.startsWith(word);
    case "spaced": return sub === word || sub.startsWith(word + " ");
  }
}

interface CommandRoute {
  readonly value: string;
  readonly match: (sub: string) => boolean;
}

function uniqueRoute(routes: readonly CommandRoute[], value: string): CommandRoute {
  const matches = routes.filter((route) => route.match(value));
  if (matches.length !== 1) {
    throw new Error("Bifrost: expected one route for command " + JSON.stringify(value));
  }
  return matches[0];
}

function recordName(names: Set<string>, value: string): void {
  if (names.has(value)) throw new Error("Bifrost: duplicate command or alias " + JSON.stringify(value));
  names.add(value);
}

// Validate the actual adapter routes, not a second route inventory. A grouped
// command may be served by a parent matcher when its menu row prefills arguments.
export function assertCommandRoutes(
  routes: readonly CommandRoute[],
  catalog: readonly CommandSpec[] = BIFROST_COMMAND_OPTIONS,
): void {
  const used = new Set<CommandRoute>();
  const names = new Set<string>();
  for (const spec of catalog) {
    recordName(names, spec.value);
    const route = uniqueRoute(routes, spec.value);
    if (!spec.argumentHint && route.value !== spec.value) {
      throw new Error("Bifrost: no direct dashboard route for " + JSON.stringify(spec.value));
    }
    used.add(route);
    for (const alias of spec.aliases ?? []) {
      recordName(names, alias);
      if (uniqueRoute(routes, alias) !== route) {
        throw new Error("Bifrost: alias reaches a different route " + JSON.stringify(alias));
      }
    }
  }
  for (const route of routes) {
    if (!used.has(route)) throw new Error("Bifrost: unadvertised route " + JSON.stringify(route.value));
  }
}
