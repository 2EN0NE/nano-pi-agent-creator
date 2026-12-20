# ADR-0179: review 旁支标签打在本轮旁支节点，不再打在下标分叉点

- 状态：proposed
- 日期：2026-12-20
- 关系：**延伸** [ADR-0178](0178-label-status-line-and-quick-label-in-session-tree.md) D2（标签状态行读「当前分支最近 2 个带标签节点」——本条修正 review 把标签写在哪，使那一读数不再受共享祖先上的陈年标签污染）
- 不改动：ADR-0136 / ADR-0147 关于审查与修复落点的决策（本条只动标签写在哪）
- 术语：`GLOSSARY.md` 的「会话标签（Session Label）」「标签状态行（Label Status Line）」

## 背景

1. **review 启动审查分支时把标签当 `navigateTree` 的 `label` 传**（`extensions/verification/review/index.ts` 的 `executeReview`）：
   `ctx.navigateTree(firstUserMessage.id, { summarize: false, label: options?.label ?? profile.id })`。
   循环修复每轮传 `code-review p<N>`，单条审查传 `code-review`。
2. **pi 的 `navigateTree` 把 `label` 贴在 target 节点上**（`agent-session.js`：`if (label && !summaryText) this.sessionManager.appendLabelChange(targetId, label)`），
   而 target 是**会话第一条 user 消息**——它既是分叉点，也是**所有分支（含主线）的共享祖先**。
3. 由此产生三个可核查的后果：
    - **主线也显示**：ADR-0178 的标签状态行沿 root→leaf 读最近 2 个带标签节点，于是在主线状态栏常驻一条 `297轮前#code-review p1`（`N` 是到 leaf 的 entry 跳数，随会话增长只会更大）；
    - **多轮互相覆盖**：`appendLabelChange` 是 `labelsById.set(targetId, label)`，循环 p1…p5 每轮都写同一个 target，`/tree` 里最终只剩最后一个；循环报告里 `审查旁支：code-review p1、code-review p2` 的定位承诺其实兑现不了；
    - **`/tree` 定位不准**：标签指向「审查从哪分出去」，不指向「哪条是审查分支」。
4. ADR-0095 曾把「review 开审查分支用 `navigateTree(..., { summarize:false, label })`」作为事实引用（其主旨是导航控制信号与 rewind 抑制，与本条不冲突）。ADR-0136 / ADR-0147 记录的审查与修复落点不涉标签，本条不改动它们。

## 考虑过的选项

- **选项 A（采纳）**：`navigateTree` 不再传 `label`；等审查提示词落盘、旁支长出第一个节点后，用 `pi.setLabel(leafId, label)` 把标签打在那个节点上；开启新分支时顺手摘掉旧布局落在分叉点的自身标签。
- **选项 B：保留分叉点打标，只在显示层过滤（阈值/来源）**。否决——把「标签不该出现在主线」的问题推给展示位：规则要加「远于 X 轮不显示」之类的复杂度，且多轮覆盖（同一节点后写盖前写）在数据层依然存在，报告里的 `/tree` 定位依然落空。
- **选项 C：打在本轮审查回合结束时的 tip（最后一条 assistant 消息）**。否决（作为次选）——tip 会随该分支继续对话而移动；且单条审查要等回合结束才能打，需要挂 `agent_end` 的挂起状态（跨 reload 易丢）。旁支长出第一个节点即可打，语义是「本轮审查旁支的起点」，稳定不变。
- **选项 D：不再给审查分支打标签，只留循环报告的文字记录**。否决——`/tree` 里就无从定位哪条是审查旁支，报告里的「（/tree 定位）」成空话。

## 决策

### D1 标签落点是审查旁支上「分叉点之后长出的第一个节点」

`executeReview` 的 fresh-session 路径不再向 `navigateTree` 传 `label`；发完审查提示词后，等待**本轮审查提示词的 user 消息条目**落盘，把 `options?.label ?? profile.id` 通过 `pi.setLabel(entryId, label)` 打在该条目上。

- 判据是「新增的 user 消息条目」，不是 `leaf !== 分叉点`：`appendFact` 等扩展写入的 `custom` 条目也会推进 leaf（`sessionManager.appendCustomEntry`），而 pi 的 `/tree` 默认视图隐藏 `custom` 这类 bookkeeping 条目，用它当落点标签就看不见了。
- 打标不阻塞命令：会话空闲时同步等（提示词落盘是毫秒级）；`ctx.isIdle()` 为假（streaming，followUp 消息排队不落盘）时转后台等，不干等超时。
- 单条审查（新分支）与循环修复共用这条路径；`当前会话` 模式与旧行为一致**不打标签**。
- 循环每轮各自的旁支各有自己的节点 → 标签不再互相覆盖，`/tree` 里可同时看到 `code-review p1…pN`。
- 标签落在旁支路径上（不在主线路径上）→ 主线上的标签状态行不再因 review 而长期挂一条陈年标签。

判据：

