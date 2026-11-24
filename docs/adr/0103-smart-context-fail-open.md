# ADR-0103: 压缩摘要缺失即保留原文（fail-open），废除不可恢复占位符

- 状态：**accepted**（2026-11-13 grilling 收敛；落地票见 `.scratch/smart-context-fail-open/issues/`）
- 日期：2026-11-13
- 关系：修订 ADR-0006（smart-context TUI 设计）之外未覆盖的压缩降级语义；不取代任何既有 ADR

## 背景

用户报告的现场症状：会话「莫名停止」，TUI 里出现

```
[12:50:37] [compressed assistant message — 1083 chars — recover_context("b98aa7c8e6")]
```

即模型这一轮的答复就是一行占位符。可核查的观测（`<repo>/.pi/logs/`，pi-logger 的 file appender 路径 `./.pi/logs` 相对 cwd，**不在** `~/.pi/logs`）：

- `smart-context_summarize_20261113.log` 全文两条：`12:45:36.313`、`12:49:23.405` 各一条
  `WARN No classifier model found, skipping summarize` —— 本机配置的 `classifier` 是
  `deepseek/deepseek-v4-flash`，而 `~/.pi/agent/models.json` 只有 `cli-proxy-api`（`deepseek-v4-flash`
  / `deepseek-v4.1-flash`）与 `typesafe`，provider 名不存在 ⇒ `summarize()` 恒返回 `null`。
- `smart-context_20261113.log` 尾部：`12:50:20` 起连续四次
  `Context compressed | arm=aggressive ... saved=60847`，最后一次 `12:50:37` 正是用户看到占位符的那一秒。
  `saved` 恒定说明 `stableCompressions` 缓存命中、不再调摘要器，即**同一批裸占位符每轮被重新塞进上下文**。
- 有 prompt cache（每轮 `usage.cacheRead > 0`）时压缩仍在跑，是因为实验分到了 `aggressive` 臂
  （`compressDespiteCache: true`）；`balanced` 臂在此条件下完全不压缩（见「已知限制 B」）。

管线缺陷（`src/compression/pipeline.ts` 的 `maybeCompressMessage()`）：`relevant === true` 分支在摘要缺失时
把 `replacement` 留在 `null` → 返回原文（已是 fail-open）；而 `relevant === false` 分支**无条件** `store.put()`
后，摘要缺失/不够短时产出 `[compressed <role> message — N chars — recover_context("id")]` —— 正文全丢，
只留一行标记。于是「摘要拿不到」被当成「正文可以删」。

叠加效应：上下文里堆满「自己的长回答被替换成一行标记」的样例，模型照这个约定自己产出占位符交差
（现场那条 1083 字符的消息从未被 provider 生成过：`usage.output − usage.reasoning` 只够计费那 74~75 字符的标记）。
占位符因此同时是**管线缺陷**与**可被模仿的上下文样例**，两个角色都要处理。

## 考虑过的选项

- **选项 A（采纳）：fail-open —— 摘要不可用即保留原文，删除裸占位符分支。**
  压缩的语义是「更小且可 `recover_context(id)` 取回」。拿不到摘要就是「没有替补」，不构成删除的理由。
- **选项 B（否决）：保留 fail-closed，只把占位符文案改成不易模仿的标记。**
  否决理由三条：① 对已污染会话无效——模型自己写进 `.jsonl` 的占位符是落盘事实，会一直留在历史里被看到；
  ② 把该字符串写进 system prompt 的禁令区（`promptGuidelines`）等于把这个模式送到最显眼位置，附带
  「这是一个已知可用标记」的暗示，方向相反；③ 不可验证——事故频率约 4 次 / 数月，改文案后不复发证明不了是文案起的作用。
- **选项 C（否决）：fail-closed + 配置开关，默认 fail-open。**
  否决理由：开关没有现实使用者（要「宁可丢正文也要省 token」的人不存在），却让两条路径都要测，违反「不做推测性开发」。
- **选项 D（否决，本轮）：顺手把 `relevant` / `!relevant` 两条路径合并。**
  删掉裸占位符后两者行为等价、只差前缀 `[low-relevance, summarized] `。否决理由：合并会让 `score` 入参、
  `scoreMessages()` 调用、两个 profile 的 `bm25DropThreshold` 全部变死代码（属本轮改动造成的孤儿，必须一并删），
  diff 从 3 行膨胀到几十行并牵动 `compression-aggression` 实验口径；bm25「低相关度长消息是否该换另一种策略」
  是独立话题，不该在修 bug 时替未来做决定。

