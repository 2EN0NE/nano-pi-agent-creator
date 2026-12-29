# Changelog

## 0.1.1 (2026-12-29)

- 修复 `/btw` 在 pi 1.x 中因直接覆写 `agent.state.messages` 导致主会话上下文丢失且请求未携带工具定义（部分模型直接输出原始工具调用标记如 `<｜DSML｜ calls>`）的问题，改为通过 `SessionManager` 写入剥离主会话 `system` 消息后的种子上下文并统一提升 btw 自身的 leading system 消息。
- 接入 `@zenone/pi-logger` 记录 btw 会话创建、上下文 seed、重建与请求结果日志。

## 0.1.0 (2026-12-19)

- 建立插件级版本台账基线；此前的变更记在仓库根 `CHANGELOG.md`。
