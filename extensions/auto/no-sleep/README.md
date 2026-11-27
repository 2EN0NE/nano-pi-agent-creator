# no-sleep 跑长任务时用 `caffeinate` 阻止 macOS 睡眠

**一句话**：跑长任务时用 `caffeinate` 阻止 macOS 睡眠。
**解决什么**：合盖或空闲后系统休眠，长任务的进程被挂起，回来发现什么都没跑完。
**别用它**：它不是省电开关：只在本进程存活期间生效；非 macOS 无效果。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/no-sleep`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

> 接口表由源码扫描得出（`registerTool` / `registerCommand` / `registerShortcut` / `registerFlag`），勿手写。

| 类型 | 名称        | 说明                   |
| ---- | ----------- | ---------------------- |
| 命令 | `/no-sleep` | 查看/切换 macOS 防睡眠 |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                               |
| ---------- | ------------------------------------ |
| 关键动作   | `~/.pi/logs/no-sleep_<YYYYMMDD>.log` |

## 已知边界

- 依赖系统 `caffeinate` 命令。
- 不会阻止用户主动合盖（合盖策略由系统决定）。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
