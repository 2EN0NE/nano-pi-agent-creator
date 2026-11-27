# git-merge-and-resolve 合并分支并处理冲突（含把冲突交给 agent 修）

**一句话**：合并分支并处理冲突（含把冲突交给 agent 修）。
**解决什么**：worktree 合并回主干时冲突要人工一条条修，来回切很慢。
**别用它**：它不保证语义正确：只保证冲突标记被消掉，业务正确性仍需测试与评审。

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-journal`、`@zenone/pi-logger`、`@zenone/pi-tui-helpers`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/git-merge-and-resolve`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称                     | 说明                       |
| ---- | ------------------------ | -------------------------- |
| 命令 | `/git-merge-and-resolve` | 打开合并与冲突解决控制面板 |

## 配置

- 文件：`~/.pi/agent/extensions-data/git-merge-and-resolve/config.json`（用户级）/ `<cwd>/.pi/extensions-data/git-merge-and-resolve/config.json`（项目级）

| 键              | 类型                    | 默认       | 作用                               |
| --------------- | ----------------------- | ---------- | ---------------------------------- |
| `enabled`       | boolean                 | `false`    | 是否启用自动 fetch + merge/rebase  |
| `notifications` | boolean                 | `true`     | 是否在对话里推合并/冲突通知        |
| `showWidget`    | boolean                 | `true`     | 是否在底部 widget 展示状态         |
| `strategy`      | `'merge'` \| `'rebase'` | `'rebase'` | 合并策略：留 merge commit 或线性化 |

## 可观测性

| 想确认什么 | 看哪里                                            |
| ---------- | ------------------------------------------------- |
| 关键动作   | `~/.pi/logs/git-merge-and-resolve_<YYYYMMDD>.log` |

## 已知边界

- 冲突解决质量依赖模型；重要分支建议先手动看一遍 diff。
- 不做 `reset --hard` 之类破坏性补救。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
