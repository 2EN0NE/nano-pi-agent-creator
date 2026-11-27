# confirm-destructive 破坏性操作二次确认

**一句话**：在破坏性操作真正执行前弹一次确认，把"手滑"挡在不可逆之前。
**解决什么**：`rm -rf`、`git reset --hard`、强推这类命令没有撤销键，一次误判就是数据丢失。
**别用它**：它只做**确认**，不做策略与审计——需要按危险分级 + 全量审计 + 外部通道确认时用 `permission-gate`；远端无人值守场景下它会按 ADR-0068 的 A 类规则自动放行或拒绝。

## 安装

- 依赖（运行时）：包内提供 `@zenone/pi-logger`、`@zenone/pi-selector`；无需单独启用其他扩展。
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/confirm-destructive`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

> 本插件不注册工具/命令/快捷键/flag；通过 `tool_call` 钩子拦截。

| 类型 | 名称        | 说明                     |
| ---- | ----------- | ------------------------ |
| 钩子 | `tool_call` | 命中破坏性模式时弹出确认 |

## 配置

本插件不读 `extensions-data` 配置；确认规则内置于源码。

## 可观测性

| 想确认什么       | 看哪里                                          |
| ---------------- | ----------------------------------------------- |
| 是否触发过确认   | `~/.pi/logs/confirm-destructive_<YYYYMMDD>.log` |
| 远端场景是否豁免 | 同一日志中的 unattended 分支                    |

## 已知边界

- 与 `permission-gate` 功能重叠：两者同时启用会出现两次确认，建议二选一（安全栈默认用 `permission-gate`）。

## 依赖与版本

- 运行时依赖：见「安装」。
- 随包共享库：`@zenone/pi-logger`、`@zenone/pi-selector`、`@zenone/pi-tui-helpers`。
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0068 弹框分类与远端豁免](../../../docs/adr/0068-remote-mode-confirm-exemption-cwd-scoped.md)
