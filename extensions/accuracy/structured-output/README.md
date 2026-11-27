# structured-output 提供 `structured_output` 终止工具：让模型交出机器可读的最终答案

**一句话**：提供 `structured_output` 终止工具：让模型交出机器可读的最终答案。
**解决什么**：要程序化消费回答时，只能事后用正则从自然语言里抠。
**别用它**：它不校验业务语义：只保证形状（headline/summary/actionItems）合法；字段内容仍可能空泛。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/structured-output`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称                | 说明                 |
| ---- | ------------------- | -------------------- |
| 工具 | `structured_output` | 提交最终的结构化答案 |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                                        |
| ---------- | --------------------------------------------- |
| 关键动作   | `~/.pi/logs/structured-output_<YYYYMMDD>.log` |

## 已知边界

- 调用后本回合即结束，不能再输出普通回答。
- 与“必须用文本答复”的场景冲突。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
