# edit 多文件精准编辑工具：一次调用应用多处精确替换

**一句话**：多文件精准编辑工具：一次调用应用多处精确替换。
**解决什么**：逐个 `edit` 调用又慢又容易在中间状态失败。
**别用它**：它不做重构：替换必须精确匹配，空白字符不一致即失败；需要语义改写请用 ast-grep。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`
- 软桥接：`@zenone/pi-lab`（缺失即降级）
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/edit`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

> 接口表由源码扫描得出（`registerTool` / `registerCommand` / `registerShortcut` / `registerFlag`），勿手写。

| 类型 | 名称   | 说明                                        |
| ---- | ------ | ------------------------------------------- |
| 工具 | `edit` | 一处或多处精确文本替换（`multi` / `patch`） |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                           |
| ---------- | -------------------------------- |
| 关键动作   | `~/.pi/logs/edit_<YYYYMMDD>.log` |

## 已知边界

- 部分失败时不会回滚已应用的替换，需人工核对。
- 依赖精确文本，不适合大段重写（那用 `write`）。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
