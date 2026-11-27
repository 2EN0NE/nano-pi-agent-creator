# split-fork `/split-fork` 命令：分叉到 Ghostty 分屏里的新 pi 进程

**一句话**：`/split-fork` 命令：分叉到 Ghostty 分屏里的新 pi 进程。
**解决什么**：想在旁边开一条平行探索，又不想把当前会话搞乱。
**别用它**：它依赖 Ghostty 的分屏能力：其他终端下不可用；也不共享会话历史（新进程独立）。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/split-fork`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称          | 说明                              |
| ---- | ------------- | --------------------------------- |
| 命令 | `/split-fork` | 把会话分叉到 Ghostty 分屏的新进程 |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么 | 看哪里                                 |
| ---------- | -------------------------------------- |
| 关键动作   | `~/.pi/logs/split-fork_<YYYYMMDD>.log` |

## 已知边界

- 只在 macOS + Ghostty 组合下验证过。
- 新进程的工作目录与当前一致，文件层面并不隔离（要隔离请用 worktree）。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