## 决策

### D1 可恢复压缩契约

凡是用**一条概括文本取代原文正文**的替换，都必须能通过 `recover_context(id)` 取回被替换的原文。
不满足该契约的替换形态不得产出。

边界（区分两类压缩，避免把「去冗余」误读成「丢正文」）：

- **概括式替换**（本条约束对象）：摘要、裁头 stub —— 正文不再逐字可读，必须带可恢复的 id。
- **确定性结构压缩**（不在本条约束内）：`foldLogs` / `deduplicateLines` / `compactJson` ——
  只删冗余与空白，不产出「正文被一行标记取代」的形态，无需 id。

判据：任何替换文本里出现 `recover_context(` 时，其 id 必须已在同一进程的 content store 中登记。

### D2 失败保留（fail-open）

摘要缺失（分类器模型不存在 / 鉴权失败 / 调用报错 / 返回空）或摘要不够短（达不到 `minSavingsRatio`）时，
`maybeCompressMessage()` 返回 `null`，调用方保留原消息。管线的唯一降级方向是「不压缩」，绝不降级成「删正文」。

判据：`summarize()` 返回 `null` 时，压缩后的消息文本与原文逐字相等；不得出现 `[compressed` 前缀。

### D3 不可恢复占位符废除

`[compressed <role> message — N chars — recover_context("id")]` 这一形态从代码中删除，不保留开关、
不保留兼容分支。

### D4 只有真正替换才登记

`store.put()` 只在确认产出替换文本后调用（两条路径：摘要替换与工具输出裁头 stub）。因摘要缺失而保留
原文、或因裁头后反而没变短而放弃替换的消息不入库，避免 `/smart-context` 的「可恢复 N 项」虚高，
并避免 store 里堆积模型永远看不到的 id。

### D5 替换形态必须可观测

`Context compressed` 日志行必须携带各形态的替换计数：
`forms=summary:N,lowRel:N,stub:N,trim:N,delta:N`。五个形态覆盖全部会改写正文的路径：

| 形态                 | 产生处                                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| `summary` / `lowRel` | `maybeCompressMessage`（摘要 + recover 提示）                                                  |
| `stub`               | `maybeTrimLargeToolOutput`（裁头 + recover 提示）                                              |
| `trim`               | `compressToolMessage`（`context` 钩内的工具消息）与 `compressToolResult`（`tool_result` 钩内） |
| `delta`              | `deltaCompress`（与上一次同名调用比：未变短接 / 差量）                                         |

**没有「丢弃正文」这一形态的计数器** —— 该形态已按 D3 删除，它的缺席本身就是修复生效的证据。
覆盖面必须与「会改写消息的代码路径」一一对应：漏计一个形态，日志就会在正文被改的同时声称
`trim:0`，可观测性就退化成错觉（首版曾漏计 `compressToolMessage` / `compressToolResult` / `delta`）。

同时：分类器不可用这一失效必须每会话显式提示一次（`ctx.ui.notify` warning + 一条 warn 日志），
并在 `/smart-context` 状态行常驻显示「摘要：可用/不可用（原因）」。

### D6 `/smart-context-toggle` 覆盖路由与压缩

单开关同时控制两者；关闭时三个入口一律直接返回：`before_agent_start`（路由）、`context`（消息压缩）、
`tool_result`（工具结果压缩）。命令回显必须说明覆盖范围，不得只写 "routing"。

判据：关闭后 provider 请求里的 messages **不应被本插件以任何方式改写** —— 包括 bash/read/grep 的工具结果。

### D7 不许假绿：测臂的 e2e 必须自证压缩真的跑了

依赖实验臂的 e2e 必须让「臂没锁上」表现为失败，而不是表现为「没有副作用所以通过」。
实现方式：辅助扩展锁臂失败时抛错；断言侧同时要求「摘要不可用提示出现」（它只会在管线真的走到
摘要分支时产生）。

## 权衡

选择了「省 token」在摘要不可用时**归零**（这台机器上只剩确定性压缩：`foldLogs` / `deduplicateLines` /
`compactJson` / 大工具输出裁剪）。放弃的是「摘要挂了也硬压一把」的瘦身上限。

