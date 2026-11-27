# goal `/goal` 长期目标模式：目标随会话分支持久化，跨轮次推进

**一句话**：`/goal` 的状态随会话分支持久化，跨轮次推进。
**解决什么**：多轮长任务里，目标会被压缩和分支冲淡，越做越偏。
**别用它**：它不拆任务（那是 `/todos` 的事），也不衡量进度；目标写得含糊它就帮不上忙。

## 安装

- 依赖（运行时）：`@zenone/pi-journal`、`@zenone/pi-logger`、`@zenone/pi-selector`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/goal`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

> 接口表由源码扫描得出（`registerTool` / `registerCommand` / `registerShortcut` / `registerFlag`），勿手写。

| 类型 | 名称          | 说明                     |
| ---- | ------------- | ------------------------ |
| 工具 | `get_goal`    | 读当前目标与预算/用量    |
| 工具 | `create_goal` | 新开一个长期目标         |
| 工具 | `update_goal` | 标记目标已达成为或已阻塞 |
| 命令 | `/goal`       | 设置/查看/清除长期目标   |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                           |
| ---------- | -------------------------------- |
| 关键动作   | `~/.pi/logs/goal_<YYYYMMDD>.log` |

## 已知边界

- 目标从当前会话分支恢复，不在独立会话之间共享。
- 与 preset 的 instructions 维度可能叠加，注意别写重复指令。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
