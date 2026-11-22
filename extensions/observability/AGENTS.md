# extensions/observability/ — 实现细则

> 本目录的**规则**（必须交什么、为什么）在本文件「分析结果导出（本目录所有插件强制）」一节（第 2 部分）；
> 决策与否掉的选项见 [ADR-0104](../../docs/adr/0104-analytics-export-artifacts.md)。
>
> 本文件同时承载两类内容：前半「实现层细则」（列定义、口径、键位、文件布局），后半「规则」（必须交什么）。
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

## pi-time-journal（时间账本）

决策见 [ADR-0113](../../docs/adr/0113-time-journal-data-model-and-scope.md)（`D1`–`D10`）；术语见根
[`GLOSSARY.md`](../../GLOSSARY.md) 的「时间账本」节。**本插件回答"精力投向哪、以什么形式"，不是"花了多少 token"。**

### 数据分层

| 层          | 落点                                                                                 | 说明                                                                                    |
| ----------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| raw（采集） | `~/.pi/agent/extensions-data/pi-time-journal/raw/<YYYY-MM-DD>.events-<writer>.jsonl` | 分钟桶（高频信号计数）+ 点事件（离散语义）。**按天 + 按 writer 分片**，单一写者不需要锁 |
| 派生        | 内存（不落盘）                                                                       | 每次即时算 → 改口径/登记表可重算历史，无需重采                                          |
| 导出        | 见下「导出」                                                                         | 四件套，与 `session-analytics` 同契约                                                   |

raw 记录类型是**封闭集**（`collect/types.ts` 的 `KNOWN_TYPES`）：`b` / `prompt` / `appr` / `tool` / `gen` /
`focus` / `agent_status` / `turn` / `skill` / `label`。加类型要升 `RAW_SCHEMA_VERSION`；读取侧遇到未知 `t`
只 `warn` 跳过。回填记录带 `origin:"backfill"`（派生层据此标 `precision`）。

### 形式判定（`derive/mode.ts`）

| 序  | 条件                                                                        | 形式           |
| --- | --------------------------------------------------------------------------- | -------------- |
| 1   | 该分钟 `keys>0` 或人类主动提交（`interactive`/`rpc`；`extension` 注入不算） | `driving`      |
| 2   | Agent 活跃 且 有滚动/确认窗/焦点                                            | `supervising`  |
| 3   | Agent 活跃 且 人零信号                                                      | `autonomous`   |
| 4   | Agent 不活跃 且 有滚动                                                      | `reviewing`    |
| 5   | **区间层**：连续只有焦点 ≥ `idleSuspectMinutes`                             | `idle-suspect` |

三个计数互不冒充：`human_episodes`（humanMs>0 的段数）/ `agent_runs`（Agent 分钟按 60s gap 连通）/
`agent_turns`（journal `turn_end`）。`driving` 的语义是「**我在主动操作**」，不是「我在推它做」——agent 空闲但
我正在打命令时也不该被静默丢弃（见 ADR-0113 与 `.scratch/pi-time-journal/spec.md` 第 11 节）。

### 导出

- 视图：`project`（一级仓库根 / `__noise__` / `__ungrouped__`）、`worktree`（二级 cwd）、`label`（会话标题）、
  `mode`、`tool`、`skill`【marker-only，见下】、`model`、`dow`、`tod`、`episode`、`period`【日历档，见下】
- `daily.csv` 恒 127 行（7/30/90），**只允许整数**（噪声/未归组以分钟数列出，比率进 `run-meta.json`）。
  日历档（`W`/`M`）**不进** `daily.csv`——那列的语义是「一天一行」，周/月行放进去会被读成「那一天的数据」
- `breakdown.csv`：`cost` 是**唯一**小数列（USD，固定 6 位）；episode 明细用
  `key=<date>#<seq>#<project>#<mode>` + `metric=start_ms|end_ms|human_ms|agent_ms` 编码，不新增第五个文件
- 会话标题按 `L3` 决定**无差别进 HTML 与 CSV**；入快照前规范化开头的 `= + - @ TAB CR`（防表格公式注入，
  同时保住「同一份快照在 CSV/HTML 里逐值相等」——**不在序列化层中和**）
- 导出与历史回填**共用同一个 horizon** = `min(最长滚动档起点, 8 个自然月首日往前补到那一周的周一 → 今天)`
  （不是面板的"今天"；末尾补周日是为了**首片被完整覆盖**——周片片首可早于月首最多 6 天，只读到月首会让首片
  缺几天却仍标 `complete`）。两处都从 `exportHorizonDays()` 取跨度，不各写一份。`scannedAt` 在解析前取定，
  `exportedAt` 是按键时刻