这个选择在下列前提下会失效：如果将来确实需要「宁可丢正文也要压」的模式（例如超小上下文窗口的兜底），
需要重新引入一个**显式**、**不默认**、**带告警**的丢弃策略，而不是复用摘要失败这条路径。

## 后果

- 正向：占位符的样例来源被消除；模型模仿这串标记的诱因随之消失；压缩的语义回到「可恢复」这一条承诺上。
- 代价 / 已知限制：

    **A. 分类器配错时压缩几乎全灭。** 本机 `classifier` 指向不存在的 provider 时，长文本消息不再被压缩。
    这是刻意的（fail-open 的代价），但必须通过 D5 的提示让用户看见，而不是静默退化。

    **B. `cacheActive` 时 `balanced` 臂不压缩。** `detectActiveCache()` 在最近一条 assistant 消息
    `cacheRead/cacheWrite > 0` 时返回 true，`compress()` 对 assistant/user 消息直接跳过。本机上游每轮都有
    `cacheRead`，因此事故当天所有压缩都来自 `aggressive` 臂的 `compressDespiteCache: true`。这是独立缺陷，
    本轮不动（不是事故原因，且会动实验口径），单列待办。副作用：e2e 里 faux provider 每轮都报
    `cacheWrite > 0`，balanced 臂会整体让位 —— 因此 e2e 用 `force-aggressive-arm` 辅助扩展锁臂，
    否则用例会「假绿」（看似没占位符，其实是根本没压缩）。

    **C. 默认配置硬编码 provider。** `src/index.ts` 首次安装写入的默认配置是 `deepseek/*`，与本机实际
    provider（`cli-proxy-api`）不符 ⇒ 换台机器会重演同一失效。本轮不修（属预测性设计），仅记录。

- 验证方式：
    1. `npx vitest run test/vitest/extensions/smart-context-fail-open.test.ts` —— 摘要返回 `null` 时原文逐字不变。
    2. `bash test/e2e/scripts/run-e2e.sh --ext smart-context --smoke-only` 的场景 5：配错 classifier +
       强制 aggressive 臂 + 三轮对话，用 `MOCK_LLM_DUMP_PAYLOAD` 断言模型实际收到的 messages 里原文仍在、
       且不含 `[compressed`（旧实现下该用例确实红，已验证）。
    3. 真实会话跑一轮后 `grep "forms=" .pi/logs/smart-context_<日期>.log`，看得到 summary/lowRel/stub/trim/delta，
       且不存在任何「正文被一行标记取代」的输出。

## 修订记录

- 2026-11-13 初版（grilling 收敛）：确立 D1–D6，否决 B / C / D 三个方向。
- 2026-11-13 代码评审后补正：D5 补齐漏计的三种形态（`trim` 的两条路径 + `delta`），并把「形态覆盖面必须与
  改写路径一一对应」写成判据；D4 明确覆盖 stub 路径；D6 补上 `tool_result` 入口；新增 D7（测臂 e2e 不许假绿）。
- 2026-11-17 工具结果路径补正（ADR 评审 P0）：`tool_result` 钩子（`compressToolResult`）与「历史工具消息结构折叠」
  （`maybeTrimLargeToolOutput` / `compressToolMessage`）此前都是**无指针的有损替换**——D1 的可恢复契约只在
  消息级成立，bash/grep 输出被折叠后无法取回（重跑命令未必得到同一份输出）。现四条有损路径（含
  `stages/delta.ts` 的 `[unchanged]/[delta]` 标记，管线注入 `store.put` 使其可恢复）一律登记原文 +
  附 `recover_context("<id>")`，且「加提示后没有净收益就不替换」。另新增用户级配置
  `toolResults: with-recovery | none`（默认 `with-recovery`；`none` = 完全不折叠工具结果，消息级压缩不受影响）；
  **不提供「折叠但不可恢复」档**——那正是本条要消灭的形态。判据：
  `test/vitest/extensions/smart-context-tool-recovery.test.ts`（对 HEAD 版本 3 例红、修后全绿）与
  `test/vitest/extensions/smart-context-tool-results-mode.test.ts`（忽略模式时 2 例红）。
- 2026-11-22 部分取代（ADR-0127 D2，待装配器落地）：仅 D6 的 `/smart-context-toggle` 与路由/压缩联动开关契约届时失效；在此之前旧开关仍有效。其余压缩 fail-open 与验证约束继续有效。
