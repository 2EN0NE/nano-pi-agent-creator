# Changelog

## 0.2.0 (2026-12-26)

- 新增 `lifecycle.hookOverheadWarnMs` 配置（默认 300ms）：工具端到端与纯执行耗时差超阈值时打 `__lifecycle__` warn，定位拖慢钩子链的扩展（人工确认框等待与模型背书 LLM 调用经 `noteAttendedWait` 单列为 `attendedMs`，从钩子开销中扣除；并发批标记在 `tool_execution_start` 阶段确定，批内最后一个结束的调用不再误判为非并发；耗时改取单调时钟 `performance.now()`，不受系统时钟跳变影响；`session_shutdown` 清空残留并发状态）

## 0.1.0 (2026-12-19)

- 建立插件级版本台账基线；此前的变更记在仓库根 `CHANGELOG.md`。
