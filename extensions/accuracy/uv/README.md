# uv 把 python/pip 相关命令重定向到 `uv`，并安装配套 shim

**一句话**：把 python/pip 相关命令重定向到 `uv`，并安装配套 shim。
**解决什么**：agent 习惯性用 `pip install` / `python`，在没有 venv 的机器上会污染系统环境。
**别用它**：它不是包管理器：不替你决定依赖版本；非 Python 命令不受影响。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/uv`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

> 本插件不注册任何接口（纯钩子/内部模块）。

| 类型 | 名称 | 说明                              |
| ---- | ---- | --------------------------------- |
| —    | —    | 本插件不注册工具/命令/快捷键/flag |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                         |
| ---------- | ------------------------------ |
| 关键动作   | `~/.pi/logs/uv_<YYYYMMDD>.log` |

## 已知边界

- `shims/` 必须随插件目录一起复制并保留脚本的执行位，否则 PATH 拦截会失效。在落盘的插件目录执行 `test -x shims/pip` 验证；也可用 `scripts/check-distribution.mjs --verify-catalog` 检查整个包的执行位是否与导出时一致（ADR-0074）。
- 与用户自己写的 `alias uv=` 可能冲突。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
