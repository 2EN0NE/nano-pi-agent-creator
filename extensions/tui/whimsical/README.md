# whimsical 工作时的俏皮话提示，让等待不那么干

**一句话**：工作时的俏皮话提示，让等待不那么干。
**解决什么**：长任务跑着的时候终端一片安静，像是卡死了。
**别用它**：它不是进度指示器：不知道任务真实进度；不喜欢噪声的人会觉得很吵。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/whimsical`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型     | 名称       | 说明                                                                                                          |
| -------- | ---------- | ------------------------------------------------------------------------------------------------------------- |
| 工作线   | working 行 | 由 `setWorkingMessage` 改写，显示「此刻在干什么」（相 + 命令对象 / 文件 basename / workflow 模式名 / 秒数）。 |
| 其它接口 | —          | 不注册工具 / 命令 / 快捷键 / flag；不持有任何状态栏 key（标签状态行已归 `pi-session-tree`，ADR-0178 D1）。    |

## 配置

本插件不读 `extensions-data` 配置（ADR-0155 D4）：文案与宽度都是源码常量（该条随 ADR-0178 取代 ADR-0155 一并失效，此处按现状记录）。

## 可观测性

| 想确认什么              | 看哪里                                                                                                   |
| ----------------------- | -------------------------------------------------------------------------------------------------------- |
| 关键动作（相变 / 文案） | `~/.pi/logs/whimsical_<YYYYMMDD>.log` 的 `whimsical:phase`（字段 `phase` / `obj` / `rendered` / `turn`） |

## 已知边界

- 纯展示，不影响任何行为。
- 文案在源码里，改文案要改代码。
- **命令只显示到「动词 + 子命令词」**：`cd /x && npm test` 显示 `npm test`，但 `npm test -- --grep x` 之后的参数不可见（bash 参数里可能有凭证，ADR-0154 D1）。两词拼起来超过对象宽度上限时只显示动词（`docker compose` → `docker`，不切成 `docker compo`）；包装器带绝对路径（`/usr/bin/env npm test`）与裸名同口径跳过。分子命令位的那个词是参数时不叫例外：`npm test` 的 `test` 本身就是参数，它只是因为形状合格（小写短标识符）才显示。
- **本插件不再持有任何状态栏 key**：原「分支标签状态栏」（key `whimsical`）已随 ADR-0178 整体迁到 `pi-session-tree`（key `pi-session-tree-label`，见 ADR-0178 D1/D2）。旧 `/wrangle` 里对 `whimsical` 的隐藏偏好一次性失效。
- 只放 working 行的当下相，不再承担「本分支已标注」这类跨轮常驻信息（ADR-0114 D4 原文恢复，ADR-0178 D1）。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0114 事件驱动的当下状态相](../../../docs/adr/0114-whimsical-event-driven-phases.md)
- [ADR-0154 命令对象改为动词 + 形状受限的子命令词](../../../docs/adr/0154-whimsical-command-object-verb-and-subcommand.md)
- [ADR-0155 分支标签状态栏（已被 ADR-0178 取代）](../../../docs/adr/0155-whimsical-branch-session-label-status-bar.md)
- [ADR-0178 标签状态行与快速打标归 pi-session-tree](../../../docs/adr/0178-label-status-line-and-quick-label-in-session-tree.md)
- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
