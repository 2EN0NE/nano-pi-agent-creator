# Changelog

## 0.2.0 (2026-12-28)

- 移除 `session_before_compact` 自建摘要处理器，根除与 `custom-compaction` 同时加载时的双重压缩调用与结果互盖
- 改为在 `before_agent_start` 向系统提示词注入当前循环状态与跳出条件，任意压缩方式后都不丢失
- 正常完成后的自动续跑迁至 `agent_before_settle` 边界（返回草稿 + `continue: true`，已有续跑或待处理消息时礼让）；`agent_end` 保留空转检测与中止确认，选「不中断」时在 `agent_settled` 恢复一次续跑

## 0.1.0 (2026-12-19)

- 建立插件级版本台账基线；此前的变更记在仓库根 `CHANGELOG.md`。