- 回填**首次全量、之后按增量日**（`planBackfill`）：checkpoint 记 `lastBackfillDay` + 累计覆盖首日
  `coverageFrom`，日常只补「上次回填之后」的缺口；没有 `coverageFrom`（旧 checkpoint）或覆盖首日晚于 horizon
  时退回全量补全。逐日重扫整个 horizon 是 ~13 s 的读写成本（ADR-0122 背景实测 24k 会话文件）
- 覆盖不足必须**可见**：`run-meta.source` 记 `coverageFrom` / `coverageDays` / `coverageShortfallDays`，
  一律由 checkpoint 的累计覆盖首日算出（**不从"上次请求的天数"反推**——会话跨日常开时回填不重跑，那样会把
  从未回填的几天报成已覆盖）；`index.html` 元信息条在有缺口时就地显示（ADR-0122 `D6`；静默空片会被读成"那几个月没干活"）
- 落点：默认全局；`/time export --project` 显式锚 **repoRoot**，写前探测 git 忽略并在 `run-meta.json` 记 `gitIgnored`

### 命令与键位

| 入口                                          | 作用                                                                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `/time`                                       | 面板：项目视图 ⇄ 时间线视图                                                                                            |
| `/time export [--project]`                    | 导出四件套（非交互回显路径）                                                                                           |
| `/time purge --before <YYYY-MM-DD>` / `--all` | 删原始分片（**需确认**；删后还清内存缓冲，否则 flush 会把删掉的数据写回）                                              |
| 面板 `j/k` `enter` `v` `e` `q`                | 移动 / 展开 / 切视图 / 导出 / 退出                                                                                     |
| 面板 `t` / `←→`                               | 切档（`1 → 7 → 30 → 90 → 本周 → 本月`）/ 按**当前档的单位**步进                                                        |
| 列表视口                                      | 两个视图都按视口切片（光标跟随），超出时显式显示位置（时间线「共 N 段」/ 项目「共 N 项」）；`maxRows` 可注入（测试用） |

### 已知欠账

- **口径 revision（2026-11-22）**：`episodes` / `human_episodes` / `agent_runs` / `projects` 是**不可加指标**，
  `episodes`/`human_episodes`/`agent_runs` 已改为「按段起点归片、片内整段派生」；`projects` 仍是**片内自身派生**
  （该片内 `active_minutes > 0` 的具名项目数，不可跨片相加，但语义本就是"这一片里有哪些项目"）。历史
  `daily.csv` 的 `episodes` 类数字因此下降约 3%（跨午夜的段不再在两天各算一次）；新旧导出靠
  `run-meta.revision` 区分，旧导出不追改（ADR-0123 `D3`）。
- **日历档（`view=period`）**：`window=W`（ISO 周，周一为首日、键用 ISO 年，`2027-01-01 → 2026-W53`）与
  `window=M`（自然月）。**周期容器叫「片」（period），「桶」只指分钟桶**；片数不写死——由 horizon 自然导出
  （约 34 片周 / 恰好 8 片月，ADR-0122 `D5`）。每个片带 `projects`/`episodes` 等 11 个 metric；空片**补零行**
  （与 `dow`/`tod` 的固定维度一致）；当期未走完的片照出，`run-meta.periods[].complete=false`，
  `index.html` 就地标「截至目前」，CSV 不加列（ADR-0122 `D2`/`D4`）。
- 面板日历档一次只读**一个片**（当期到今天 / 历史片整段，周 ≤ 7 天、月 ≤ 31 天），长序列趋势由导出报告承担
  （ADR-0122 `D5`）。

- 回填是**整日覆盖**（`RawWriter.replace`）：同一批 journal 复跑得到逐字节相同的分片
  （实测两次运行字节数完全一致）。若某天在窗口内但这次没有任何记录，旧分片保留原样（不做"空则删除"）。
- 回填按 `session id` 去重（同一 id 的多个文件视为副本）。**内容相同但 id 不同**的会话仍分别计入
  ——那是"确实发生过两次"，不是副本（实测 `pi-clone-test-*` 会造出 9 个同内容不同 id 的会话，
  它们落在 `__noise__` 桶，不影响项目排行）。
- `skill` 视图是 **marker-only**（回填期从 `<skill name="...">` 抽取），`run-meta.skillDetection` 显式标注；
  升级到「marker ∪ 目录校验读取」需与 `session-analytics` 共用判据（票 09 的语义层共享）。
