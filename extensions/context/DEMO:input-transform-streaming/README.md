# DEMO:input-transform-streaming 演示插件：在流式输出过程中变换用户输入

**一句话**：演示插件：在流式输出过程中变换用户输入。
**解决什么**：想学“输入变换在流式场景怎么接”时缺一个能跑的样本。
**别用它**：它不是功能插件：装上只在演示场景有意义。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/demo-input-transform-streaming`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称 | 说明                              |
| ---- | ---- | --------------------------------- |
| —    | —    | 本插件不注册工具/命令/快捷键/flag |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                                                |
| ---------- | ----------------------------------------------------- |
| 关键动作   | `~/.pi/logs/input-transform-streaming_<YYYYMMDD>.log` |

## 已知边界

- 仅作参考实现，不保证随 pi 版本更新。
- 变换逻辑是示例性质，不要直接用于生产。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
