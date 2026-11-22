# ADR-0122: 时间账本的日历档：周/月窗口与作用域

- 状态：accepted（2026-11-22 grilling 逐条确认）
- 日期：2026-11-22
- 关系：扩展 [ADR-0113](0113-time-journal-data-model-and-scope.md) 的 `D9`（导出契约新增日历档 `window=W|M` 与 `view=period`）；`daily.csv` 的不可加指标口径修正由 [ADR-0123](0123-time-journal-nonadditive-metrics.md) 承担，本条只依赖其「周期片内整段重算」结论；延续 [ADR-0104](0104-analytics-export-artifacts.md) 的四件套与「CSV 保持纯数据」立场
- 涉及路径：`extensions/observability/pi-time-journal/{export,derive,ui}/`、`GLOSSARY.md`

## 背景

ADR-0113 定下的导出只有**滚动窗口** `7/30/90`。它能回答「最近是不是在下滑」，**不能回答账期问题**：「这个月我投在哪些项目」「本周和上周比如何」——滚动 30 天永远是「过去 30 天」，跨到上月几天；相邻两次观察有 29 天重叠，比较的是重叠样本。用户提出要「按周/按月统计视图」。

定这份 ADR 前先实测了六组事实（都可复跑）：

1. **live raw 只有 36 天**：`2026-10-17` → `2026-11-22`，43 个分片 / 16 MB / 90,396 条。按月看今天只有 2 个片（其中 10 月残缺），按周有 5 个片。
2. **journal 有 8 个月存量**：`~/.pi/agent/sessions` 24,416 个会话文件，`2026-04` → `2026-11`。抽样 300 个文件外推全量回填 ≈ **13 秒 / 约 303k 条 raw**（一次性）。所以日历档的数据是够的，缺的是读、派生与回填覆盖（见 `D6`）。
3. **派生成本的主因是「逐日循环」**：用现有 90k 条 raw 合成到 272k 条（≈8 个月规模）后，`windows=[7,30,90]` 耗时 **333 ms / 127 行 daily**；再加一档 `240` 天窗口变成 **709 ms / 367 行 daily / breakdown +10k 行**。贵的不是记录量，是「240 天 × 每日一次 `buildTimelines`」。
4. **逐日读盘会成为按键瓶颈**：`readRaw` 实测 3.1 ms/MB（43 分片 / 16 MB → 50 ms）。按 live 速率外推 240 天 ≈ 100 MB ≈ **300 ms/次**，而面板每次按键都跑一遍。
5. **ISO 周的跨年坑**：`2027-01-01` 属于 **`2026-W53`**（2026 有 53 个 ISO 周）。用「日期的公历年 + 周号」会算出不存在的 `2027-W53`。
6. **同类插件没有可抄的周期实现**：`session-analytics` 的 6 个视图是 `model`/`cwd`/`dow`/`tod`/`tool`/`skill`，窗口同为 `7/30/90`；`dow`/`tod` 是**分布桶**（一周里哪天最忙），不是周期。共享包 `@zenone/pi-analytics-export` 只有 `csv`/`fingerprint`/`walk`/`write`，**不含窗口或视图逻辑**。

既有缺陷「跨午夜段被两个日桶各计一次（实测 349 段 vs 逐日相加 359 段，约 3%）」是日历档的直接前置：不修它，同一个段会同时进两个月。该修正独立成 [ADR-0123](0123-time-journal-nonadditive-metrics.md)，本条只消费其结论——**不可加指标必须在一片内整段重算**。

## 考虑过的选项

