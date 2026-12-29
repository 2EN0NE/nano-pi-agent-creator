# ADR-0188: turn_end 无中断边界压缩与续跑边界收口

- 状态：accepted
- 日期：2026-12-27
- 关系：修订 ADR-0110 D4（常规主动发起点从 `agent_end` 迁至 `turn_end`）；延伸 ADR-0109（策略模型）与 ADR-0133 D6（宿主保底层协作）
- 涉及路径：`extensions/context/custom-compaction/`、`extensions/context/goal/`、`extensions/auto/loop/`、`extensions/context/project-subpath-context/`

## 背景

pi 1.12.0 提供 `turn_end` 会话边界（`BoundaryState` + `CompactionEntryDraft`），允许扩展在每轮
工具执行完毕后直接提交压缩条目，**无需**调用 `ctx.compact()`（其首句是 `abort()`）。这改变了两个既有前提：

1. **ADR-0110 D4 的"唯一安全发起点是 `agent_end`"不再成立**。`agent_end` 在整次 run 结束时才触发，
   长工具链进行到一半即已逼近上下文上限时，插件只能等待或让宿主保底中断当前 run，工具链被切断。
2. **`agent_end` 上的续跑与压缩存在竞态**：`custom-compaction` 在 `agent_end` 主动压，`/goal`、`/loop`
   也在 `agent_end` 排 `followUp`；同时 `/loop` 还在 `session_before_compact` 自建摘要，与
   `custom-compaction` 形成双重摘要调用与结果互盖。
3. pi 1.12.0 另提供 `agent_before_settle` 边界（固定运行在所有自动重试、压缩与待处理队列消费之后），
   正是"本轮是否会自然结束"的唯一最后仲裁点。

## 考虑过的选项

- **选项 A（采纳）**：常规主动压缩发起点迁至 `turn_end` 无中断边界（返回 `CompactionEntryDraft`）；
  外部适配器与切点准备不可用时回退 `agent_end` 中断式路径；`/goal`、`/loop` 的正常续跑迁至
  `agent_before_settle`；`/loop` 删除 `session_before_compact` 自建摘要，改为 `before_agent_start`
  注入循环状态。
- **选项 B**：保持 `agent_end` 为唯一发起点，只在 `turn_end` 做阈值预警。否决——长工具链场景没有
  任何有效压缩时机，预警不能避免宿主保底中断。
- **选项 C**：在 `tool_execution_end` 等评估点直接发起压缩。否决——`ctx.compact()` 会 `abort()` 当前
  run，打断工具链（与 ADR-0110 D4 原否决理由一致）。
- **选项 D**：保留 `/loop` 的 `session_before_compact` 处理器，仅调整优先级。否决——双重摘要调用与
  结果覆盖的根因是"两个写入方"，必须去掉其中之一。

## 决策

### D1 常规主动压缩的唯一发起点是 `turn_end`（无中断）

每轮正常完成（`outcome === 'completed'`，非 `error` / `aborted`）时执行统一策略评估链
（单次分支快照 → 硬门 → 决定器 → 可选判定模型 → 静态失败降级计划）。策略命中内置执行体
（自建摘要、Pi 原生模板、`passthrough` 直通）且宿主切点准备可用时，直接经 `turn_end` 边界返回
`CompactionEntryDraft` 落盘，全程不调用 `abort()`、不打断工具链。

### D2 外部适配器与准备不可用回退 `agent_end` 中断式路径

策略计划首项为外部适配器（`kind: 'external'`）或宿主切点准备（`prepareCompaction`）不可用时，
不在 `turn_end` 强行执行，交回 `agent_end` 沿用既有 `session_before_compact` 协作路径。
`agent_end` 不再对已由 `turn_end` 处理的常规内置策略重复发起压缩；仍保留回退信号检测。

### D3 切点为空归为 `not-applicable`，不触发冷却

`prepareCompaction` 返回空切点（session 过短 / 无可压历史）记为 `wait` 且 reason 为
`not-applicable:<method>`，**不写** `failure` 字段（不进入 60s 失败冷却，不推进连续无效计数）。
真实方法失败才按静态计划顺序降级并写失败事实与冷却起点。

### D4 `turn_end` 无中断路径不触发 `aftermath.autoContinue`

无中断压缩后工具链自然继续、纯文本末尾正常结束，由 `/goal`、`/loop` 等后续边界接管续跑。
`aftermath.autoContinue` 仅在中断式路径（外部适配器回退与宿主阈值压缩）维持原有语义。

### D5 `/goal` 与 `/loop` 续跑迁至 `agent_before_settle`；`/loop` 移除自建压缩

正常完成后的自动续跑在 `agent_before_settle` 返回 `custom_message` 草稿 + `continue: true`
（已有 `event.continue` 或待处理消息时礼让）。`agent_end` 保留用量/耗时记账、预算/错误/空转停机与
中止确认弹框；用户选「继续」时经 `agent_settled` 恢复一次续跑。`/loop` 删除 `session_before_compact`
处理器，改为 `before_agent_start` 向系统提示词注入当前循环状态与跳出条件，使任意压缩方式后都不丢失。

### D6 可观测性：`boundary` 字段与工作线进度

决策记录保持既有 `initiator` 枚举并新增可选 `boundary`（`turn_end` | `agent_end`）标明发起边界；
`turn_end` 摘要期间展示工作线进度（方法名与上下文用量）、透传中止信号（`Esc` 取消记为中止而非失败）、
完成后刷新状态栏并给出 info token 变化通知；设置面板「评估点」说明同步为
`轮末 turn_end（外部适配器回退 agent_end）`。`project-subpath-context` 通过压缩条目 id 变化感知
无中断边界压缩并重置已发集合（不依赖 `session_compact`）。

## 权衡

- 选择了"每轮 `turn_end` 评估"而非"整次 run 末尾评估"，代价是每轮多一次轻量决策评估（门/条件/快照），
  换来长工具链中途可压缩、不切断 run。
- 切点准备依赖宿主 `prepareCompaction`；若宿主不可用则回退中断式路径，牺牲无中断但不牺牲可用性。
- `/loop` 不再把循环状态写入压缩摘要（改走系统提示注入），去掉了一处与 `custom-compaction` 的耦合。

## 后果

- 正向：长工具链中途无中断压缩；`/goal`、`/loop` 与压缩无竞态、无双压；决策记录可区分发起边界。
- 代价 / 已知限制：`turn_end` 每次正常完成都执行评估链，决策记录在长工具链下会按轮写入后等待记录；
  `agent_before_settle` 依赖 pi 1.12.0 边界语义。
- 验证方式：单测覆盖 `turn_end` 边界产出草稿 / 回退 / 降级 / 取消 / 硬门 / 无 `autoContinue`；
  `/goal`、`/loop` 生命周期单测；e2e 覆盖长工具链中途压缩与协同不回退。
- 人判项：ADR-0110 D4 原文不改写，仅在文末「修订记录」追加带日期注记指向本 ADR。
