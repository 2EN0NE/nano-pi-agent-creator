# ADR-0194: pi-model-router 双正交在线实验与人工确认调优闭环

- 状态：proposed
- 日期：2026-12-27
- 关系：遵循 [ADR-0008](0008-pi-lab-measurement-analysis-positioning.md)（测量与分析优先于自动 bandit）、[ADR-0026](0026-offline-paired-benchmark-vs-online-ab.md)（在线 A/B 与离线 `bench` 分野）、[ADR-0086](0086-pi-lab-experiment-form-taxonomy.md)（select/record 形态分类）与 [ADR-0180](0180-human-confirmed-rule-promotion.md) D1/D3/D4（人工确认提升与插件自治）；承接 [ADR-0180](0180-human-confirmed-rule-promotion.md) D2 对 `pi-model-router` 的后续试点评估；依赖 [ADR-0192](0192-pi-lab-weighted-srm-retention-and-query-api.md) 与 [ADR-0193](0193-model-router-runtime-budget-guardrail.md)
- 涉及路径：`extensions/auto/pi-model-router/`、`bench/`

## 背景

在实测运行中，`pi-model-router` 暴露出两类无法单靠静态规则自证的问题：

1. **确定性加权导致池内次高分模型零样本**：`weighted` 策略在同档同信号下恒选第一名，池内其余候选既拿不到真实派发，也无法验证现有 7 维评分是否准确；
2. **模型型池内选模缺乏真实收益证据**：池内选模（`poolSelection`）在实测中几乎全量低置信度被拒并带来额外延迟，既需要离线 `bench` 预算受控复验，也需要在线真实任务分布下的对照数据。

同时，路由面对两个不同性质的问题：「选模机制哪个更优」与「某类任务下哪个具体模型更好」。如果把策略与具体模型揉进同一个实验，实验臂与模型效应会互相混杂，事后无法判断赢亏究竟来自策略还是来自恰好抽到了强模型。

## 考虑过的选项

- **选项 A（采纳）：双正交在线实验（`router-strategy` select 型 + `router-model-effectiveness` record 型）+ 离线 `bench` 复验 + 人工确认调优提升。**
- **选项 B：启用全自动在线 Bandit，由自动评估得分实时改写模型评分与权重。** 否决：违背 [ADR-0008](0008-pi-lab-measurement-analysis-positioning.md)（破坏统计显著性）与 [ADR-0180](0180-human-confirmed-rule-promotion.md)（无预览确认的隐式改配风险高），少量噪声反馈容易把模型锁死在局部错解。
- **选项 C：单实验混合臂（同时把策略和模型编入一个实验）。** 否决：无法分离「策略本身收益」与「池内具体模型差异」，也违背 [ADR-0086](0086-pi-lab-experiment-form-taxonomy.md) 的形态选择判据。
- **选项 D：仅做离线 `bench`，完全不接入在线 `pi-lab`。** 否决：固定题集难以覆盖日常真实仓库与对话分布，无法持续发现新模型评分漂移。

## 决策

### D1 双正交在线实验，各司其职

`pi-model-router` 通过 `globalThis.__labApi` 弱依赖桥接（在 `session_start` 注册，缺失即静默降级）注册两个独立实验：

| 实验名                       | 形态（ADR-0086） | 分流键 / 分组键                               | 臂定义                                                                                               | 回答的问题                                     |
| ---------------------------- | ---------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `router-strategy`            | `select` 型      | `assignKey = sessionId` / `contextKey = tier` | 主对照 `weighted`（70%）、档内加权概率探索 `in-pool-explore`（15%）、池内选模 `pool-judgment`（15%） | 哪种池内选模策略在质量与成本上更有净收益       |
| `router-model-effectiveness` | `record` 型      | 不分流 / `contextKey = tier:signal`           | 实际派发模型 ID                                                                                      | 某能力档与任务信号下，哪个具体模型真实表现更佳 |

判据：两实验相互独立；会话级 `assignKey` 保证单会话内不因实验分流无谓切换模型而破坏 prompt 缓存与亲和性；`router-model-effectiveness` 永不干预派发。

### D2 预算护栏与权威优先于探索

当日常预算护栏处于软降级态（[ADR-0193](0193-model-router-runtime-budget-guardrail.md) D2）、`preset` 接管模型或用户手动钉住模型时，`router-strategy` 不进入探索臂或池内选模臂，自动退回对照或让出派发权，不向探索臂记污染样本。

判据：预算触顶、退避或钉住状态下，不产生 `in-pool-explore` 派发，也不把未生效的探索意图错误归因。

### D3 零打扰自动效果信号与严格归因

每轮派发通过 `decisionId` 关联并上报客观与行为效果信号：生成结果（排除 `attribution: "model-mismatch"`）、工具调用报错率、会话树分支回退或短间隔重发纠正信号、会话 `GOOD/BAD` 标签、单轮费用与耗时。未采集到结果的派发不得记为成功。

判据：回应模型与派发模型不一致的回合不计入目标模型成功统计；重复事件具幂等保护；`pi-lab` 缺失时路由零报错。

### D4 人工确认调优提升，面板与 `/lab` 职责隔离

完整实验统计与通用看板留在 `/lab`；`/model-router` 仅通过 [ADR-0192](0192-pi-lab-weighted-srm-retention-and-query-api.md) D3 的公共分桶与时间窗 API 展示领域摘要与候选调优建议（调整某模型维度评分、优化档位判定标准、或关停负收益的池内选模）。

调优落盘严格遵循 [ADR-0180](0180-human-confirmed-rule-promotion.md) D1/D3/D4：达到最小样本量与后验门槛才生成候选，采纳前展示变更预览与证据时间窗，确认前复验目标未陈旧，原子写回并记录新时间窗起点；拒绝或撤销后不因同一批旧证据立即重提，撤销时保留无关后续编辑。离线 `bench` 仍作为重大判定机制改动的对照验证手段（[ADR-0026](0026-offline-paired-benchmark-vs-online-ab.md)）。

判据：系统永不未经用户确认自动修改 `config.json` 或 `model-profiles.json`；样本不足时显式提示「样本不足，暂不下结论」。

## 权衡

双正交实验与 70/15/15 分配意味着 15% 的探索流量与 15% 的池内选模流量可能偶尔命中次优或更贵模型，以换取池内各模型与策略的真实对照样本；这一代价由日常预算护栏（D2）与会话级稳定分流封顶。坚持人工确认提升放慢了收敛速度，但消除了自动改配跑偏与不可逆漂移风险。

## 后果

- 正向：形成「真分流 → 预算兜底 → 零打扰自动采集 → 贝叶斯量化对比 → 人工确认调优 → 时间窗复验」的完整闭环，且与 `pi-lab` 保持单向弱耦合。
- 代价 / 已知限制：在线被动信号（如分支回退）是质量代理而非真值标签，高风险改版仍需配合离线 `bench` 固定题集确认。
- 验证方式：行为测试验证弱依赖降级、双实验注册与归因隔离、预算停探索、排除 `model-mismatch`、最小样本门禁与人工确认/撤销流程；离线 `bench` 在 SQLite 预算闸门下产出池内选模多臂对照报告。
- 人判项：人工审阅调优建议时，应同时查看质量指标、成本护栏与样本量，不因单次偶然差评或极小样本轻易改写评分档案。
