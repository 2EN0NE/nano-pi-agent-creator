# ADR-0192: pi-lab 加权 SRM、事件流留存归档与分桶时间窗查询

- 状态：proposed
- 日期：2026-12-27
- 关系：部分修订 [ADR-0011](0011-pi-lab-jsonl-event-stream.md)（为 append-only 事件流增加活跃窗口与惰性归档，取代无限单文件全量加载）、[ADR-0023](0023-pi-lab-passive-signal-source-and-layering.md)（SRM 支持按臂声明权重，并界定早于回合开始时的分流归因生命周期）；延伸 [ADR-0013](0013-pi-lab-traffic-allocation.md)
- 涉及路径：`extensions/meta/pi-lab/`

## 背景

`pi-lab` 已在多个插件（`smart-context`、`edit`、`custom-compaction`、`preset`）中长期运行，并在准备承接 `pi-model-router` 的不等权在线 A/B 实验（如对照与探索按非等权比例分流）时暴露出四项基础设施缺口：

1. **不等权分流与 SRM 校验脱节**：`stableHashAssign` 已按 [ADR-0013](0013-pi-lab-traffic-allocation.md) 支持臂间权重分配，但 `checkSRM` 仍硬编码等权期望，导致任意非等权实验在面板中恒报 SRM 偏离（假阳性告警）。
2. **事件流无留存边界**：[ADR-0011](0011-pi-lab-jsonl-event-stream.md) 当时假设事件量长期仅在数千行量级；实际长期运行后单个实验文件已膨胀至数万行、数十 MB 量级，启动期同步全量解析与单次写入清空全部查询缓存已形成明显启动与内存隐患，也不符合受限磁盘下的留存规划要求。
3. **输入阶段选臂的回合归因丢失**：[ADR-0023](0023-pi-lab-passive-signal-source-and-layering.md) 的 `TurnAttributor` 在 `turn_start` 清空活跃臂，而模型路由等消费方在 `input` 阶段（早于 `turn_start`）就必须完成 `select()`；紧随其后的 `turn_start` 会抹掉刚登记的活跃臂，使内建被动过程指标静默丢归因。
4. **公共查询契约不完整**：`ExperimentAPI` 未透出按分桶键枚举与查询的能力，也不支持按时间窗过滤后验；消费方面板若要按场景分桶或只看「上次人工调优之后」的新数据，只能越界访问内部对象或被迫整库 `reset()`。

## 考虑过的选项

- **选项 A（采纳）：在 `pi-lab` 内补齐四项通用契约，保持 append-only JSONL 形态与单向依赖边界。** 最小改动消除不等权误报、磁盘/内存无限增长、输入期归因丢失与公共查询缺口。
- **选项 B：由 `pi-model-router` 自己绕过 `pi-lab` 另建一套 A/B 存储与统计实现。** 否决：重复建设测量与贝叶斯基础设施，违背 [ADR-0008](0008-pi-lab-measurement-analysis-positioning.md) 与 [ADR-0026](0026-offline-paired-benchmark-vs-online-ab.md)，且无法在 `/lab` 统一观测。
- **选项 C：将 `pi-lab` 存储从 JSONL 整体迁往 SQLite。** 否决：迁移与跨平台维护成本高，而按期归档 + 有界活跃窗口即可把常驻内存与启动耗时压回可控量级，且保留纯文本可审计优势。

## 决策

### D1 SRM 校验按声明权重计算期望频数

`checkSRM` 接收各实验臂的观测样本量与对应声明权重（缺省等权 `1`），按归一化权重计算期望频数并执行卡方检验。

判据：当臂权重为非等权（如 `70:15:15`）且实际样本落点符合该比例时，`checkSRM` 判定正常；未声明权重时与既有等权检验行为一致。

### D2 事件流实施活跃窗口 + 惰性归档的有界留存

`ExperimentStorage` 保留追加写语义，但不再假设单文件永久无界增长：活跃文件仅承载近期窗口内的事件，超过保留期的历史分片惰性移入归档目录（不删除数据）；启动加载只读活跃窗口，归档文件按需显式查询。写入单条事件时仅失效受影响缓存，不触发无关分桶与指标的全量重算。

判据：超过保留期的旧事件不会在每次启动时被全量载入内存；归档目录中仍可审计历史事件；既有单文件历史数据升级后可读且不丢失。

### D3 公共 `ExperimentAPI` 正式暴露分桶枚举、分桶查询与时间窗过滤

`ExperimentAPI` 增补 `getContextKeys()`、`queryByCtxKey(metricId, ctxKey, options?)`，并为 `query` / `queryByCtxKey` 支持可选时间窗参数（如 `since` ISO 时间戳），使消费方无需整库 `reset()` 即可只基于某次配置调优之后的新样本计算后验。

判据：消费方仅通过 `globalThis.__labApi` 暴露的公共 `ExperimentAPI` 即可完成按分桶与按时间窗的贝叶斯查询，无需访问 `getExperimentRaw()` 等内部方法。

### D4 兼容早于 `turn_start` 的预回合选臂归因

`TurnAttributor` 区分「回合前已预登记的待生效臂」与「当前回合活跃臂」：`input` 等早于 `turn_start` 阶段发生的 `select()` 进入待生效集合，在紧接着的 `turn_start` 晋升为本回合活跃臂并在 `turn_end` 冲刷，而不是被 `turn_start` 清空。

判据：消费方在 `input` 阶段调用 `select()` 后，紧随其后的回合结束时，该次选中的臂能正常获得该回合的通用过程指标归因；回合中未再触发新预登记时，上一回合的活跃臂不会串到下一回合。

## 权衡

保留 JSONL + 惰性归档换来低复杂度与人类可读审计，放弃了复杂 SQL 聚合能力；若未来单日事件量达到十万行级，再评估引入索引或列式存储。扩展 `TurnAttributor` 状态机增加了少量状态边界（需防止异常中断回合把旧待生效臂泄漏到无关回合），因此须在 `agent_end` / `session_start` 做好清理。

## 后果

- 正向：所有接入 `pi-lab` 的插件都能安全使用非等权实验、控制启动内存与磁盘增长，并在配置调优后用时间窗平滑观察新后验。
- 代价 / 已知限制：改动触及 `pi-lab` 基础设施，须回归所有既有 `pi-lab` 单测与消费方集成测试，并在实施完成后确认同步文档。
- 验证方式：运行 `pi-lab` 单元测试验证加权 SRM、历史归档/留存边界、公共 API 分桶与时间窗过滤，以及 `input → turn_start → turn_end` 归因顺序。
- 人判项：后续新接入插件如需按非等权分流或做分桶对比，应直接复用公共 `ExperimentAPI` 与权重配置，不再在消费方复制统计逻辑。
