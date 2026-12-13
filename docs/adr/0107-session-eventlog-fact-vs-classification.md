# ADR-0107: 会话事件日志：事实层与介入归类分层，单一真相采集面

- 状态：accepted
- 日期：2026-11-13
- 关系：延伸 ADR-0027（permission-gate 审计的「事实 / 成因」分层）、ADR-0101（决策计数由审计派生）
- 被补充：ADR-0108（隐形 marker 中央过滤）
- ⚠️ **部分被修订**（2026-12-13，[ADR-0159](0159-btw-target-identity-and-rebuild.md) `D3`）：D5 的 `kind` 闭合枚举新增 `rebuild`（重建承载上下文的运行对象，其未落盘的内部状态随之丢弃；首个生产者是 `/btw` 的 btw 会话重建）。其余取值与「新动作类型必须改包」的约束不变。
- 涉及路径：`extensions/meta/pi-journal/`
- 勘误（2026-11-19）：插件 `pi-eventlog` 改名 `pi-journal`、命令 `/eventlog` → `/journal`，见 [ADR-0116](0116-session-journal-naming.md)。本文正文中的 `pi-eventlog` / `eventlog entry` 为改名前的原始表述（论证层不改写）；落盘契约值 `eventlog:fact` 与 `details.eventlog` **未变**。

## 背景

目标：事后分析**每一通会话**里「人、模型、插件、harness 各自做了什么」，用来判断「下一个插件该做在哪个环节，才能最大程度降低人类介入」。

现状不成立的地方（均已在源码核实）：

| 事实                                                                                                | 证据                                                                                                                                     |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 插件注入与人类输入在会话记录里**完全同形**                                                          | `convertToLlm` 把 `role:"custom"` 压成 `{role:"user", content}`；插件 `sendUserMessage("continue")` 与人手打 `continue` 无法区分         |
| journal 条目已分两层语义：`custom`（不进上下文）vs `custom_message`（进上下文，可 `display:false`） | `pi dist/core/session-manager.js` 的 `sessionEntryToContextMessages`                                                                     |
| 「零痕迹」不可能：触发一次 turn 必须落一条 `custom_message`（append-only）                          | 同上；`sessionManager` 不提供删除                                                                                                        |
| 仓库现存的 18 处 `appendEntry` **全是状态快照**（末条胜出），没有一处是事件流水                     | `goal` / `preset-state` / `loop` / `pi-checkpoint` 等                                                                                    |
| harness 的部分行为**已经在 journal 里留有痕迹**，只是没有语义标签                                   | 自动重试 → `context_edit(replacement=null)`（`agent-session.js` 的 `_omitRecoveryAttempt`）；压缩 → `compaction.fromHook`                |
| 另一部分 harness 行为**扩展根本收不到事件**                                                         | `auto_retry_start/end` 走 `_emit()`（进程内 listener），扩展走 `_extensionRunner.emit()`                                                 |
| 「谁按下的」不是一等事实                                                                            | 快捷键只存在于 TUI；命令在 RPC 下可能是远程人、也可能是自动化客户端；ESC 中止与插件 `ctx.abort()` 在 `agent_settled{aborted}` 上无法区分 |

由此产生核心矛盾：**想统计「人类介入」，但人类身份不可观测**。于是必须先决定「标记记什么」。

## 考虑过的选项

- **选项 A（采纳）**：标记只记**机械事实**（`kind` + `writer` + `channel` + `mode`），「谁发起 / 谁执行」由消费端**派生**，且允许 `unknown`。
- 选项 B：标记里直接写语义分类枚举（`human | plugin | harness`）。否决——会话历史 append-only、不可补标，而分类口径必然随分析目的演化；把推断固化进历史等于每改一次口径就重写一遍历史。且它无法表达 `/continue` 这类「人发起 + 插件执行」的复合动作（压成任一侧都会让「降低人类介入」的度量失真）。
- 选项 C：每个动作写两个来源（既记事实又记分类）。否决——同一件事两份真相必然漂移，并导致双重计数。
- 选项 D（载体）：一律用 `custom` 账本条目 + 独立 `custom_message` 触发器。否决——最频繁的续跑动作会变成 2 个树节点，且节点会推进 leaf、成为分支点，污染 `/tree` 与 rewind 语义。
- 选项 E（载体）：完全不用会话条目，写 sidecar JSONL（与 `permission-gate` 审计同族）。否决——sidecar 没有 `entryId`、没有分支语义，`-c` 续会话 / `/fork` / `/rewind` 之后无法回答「这条事实挂在哪个节点上」，而分支维度正是「介入是否有效」的分析基础。
- 选项 F（采集面）：全量 hook，把能推出来的一切都写成事实。否决——必然双重计数，且两份真相会漂移。
- 选项 G（采集面）：一律事中不记，全交给分析器推断。否决——「ESC 还是插件 abort」这类**永远推断不出来**，且推断口径固化进分析器、不可重算。

## 决策

### D1 事实层不含「谁」：只记 `kind` + `writer` + `channel` + `mode`

事实 = `{ v: 1, kind, writer, channel, mode, detail? }`。`channel` 是机械入口（`command` / `shortcut` / `tool` / `startup` / `timer` / `injected` / `event:<名>`），`mode` 是 `ctx.mode`（含合法的 `unknown`）。

判据：任何写入点都不得写 `initiator` / `actor` / `executor` 字段；`grep -r "initiator" extensions/**/index.ts` 只应出现在派生函数里。

### D2 介入归类是两轴派生物，永不写回

