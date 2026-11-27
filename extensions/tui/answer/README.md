# answer 逐个回答问题的交互式 TUI，把“一次性回答一串问题”变成按项过

**一句话**：逐个回答问题的交互式 TUI，把“一次性回答一串问题”变成按项过。
**解决什么**：需要用户逐条确认或填答时，一次性抛一堆问题既容易漏也容易答错项。
**别用它**：它不做自由对话：只按问题清单逐项收集答案；需要长篇讨论用普通对话。

## 安装

- 依赖（运行时）：`@zenone/pi-journal`、`@zenone/pi-logger`、`@zenone/pi-tui-helpers`
- 软桥接：`@zenone/pi-shortcuts`（缺失即降级）
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/answer`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型   | 名称       | 说明                                  |
| ------ | ---------- | ------------------------------------- |
| 命令   | `/answer`  | 把最后一条回复里的问题提出来交互作答  |
| 快捷键 | leader `a` | leader 下提出并解答最后一条回复的问题 |
| 快捷键 | `ctrl+.`   | 无 `pi-shortcuts` 时的作答回退键      |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                             |
| ---------- | ---------------------------------- |
| 关键动作   | `~/.pi/logs/answer_<YYYYMMDD>.log` |

## 已知边界

- 答案收集完才回注会话，中途取消则整轮丢弃。
- 渲染走 `@zenone/pi-tui-helpers` 的纯横线范式。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
