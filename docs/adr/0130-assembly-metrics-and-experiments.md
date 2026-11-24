# ADR-0130: 装配的度量、埋点与实验口径

- 状态：accepted（设计已定，尚未落地）
- 日期：2026-11-22
- 关系：延伸 ADR-0127 / ADR-0128；修订旧 smart-context 的实验口径（`compression-aggression` 保留但不再承载装配维度）；一期展示规则部分修订 ADR-0014（见 D3）；遵循 ADR-0103（降级必须可见）
- 涉及路径：`extensions/context/smart-context/src/lab.ts`、`bench/arms.json`

## 背景

装配器「有没有用」必须可判，否则会重演 2026-08-11（`ed7c064a`）那次的结局：5 个策略臂整批回退，**没有留下任何臂间胜负数据**。

三条环境事实决定了度量方案：

1. **`pi-lab` 的写盘是缓冲的**（`pi-lab/core/storage.ts:5`：append + debounced flush 2s + shutdown flush），而 flush 发生在**它自己的** `session_shutdown` 里。扩展 handler 顺序不可控 → 在 `session_shutdown` 上报 outcome 有静默丢样本的风险。
2. **主指标在代码里不存在**：`composite_score` 只出现在 `GLOSSARY.md`「Outcome 信号评分模型（已废弃）」节的定义与测试桩里；生产代码从未实现（回退时随 signals 系统一起消失）。但 `pi-lab` 支持**声明式派生指标**（`weighted-sum` / `any-fail`，`core/analysis.ts:33-53`），且 `sum += v * (c.weight ?? 1)` 允许负权重 → 复合评分不需要自研。
3. **bench 环境没有 classifier 凭证**（CI 沙箱无 `$LEIHUO_API_KEY`）→ 离线配对实验的 `on` 臂只能用 `rule` decider，否则两臂等价、实验白跑。

## 考虑过的选项

- **选项 A（采纳）：双轨 + 样本单位改为「轮次」+ 派生主指标。**
- **选项 B：只做 `pi-lab` 在线 A/B** —— 否决：真实会话样本几周才几十条，贝叶斯后验收不窄，等于永远得不出结论。
- **选项 C：只做 bench 离线配对** —— 否决：bench 只能回答「有无装配」，测不出 decider 之间的增量。
- **选项 D：样本单位保持「会话」，在 `session_shutdown` 上报** —— 否决：与事实 1 冲突，会静默丢样本（进程退出时缓冲未 flush）。

## 决策

### D1 采集单位 = 轮次，胜出比较单位 = 会话

每条轮次 event 在 `turn_end` 上报。理由：`tool_error_rate` 本就是轮次口径；回退/重试发生在轮次边界；且避开 `session_shutdown` 顺序问题。同一会话各轮只作诊断，不能视为独立分臂样本。

`armId` 始终是 `select()` 分配的 decider id，不因降级改变；`effectiveDeciderId` 单独记录实际产出结果的决策器，无决策器产出时留空。判定模型超时而 `rule` 接手的轮次仍归判定模型臂，同时诊断显示 `rule` 接手。

唯一例外是 `bad_fork`：fork 不落在轮次边界，它只在 `session_before_fork` 采集、会话级归属旧会话，**不参与主指标**（见 D2），因此 D1 不破例。

`bad_spin`（连续「继续」>5 次）是跨轮状态 → 实现为滚动计数器，只在第 6 次连续那一轮记 1。

### D2 指标清单（注册时一次性声明，之后冻结）

基础信号（「主指标」列 = 是否参与 `composite_score`）：

| id                | type       | direction | 采集点                                                                                          | 主指标 |
| ----------------- | ---------- | --------- | ----------------------------------------------------------------------------------------------- | ------ |
| `good_baseline`   | binary     | maximize  | 恒定 1（给复合一个正基准）                                                                      | 参与   |
| `bad_rollback`    | binary     | minimize  | `session_tree` + `tree.detectDiverge(anchorId)`（依赖 `pi-session-tree`，见下「分量缺失语义」） | 参与   |
| `bad_spin`        | binary     | minimize  | `input` 事件 + 白名单（`trim().length ≤ 6` 且命中继续类词）                                     | 参与   |
| `tool_error_rate` | continuous | minimize  | `tool_execution_end.isError` 比例                                                               | 参与   |
| `bad_retry`       | binary     | minimize  | `tree.detectRetry(from, to)`（BM25 ≥0.5）                                                       | 不参与 |
| `bad_fork`        | binary     | minimize  | `session_before_fork`（会话级，不落在轮次边界）                                                 | 不参与 |

