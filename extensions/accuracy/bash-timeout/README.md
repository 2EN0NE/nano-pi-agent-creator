# bash-timeout 给内置 bash 工具补默认超时（未显式传 timeout 时注入 300s）

**一句话**：给内置 bash 工具补默认超时（未显式传 timeout 时注入 300s）。
**解决什么**：macOS 没有 GNU `timeout`，agent 不传 timeout 就可能无限挂起。
**别用它**：它是**兜底**不是**封顶**：agent 显式传的 timeout 一律尊重；想硬限制单条命令请用沙箱策略。

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-logger`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/bash-timeout`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

> 本插件不注册任何接口（纯钩子/内部模块）。

| 类型 | 名称 | 说明                              |
| ---- | ---- | --------------------------------- |
| —    | —    | 本插件不注册工具/命令/快捷键/flag |

## 配置

- 文件：`~/.pi/agent/extensions-data/bash-timeout/config.json`（用户级）/ `<cwd>/.pi/extensions-data/bash-timeout/config.json`（项目级覆盖用户级）
- 键：`defaultTimeoutSeconds`（默认 `300`；`<= 0` 视为关闭注入）

## 可观测性

| 想确认什么 | 看哪里                                   |
| ---------- | ---------------------------------------- |
| 关键动作   | `~/.pi/logs/bash-timeout_<YYYYMMDD>.log` |

## 已知边界

- 只在 `tool_call` 钩子里注入参数，不替换 bash 实现（与 sandbox 的 operations 替换可共存）。
- 配置里设 0 即禁用。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
