# custom-compaction 可插拔的压缩策略：按方法画像选择压缩器并记录效果

**一句话**：可插拔的压缩策略：按方法画像选择压缩器并记录效果。
**解决什么**：pi 内置压缩一刀切，长会话压缩后经常丢掉正在用的细节。
**别用它**：它不是无损压缩：任何压缩都会丢信息；方法选错时丢的正是关键决策。

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-journal`、`@zenone/pi-logger`、`@zenone/pi-selector`、`@zenone/pi-session-tree`、`@zenone/pi-tui-helpers`
- 软桥接：`@zenone/pi-lab`（缺失即降级）
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/custom-compaction`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称                         | 说明                                                             |
| ---- | ---------------------------- | ---------------------------------------------------------------- |
| 命令 | `/custom-compaction-setting` | 打开压缩设置面板                                                 |
| 命令 | `/custom-compact`            | 手动触发压缩（可指定方法名）                                     |
| 命令 | `/custom-compaction-rule`    | 为最近命中的自动规则提交明确方法反馈，查看/采纳/撤销规则提升候选 |
| 帮助 | `?`                          | 面板内列出公开命令；选中删除命令时回填带目标与层级的完整命令     |

## 配置

- 文件：`~/.pi/agent/extensions-data/custom-compaction/config.json`（用户级）/ `<cwd>/.pi/extensions-data/custom-compaction/config.json`（项目级）

| 键                   | 类型     | 默认                      | 作用                                 |
| -------------------- | -------- | ------------------------- | ------------------------------------ |
| `profiles`           | object   | `{ default: <内置画像> }` | 压缩方法画像表（键 = profile id）    |
| `enabledProfileIds`  | string[] | `['default']`             | 参与自动触发评估的画像集（第一道闸） |
| `triggerGranularity` | string   | `'agent_turn'`            | 触发条件评估频率                     |
| `routingRules`       | array    | `[]`                      | 路由规则，有序、首条命中生效         |

## 可观测性

| 想确认什么 | 看哪里                                                |
| ---------- | ----------------------------------------------------- |
| 关键动作   | `~/.pi/logs/custom-compaction_advisor_<YYYYMMDD>.log` |

## 已知边界

- 压缩时机受 pi 事件时序约束（见 `docs/pi-ext-knowledge/compact-event-timing.md`）。
- 与 `pi-session-tree` 强耦合（读取会话结构）。
- 方法画像与实际效果可能不符，需要 `compaction-audit` 回检。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
