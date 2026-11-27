# pi-session-tree 会话树查询服务

**一句话**：把 Pi 的 append-only 会话树读成结构化数据（结构指标、路径分析、内容抽取、重试检测），并提供一个 TUI 查看面板。
**解决什么**：想知道「这个会话压缩了几次」「哪些消息被回滚了」「重试发生在哪」时，只能手工 grep JSONL。
**别用它**：它不是通用日志检索器——只理解会话树结构，不理解业务含义；数据量大时面板只渲染摘要，不替代会话分析看板。

## 安装

- 依赖（运行时）：包内提供 `@zenone/pi-config`、`@zenone/pi-logger`；无需单独启用其他扩展。
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/pi-session-tree`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称                   | 说明                                                                   |
| ---- | ---------------------- | ---------------------------------------------------------------------- |
| 工具 | `session_tree_resolve` | 把会话树表达式（如 `@~3:user`、`m1..@`）解析成节点信息                 |
| 工具 | `session_tree_query`   | 解析范围表达式并给出计数、用户问题、工具调用、压缩、分支点等结构化分析 |
| 命令 | `/tree-stats`          | 打印当前会话的结构指标                                                 |
| 命令 | `/custom-session-tree` | 打开会话树 TUI 面板                                                    |

## 配置

本插件不读 `extensions-data` 配置；查询范围由表达式参数决定。

## 可观测性

| 想确认什么   | 看哪里                                      |
| ------------ | ------------------------------------------- |
| 查询解析过程 | `~/.pi/logs/pi-session-tree_<YYYYMMDD>.log` |
| 当前会话结构 | `/tree-stats` 输出                          |

## 已知边界

- 只读会话文件，**不修改**会话树。
- 依赖 Pi 的会话格式版本；Pi 升级改变 entry 结构时需要同步（见 ADR-0067 的同类教训）。

## 依赖与版本

- 运行时依赖：见「安装」。
- 随包共享库：`@zenone/pi-config`、`@zenone/pi-logger`、`@zenone/pi-state`、`@zenone/pi-tui-helpers`。
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0067 pi 版本基座变更面](../../../docs/adr/0067-pi-0.85-to-1.4-change-surface-and-compat.md)
