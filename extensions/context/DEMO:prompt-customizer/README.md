# DEMO:prompt-customizer 演示插件：自定义系统提示的组装过程

**一句话**：演示插件：自定义系统提示的组装过程。
**解决什么**：想学 `before_agent_start` 里怎么改 `systemPromptOptions` 时缺样本。
**别用它**：它不是功能插件：装上只在演示场景有意义。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/demo-prompt-customizer`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称 | 说明                              |
| ---- | ---- | --------------------------------- |
| —    | —    | 本插件不注册工具/命令/快捷键/flag |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                                        |
| ---------- | --------------------------------------------- |
| 关键动作   | `~/.pi/logs/prompt-customizer_<YYYYMMDD>.log` |

## 已知边界

- 仅作参考实现；`forceSystemPrompt` 会整段钉死提示、失去 section diff（ADR-0066）。
- 演示代码不做兜底，别照抄进生产。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