派生主指标（**本定义取代 `GLOSSARY.md`「Outcome 信号评分模型」的旧口径 `composite_score = Σ signals`**——该节随 `ed7c064a` 回退后从未在生产实现；**首版只含「主指标 = 参与」的 4 项**，权重为拍定初值，重标定只改 `weight`，不改指标定义与信号清单）：

```text
composite_score = weighted-sum(good_baseline +1.0,
  bad_rollback −1.0, bad_spin −0.8, tool_error_rate −5.0)
```

`bad_retry` / `bad_fork` 一期只采集与展示：前者的 `detectRetry` 生产零调用（仅测试覆盖），后者样本非独立且是会话级样本（D4）。带数据后统一重标定升权，不在本版拍板。

**分量缺失语义（负权重主指标尤其致命）**：`pi-lab` 的 `weighted-sum` 对**未上报**的分量是跳过（`core/analysis.ts:38-42` 的 `if (v !== undefined)`），不是记 0。于是 `bad_rollback`（权重 −1.0）一旦缺采集，惩罚会静默消失、`composite_score` 系统性偏高，两臂比较直接失真。落地要求：

- smart-context 在 `record()` 前统一校验四个主指标分量。任一缺失（例如 `detectDiverge` 不可用）时，只上报 `assembly_degraded=1` 和其他可用护栏，**四个主指标分量一项也不报**，包括恒定的 `good_baseline`。这样 `weighted-sum` 返回 `undefined`，该轮自然不参与主指标；不扩展 pi-lab 查询 API，也不靠护栏在查询时过滤。
- 采集正常、该轮没有工具调用时，`tool_error_rate` 记 `0`，不当成分量缺失；采集不可用时才缺报，并按上一条排除该轮主指标。
- 不得只落一条 `log.warn` 了事（ADR-0103 D5 的可见性契约同样覆盖「采集降级」）。

护栏（`isGuardrail: true`，只告警不选赢家）：

| id                   | type       | direction | 含义                                                                                                                                              |
| -------------------- | ---------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `guidance_chars`     | continuous | minimize  | 装配装进去的指导体积                                                                                                                              |
| `assembly_fallback`  | count      | minimize  | **6 类**最终失败计数（`no-mapping` / `dangling-ref` / `over-budget` / `stale-ref` / `decider-unavailable` / `validation-timeout`；`race` 不计入） |
| `assembly_degraded`  | binary     | minimize  | 本轮 `composite_score` 不完整（主指标分量缺采集，见上「分量缺失语义」）                                                                           |
| `decider_latency_ms` | continuous | minimize  | 决策耗时（jev 实测基线 311ms）                                                                                                                    |
| `fork_count`         | count      | minimize  | fork 次数（D4 已知偏差的暴露口径）                                                                                                                |

描述性（非护栏、非主指标）：`assembly_applied`（binary，本会话是否真的换了包）。

### D3 双轨分工与臂定义

- **`bench`（离线配对，环境级装/卸）**：`none` 对照 `plugin-smart-context`，后者使用 `rule` decider（事实 3）。`baseline` 只表示两臂的公共基座；臂键遵循 ADR-0057 的 `plugin-<name>` 规则。按 ADR-0089 检查 `plugin_triggered`：未触发的样本不纳入边际价值 delta，但保留用于报告触发率。
- **`pi-lab`（在线，插件内变体）**：臂 = decider 身份（`rule` vs `rule+task` vs `classifier:typesafe/jev-latest`）；`contextKey = provider:model`（分析分层），`assignKey = sessionId`（**不可省略**：缺省会让臂与模型绑定，`pi-lab/types.ts:147` 已警示 confounding）。
- **手动 `pin` 的轮次只记录诊断**：`pin` 绕过决策器（ADR-0127 D2），只要本轮实际走手动固定路径，就不上报装配决策器实验样本；解除固定后恢复原有纳入规则。正常降级仍归原分配臂，另记实际决策器（D1）。
- **在线一期只展示轮次诊断和护栏**：`/smart-context` 与通用 `/lab` 均不得展示、使用装配臂胜出概率或据此高亮臂。这是 ADR-0014 展示规则的局部例外，其他实验照旧。先落实 D2 的完整性门，之后只有按 `sessionId` 汇总有效轮次（例如会话内取均值）、每个会话只贡献一个样本，并同时展示会话数和轮次数，才开放在线胜出比较。离线配对不受此限制。
- **生成式预热**作为独立实验（臂 = 静态 / 生成式），不默认开启。关闭预热只退出该实验，不影响装配决策器实验的纳入资格（ADR-0129 D5）。

