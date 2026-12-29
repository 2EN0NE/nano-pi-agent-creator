# Changelog

## 0.2.0 (2026-12-27)

- 支持不等权 SRM 校验（ADR-0192 D1）：`checkSRM` 按声明权重计算期望频数，`weight: 0` 与 `stableHashAssign` 语义一致（零份额，不参与卡方累加与最小期望护栏）。
- 事件流有界留存（ADR-0192 D2）：活跃文件只保留留存窗口内事件，超期历史惰性移入 `archive/<name>.jsonl`，以 `archive/<name>.jsonl.marker.json`（记录 `skipLines`）判重（不再全量读归档；旧版 sha256 摘要按 0 处理，最坏重复归档一次）；损坏行逐行跳过并告警。
- 公共 `ExperimentAPI` 暴露 `getContextKeys()`、`queryByCtxKey()` 与 `query` 的 `since` 时间窗（ADR-0192 D3）；`record()` 只失效受影响分桶缓存。
- `TurnAttributor` 区分回合前预登记臂与活跃臂（ADR-0192 D4），新增 `reset()` 在 `agent_end`/`session_start` 复位回合态，防止异常中断后预登记臂被吞。

## 0.1.0 (2026-12-19)

- 建立插件级版本台账基线；此前的变更记在仓库根 `CHANGELOG.md`。
