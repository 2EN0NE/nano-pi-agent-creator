# pi-analytics-export 分析导出的共享底座

**一句话**：给 observability 插件共用的「走会话 → 出快照目录 → 写 CSV/HTML」I/O 与格式化层。
**解决什么**：每个看板插件都要自己遍历 `~/.pi/agent/sessions/`、自己处理 CSV 转义与原子写；重复实现必然出现三个不同的数字口径。
**别用它**：它不是插件，只是库——不会注册工具、命令或 UI。想让用户点按钮导出，得由消费方插件（如 `pi-time-journal`、`session-analytics`）来做。

## 安装

- 依赖（运行时）：无（纯库，被其他插件 `import '@zenone/pi-analytics-export'`）
- pi 版本下限：跟随本仓基线
- 这是供扩展 `import` 的纯库，不要用 `pi install` 安装。导出使用它的扩展（如 `session-analytics`）时，物化器会将库拷入该扩展的 `node_modules/@zenone/pi-analytics-export`；只需安装消费者扩展。

## 接口

> 本插件不注册工具/命令/快捷键/flag（纯库）。

| 类型 | 名称                          | 说明                                                                                          |
| ---- | ----------------------------- | --------------------------------------------------------------------------------------------- |
| 库   | `@zenone/pi-analytics-export` | 导出四件套（`daily.csv` / `breakdown.csv` / `run-meta.json` / `index.html`）的 I/O 与 framing |

## 配置

本插件不读配置（无 `extensions-data/pi-analytics-export/`）。

## 可观测性

| 想确认什么   | 看哪里                                                    |
| ------------ | --------------------------------------------------------- |
| 导出是否发生 | 由消费方插件记录的 `run-meta.json` 与 `<timestamp>/` 目录 |

## 已知边界

- 只做 I/O 与格式化，**不做统计口径**：口径由消费方决定（见 ADR-0104）。
- 单独导出它仅供代码复用，不会注册 Pi 资源。

## 依赖与版本

- 运行时依赖：无
- 随包共享库：无
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0104 分析导出四件套](../../../docs/adr/0104-analytics-export-artifacts.md)
