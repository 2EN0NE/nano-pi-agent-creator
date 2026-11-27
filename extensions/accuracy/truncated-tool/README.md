# truncated-tool 提供更稳的 `rg` 工具：输出超限时截断而非塞满上下文

**一句话**：提供更稳的 `rg` 工具：输出超限时截断而非塞满上下文。
**解决什么**：大仓库里一次 `rg` 就能把上下文打满，后续推理全被检索结果挤掉。
**别用它**：它不是搜索引擎：不做语义排序；需要精确文件清单时用 `find` / `fd`。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/truncated-tool`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

> 接口表由源码扫描得出（`registerTool` / `registerCommand` / `registerShortcut` / `registerFlag`），勿手写。

| 类型 | 名称 | 说明                                |
| ---- | ---- | ----------------------------------- |
| 工具 | `rg` | 搜索文件内容，超行数/字节上限即截断 |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                                     |
| ---------- | ------------------------------------------ |
| 关键动作   | `~/.pi/logs/truncated-tool_<YYYYMMDD>.log` |

## 已知边界

- 截断会丢掉尾部命中，需要全量结果时显式调小范围。
- 与内置 rg 工具同名，启用后以本插件实现为准。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
