# continue `/continue` 快捷命令：从上次中断处让 agent 接着做

**一句话**：`/continue` 快捷命令：从上次中断处让 agent 接着做。
**解决什么**：被压缩或中断后，重新描述“我们在做哪一步”要花很多轮。
**别用它**：它不是回滚：不会撤销已做的修改；上下文丢失较严重时仍需人工交接。

## 安装

- 依赖（运行时）：`@zenone/pi-journal`、`@zenone/pi-logger`
- 软桥接：`@zenone/pi-shortcuts`（缺失即降级）
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/continue`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

> 接口表由源码扫描得出（`registerTool` / `registerCommand` / `registerShortcut` / `registerFlag`），勿手写。

| 类型   | 名称              | 说明                                          |
| ------ | ----------------- | --------------------------------------------- |
| 命令   | `/continue`       | 隐形续跑，不向模型注入任何文本                |
| 快捷键 | leader `c`        | leader 下续跑（无 `pi-shortcuts` 时用下一行） |
| 快捷键 | `shift+alt+enter` | 无 `pi-shortcuts` 时的续跑回退键              |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                               |
| ---------- | ------------------------------------ |
| 关键动作   | `~/.pi/logs/continue_<YYYYMMDD>.log` |

## 已知边界

- 依赖会话里已有的上下文摘要；摘要本身缺失时退化为普通一轮对话。
- 会写入会话事实流水（`@zenone/pi-journal`）。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