- **独立「周期」轴**（新增与窗口并列的第二维度）：被否决——两个概念做同一件事（决定"看多久"），面板要学两套切换语义，且 `breakdown.csv` 的 `window` 列将为周期行留空，消费者要按 `view` 分支判断"这一行有没有窗口"。代价大于收益。
- **日历档也进 `daily.csv`**：被否决——`date` 列的文档语义是「本地日 key，一行一天」。放进一周一行的数据后，`2026-11-16` 会被读成"11-16 这一天"。要么改列语义（消费者全废），要么加 `bucket` 列（改列属基础设施改造，见根 `AGENTS.md` 的「分析结果导出」约束）。
- **周用「周起始日」编码**（`2026-11-16` 而非 `2026-W47`）：被否决——零歧义但对账时要自己数第几周，丢掉周报语汇；起止日改由 `run-meta.periods[].from/to` 提供，两全。
- **不完整周期不显示**：被否决——等于「本月」要到下个月 1 号才存在，与账期视图的用途直接冲突。
- **不完整周期用 key 后缀 / 加列 / 加 metric 标记**：被否决——改 key 破坏可对账性；CSV 加列属基础设施改造；加 metric 把"是否完整"当可聚合数值，语义污染。
- **按对齐方式各设 horizon**（`M` 出 8 片，`W` 只出 26 片）：被否决——26 周 = 182 天 < 8 个自然月 ≈ 244 天，等于读 244 天却静默丢掉 9 周，还要为"为什么只出 26 片"单独写一条丢弃规则。周片数应由 horizon 自然导出。
- **面板与导出都覆盖 8 个月**：被否决——面板每次按键 ≈300 ms 外推读盘，不可接受；且「35 片趋势」是报告的职责，不是按键界面的职责。
- **本期只做导出、面板不动**：被否决——日常看得见是该插件的主要价值。
- **让 `session-analytics` 同步跟进日历档**：被否决——它没有「在场/介入段」概念，日历周期对它只剩 token 账期；等出现第二个真实消费者再抽共享层（避免为一个假想消费者做投机抽象）。

## 决策

### D1 只有一根窗口轴，档位分两种对齐方式

`window` 仍是唯一的「看多久」旋钮，取值域从 `{7,30,90}` 扩到 `{7,30,90,W,M}`。`7/30/90` 是**滚动**（边界由锚点 `scannedAt` 定），`W/M` 是**日历档**（边界由日历定）。不新增「周期」维度。

判据：`W`/`M` 与 `7`/`30` 在同一个循环里实例化（同一份 `buildBreakdownRows`）；任何需要「按对齐方式分支」的地方只允许出现在**边界生成器**里（滚动 → `shiftDayStart(-(n-1))`；日历 → ISO 周起/自然月起），不得散到视图构建代码。

### D2 日历档只进 `breakdown.csv` 的 `view=period`，`daily.csv` 保持日粒度

`daily.csv` 仍是 `7/30/90` × 每日一行 = **127 行**，`date` 列语义不变。日历档落长表：`window=W|M` + `view=period` + `key=2026-W47|2026-11`，metric 与现有集合对齐（`active_minutes`/`human_minutes`/`agent_minutes`/`idle_suspect_minutes`/`episodes`/`human_episodes`/`agent_runs`/`projects`/`noise_minutes`/`ungrouped_minutes`）。其中 `projects` = 该周期片内 `active_minutes > 0` 的具名项目数（「这个月投在哪些项目」是账期问题的本体，不能缺）。

**报告的窗口集合必须从 `breakdown` ∪ `daily` 取，不能只从 `daily` 取**：现有 `renderHtmlReport` 用 `new Set(snapshot.daily.map((r) => r.window))` 决定渲染哪些窗口段，而日历档不进 `daily.csv`——照现状实现，`view=period` 会在 `index.html` 里**整段消失**，同时击穿 `D4` 的可见标记与 ADR-0104「同一份快照在 CSV/HTML 里逐值相等」。

判据：`daily.csv` 数据行仍为 127（vitest 与 e2e 现有断言不改）；`breakdown.csv` 出现 `view=period` 行时其 `window` 必为 `W`/`M`，且 `view` 非 `period` 的行 `window` 必为数字——两个方向都要有断言；`index.html` 必须同时含 `data-window="7|30|90|W|M"` 的段，且 `view=period` 的 `data-key`/`data-metric`/单元格值能在 HTML 里找到与 CSV 逐值相同的一份。

### D3 键编码：ISO 周用 ISO 年，月份用自然月

`W` = ISO 8601 周（周一为首日），key 形如 `2026-W47`，各段拼接用的是 **ISO 年**而非公历年（`2027-01-01` → `2026-W53`）。`M` = 自然月，key 形如 `2026-11`。起止日另由 `run-meta.periods[].from/to`（本地 `YYYY-MM-DD`）给出，供对账。

判据：fixture 覆盖 `2026-12-31` / `2027-01-01` / `2027-01-03` 三个跨年日，全部落在 `2026-W53`；`2027-01-04` 起才进 `2027-W01`。

### D4 不完整周期照出，标 `complete: false`，CSV 不加列