- 无语义层共享：`ParsedSession`（聚合）与 entry 时间线（逐条）各留一份，漂移风险靠共享常量 + 同 fixture 断言缓解。
- 无 herdr 时「读输出/审视」**结构上不可见**（只能落 `idle-suspect`）；这是 ADR-0113 `D6` 写死的诚实边界，别在文档里粉饰。

### 跑法

```bash
npx vitest run test/vitest/extensions/pi-time-journal
npx vitest run test/vitest/extensions/pi-analytics-export
CI=true bash test/e2e/scripts/run-e2e.sh --ext pi-time-journal
CI=true bash test/e2e/scripts/run-e2e.sh --ext session-analytics   # 共享层迁移后必须仍绿
```

## 分析结果导出（本目录所有插件强制）

本目录下**所有**插件（含未来新成员）必须提供「TUI 之外的时间点实体结果」导出。判据是**目录**，不是功能描述——
`meta/pi-lab`、`context/smart-context`、`tui/whimsical`、`tui/recap` 等同样会「分析」的插件**不受**本约束。

- **显式触发，默认零副作用**：只在用户主动要求时落盘（当前 `session-analytics` 为面板内 `e` 键；
  字母键沿用该文件既有判定 `data.toLowerCase() === 'e'`，方向/翻页/退出键用 `matchesKey`）。打开面板不产生文件。B 类交互（ADR-0068）：判据用 `ctx.hasUI`，无 UI 时不可达是已知残余风险。
- **全量快照**：一次导出 = 该运行加载到的**全部**维度（窗口 × 视图 × 各自合法 metric + 每日序列），
  与当前 UI 状态无关；导出函数**不得**收「当前视图/窗口」参数。同样的会话数据 → 逐字节相同的 CSV。
- **四件套**（同目录）：`daily.csv`、`breakdown.csv`、`run-meta.json`、`index.html`。CSV 保持纯数据
  （无注释行、无千分位/货币符号/百分号，成本固定 6 位小数，含分隔符字段按 RFC4180 引用）；出处一律进 JSON。
- **人可读产物自述**：`index.html` 顶部必须展示导出时间、窗口范围、数据源路径、扫描/解析计数、
  pi 版本、插件版本、快照指纹——不允许要求读者去翻旁边的 JSON。
- **HTML 不变量**：单文件、零外部请求、离线双击可用、不引第三方包（图表手写 CSS/SVG）。
  将来内联 JS 不违反它，但一旦内联数据必须 base64 塞进 `<script type="application/json">`，不得字符串插值。
- **落点与保留**：**默认** `~/.pi/agent/extensions-data/<plugin>/exports/<timestamp>/`（用户级，跨 cwd 统一），
  滚动保留最近 20 份。**例外（ADR-0113 `D9`）**：成员可额外提供**显式触发的项目级导出**，落
  `<repoRoot>/.pi/extensions-data/<plugin>/exports/<timestamp>/`——**锚 repoRoot 而不是 cwd**（worktree 各自持有 `.pi`，
  锚 cwd 会把同一份全局账本的导出散成多份互不相见的目录）；两个落点各自计数保留份数。
  模板等私有资源放插件目录内、用 `dirname(import.meta.url)` 定位（ADR-0074 D3）。
- **可机检**：每个成员必须配双层断言——vitest（按键 → 注入 `exportsRoot` 指向临时目录、走真实
  写盘，比对产物内容）+ e2e（真实按键 → 断言目录、每日行数、元数据字段、HTML 与 CSV/指纹一致）。
  只有「文件存在」的断言不算。
- **契约与实现分层**：规则只管「必须交什么」；渲染实现先住
  `extensions/observability/<plugin>/export/`，出现第二个成员时再抽 `@zenone/pi-analytics-export`。

> 实现细则（CSV 列定义、窗口口径、键位、保留实现）见本文件下文与 `extensions/observability/export/`。
> 该文件**不会被 pi 自动加载**（context file 只从 cwd 及其祖先取），所以必须有上面这条指针。
> 决策与否掉的选项见 [ADR-0104 analytics-export-artifacts](../../docs/adr/0104-analytics-export-artifacts.md)。

**禁止裸 `console.log/error`**：一律 `createLogger('<ext-name>')`。API 与配置见 [`extensions/meta/pi-logger/`](../meta/pi-logger) 与技能 `pi-logger`。

**自动推进或注入的扩展必须埋点**：触发型把事实放进消息 `details`，非触发型 `appendFact`。
字段与「不重记」清单见 `docs/adr/0107-*.md` 与 [`extensions/meta/pi-journal/`](../meta/pi-journal)。
