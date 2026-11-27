# session-tree-label 给会话树里的节点加可读标签

**一句话**：给会话树里的节点加可读标签。
**解决什么**：会话树里全是 `user`/`tool`/`compaction` 类型名，看不出当时在干什么。
**别用它**：它只是渲染层：不改写会话记录，也不参与统计。

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-logger`
- 软桥接：`@zenone/pi-shortcuts`（缺失即降级）
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/session-tree-label`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型   | 名称       | 说明                                                     |
| ------ | ---------- | -------------------------------------------------------- |
| 命令   | `/label`   | 标记会话树节点                                           |
| 快捷键 | leader `l` | 激活标签模式；无 `pi-shortcuts` 时回退为 `alt+.`（可配） |

## 配置

- 文件：`~/.pi/agent/extensions-data/session-tree-label/config.json`（用户级）/ `<cwd>/.pi/extensions-data/session-tree-label/config.json`（项目级覆盖用户级）
- 键：`leaderKey`（默认 `alt+.`，无 `pi-shortcuts` 时的回退键）、`labels`（标记表：`key` / `label` / `aliases` / `description`）、`timeout`（默认 2000ms）

## 可观测性

| 想确认什么 | 看哪里                                         |
| ---------- | ---------------------------------------------- |
| 关键动作   | `~/.pi/logs/session-tree-label_<YYYYMMDD>.log` |

## 已知边界

- 标签基于节点首行内容生成，超长会截断。
- 需要 `@zenone/pi-shortcuts` 才有快捷键入口（软依赖）。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
