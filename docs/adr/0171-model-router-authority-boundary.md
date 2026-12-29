# ADR-0171: 模型路由的权威边界：preset 退避与三插件分工

- 状态：accepted
- 日期：2026-12-14
- 关系：延伸 [ADR-0170](0170-pi-bifrost-vendor-internalization.md)、[ADR-0172](0172-model-router-capability-scope.md)；延伸 [ADR-0127](0127-context-assembler-identity.md) 的职责切分
- ⚠️ **部分被修订**（2026-12-20，ADR-0177）：D5 的字段封闭集与「仅凭决策目录复算触发比例」判据已被 ADR-0177 D2/D3 修订
- 涉及路径：`extensions/auto/pi-model-router/`、`extensions/meta/preset/`、`extensions/context/smart-context/`

## 背景

本仓已有硬约束：`preset` 是 `model` 维度的**唯一策略声明者**，`model_select` 由 preset 硬回滚
（见 `AGENTS.md`「preset 策略源」节与 ADR-0049 的修订注记）。而 model-router 的本职就是**在生成前改
`pi` 的活动模型**——两者在同一维度上写，冲突是必然的，不是偶发。

同时，`smart-context` 已按 [ADR-0127](0127-context-assembler-identity.md) 收窄为「装哪些指导材料的装配器」，
`custom-compaction` 只决定「什么时候压、用什么方法压」。职责看起来清晰，但历史上正因没人把「谁有权改模型」
写成硬约束，才有过「两个插件都想优化模型」的混乱期。

**事实**：`preset` 目前**没有**任何只读 API（它挂的是 `__toolsApi` / `__skillsApi` / `__promptEditorApi` /
`__labApi`），所以「preset 是否声明了 model」在外部**读不到**——这决定了 D3。

## 考虑过的选项

- **选项 A（采纳）：preset 优先，router 主动退避。** 检出 preset 激活且声明了 `model` → router 进入
  `paused-by-preset`，只记录不派发。
- **选项 B：router 优先**（它会在会话内接管模型，preset 只在启动时生效）。否决：违反既有硬约束；
  两个插件互相 `setModel` 会产生「谁最后写谁赢」的竞态，用户无法预测。
- **选项 C：让用户手动切**。否决：不可观测——用户看不到「为什么这个 turn 没按我配的 tier 走」，
  这正是我们要消灭的失败形态。
- **选项 D：router 自己解析目录策略链（`.agents/preset.jsonc`）判断。** 否决：重复实现 preset 的语义，
  两处解析必然漂移；漂移后表现为「面板说没被接管，实际被接管」。

## 决策

### D1 preset 声明 model 时，router 进入 `paused-by-preset`

检出「preset 激活且声明了 `model`」后，router **不派发、不 setModel、不干预**，只做记录与展示。

判据：该状态下 `pi` 的活动模型在 user turn 之间不因 router 改变；状态行与 `/model-router` 面板显示接管方名称
（`/model-router status` 是该命令的 hidden 可调用子命令，见 ADR-0172 D6），而不是空。

### D2 三个插件的职责边界是互斥的，不允许越界

| 插件                | 唯一职责                     | 不允许做的事                                   |
| ------------------- | ---------------------------- | ---------------------------------------------- |
| `pi-model-router`   | 决定**这一次用哪个模型**     | 决定装哪些指导材料、决定压缩时机               |
| `smart-context`     | 决定**装哪些指导材料**       | `setModel()`（ADR-0127 之后已是只读模型输入）  |
| `custom-compaction` | 决定**何时压、用什么方法压** | 用压缩把「换一个更强模型」表达出来；路由主模型 |

判据：全仓 `pi.setModel()` 的调用点只出现在 `pi-model-router` 与 `preset` 两处。`custom-compaction` 的
`executor.model = 'current'` 是「谁来执行压缩」，不算路由，**不得**被当作例外扩展成「按上下文挑主模型」。

### D3 preset 暴露只读桥 `__presetApi.getState()`

preset 增加一个只读快照接口：激活的 preset 名称 + 它声明了哪些维度（tools / skills / instructions /
model / thinking）。router 只读它，不写它。

判据：`__presetApi` 只有读方法（无 set/apply/clear）；router 源码里不出现 `.agents/preset.jsonc` 的路径拼接。
理由：这是 D1 能被正确实现的唯一低成本路径，且它让「谁在写 model」成为**可查询的事实**而不是推断。

