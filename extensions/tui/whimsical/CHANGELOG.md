# Changelog

## 1.0.0 (2026-12-20)

- **移除分支标签状态栏**（状态栏 key `whimsical`、标签清洗模块与四个事件上的重算钩子）：标签状态行与快速打标已整体迁到 `pi-session-tree`（ADR-0178 D1），本插件回归纯 working 行，不再持有任何状态栏 key；旧 `/wrangle` 里对 `whimsical` 的隐藏偏好一次性失效。

## 0.1.0 (2026-12-19)

- 建立插件级版本台账基线；此前的变更记在仓库根 `CHANGELOG.md`。
