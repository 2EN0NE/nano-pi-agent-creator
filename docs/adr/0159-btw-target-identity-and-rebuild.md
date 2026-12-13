# ADR-0159: btw 面板的会话身份块与重建判据

- 状态：accepted
- 日期：2026-12-13
- 关系：部分修订 ADR-0107 D5（`kind` 枚举新增 `rebuild`）；延伸 ADR-0139 D2／D5（btw 贴底整宽、首批迁移范围）
- 涉及路径：`extensions/tui/btw/`、`extensions/meta/pi-journal/`

## 背景

`/btw` 是「主会话旁的一条独立对话」：它自己起一条 `AgentSession`（工具只有 `read/bash/edit/write`），把主会话的
system prompt 与会话上下文 seed 进去（`buildSessionContext`），主会话则只在关闭时可能收到一条摘要。

现状有三处不成立：

| 事实                                                                                                               | 证据                                                         |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| btw 会话的 system prompt 里没有「自己在服务哪条会话」的任何信息，模型只能从 seed 的对话内容反推                    | `createBtwResourceLoader` 原先只追加一句固定人设             |
| 判断「btw 会话是否还对着同一条主会话」原先只看模型 key，`/new`、`/fork`、resume、会话落盘、改名都不会触发重建      | `SideSessionRuntime.modelKey` 只有 `provider/id`             |
| 「上下文莫名变浅」原先在 journal 里查不到原因：btw 会话是 in-memory 的，重建即丢未落盘状态，而重建本身没有任何留痕 | `/journal` 里只有一个摘要注入事实 `detail.route=btw-summary` |

两条 pi 的行为事实（不是本 ADR 的承诺）：① `ResourceLoader.getAppendSystemPrompt()` 的数组被 `\n\n` 拼成
`<addendum>` 段，渲染位置在 preamble 之后、`<cwd>`／`<project_context>` 等段之前；② `createAgentSession`
的 `cwd` 缺省取 `sessionManager.getCwd()`，而主 agent 的 `bash`/`read` 用的是同一个 `getCwd()`。

## 考虑过的选项

- **选项 A（采纳）：身份块写进 btw 会话的 system prompt `<addendum>` 段；重建判据 = 模型 key + 会话身份四元组。**
- **选项 B：把身份当成一条 user/custom 消息注入。** 被否决——它会被 `buildSeedMessages` 的 seed 顺序影响（本轮先
  seed 主会话上下文），身份与上下文混在同一条消息流里，模型分不清哪句是元信息；且消息只生效一次，seed 重放后顺序会漂。
- **选项 C：每个字段变化都各自处理（改名只更新 prompt、落盘只重发上下文）。** 被否决——需要「热改 system prompt」
  的第二套路径，而 pi 的 system prompt 是会话级重建；多一条路径就多一处可能对着旧值陈述的地方。
- **选项 D：不为重建写事实，只在 README 说明。** 被否决——btw 会话不落盘、无 logger，「上下文变浅」除了 journal
  没有第二处可查；这与本仓「自动推进必须埋点」（ADR-0107）冲突。
- **选项 E：把重建事实记成 `kind: 'notify'`（借用现枚举）。** 被否决——`notify` 在 ADR-0107 D5 里定义
  「只向人推状态，不改变会话走向」，而重建会丢弃未完成的工具往返；事实层 append-only、不可重算，错标的 kind 会永久
  留在会话 JSONL 里，消费端把它读成「仅提示」。

## 决策

### D1 身份块只声明身份，不代替上下文

btw 会话的 system prompt 必须带一个身份块，字段恰为四条：会话 id、会话文件（未落盘时显式说明「未落盘」）、cwd、
会话名（无则整行省略）。判据：mock LLM 导出的 system prompt 里能读到这四条（**不能**用 `grep <session>.jsonl`
——btw 会话是 in-memory 的，它的 system prompt 从不落盘，主会话的 `system_prompt` 条目也不含这段 `<addendum>`）；
身份块与上下文 seed 是两件事，术语「btw 会话身份块」不再与「上下文 seed」混称（见 GLOSSARY）。

cwd 行**保留**，尽管 pi 随后还会渲染 `<cwd>` 段：它是四元组里唯一能区分「会话头 cwd」与「进程 cwd」的字段，
排障时用来判断 btw 是不是跟着会话头走的。

### D2 重建判据 = 模型 key + 身份四元组，且判据必须与身份块字段一一对应

