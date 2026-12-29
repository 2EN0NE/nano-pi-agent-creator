# ADR-0110: 压缩决策与 pi 自身 compaction 层的分工

- 状态：accepted
- 日期：2026-11-14
- 关系：延伸 ADR-0109（策略模型）；取代 ADR-0036 中"触发评估由插件独占"的隐含假设
- ⚠️ **部分被修订**（2026-12-27，ADR-0188）：D4 的常规主动发起点已由 `agent_end` 迁至 `turn_end`
  无中断边界，外部适配器与切点准备不可用时回退 `agent_end` 中断式路径
- 涉及路径：`extensions/context/custom-compaction/`

## 背景

pi 自带一层阈值压缩，默认开启，且它的行为在多处与插件的假设不符。可核查的观测：

1. `SETTINGS_DEFAULTS.compaction = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }`；
   判据 `shouldCompact(): tokens > contextWindow - reserveTokens`。换算成百分比：200K 窗口 ≈ 91.8%、
   1M 窗口 ≈ 98.4%。
2. 它不只在 `agent_end` 触发，**每次请求前**也检查（`_compactBeforeNextAssistantResponse`，路由后请求前）。
   ⇒ 用户"一直做完才压"的诉求**受 pi 保底线约束**，插件无法让它无限推迟。
3. overflow 恢复路径**不看** `compaction.enabled`（溢出分支直接 `_runAutoCompaction("overflow", …)`）
   ⇒ 即使关掉阈值压缩，撞墙救火仍在。
4. 插件当前在 `session_before_compact` 里取 `getAndClearPendingProfile()`，为空时
   `log.warn('No pending profile — falling back to default compaction')` 并 `return`
   ⇒ **pi 发起的压缩完全绕开策略**：不用插件 prompt、不用插件的 adapter、不做方法选择。
   而 pi 默认开启，所以这是常态路径而非边角。
5. `ctx.compact()` → `AgentSession.compact()` 首句是 `await this.abort()` 并 `waitForIdle()`
   ⇒ 插件在评估点直接发起压缩，等于**中断当前 run**。因此 `tool` 粒度的评估即发起不是"更密的采样"，
   而是"更密的中断"。

## 考虑过的选项

- **选项 A（采纳）**：保留 pi 层作硬保底；修掉事实 4——任何发起的压缩都必须过决定器选方法；
  确立"`wait` 不越过 pi 保底线"的不变量。
- **选项 B**：建议/自动关闭 pi 的 `compaction.enabled`，让插件成为唯一阈值决策者。否决——插件整体失效时
  只剩"撞墙后"的 overflow 救火；且要求插件改写宿主 `settings.json`，边界不清。
- **选项 C**：保持现状（pi 发起的压缩不选方法），仅在文档写明。否决——默认开启的路径常态绕过策略，
  用户配的方法在最长的会话里从不生效，且没有任何提示。
- **选项 D**：把"评估点"与"发起点"合并（现状语义），接受 `tool` 档会打断 run。否决——用户选"灵敏度"
  却得到"agent 被打断"，且打断点最坏（工具调用之后）。

## 决策

### D1 pi 层是硬保底，插件不改写宿主配置

`compaction.enabled` 由用户自行决定，插件不改它的值。判据：插件代码中不存在写
`settings.json` 的 `compaction` 键的路径。

### D2 任何发起的压缩都过决定器

`session_before_compact` 中若没有"策略发起的待定方法"，则**就地跑一次决定器**取 `plan[0]`，
而不是交回 pi 默认。判据：pi 发起的压缩也会写决策记录（`initiator='pi-threshold'|'pi-overflow'`），
并且实际使用表行选出的方法。

### D3 `wait` 不越过 pi 的保底线

`wait` 的语义是"在 pi 的保底线之前再等等"，不是"永不压"。当上下文越过
`contextWindow - reserveTokens` 时，决定器被强制 `plan=[passthrough]`。

### D4 评估点与发起点分离

评估点（可在任意粒度，包含 `tool`）只更新**证据**：`getContextUsage()` + 便宜的增量游标。
发起点（`agent_end` / pi 发起时）才执行联合评估与压缩。
昂贵的全扫（事件族 `collectFacts`、复杂度 `analyzeComplexity`）只在发起点做，且**共用一次遍历快照**。
判据：`tool` 粒度下 agent run 不被插件 abort；决策记录只在发起点产生。

### D5 overflow 应急：绕过冷却 + 计划改写

`initiator='pi-overflow'` 时绕过 G4/G5，`plan=[passthrough]`，attempt 上限 1。
理由：此刻目标不是"压得好"而是"立刻腾出空间"；passthrough（交给 pi 默认）是最不可能失败的路径。
代价：应急压缩脱离用户 prompt。

### D6 善后只有单一继续来源

