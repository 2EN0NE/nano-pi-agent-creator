# ADR-0116: 会话日志分层：诊断日志与会话事实流水

- 状态：accepted
- 日期：2026-11-19
- 关系：修订 ADR-0107 / ADR-0108 的**命名**（不改变其实质契约）；与 ADR-0108 的中央过滤职责相关
- 术语：会话事实流水（session journal of facts）、诊断日志（diagnostic log）

## 背景

仓里同时存在两个"记录发生过什么"的插件，名字都带 log，中文都叫"日志"：

| 事实               | pi-logger                               | pi-eventlog（本 ADR 前的名字）                                              |
| ------------------ | --------------------------------------- | --------------------------------------------------------------------------- |
| 载体               | 文件 `~/.pi/logs/<name>_<YYYYMMDD>.log` | 会话 journal 里的条目（`customType: 'eventlog:fact'` / `details.eventlog`） |
| 寿命               | 临时、可删、可按级别关闭                | 随会话历史永久                                                              |
| 面向者             | 扩展**开发者**（排障）                  | **用户 / 审计 / agent**（"这次动作是谁要求的"）                             |
| 形态               | 任意字符串                              | 结构化 `kind` + writer/channel/mode                                         |
| 是否在上下文管线里 | 旁路                                    | **在管线里**（还承担隐形 marker 过滤，ADR-0108）                            |
| 与对方的关系       | ——                                      | **pi-eventlog 自己用 pi-logger 写诊断日志**（`createLogger('eventlog')`）   |

三个具体不成立点：

1. **名字互串**：pi-eventlog 既是 pi-logger 的客户，又叫 log；新人读代码时无法从名字判断"这条该写哪儿"。
2. **职责名不副实**：pi-eventlog 还负责 **隐形 marker 中央过滤**（ADR-0108）——那是上下文正确性问题，与"日志"毫无关系。
3. **文档与命令层的歧义**：`/eventlog` 与"日志"在中文语境下同时指向文件和会话条目两层完全不同的东西。

触发点（2026-11-19）：profile 同步把 `pi-eventlog` 同时装进 `~/.pi/agent` 与本项目 `.pi/`（双装，已修），
排查时正是"两个 log 分不清谁是谁"造成的——同一次装配里两个同名概念并存，读日志无法定位来源。

## 考虑过的选项

- **选项 A（采纳）**：只改 `pi-eventlog` → **`pi-journal`**，`/eventlog` → `/journal`；`pi-logger` 不动。
- **选项 B**：只改 `pi-logger`（如 `pi-debuglog`）。被否决——`pi-logger` 是 35+ 扩展与 `@zenone/pi-logger` import 的公共依赖，改名成本远高于收益；`logger` 本身是业界成熟词，改名反而降低辨识度。歧义的一侧是 eventlog，不是 logger。
- **选项 C**：`pi-facts` / `/facts`（与代码里 `makeFact`/`FactKind` 词汇完全一致，彻底去掉 log 后缀）。被否决——`pi-journal` 更能表达"写进会话 journal 的流水"这一**载体**判据，而 fact 只是元素名，用它当插件名会让"一个 fact = 一条流水"的层次被压平。
- **选项 D**：`pi-factlog`。被否决——仍带 log 后缀，歧义只减一半。
- **选项 E**：`pi-attribution` / `/attrib`。被否决——直指价值但过长，且与 permission-gate 已用的 `provenance` 词汇重叠。
- **选项 F**：连 `pi-time-journal` 一起改名（如 `pi-timebook`）以免"journal"撞词。被否决——实测二者不冲突：`pi-time-journal` 注册的是 `/time`、分类在 `observability/`、语义是时间账本；`pi-journal` 注册 `/journal`、在 `meta/`、语义是介入事实。撞的只是词，不是域；为消一个词去动一个带导出四件套与 e2e 的插件不划算。

## 决策

### D1 判据是「载体与寿命」，不是"面向者"或"结构化程度"

问「这条记录写进哪儿、活多久」，而不是「给谁看」：

- 写进 `~/.pi/logs/` 文件、可删、可按级别关闭 → **诊断日志**，用 `pi-logger`（`createLogger()`）。
- 写进会话 journal、随会话永久 → **会话事实流水**，用 `pi-journal`（`makeFact()` / `appendFact()`）。

判据的可验证形态：事实流水能在 `ctx.sessionManager.getEntries()` 里读到；诊断日志读不到（只能读文件）。
"面向者"与"结构化程度"只作为解释，不作为判据——否则 `pi-lab` 的日志解析、`session-analytics` 的读面都归不进来。

### D2 插件名与命令名：`pi-journal` / `/journal`

包名 `@zenone/pi-journal`，目录 `extensions/meta/pi-journal/`，命令 `/journal`，logger 名 `createLogger('journal')`
（日志文件相应变为 `journal_<YYYYMMDD>.log`）。

