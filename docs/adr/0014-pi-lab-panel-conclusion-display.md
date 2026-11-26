# ADR-0014: pi-lab 面板定位：展示分析结论，不做切换推荐

**状态**: accepted

- ⚠️ **部分被修订**（2026-11-22，[ADR-0130](0130-assembly-metrics-and-experiments.md) `D3`）：本条「胜出概率 ≥ 阈值即 accent 高亮」对**装配类实验**一期不适用——`/smart-context` 与通用 `/lab` 都不得展示装配臂胜出概率或据此高亮，一期只展示轮次诊断与护栏；其他实验照旧。

`/lab` 面板从"原始计数查看器"升级为"分析结论展示"：每个 metric 展示胜出概率、credible interval、guardrail 告警，胜出概率 ≥ 阈值（如 95%）的 arm 用 accent 色高亮。

面板不生成"建议切换到 arm X"的推荐——那是决策，归消费方（smart-context）或用户。这是对问题 1（pi-lab 不做决策）的一致贯彻：面板是"结论的镜子"，不是"决策的大脑"。顺带修复四个半成品：session/global tab 真正按 ctxKey 区分、winProbability 接入面板、Settings/Reset 接上已有的 forceArm/reset API、/lab 与 /experiment 文案统一。

## 修订记录

- 2026-11-22 部分修订（ADR-0130 D3）：装配决策器实验一期是胜出概率展示规则的例外，通用 `/lab` 面板只展示
  轮次诊断和护栏，不展示胜出概率，也不据此高亮臂。待该实验满足 ADR-0130 D3 的会话级比较条件后再开放。
  其他实验不受本次修订影响。