- 单测（`test/vitest/extensions/review-branch-label.test.ts`）：`findNewUserMessageId` 只认新增的 user 消息（`custom` 条目不算）；`getPromptNodeId()` 为 `undefined` 时轮询、返回 id 时 `setLabel(id, label)` 且返回 `'labeled'`；超时返回 `'timeout'` 且**不调用** `setLabel`。
- 日志口径：成功 `Review branch labeled: label=<label>`；超时 `Review branch label skipped: branch did not grow in time (label=<label>)`；写入失败 `Review branch label failed: <原因>`；排队转后台 `Review branch label deferred: session busy (label=<label>)`。
- 源码层：`review/index.ts` 的 `navigateTree` 调用不再带 `label` 实参。

### D2 旧布局迁移：开审查分支时摘掉分叉点上的自身标签

旧会话里分叉点（会话第一条 user 消息）仍留着 `<profileId>` / `<profileId> p<N>` 串。每次以 fresh-session 启动审查时，从该节点的当前 label 里**只摘掉匹配这两个形状的片段**，其余片段（用户标签、`#` 规则标签）原样保留；没有任何片段被摘掉时不写回（不产生多余的 label entry）。摘完为空则清空该节点标签。

判据（单测同文件 `stripLegacyReviewLabels`）：

- `code-review` / `code-review p3` → `undefined`；`code-review p12` 对 `adr-review` profile 不动；
- `code-review p2, 好#清晰` → `好#清晰`；`好,#不清晰,code-review p2` → `好,#不清晰`；
- `好`、`code-review-extra p1`、`undefined` → 原样返回（不写回）；
- profile id 含正则元字符（如 `adr.review`）按字面匹配，`adrXreview p1` 不动。

### D3 标签失败不得中断审查

等待提示词落盘超时、或 `pi.setLabel` 抛错，都只 `log.warn` 跳过（分别返回 `'timeout'` / `'set-label-failed'`，文案分开以便排障）；审查流程照常继续（`executeReview` 仍返回 `'ok'`）。功能降级只表现为「旁支上少一个标签」，不是「审查发起失败」。

判据：单测覆盖 `setLabel` 抛错 → 返回 `'set-label-failed'`；实现的等待函数不得向上抛出。

## 权衡

- **选择「旁支第一个节点」而放弃「分叉点」**：边角情况下标签可能随提示词落盘延迟（通常毫秒级）才出现；换取主线不被污染、多轮不覆盖。前提失效条件：若 pi 未来提供「给分支/leaf 起别名」之类的原生能力，D1 应简化为调用该能力，不再用「等 leaf 变化」。
- **选择「首个节点」而放弃「tip」**：标签不随分支继续增长而移动，`N 轮前` 的 N 只增不减但锚点稳定；前提失效条件：若观察到用户期望标签贴在本轮审查结果（tip）上，则重估选项 C，并需补 `agent_end` 挂起态（含 reload 恢复）。
- **选择「摘旧标签」的匹配面只限 `<profileId>` / `<profileId> p<N>`**：若用户手写过同形标签（把「code-review」写成分叉点的会话标签），会被当作旧布局清掉；前提失效条件：出现一例误删的用户标签，则应改为只清「由本插件写入」的凭据（需要 pi 提供 label 来源元数据）。

## 后果

- 正向：审查旁支标签只出现在该旁支路径上（主线状态行不再挂陈年 `code-review pN`）；循环多轮的 `p1…pN` 各自保留、`/tree` 可定位；循环报告的「审查旁支：…（/tree 定位）」名副其实。
- 代价 / 已知限制：
    - 旧会话分叉点的旧标签只在**下一次以该 profile 开审查分支**时被摘掉；不开就仍在（`/tree` 里可手清）；
    - 标签写入会推进 leaf（`appendLabelChange` 的既有行为），`N 轮前` 的跳数统计多一条 label entry，属既有语义；
    - 提示词落盘延迟超过等待上限（15 s，含 streaming 转后台的那段）时不打标签（仅告警）；超时不在分叉点旧标签上做任何改动（旧标签保留，等下次成功打标时再摘）。
- 验证方式：
    - 单测：`npx vitest run test/vitest/extensions/review-branch-label.test.ts`（D1/D2/D3 判据）与既有 `review` 单测（305 例）全绿；
    - 门禁：`npm run lint:changelog`（review 插件版本与 CHANGELOG 同步）、`npm run lint:adr`；
    - e2e：`CI=true bash test/e2e/scripts/run-e2e.sh --ext review`（不新增断言语种，回归现有 smoke）；
    - 人工：真 TUI 下开一轮 `/review` → `/tree` 里标签应在审查旁支的节点上，不在会话第一条 user 消息上；回到主线后标签状态行不再显示该标签。
- 人判项：D1 的「主线看不到 review 标签、旁支上能看到」与 D2 的「下次开审查后分叉点陈年标签消失」各靠一个动作即可复核。

## 修订记录

- 2026-12-20 首版（proposed）：由「`| 会话标签: 297轮前#code-review p1`」现象发起，待评审。
