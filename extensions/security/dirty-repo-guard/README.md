# dirty-repo-guard 脏仓库切换拦截

**一句话**：工作区有未提交改动时，阻止会话切换/分支恢复把改动带丢。
**解决什么**：在脏工作区里切分支或恢复历史会话，未提交的改动会被静默覆盖，且没有任何提示。
**别用它**：它只拦"切换"这一类动作，不做备份——需要备份/回滚用 `pi-rewind`；它会打断"我就想切过去看看"的临时操作。

## 安装

- 依赖（运行时）：包内提供 `@zenone/pi-logger`、`@zenone/pi-selector`；无需单独启用其他扩展。
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/dirty-repo-guard`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

> 本插件不注册工具/命令/快捷键/flag；在会话切换前做拦截。

| 类型 | 名称                | 说明                       |
| ---- | ------------------- | -------------------------- |
| 钩子 | 会话切换 / 分支恢复 | 检测到脏工作区即阻断并提示 |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                                       |
| ---------- | -------------------------------------------- |
| 是否拦截过 | `~/.pi/logs/dirty-repo-guard_<YYYYMMDD>.log` |

## 已知边界

- 判定依据是 `git status --porcelain`：未跟踪但被 `.gitignore` 忽略的文件不算脏。
- 在非 git 目录下不生效。

## 依赖与版本

- 运行时依赖：见「安装」。
- 随包共享库：`@zenone/pi-logger`、`@zenone/pi-selector`、`@zenone/pi-tui-helpers`。
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
