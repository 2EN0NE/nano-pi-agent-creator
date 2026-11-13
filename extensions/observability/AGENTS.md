# extensions/observability/ — 实现细则

> 本目录的**规则**（必须交什么、为什么）在根 [`AGENTS.md`](../../AGENTS.md) 的
> 「分析结果导出（`extensions/observability/`）」一节，决策与否掉的选项见
> [ADR-0104](../../docs/adr/0104-analytics-export-artifacts.md)。
>
> 本文件只写**实现层细则**：列定义、口径、键位、文件布局。
> ⚠️ pi 不会自动加载本文件（context file 只从 cwd 及其祖先取），入口是根 AGENTS.md 的指针。

## 导出文件布局

```text
~/.pi/agent/extensions-data/session-analytics/exports/
└── 2026-11-13T05-14-15Z/          # UTC 秒级时间戳，字典序 == 时间序
    ├── daily.csv                  # 每日序列：一行一天，每个窗口各一份
    ├── breakdown.csv              # 维度分解：长表
    ├── run-meta.json              # 自述出处 + 快照指纹
    └── index.html                 # 静态报告（单文件、零 JS）
```

落点由 `@zenone/pi-config` 的 `resolveConfigPaths('session-analytics').userDir` 推得，
不要手写路径拼接。

## 触发与代码布局

| 项       | 值                                                                                                                                                                                                     |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 触发表面 | 面板内 `e` 键（字母键用 `data.toLowerCase() === 'e'`，与既有 `q`/`t`/`s`/`h`/`j`/`k`/`l` 同口径；方向/翻页/退出用 `matchesKey`。`lint:tui` 的 `hardcoded-key-literal` 只禁裸字节字面量，不禁字母比较） |
| 重入保护 | `exporting` 标志；连按不产生第二个目录                                                                                                                                                                 |
| 回显     | 导出成功后面板状态行显示 `exported → <绝对路径>`；失败显示 `export failed: <原因>` 且不关闭面板                                                                                                        |
| 无 UI 时 | 不可达（B 类交互）。非交互命令路径不尝试导出                                                                                                                                                           |

```text
session-analytics/
├── index.ts          # 扩展入口 + 面板组件（只通过注入的 onExport 触达文件系统）
├── package.json      # 目录插件声明 + 版本号来源（写进 run-meta）
└── export/
    ├── snapshot.ts   # 聚合结果 → 全量快照（纯函数）
    ├── csv.ts        # 快照 → CSV 文本（纯函数）
    ├── meta.ts       # 快照 → run-meta.json（纯函数）
    ├── html.ts       # 快照 → index.html（纯函数）
    ├── template.css  # 报告样式（非 .ts：TUI 合规门禁只扫 .ts）
    ├── write.ts      # 落盘 + 滚动保留（唯一碰文件系统的地方）
    └── runner.ts     # 编排；入口层用动态 `import()` 调用，模块图因此无环
```

`export/*` 除 `write.ts`（落盘）、`runner.ts`（编排 + 读版本）与 `html.ts` 的
`loadReportStyles()`（`readFileSync` 读同目录 `template.css`）外都是纯函数——这是
「同样数据 → 同样文件」的实现前提；`renderHtmlReport` 本身仍接收样式字符串，保持纯。

## `daily.csv`

| 列            | 含义                                                              |
| ------------- | ----------------------------------------------------------------- |
| `window`      | 窗口天数：`7` / `30` / `90`                                       |
| `date`        | **本地**日 key（`YYYY-MM-DD`）                                    |
| `sessions`    | 当日会话数                                                        |
| `messages`    | 当日消息数（不含 `usage` / `compaction` / `branch_summary` 条目） |
| `tokens`      | 当日 token（cacheRead 计入；mock/faux 模型不计）                  |
| `cost`        | 当日成本（USD，6 位小数）                                         |
| `tool_calls`  | 当日工具调用次数                                                  |
| `skill_calls` | 当日技能激活次数（显式 marker ∪ 目录校验过的读取，取并集）        |

行数恒为 `7 + 30 + 90 = 127`。同一日期在 7/30/90 三个窗口下数值相同（窗口只是切片起点不同），
这条一致性已被单测钉住。

> **已知边界（不中和）**：RFC4180 引用不能阻止 Excel/LibreOffice 把以 `=`、`+`、`-`、`@` 开头的单元格
> 当公式执行。`breakdown.csv` 的 `key` 列理论上可承载这类值（模型 provider 名、工具名、技能名来自会话
> 条目与 MCP/扩展注册，不是本仓常量）。**当前选择不中和**（不加前置单引号）：那会改值，与 ADR-0104 D4
> 「CSV 保持纯数据」和「同一份快照在 CSV/HTML 里逐值相等」直接冲突，而 `cwd` 恒以 `/` 开头、其余键来自
> 受控命名空间，现实概率极低。消费者若把本文件交给 Excel，请先按文本导入；要彻底消除需新开决策（比如
> 强制引用 + 明确声明 Excel 不再是一等消费者）。

