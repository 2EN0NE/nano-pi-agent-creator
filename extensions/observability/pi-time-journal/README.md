# pi-time-journal 按时间片记录会话事实，支撑“这段时间在干什么”的归因

**一句话**：按时间片记录会话事实，支撑“这段时间在干什么”的归因。
**解决什么**：想知道“昨天下午那两个小时花在哪”，会话文件本身不按时间切片。
**别用它**：它不是看板：只采集与落盘；展示由 `session-analytics` 承担。

## 安装

- 依赖（运行时）：`@zenone/pi-analytics-export`、`@zenone/pi-config`、`@zenone/pi-logger`、`@zenone/pi-state`、`@zenone/pi-tui-helpers`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/pi-time-journal`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称    | 说明                                                                           |
| ---- | ------- | ------------------------------------------------------------------------------ |
| 命令 | `/time` | 时间账本面板（`export` / `purge`）                                             |
| 帮助 | `?`     | 面板内列出 `/time` 子命令；`Enter` 只回填，不执行（`e 导出` = `/time export`） |

## 配置

- 文件：`~/.pi/agent/extensions-data/pi-time-journal/config.json`（用户级，主层；写入一律落这层）/ `<repoRoot>/.pi/extensions-data/pi-time-journal/config.json`（仓库级，锚**仓库根**而非会话 cwd）

| 键                   | 类型     | 默认                                   | 作用                             |
| -------------------- | -------- | -------------------------------------- | -------------------------------- |
| `gaps.humanMinutes`  | number   | `10`                                   | 人类活动双轨聚类的合并 gap       |
| `gaps.agentSeconds`  | number   | `60`                                   | agent 活动的合并 gap             |
| `idleSuspectMinutes` | number   | `5`                                    | `idle-suspect` 区间层阈值        |
| `noisePatterns`      | string[] | `$TMPDIR`、`/tmp/`、`**/.pi/tmp/**` 等 | 临时/测试路径的噪声规则          |
| `export.retention`   | number   | `20`                                   | 导出保留份数（两个落点各自计数） |

## 可观测性

| 想确认什么 | 看哪里                                             |
| ---------- | -------------------------------------------------- |
| 关键动作   | `~/.pi/logs/pi-time-journal_<YYYYMMDD>.log`        |
| 导出产物   | `<配置目录>/exports/<UTC 时间戳>/`（四件套，见下） |

**导出四件套（本目录强制，ADR-0104）**：面板内按 `e` 或执行 `/time export [--project]` 触发，一次导出写 `daily.csv`（按天一行）、
`breakdown.csv`（维度长表）、`run-meta.json`（出处与快照指纹）、`index.html`（单文件静态报告）。
落点：用户级 `~/.pi/agent/extensions-data/pi-time-journal/exports/<UTC 时间戳>/`，
项目级 `<仓库根>/.pi/extensions-data/pi-time-journal/exports/<UTC 时间戳>/`（锚 **repoRoot** 而非会话 cwd；worktree 各自有 `.pi`）。
面板显示 `exported → <绝对路径>`；失败显示原因且不关闭面板。不打开 TUI 面板也可走命令路径，结果由命令回显。

## 已知边界

- 时间片边界由本地时区决定，跨时区对比需注意。
- 只记录会话里能读到的事实（命令无痕迹）。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
