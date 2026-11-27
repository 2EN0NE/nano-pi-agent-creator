# notify agent 完成一轮时发桌面通知（macOS `osascript`）

**一句话**：agent 完成一轮时发桌面通知（macOS `osascript`）。
**解决什么**：长任务跑几分钟，人切走之后不知道什么时候完成。
**别用它**：它不做远端推送：只在有 GUI 的机器上弹窗；无 GUI / 远端场景会静默失败。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/notify`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

> 本插件不注册任何接口（纯钩子/内部模块）。

| 类型 | 名称 | 说明                              |
| ---- | ---- | --------------------------------- |
| —    | —    | 本插件不注册工具/命令/快捷键/flag |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                             |
| ---------- | ---------------------------------- |
| 关键动作   | `~/.pi/logs/notify_<YYYYMMDD>.log` |

## 已知边界

- 每次 turn 结束都会通知，高频短任务会很吵。
- 其他插件（如 permission-gate）经 `globalThis.__notifyApi` 弱桥接调用它，缺失即降级。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