无论谁发起，压缩成功后一律按 `Method.aftermath`（默认 `none`）。**例外**：`pi-overflow` 强制 `none`。
不变量：善后**只通过 `deliverAs:'followUp'` 入队**，绝不主动调用 prompt/continue。
依据：`_runAutoCompaction` 末尾 `return this.agent.hasQueuedMessages()`，该值在 `session_compact`
emit 之后求值 ⇒ "入队"本身就会让 pi 续跑一轮；双继续只可能来自插件自己再推进一次。
判据：e2e 数"压缩后恰好续跑一轮"（数 assistant 消息/轮次，不看屏幕文本）。

### D7 `initiator` 必须留痕

决策记录必须含 `initiator ∈ {policy, pi-threshold, pi-overflow}`。否则事后无法区分"这次是谁压的"。

## 修订记录

- 2026-11-15 实现期对齐 D6：原文写「无论谁发起，一律在 `session_compact` 执行善后」。实现时发现
  `ctx.compact()` 的 `session_compact` 派发**早于**压缩控制器清除（`_clearManualCompactionState()`），
  在该阶段调 `sendUserMessage()` 会确定性抛 `Cannot submit a prompt while compaction is in progress`
  ——可见续跑直接失效（AGENTS「compact 事件时序」已记该事实）。故按发起方分流：
  **插件发起**（`ctx.compact()`）→ 在 `onComplete` 之后执行；**宿主发起**（threshold / overflow）→
  仍在 `session_compact` 执行（此路径没有插件侧控制器）。不变量不变：每次压缩至多一轮续跑
  （两条路径互斥，`takePendingAftermath()` 一次性消费）。

- 2026-11-15 实现期对齐 D3：原文写「决定器被强制 `plan=[passthrough]`」。实现取**窄读法**——
  只在越过保底线且决定器给出 `wait` 时强制 passthrough；已经给出真实计划（如 summarize）则保留它。
  理由：D3 的不变量是"`wait` 不越过保底线"，把已有计划也改成 passthrough 会让高用量场景无谓降级。
  实现位置 `index.ts: dispatchPolicy`。保底线预留**读 pi 设置**（`pi.getSettings().compaction`
  的 `reserveTokens` 与按模型的 `modelOverrides`，缺省 16384）而不是写死常量：写死会让不变量在
  用户改过该值时失准（调小 → 插件在真实保底线之前就白降级成直通）。

- 2026-11-15 实现对齐 D2 / D7（评审后补记）：宿主发起路径（`compactor.ts: decideForHostInitiated`）
  ① 决定器给出 `wait` 时**不能**沿用——宿主已经决定要压，`wait` 在这里违反 D3；已归一成
  `decision:'compact'` + `plan:['passthrough']` + `reason:'forced:passthrough (host-compaction)'`
  （此前会写 `decision:'wait'` + 空计划、却用 passthrough 真压，回检把这次压缩算成"没压"）；
  ② 失败必须留痕：pi 只在成功时写 `compaction` 条目，失败走 `session_compact_failed`，本扩展已订阅
  该事件（跳过 `aborted` / 预检拒绝 / 插件自身计划路径）写 failure 记录 + `eventlog` 事实，
  否则 G5 失败冷却与回检的失败统计在宿主路径上恒为 0。

## 权衡

保留两层计时器的代价是存在"插件刚决定 wait、pi 立刻发起压缩"的窗口。接受它，因为另一侧（关掉 pi 层）
的失败模式更糟：插件自身故障时没有任何阈值保护。这个窗口可观测（`initiator`），因此可解释。

## 后果

- 正向：pi 发起的压缩不再绕过策略；`tool` 粒度变得安全可用；"为什么这次没压"在两层都有归因。
- 代价 / 已知限制：应急压缩不使用用户 prompt；两层计时器需要用户理解"pi 的保底线优先于我的 wait"。
- 验证方式：
    - vitest：给定 `initiator` 与门状态，断言计划被改写（overflow → 单元素 passthrough）。
    - e2e：`tool` 粒度下 run 不被 abort；pi 发起的压缩在 jsonl 里 `initiator='pi-threshold'` 且 `methodId`
      等于表行选出的方法；压缩后 assistant 轮次数为"续跑一轮"。

- 2026-11-15：勘误两处与实现不符的表述——① 发起点只有 `agent_end` 与宿主发起（`session_before_compact`），
  实现中**不存在** `agent_before_settle` 监听器（原表述会误导后续维护者）；② D7 的
  `initiator` 枚举补 `manual`（用户敲 `/compact`），且该类压缩**不续跑**：pi 的 `compact()` 在
  `_emitSessionCompact` 之后才 `_clearManualCompactionState()`，`prompt()` 的"压缩中"硬守卫会让
  可见续跑必然抛错、隐形续跑走进未验证路径；需要续跑请显式 `/continue`（见 `compactor.ts` 的
  `suppressAftermath`）。

- 2026-12-27 部分修订（D4）：常规主动压缩发起点已由 `agent_end` 迁至 `turn_end` 无中断边界
  （返回 `CompactionEntryDraft`），外部适配器与切点准备不可用时回退 `agent_end` 中断式路径；
  原文「发起点（`agent_end` / pi 发起时）」与「决策记录只在发起点产生」的论证层保留不改，
  修订理由与契约见 ADR-0188。
