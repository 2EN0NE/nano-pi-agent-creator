# claude-rules 扫描 `.claude/rules/` 并把规则注入 system prompt

**一句话**：扫描 `.claude/rules/` 并把规则注入 system prompt。
**解决什么**：已有 Claude 生态的规则文件，不想重写一遍进 AGENTS.md。
**别用它**：它不解读规则语义：只把**规则文件清单**拼进 system prompt，正文要模型自己用 read 去取；规则冲突时没有仲裁。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/claude-rules`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称 | 说明                              |
| ---- | ---- | --------------------------------- |
| —    | —    | 本插件不注册工具/命令/快捷键/flag |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                                   |
| ---------- | ---------------------------------------- |
| 关键动作   | `~/.pi/logs/claude-rules_<YYYYMMDD>.log` |

## 已知边界

- 只读 `.claude/rules/`，不读 `CLAUDE.md`。
- 进 system prompt 的是**文件清单**而不是规则正文：正文要模型自己 `read`，清单本身也计入上下文预算。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
