# questionnaire 问卷工具：单选 + 多标签页，答案结构化回收

**一句话**：问卷工具：单选 + 多标签页，答案结构化回收。
**解决什么**：需要一次问清多个维度的决策时，逐条问会拖十轮。
**别用它**：它不做校验或依赖逻辑：题目之间不能跳过/联动。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`、`@zenone/pi-selector`、`@zenone/pi-tui-helpers`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/questionnaire`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称            | 说明                   |
| ---- | --------------- | ---------------------- |
| 工具 | `questionnaire` | 向用户提一个或多个问题 |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                                    |
| ---------- | ----------------------------------------- |
| 关键动作   | `~/.pi/logs/questionnaire_<YYYYMMDD>.log` |

## 已知边界

- 多问题模式有提交确认步骤；单选模式是一张清单。
- 无人值守时按调用方的 `unattendedDefault` 降级。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
