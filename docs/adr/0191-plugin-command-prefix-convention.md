# ADR-0191: 插件多顶层命令共享主命令前缀（同前缀规范与 lint:plugin 门禁）

- 状态：accepted
- 日期：2026-12-27
- 关系：延伸 ADR-0139 D3（关键操作命令化）与 D6（插件内帮助与命令声明同源）；不修订既有命令 ADR。

## 背景

两件事同时成立：

1. **同前缀更易被发现**：主输入栏输入 `/review` 时，补全列表应同时出现 `/review` 与 `/review-end`，人第一次使用即可知道配套的结束命令；`/review` + `/end-review` 与 `/doc-review` + `/end-doc-review` 这类异前缀体系只能靠记忆。
2. **存量确实存在异前缀扩展**：`check-plugin-design.mjs`（第 6 组命令面撞名检查）已能静态提取每个扩展的 `registerCommand` 命令名；对全仓扩展扫描可见 5 个扩展注册了多条异前缀顶层命令：`files`（files/diff/changes）、`custom-compaction`（custom-compact/custom-compaction-rule/custom-compaction-setting）、`pi-rewind`（checkpoint/rewind）、`preset`（commands/mode/preset/prompt/skills/tools）、`pi-session-tree`（custom-session-tree/label/tree-stats）。给存量命令改名会破坏用户既有习惯与脚本。

## 考虑过的选项

- **选项 A（采纳）**：把「多顶层命令共享主命令前缀」定为规范并接入 `lint:plugin` 门禁；对 5 个存量扩展按 `(扩展标识, 命令名)` 逐条精确登记白名单，新增未登记异前缀命令仍被拦截。
- **选项 B**：只写进文档作建议，不加门禁。否决——文档约束不构成保障，会随时间漂移；本仓原则是能机械判定的优先写成门禁。
- **选项 C**：强制所有插件单顶层命令、其余全部子命令化。否决——对 `files`、`preset` 这类面向日常操作的多个平级入口过度收敛，破坏体验与存量脚本。
- **选项 D**：本次一并重命名 5 个存量扩展的命令。否决——收益低、破坏用户习惯与外部脚本，且与当前「review 命令收口」诉求无关。

## 决策

### D1 同前缀规范

单个扩展优先采用 `/<主命令> <子命令>` 形态；若确需拆分为多个顶层 `/` 命令，必须存在一个**主命令前缀 `P`**，`P` 本身是该扩展注册的命令之一，且该扩展所有顶层命令 `c` 均满足：`c === P` 或 `c` 以 `P-` 开头。例：`/review` 与 `/review-end`（`P = review`）。

### D2 存量白名单按 (扩展标识, 命令名) 精确登记

`scripts/check-plugin-design.mjs` 的 `MULTI_COMMAND_PREFIX_LEGACY` 仅登记 5 个存量扩展的既有命令：

| 扩展标识            | 白名单命令                                                              |
| ------------------- | ----------------------------------------------------------------------- |
| `files`             | `files`、`diff`、`changes`                                              |
| `custom-compaction` | `custom-compact`、`custom-compaction-rule`、`custom-compaction-setting` |
| `pi-rewind`         | `checkpoint`、`rewind`                                                  |
| `preset`            | `commands`、`mode`、`preset`、`prompt`、`skills`、`tools`               |
| `pi-session-tree`   | `custom-session-tree`、`label`、`tree-stats`                            |

白名单只豁免**已登记**的存量命令条目；向存量扩展新增未登记命令时，必须挂在该扩展某个已登记主命令的 `P-*` 下（如 `files-open` 挂 `files`），否则报 error。`review` 不在白名单中（`/review` 与 `/review-end` 天然合规）；新增白名单条目须修订本 ADR。

### D3 门禁与扫描口径

- 实现在 `scripts/check-plugin-design.mjs` 第 7 组（由 `npm run lint:plugin` / `npm run check` 执行），违规规则名 `command-prefix-mismatch`，报 error 并给出修复建议（合并为子命令或统一改名为同前缀）。
- 命令提取静态解析 `registerCommand(...)` 的字面命令名；跳过 `test/`、`tests/`、`fixtures/` 目录与 `*.test.*` 文件（测试夹具不是真实命令面）；动态拼接的命令名维持第 6 组的 `command-name-unresolved` warn。
- 门禁自测在 `test/vitest/scripts/plugin-design-gate.test.ts`，覆盖：单命令通过、同前缀多命令通过、异前缀多命令报错、存量白名单命中通过、存量扩展新增越界命令报错、存量扩展新增同前缀扩展命令通过。

### D4 文档落点

规范正文写入 `docs/extension-authoring.md`「扩展的命令命名规范（同前缀）」；`AGENTS.md` 目录指针表与 `docs/ui/template-ui/tui-interaction-patterns.md` 补对应索引指针，避免细则散落在多处。

## 权衡

- 白名单是一份显式技术债清单（5 个扩展共 17 条命令）；代价是清单长期存在、新增例外要走 ADR 修订；换来不破坏存量用户体验的同时拦住了新增异前缀命令。
- 静态扫描只认字面命令名：若命令名大量改为动态拼接，判定会退化为 warn（与第 6 组同一边界），届时需评估运行时命令清单或 AST 提取。

## 后果

- 正向：新扩展的多顶层命令天然同前缀，主输入栏 `/` 补全能直接展示配套命令（如 `/review` 与 `/review-end`）；门禁在提交前拦截异前缀新增。
- 代价 / 已知限制：5 个存量扩展继续混用异前缀；白名单条目需人工维护。
- 验证方式：`node scripts/check-plugin-design.mjs --error`（或 `npm run lint:plugin`）在当前仓通过；`test/vitest/scripts/plugin-design-gate.test.ts` 覆盖正反例；`npm test` 回归。