**不保留 `/eventlog` 别名**：pi 无原生命令别名机制，自己留一个就是两个入口 + 一份注册负担；而"事实层可用"的证据是
条目本身，不是命令名。

### D3 落盘过的值一律不改（历史契约）

以下三个字符串**已写进历史会话 JSONL**，改名只动符号、不动值：

| 值                       | 位置                               | 处理                                                               |
| ------------------------ | ---------------------------------- | ------------------------------------------------------------------ |
| `'eventlog:fact'`        | `customType`（`FACT_ENTRY_TYPE`）  | 保留。改值 = 旧会话的事实读不出来                                  |
| `'eventlog'`             | `details` 键（`FACT_DETAILS_KEY`） | 保留。消费端（`details.eventlog.writer`，如 org）依赖它            |
| `'__pi_eventlog_mode__'` | `globalThis` 键（进程内）          | **改为** `'__pi_journal_mode__'`——不落盘，只是跨 jiti 模块实例共享 |

符号名（`EventlogFact` → `JournalFact`、`isEventlogFact` → `isJournalFact`、`EVENTLOG_*` → `FACT_*`）是代码层，
无持久化后果，随改名一起动。

### D4 测试开关随之更名，且沿用"只关写入"语义

`PI_EVENTLOG` → `PI_JOURNAL`，纪律不变（ADR-0108）：**只影响事实写入，不影响隐形 marker 过滤**；测试沙箱
默认 `off`（`pi-home-guard.sh` / `sandbox.ts` / `tui-runner.ts`），要验证埋点的用例显式 `on`。

### D5 旧目录必须进 `retiredAssets`（防"改名造成的双装"）

`sync-profiles.yaml` 的 `retiredAssets.extensions` 增加 `pi-eventlog`，让严格剪枝删掉目标里残留的旧目录。
**这是 D1 所述触发点的镜像**：改名后若旧目录仍在，pi 会同时加载 `pi-eventlog/` 与 `pi-journal/`，
`/journal` 与事实写入都会注册两遍。

配套门禁：`test/vitest/scripts/sync-profiles-gate.test.ts` 断言**任意两个 profile 的有效扩展集两两不相交**
（不写死"user-install × project"，因为未来可能新增同步到别处的 profile），并校验 `retiredAssets` 不与任何
profile 的有效集冲突。

## 权衡

- **放弃**"日志"一词的统一性，换取"写哪儿"的判断明确。代价是文档里必须同时容下"日志"（文件）与"流水"（会话）。
- **放弃** `eventlog:fact` 的命名一致性，换取历史会话可读。代价是代码里长期存在 `FACT_ENTRY_TYPE = 'eventlog:fact'`
  这种"符号新、值旧"的错位——已用注释就地说明，不做双读兼容。
- **"journal"与 `pi-time-journal` 撞词**：靠 GLOSSARY 划界（会话事实流水 vs 时间账本）承担。若将来第三处
  journal 出现，词就不够用了，届时应重命名而不是继续加限定词。
- 前提失效条件：若 pi 上游提供"命令别名"或"扩展侧 entry 类型迁移工具"，D2 的"不保留别名"与 D3 的"不改值"
  都可以重开讨论。

## 后果

- 正向：读代码/读日志时能按"写哪儿"立刻分流；`pi-eventlog` 这个名字不再暗示"它只是个日志"。
- 代价 / 已知限制：
    - 23 个源文件（其中 20 个改 import）+ 4 个测试助手（`pi-home-guard.sh` / `zenone-links.sh` / `sandbox.ts` / `tui-runner.ts`）+ 2 个 e2e 用例的 import/环境变量改名属机械改动，但**旧 ADR 正文（0107/0108/0110/0114/0115）
      仍写着 `pi-eventlog`**——按"论证层不改写"原则不追改，只在 0107/0108 头部加勘误行指向本 ADR。
    - 已发布的历史会话里 `/eventlog` 命令名不再可用（命令不落盘，不影响事实读取）。
- 验证方式：
    1. `npm run typecheck` / `npm test`（含 `pi-journal.test.ts` 与新的 profile 门禁）
    2. `CI=true bash test/e2e/scripts/run-e2e.sh --ext continue --tui` —— 该用例发 `/journal` 并断言
       "本会话事件条目"，是"事实层 + 只读面仍可用"的正向证明
    3. `npx tsx scripts/sync-to-local-pi.ts` 后在 `~/.pi/agent/extensions/` 下**只有 `pi-journal/`**，
       `.pi/extensions/` 下无同名副本；`~/.pi/logs/journal_<日期>.log` 出现且 `eventlog_<日期>.log` 不再新增

## 修订记录

只追加，不改写已有条目：

- 2026-11-19 初版（Q3 选定 `pi-journal`，选项 C/F 的排除理由见「考虑过的选项」）