当期未走完的日历档（本周至今、本月至今）照常出现在 `breakdown.csv` 与 HTML 里，但 `run-meta.periods[]` 里该片 `complete: false`，HTML 在该片标题上给可见标记。CSV 不加列（保持纯数据）。不完整片不得参与环比展示。

判据：以 `scannedAt` 落在周三的 fixture 导出后，`run-meta.periods` 里当周片 `complete=false`、次新周片 `complete=true`；`breakdown.csv` 的列数与既有五列一致。

### D5 作用域分工：导出的 horizon 是 8 个自然月，面板只算当前片 + 上一片

导出 horizon = `max(90 天, 8 个自然月首日 → scannedAt)`（约 244 天，读取范围即 horizon）。`M` 档在该 horizon 内出 8 个周期片；`W` 档的片数**由 horizon 自然导出**（约 35 片），不单独声明星数、不设裁剪规则。

面板的 `W`/`M` 档**只读当前片与上一片**（7~~62 天，实测 20~~60 ms），用于「本期 vs 上期」；长序列趋势由导出报告承担。

判据：导出 `run-meta.periods` 的首片起点 == horizon 首日，末片包含 `scannedAt`；`run-meta.source` 的读取日键数 == horizon 天数；面板切到 `W` 档时 `readRaw` 的 `dayKeys` 不超过 62 个日键。

### D6 回填 horizon 与导出 horizon 同源

历史回填不再是固定 30 天：`runBackfill` 的 `days` 由 horizon 推导（首次一次性覆盖到 horizon 首日，之后按增量日）。**未覆盖的部分必须在产物里可见**，不得静默空片——日历档的价值前提是 8 个月存量，只回填 30 天会让「上个月」片接近空而看起来像派生 bug。

判据：回填完成后 `run-meta.source` 的首日 == horizon 首日；覆盖不足时 `run-meta.source.coverageShortfallDays > 0` 且 `index.html` 元信息条显示该缺口；只按旧参数回填 30 天时该字段必然 > 0（这是可复现的失败信号）。

### D7 面板按档步进

`←→` 的步进单位 = 当前档的单位（日档切 1 天、`W` 档切 7 天、`M` 档切 1 个自然月）；切档时把光标夹紧到新列表长度内。

判据：`W` 档按一次 `←` 后锚点前移 7 天（断言面板标题里的周键变化）；从 90 天档切到 `M` 档后光标不越界。

面板「长列表无视口滚动上限」属既有渲染缺陷，不在本 ADR 范围，随实现票修复（headless snapshot 断言渲染行数 ≤ 视口行数）。

### D8 周期片的派生只有一份实现

片边界生成、不可加指标重算、`view=period` 行构建三件事只有一处实现，供面板、`breakdown.csv`、HTML 共用。不允许 HTML 另算一套「环比」而在 CSV 里缺失对应口径。

判据：面板与导出在同一 fixture 上给出相同的 `active_minutes`/`episodes`（同 `derive/minutes.ts` 之于面板与导出的既有约定）。

## 权衡

选择「同一根轴 + 两种对齐」而不是「两条轴」，放弃的是概念上的彻底正交（`W` 与 `7`、`M` 与 `30` 会长得像可互换的兄弟档位）。换来的是一套切换语义、一套代码、一个 `window` 列。**这个代价不能靠代码消除，只能靠命名与标注**：报告与面板必须显式区分「近 30 天」与「2026-11」，因为自然月长度 28~~31 天、周末数 4~~5 个，月度总时长的可比性天然弱于恒定被平滑的滚动窗口。

选择「日历档不进 `daily.csv`」，放弃的是"一次导出、一个文件看全部"。换来的是 `date` 列语义与 127 行不变量都不动——消费者与既有断言零改动。

选择「horizon 由月对齐定义、周片数自然导出」，放弃的是「周与月各有独立跨度」的整齐感：`W` 档片数不是个整数约定值，而是 horizon 的算术结果（约 35）。换来的是只有一条 horizon 定义、一次读盘、没有"读到了却不呈现"的隐性丢弃。

前提失效条件：

- 若真实需求变成「需要整段 horizon 的长序列趋势图」（而非账期汇总），面板的「当前片 + 上一片」就不够，必须补缓存。
- 若出现第二个需要日历档的观测成员（如 `session-analytics` 要 token 账期），本 ADR 的「不抽共享层」结论应被重新评估。
- 若某天的 raw 完全缺失（采集器未跑、pi 未启动），该片会偏小且**与实现缺陷不可区分**——`D6` 的 `coverageShortfallDays` 只覆盖"回填没跑到"，不覆盖"那天本来就没记录"。

