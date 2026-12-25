# Changelog

## 0.1.1 (2026-12-25)

- 修复控制 socket 服务端缺 `error` 监听导致对端提前断开时 EPIPE 冒成 uncaughtException、带走整个 pi 进程的问题
- 新增 `ping` 命令支持（org 的 `isSocketAlive()` 探活语义不再靠「未知命令也回响应」碰巧生效）

## 0.1.0 (2026-12-19)

- 建立插件级版本台账基线；此前的变更记在仓库根 `CHANGELOG.md`。