消费端从事实派生 `initiator`（`human | model | plugin | harness | policy | unknown`）× `executor`（`human | plugin | harness | unknown`）。规则表集中在一处（当前是 `deriveClass()`），改口径只改函数、不动历史。`unknown` 是**合法结论**，且它的占比本身就是「可观测性缺口在哪」的指标。

### D3 触发型事实随触发条目走，非触发型用隐形账本，两者共用一个 schema

- 触发型（有 `custom_message` 的）：事实挂在 `details.eventlog`，零额外节点。
- 非触发型（只有 `sendUserMessage` 或纯状态转移）：`appendEntry('eventlog:fact', fact)`。
- 判别位：`eventlog:fact` 是 `customType`；触发型靠 `details.eventlog` 是否存在。

### D4 单一真相：能从 journal 读出的不重记

每类介入只有一个权威来源。消费端取数规则：

| 介入类别        | 权威来源                                                                        | 是否写事实                                                                 |
| --------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 自动重试        | `context_edit(replacement=null)` 链（按被摘掉的 assistant 消息去重 = attempts） | **写**一条汇总 `recover{attempts}`（仅在 `agent_settled` 汇总，避免 N 条） |
| 压缩            | `compaction` 条目的 `fromHook` / `reason`                                       | **不写**，消费端派生                                                       |
| run 中止        | `agent_settled{aborted}`                                                        | **写** `abort`（事件不落 journal，只能事中记）                             |
| 插件注入 / 续跑 | 插件自己                                                                        | 写（随条目，D3）                                                           |
| 模型工具调用    | assistant 消息条目                                                              | **不写**，消费端派生                                                       |
| 人类输入        | 消息条目                                                                        | **不写**；与插件注入同形 → 归 `unknown`，不追溯、不猜                      |

新增一类（2026-11-15 补，见 ADR-0115 `D5`）：**注入正文本身随 tool result 落 journal** 的插件注入
（如 `project-subpath-context` 往 `read` 结果里追加 `<system-reminder type="directory-instructions">`）
**不写**事实——注入文本与时机都已在 journal 里，`grep 'directory-instructions' <session>.jsonl` 可逐条还原，
再写一条事实只是重复（与「压缩」「模型工具调用」同理）。判据仍是「同一动作在 `/eventlog` 里只出现一次」。
上表「插件注入 / 续跑 → 写」管的是**注入物不落 journal** 的形态（自己发消息、续跑），二者不重叠。

判据：同一动作在 `/eventlog` 里只出现一次；一次无异常的一轮不产生任何事件条目。

### D5 `kind` 是闭合枚举，扩展须改包

取值：`resume | inject | recover | compact | abort | hold | notify`。开放字符串会让跨会话统计碎片化；新动作类型必须改包（一次显式提交）才能被计数。

> 注（2026-12-13，[ADR-0159](0159-btw-target-identity-and-rebuild.md) `D3`）：枚举新增 `rebuild`——「重建了承载上下文的运行对象，其未落盘状态随之丢弃」。首个生产者是 `/btw` 的 btw 会话重建。原句「新动作类型必须改包」照旧执行，本条正文不改写。

两个「声明了但当前无生产者」的值，**知情保留**（删掉会让将来补生产者变成破坏性改动，留着但必须点名）：

| 值                | 状态                                                                                                                              |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `hold`            | 无生产者。预留给安全类插件（「判定后明确不推进」），当前没有任何插件写它。                                                        |
| `channel: 'tool'` | 无生产者。模型入口的工具调用目前全部归 `model` 轴的另一条路径（assistant 消息派生，D4），因此 `model` 轴在 `/eventlog` 里恒为 0。 |

### D6 不兼容历史会话是显式决策

埋点只能覆盖「装后」的会话；历史会话里的 `continue` 文本、旧隐形 marker 不追溯、不猜测成因。`pi-invisible-continue` 这类旧 marker 之所以仍能被正确处理，是 ADR-0108 的**结构判据**顺带覆盖的结果，不构成对历史成因的推断。

## 权衡

- 选择：事实最小化 + 判断可重算。
- 放弃：单字段枚举的查询便利（消费端要自己算两轴），以及「一条事实自带全部语义」的可读性。
- 失效前提：如果将来 pi 在会话记录里给消息加上可信的来源字段（谁发的、经哪个通道），`channel`+`mode` 的推断可退役，事实层应直接采信该字段。**目前不存在这种字段**。

## 后果

- 正向：分析口径可演进而不重写历史；`/continue` 这类复合动作不再二选一；`unknown` 占比成为「下一个埋点该埋哪」的度量。
- 代价 / 已知限制：
    - 消费端必须认**两个来源**（journal 原生痕迹 + 事件条目），D4 那张表是**消费端契约**，不是文档装饰。
    - `model` / `policy` 两轴目前只有部分来源（`channel=tool` 才有 model）；`policy`（如远端豁免模式）尚无任何事实来源，属已知缺口。
    - 埋点会给 journal 增加节点；测试沙箱默认 `PI_EVENTLOG=off`（ADR-0108 D3），否则既有「节点数」类断言会漂移。
- 验证方式：
    - `npx vitest run test/vitest/extensions/pi-eventlog.test.ts`（schema / 过滤 / 派生规则表 / 单一真相取数 / 续会话基线 / 埋点 writer 归类钉住）
    - `bash test/e2e/scripts/run-e2e.sh --ext continue --tui`（`/continue` 隐形 + 一条 `resume` + `/eventlog` 读回 `human/plugin`）
    - `PI_EVENTLOG=off` 只关**事实写入**、不关过滤（ADR-0108 D3）：测试沙箱默认注入该值，要用例验埋点就显式 `PI_EVENTLOG=on`。
    - 会话内 `/eventlog` 手工核对条数与归类。

## 修订记录

- 2026-11-13 初版。