重建判据是**一个**字符串 key，由模型 key 与 D1 的四条字段拼成；身份块少写一个字段、或判据少算一个字段，都会让
「对着旧会话/旧值陈述」永久成立。判据在**下一次提问前**求值（不在事件回调里主动重建）：重建代价是丢弃该会话内未完成
的工具往返，已完成 Q/A 由主会话条目重新 seed，用户看到的线程不丢。

### D3 `kind: 'rebuild'` 是「重建承载上下文的运行对象」的专用事实值

`rebuild` 加入 ADR-0107 D5 的闭合枚举（改包、一次显式提交，ADR-0107 D5 正文不改写、仅留注记）。写入方必须带
`detail.route`、前/后 `targetKey` 与变化字段名 `detail.changed`（`model` / `sessionId` / `sessionFile` / `cwd` / `sessionName`
的子集）。判据：`/journal` 的动作计数里出现 `rebuild`，且同一动作只出现一次。

### D4 btw 的方位词废弃

「侧聊／侧边会话」不再作为 `/btw` 的面板名称使用——面板贴在**底部**，方位词与实际位置相反。旧 ADR 正文不改写
（ADR 论证层不可改写），设计稿、SPEC、测试与用户可见文案一律用「btw 面板」。判据：`grep -rn '侧聊' docs/ extensions/` 只应命中历史 ADR 正文、本条，以及**引用旧规范原文**的括注（SPEC-0003 C5 说明旧规范 §7.3.1 写作「侧聊」）；命中任何设计稿、用户可见文案或测试注释即为违反。

## 权衡

选了「整体重建」而不是「逐字段热更新」：实现只有一条路径，代价是一次改名或一次落盘就会重建会话、丢掉未完成的工具往返。
这条代价在以下前提成立时才可接受：① btw 会话不落盘（丢了也没有第二份状态需要对齐）；② 已完成 Q/A 由主会话条目
重新 seed（用户视角的线程不丢）；③ 每条重建都留下 `rebuild` 事实（事后能解释「上下文为什么变浅」）。
任一前提失效（例如将来给 btw 加持久化或长期工具会话），重建策略必须重新评估。

## 后果

- 正向：模型能直接读到「我服务哪条会话」，不必从 seed 猜；换模型、落盘、改名后不再对着旧对话回答；
  「上下文变浅」在 `/journal` 里可查（`kind=rebuild` + `detail.route=btw-rebuild` + 前/后 `targetKey` +
  变化字段名 `detail.changed`）。
  注：`/new`、`/fork`、resume 会新建 AgentSession 并触发 `session_start`，由 `restoreThread` 先 `disposeSideSession`
  再从主会话条目重建线程（线程不丢、也不算「莫名变浅」），因此**不写** `rebuild` 事实；事实只覆盖
  换模型、会话首次落盘、改名这三种在同一条主会话内发生的身份变化。
- 代价 / 已知限制：重建丢弃未完成的工具往返会话内状态；改名这类纯展示变化也会触发一次重建；`rebuild` 是新增枚举值，
  旧版本 pi-journal 的 `/journal` 计数表不认识它（跨版本读旧会话不受影响，读新会话会少一行）。
- 验证方式：① `test/vitest/extensions/btw.identity.test.ts` 断言身份块字段与判据对每个字段都敏感、判据不会因字段含
  `|` 撞 key，并钉住 `buildRebuildFact` 的事实形状（`writer=btw` / `kind=rebuild` / `route` / 前/后 `targetKey`
  / `changed` 字段名）；
  ② `CI=true bash test/e2e/scripts/run-e2e.sh --ext btw` 的「身份块真的进了 btw 会话的 system prompt」用例读的是
  **mock LLM 收到的 system prompt**（不靠自家日志自证）；③ 真实会话里 `/journal` 能列出 `rebuild`。
  发射时机由 `test/vitest/extensions/btw.rebuild-fact.test.ts` 覆盖（pi SDK 替身：身份不变不写、改名写一条带
  `changed: ['sessionName']` 的事实、重建抛错时不写）。
- 人判项：新增 `rebuild` 事实值是否真的比 `notify` 更准确，属于语义判断——换一个执行者时，依据是「这次事件有没有让
  某条会话的内部状态不可逆地消失」，有则是 `rebuild`，只是推一条状态才是 `notify`。

## 修订记录

- 2026-12-13 初版：身份块（D1）、重建判据（D2）、`rebuild` 事实值（D3）、方位词废弃（D4）。