### D4 「被接管」必须显示，且与记录一致

接管期间状态行与面板必须显式呈现接管方；同一事实同时写进 D5 的记录。

判据：状态行出现 `| router:…` 且含接管方名称或 `paused` 语义；该状态与最近一条决策记录的 `kind`/`actor`
一致（不一致即判失败）。

### D5 决策记录落在插件自己的 jsonl，`pi-journal` 只记摘要

记录路径为**用户级** `~/.pi/agent/extensions-data/pi-model-router/runtime/decisions/*.jsonl`，与 `cwd` 无关
（同 ADR-0172 D5）。字段固定为
`{ts, kind, tier, tierSource, model, candidatePool, skipped[{model, reason, evidence}], classifierCostUsd, promptTokens}`。
`kind` 至少覆盖 `dispatch` 与 `paused-by-preset`。

判据：bench 能只读该目录复算「触发比例 / 派发分布 / 分类器成本」，不解析日志文案、不依赖 journal schema。
理由：bench 口径必须稳定；journal 是会话事实流水，schema 会随会话功能演进，不适合做评测数据源。

> **2026-12-20 部分修订（ADR-0177 D2/D3）**：字段封闭集追加 `decisionId` 与 `outcome` kind，`promptTokens` 废弃恒 `null`；
> 「仅凭决策目录复算触发比例」的口径取消，改为 `dispatch` + 会话记录推导。本段原文保留作为历史。

### D6 用户手选模型 = pin，但 pin 不能覆盖 preset

用户主动选模型时 router 记 `pinned`（本次会话不再路由），`/model-router unpin` 或新会话恢复；
但 preset 激活且声明了 model 时，pin 命令**拒绝执行并说明原因**（此时模型由 preset 决定）。

判据：preset 激活时执行 `/model-router pin` 返回拒绝文案且活动模型不变；preset 未激活时 pin 生效，
且不再产生新的派发记录，直到 unpin。

## 权衡

选择「preset 优先」意味着 router 在最需要它的场景之一（用户已用 preset 固定了模式）里是**闭嘴的**。
这个代价是有意付的：可见的退避胜过不可见的竞态。若将来出现「preset 声明候选池、用户希望 router 池内选」
的真实需求，应新开 ADR 讨论该形态，而不是放松 D1。

D3 的成本是给 preset 加接口——一个基础设施改动。它换来的是「谁在写 model」成为可查询事实；
反过来说，若 `__presetApi` 迟迟不落地，D1 就无法完整实现，此时**允许 router 先只支持「无 preset」场景**，
但必须在面板上明说「未检测到 preset 桥，接管判断不可用」，不许假装没接管。

## 后果

- 正向：三个插件各自可单独关闭而不互相破坏；「为什么这个 turn 用了这个模型」有单一答案来源。
- 代价 / 已知限制：preset 激活期间 router 的能力不可用（用户可感知的「功能消失」），必须由状态行与面板解释；
  `__presetApi` 是新增的跨插件契约，preset 重构时要一起维护。
- 验证方式：① `rg -n 'setModel\(' extensions/` 只命中两处；② 退避场景产生 `kind=paused-by-preset` 记录；
  ③ 状态行/面板的接管方与记录一致；④ preset 激活时 pin 被拒绝。
- 人判项：判断「某个新功能是否越界」时，问一句「它改的是模型、材料、还是压缩时机」——三者只能选一个。
  这条无法机检，需在评审时按 D2 表逐项对照。

## 修订记录

- 2026-12-14 整合（首次提交前）：本日多轮追加的修正已并入正文——D5 明确记录路径为**用户级**（消除
  「项目级实现会让 `cwd/.pi/` 出现新文件」的歧义）；D1/D4 判据里的 `/model-router status` 明确归入 ADR-0172 D6 的
  hidden 可调用集合（消除「封闭集里没有 status」的矛盾）；原「D4 必须留记录 + D5 记录契约」两处对同一
  jsonl 路径的重复要求已拆清：D4 管**显示**，D5 管**字段与可复算**。
- 2026-12-20 部分修订（ADR-0177 D2/D3）：D5 的字段封闭集与「仅凭决策目录复算触发比例」判据被修订，原文保留。