### D4 已知偏差（必须登记，不得隐藏）

`bad_fork` 记录在被 fork 掉的旧会话上，而 fork 出的新会话是新 `sessionId` → 重新分配臂，样本非独立。处理：接受该漂移，并把 `fork` 计数作为护栏暴露；分析时注明。

### D5 埋点（强制，`AGENTS.md`）

- 注入指导段：非触发型 → `appendFact(makeFact({ kind: 'inject', writer: 'smart-context', channel: 'event:before_agent_start', detail: { packId, deciderId, model, fallback? } }))`，**只在包变化时落一条**；
- 注入预热消息：触发型 → 事实放进该 `custom_message` 的 `details`（`factDetails(fact)`）；
- 降级/失败：状态转移 → 同上 `appendFact`，`detail.fallback = 'default' | 'none'` + 失败类别码；
- 不记 `initiator` / `executor`（ADR-0107）。

### D6 可见性契约

最终降级结果记入 UI 判定历史；需告警的结果 **每会话每类失败 notify 一次**，文案固定单行：

```text
smart-context: <失败原因> → <结果> · 详情 /smart-context
```

`no-mapping` 成功装入 `default` 时计数但不通知；未声明 `default` 而不装配时计数并通知。已选定的候选（含 `default`）若不可读、超体积预算或校验超时，按实际最终失败类别计数并通知，不重复计数。`validation-timeout` 的最终结果为 `none`，仍遵守同会话同类只通知一次。单环失败只记诊断，不单独计数或通知；`race` 只记在判定历史，不计数、不通知（ADR-0128 D4）。

不得输出 `systemPromptOptions` 正文（含 context files 全文，属敏感数据）。

## 权衡

- **放弃**：一期发布在线胜出概率。轮次诊断更容易落地，但不能回答「哪个臂在会话层面更好」；会话级聚合是开放此结论的前提。
- **接受**：`bad_retry` 依赖 `pi-session-tree.detectRetry`，该 API **生产零调用**（仅测试覆盖）。因此一期只采集与展示（D2 表「主指标」列为「不参与」），不进 `composite_score`；跑一轮后带数据升权。
- **接受**：`bad_rollback` 同样依赖 `pi-session-tree` 的 `detectDiverge`（跨 profile：本插件在 project profile，`pi-session-tree` 在 user-install）。缺失会让惩罚消失，按 D2 在上报前扣除整组主指标分量；代价是缺少该依赖的会话可能没有任何有效主指标轮次。
- **明确不做**：不做 A/A 校准之外的统计花招；不做 bandit；不把 `compression-aggression` 与装配实验混在一个 name 空间。

## 后果

- `lab.ts` 从「压缩臂选择」扩展为「装配决策 + 轮次上报」，`resetLabState` 的会话重置语义继续适用。
- `bench/arms.json` 新增 `plugin-smart-context` 臂；bench 任务需新增 1 个覆盖 TUI 无关的装配场景。
- 扩展存量 vitest `smart-context-lab.test.ts`：分到判定模型但由 `rule` 接手时仍归原臂；零工具调用且采集正常时计 `0`；主指标分量缺失时只上报降级和可用护栏、不增加 `composite_score` 有效样本数；关闭预热不剔除原本合格的装配实验轮次；`pin` 生效轮次只留诊断，解除固定后重新纳入；一期 `/smart-context` 与 `/lab` 不显示装配臂胜出概率，`/lab` 的其他实验仍按原规则展示。后续开放前必须验证：同一会话新增轮次不会增加独立样本数。
