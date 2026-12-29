# session-analytics 会话用量看板：工具/技能的能力采纳与用量趋势

**一句话**：会话用量看板：工具/技能的能力采纳与用量趋势。
**解决什么**：插件与技能越装越多，哪些真被用上、哪些是死重量，没有数据。
**别用它**：命令维度**不可统计**：命令调用在会话记录里不留任何信号，本看板明确不覆盖。

## 安装

- 依赖（运行时）：`@zenone/pi-analytics-export`、`@zenone/pi-config`、`@zenone/pi-journal`、`@zenone/pi-logger`、`@zenone/pi-tui-helpers`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/session-analytics`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称                 | 说明                                             |
| ---- | -------------------- | ------------------------------------------------ |
| 命令 | `/session-analytics` | 近 7/30/90 天会话用量看板                        |
| 帮助 | `?`                  | 面板内列出公开命令；`Enter` 只回填主输入，不执行 |

## 配置

本插件不读 `extensions-data` 配置（窗口、导出保留份数等都取内置默认）。

## 可观测性

| 想确认什么 | 看哪里                                                                |
| ---------- | --------------------------------------------------------------------- |
| 关键动作   | `~/.pi/logs/session-analytics_<YYYYMMDD>.log`                         |
| 导出产物   | `~/.pi/agent/extensions-data/session-analytics/exports/<UTC 时间戳>/` |

**导出四件套（本目录强制，ADR-0104）**：面板内按 `e` 触发，一次导出写 `daily.csv`（每日序列，每个窗口一份）、
`breakdown.csv`（维度长表）、`run-meta.json`（出处 + 快照指纹）、`index.html`（单文件、零 JS 静态报告）。
落点固定在用户级 `~/.pi/agent/extensions-data/session-analytics/exports/<UTC 时间戳>/`（跨 cwd 统一）。
导出成功后面板状态行显示 `exported → <绝对路径>`；失败显示 `export failed: <原因>` 且不关闭面板。
非 TUI 环境不可触发。

## 已知边界

- 技能激活以“命中目录清单登记路径”为准；缺目录清单时退化为只看显式 `/skill:` 标记（偏小）。
- 版本维度来自会话内版本快照（ADR-0165）：引入前的历史会话、未加载本插件的会话、以及中途升级未 `/reload` 的会话，版本记为 `unknown` 或旧版本；内置工具标 `builtin`，不参与版本拆分。
- 分母口径要看清：`calls` 与 `sess` 不可互相替代（见 GLOSSARY「share」）。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