## 后果

- 正向：面板 `t` 键多两档即可回答「本周/本月」，导出多一个 `view=period` 即可做账期复盘；`daily.csv` 的既有契约与断言完全不动。
- 代价 / 已知限制：
    - `window` 的值域从纯数字变为 `number | 'W' | 'M'`。**六处依赖它为数字的代码会静默出错**：`export/snapshot.ts` 的 `shiftDayStart(anchorDayStart, -(window - 1))`（滚动起点反推）与 `rows.sort((a, b) => a.window - b.window …)`（排序）、`export/html.ts` 的 `new Set(snapshot.daily.map((r) => r.window))`（渲染哪些窗口段）与 `<h2>近 ${w} 天</h2>`（文案）、`export/meta.ts` 的 `windowRange(scannedAt, days: number)` 签名与 `windows.map(windowRange)` 调用、以及 `run-meta.windows` / `Snapshot` 上的 `window: number` 类型面。这些必须先改成显式分支，不能靠类型放宽蒙混。
    - 日历档受 `W/M` 各自粒度限制，无法表达「工作日/周末」这类更细的自然节律（那需要新的对齐方式）。
    - 不完整周期必须靠读者看 `run-meta` 才能判断：CSV 里同列的两行可能一个完整一个不完整。
    - 回填范围扩大到 horizon 是一次性的读盘成本（实测约 13 秒全量），之后按增量；首次运行会明显变慢。
- 验证方式：
    - `npx vitest run test/vitest/extensions/pi-time-journal`（新增：跨年周 fixture、不完整片、`window=W/M` 与 `view=period` 的双向断言、`daily.csv` 仍 127 行、`periods[]` 首片起点 == horizon 首日、`coverageShortfallDays` 在只回填 30 天时 > 0）
    - `CI=true bash test/e2e/scripts/run-e2e.sh --ext pi-time-journal`（真实按键切 `W`/`M` 档 → `breakdown.csv` 出现 `view=period`、`run-meta.periods[]` 含 `complete`、`index.html` 里片标题带不完整标记、`daily.csv` 仍 128 行含表头）
    - `npm run lint:adr` / `lint:tui` / `lint:config:anchor`

## 实现契约（非决策，指针）

| 对象                 | 形状                                                                                                     |
| -------------------- | -------------------------------------------------------------------------------------------------------- |
| `WindowSpec`         | `{ id: 7\|30\|90\|'W'\|'M', aligns: 'rolling'\|'calendar', unit: 'day'\|'week'\|'month', span: number }` |
| `run-meta.periods[]` | `{ id, from, to, complete }`——日历档每片一条，`from/to` 为本地 `YYYY-MM-DD`                              |
| `run-meta.windows[]` | 保持现状（滚动档的 `{ days, from, to }`），`days` 仍为数字                                               |
| `run-meta.source`    | 追加 `coverageShortfallDays: number`                                                                     |
| `view=period` metric | 见 `D2` 枚举；`value` 为整数（`cost` 不在 period 视图里）                                                |
| 面板 `t` 键循环      | `1 → 7 → 30 → 90 → W → M → 1`                                                                            |

更细的字段与用例清单落 `.scratch/pi-time-journal/spec.md`（`.scratch/` 被 gitignore，故不进仓）。

## 修订记录

只追加，不改写已有条目：

- 2026-11-22 初版：由一次 grilling 会话收敛，`D1`–`D8` 经用户逐条确认。
- 2026-11-22 按 ADR 评审拆分：`daily.csv` 不可加指标的口径修正移入 [ADR-0123](0123-time-journal-nonadditive-metrics.md)（独立适用于现有 `7/30/90` 导出，且需要自己在 ADR-0113 上声明修正）；面板「视口滚动上限」移出本 ADR（属渲染缺陷修复，随实现票处理）；horizon 从「8 个自然月 / 26 个 ISO 周」收敛为「8 个自然月，周片数自然导出」；周期容器统一称**周期片**、字段 `run-meta.periods[]`（「桶」专指分钟桶，见 `GLOSSARY.md`）；`view=period` 的 metric 补入 `projects`；新增 `D6` 回填 horizon 同源。