## `breakdown.csv`

长表：`window,view,key,metric,value`。

| view    | metric 档                             | key 口径                                                                       |
| ------- | ------------------------------------- | ------------------------------------------------------------------------------ |
| `model` | `sessions` `messages` `tokens` `cost` | `${provider}/${model}`                                                         |
| `cwd`   | 同上                                  | 规范化后的 cwd 绝对路径                                                        |
| `dow`   | 同上                                  | `Mon`…`Sun`（固定 7 桶，含 0 值）                                              |
| `tod`   | 同上                                  | `after-midnight` `morning` `afternoon` `evening` `night`（固定 5 桶，含 0 值） |
| `tool`  | `calls` `sessions` `errors`           | 工具名                                                                         |
| `skill` | `calls` `sessions`                    | 技能名                                                                         |

- `tool`/`skill` 没有 token/cost：一条 assistant 消息可含 N 个 toolCall，call 级归因在数据上不存在（ADR-0076 决策 4）。
- 非固定维度只导出出现过的键（不补零行），按「主 metric 降序、再按键名字典序」排列。
- `value` 为 `cost` 时固定 6 位小数，其余为整数。

## `run-meta.json`

`scannedAt`（窗口锚定时刻）、`exportedAt`（按键时刻）、`plugin`（name/version）、`piVersion`、
`source`（`sessionsRoot` / `filesScanned` / `sessionsParsed`）、`windows`（每窗口 days + 本地 from/to）、
`metricTaxonomy`（每个视图导出了哪些 metric）、`files`、`fingerprint`。

- **`scannedAt` 与 `exportedAt` 是两件事**：前者是解析开始前取定的 `now`，7/30/90 的窗口边界与所有数值都以它为准
  （解析耗时几秒到几分钟都不影响边界）；后者是你按下 `e` 的时刻。面板可以开很久再导出，先看 `exportedAt`
  会把「这份数字覆盖到什么时候」判错。它**不是**「解析完成时刻」。
- `fingerprint = sha256(JSON.stringify(snapshot))`，其中 snapshot 即 `{daily, breakdown}` 两个数组（顺序即输出顺序）。
  它同时出现在 `index.html` 里——这是「三份产物同源」的凭据。
- `files` 与真正写盘的清单由 runner 里同一份 producer 列表派生，不会各写一套而漂移。
- `sessionsParsed` 是**成功解析**的会话数；`filesScanned - sessionsParsed` 包含空会话、不可解析文件与中断，
  不区分这三者（不要在文档或 UI 里把它说成「失败数」）。

## `index.html`

静态报告：顶部元信息条 + 每个窗口一段（每日热度格 + 可折叠的每日表 + 6 张视图表）。

- 零 JS；禁用脚本时内容完整。
- 单文件：样式内联自 `template.css`，无外部字体/图片/CDN。
- 表格带 `data-window` / `data-view` / `data-key` / `data-metric` 属性，供 e2e 直接对账。
- 热度分 5 档（类名 `lv1`…`lv5`，0 档无类），档位在 `template.css` 定义——颜色不写进 `.ts`。

## 保留策略

`pruneExports(root, keep = 20)`：只识别 `EXPORT_DIR_PATTERN`（`YYYY-MM-DDTHH-MM-SSZ`）的目录，
按名称升序删掉超出 `keep` 的部分，返回被删目录名。同级其他文件/目录不动；目录不存在时安全返回 `[]`；
删除失败不影响本次导出（导出已写盘即算成功）。

## 测试

| 层     | 位置                                                             | 断言要点                                                                                                                                                                                                                     |
| ------ | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| vitest | `test/vitest/extensions/session-analytics-export.test.ts`        | 快照覆盖 3 窗口 × 6 视图；CSV 纯数据与可复现；元数据七字段（含 `scannedAt` 与 `exportedAt` 分开）；指纹随数据变；落盘/保留/原子写；**按键 → 注入 `exportsRoot` 走真实写盘 → 回显的路径就是磁盘上那份**；重入/失败/无导出能力 |
| e2e    | `test/e2e/extensions/session-analytics/tui-expect.smoke.test.sh` | 真实按键 → 四件套齐全、`daily.csv` 127 行、`run-meta.json` 字段、指纹出现在 `index.html`、HTML 无外部请求                                                                                                                    |

跑法：

```bash
npx vitest run test/vitest/extensions/session-analytics-export
CI=true bash test/e2e/scripts/run-e2e.sh --ext session-analytics
```
