# pi-session-tree 会话树查询服务

**一句话**：把 Pi 的 append-only 会话树读成结构化数据（结构指标、路径分析、内容抽取、重试检测），并提供一个 TUI 查看面板。
**解决什么**：想知道「这个会话压缩了几次」「哪些消息被回滚了」「重试发生在哪」时，只能手工 grep JSONL。
**别用它**：它不是通用日志检索器——只理解会话树结构，不理解业务含义；数据量大时面板只渲染摘要，不替代会话分析看板。

## 安装

- 依赖（运行时）：包内提供 `@zenone/pi-config`、`@zenone/pi-logger`；无需单独启用其他扩展。
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/pi-session-tree`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型   | 名称                        | 说明                                                                                                                       |
| ------ | --------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 工具   | `session_tree_resolve`      | 把会话树表达式（如 `@~3:user`、`m1..@`）解析成节点信息                                                                     |
| 工具   | `session_tree_query`        | 解析范围表达式并给出计数、用户问题、工具调用、压缩、分支点等结构化分析                                                     |
| 命令   | `/tree-stats`               | 打印当前会话的结构指标                                                                                                     |
| 命令   | `/custom-session-tree`      | 打开会话树 TUI 面板                                                                                                        |
| 帮助   | `?`                         | 面板内列出两条命令；`Enter` 只回填，不执行（搜索/跳转/范围/标签编辑态让位）                                                |
| 面板键 | `j`                         | 定位：把全屏 transcript 视口滚到光标节点所属**消息块**头部（不改 context）                                                 |
| 命令   | `/label`                    | 给当前分支最近的 message 节点打标：`/label g`（别名 `good`）、`/label b`、`/label status` 查当前；`/label reload` 重载配置 |
| 快捷键 | leader `l`                  | 进入标签模式（无 `pi-shortcuts` 时降级为 `alt+.`）：提示当前标签 + 可用键，按一个键即打标（超时/`Esc` 退出）               |
| 状态栏 | key `pi-session-tree-label` | 标签状态行：当前分支最近 2 个带标签节点（leaf 优先），更远的折叠进 `+N`；会话标签与规则标签同列显示（ADR-0178 D2）         |

## 配置

`extensions-data/pi-session-tree/config.json`（用户级 `~/.pi/agent/…`，项目级 `<cwd>/.pi/…` 覆盖用户级）：

```json
{
	"rules": [],
	"leaderKey": "alt+.",
	"labels": [
		{ "key": "g", "label": "好", "aliases": ["good", "g"], "description": "回答质量好" }
	],
	"timeout": 2000
}
```

- `rules`：tag-engine 的自动打标规则（与原先相同）。
- `leaderKey` / `labels` / `timeout`：快速打标（`/label` 与快捷键）的配置，自 `session-tree-label` 并入（ADR-0178 D5）；`labels` 条数不设上限，写数组即整体替换。
- **旧配置兜底**：新配置里没有任何打标键时，首次启动会读一次旧路径
  `extensions-data/session-tree-label/config.json` 并在日志打 `log.warn` 提示迁移；
  把上面的 `leaderKey` / `labels` / `timeout` 写进新配置即完成迁移（此后不再读旧文件）。

## 可观测性

| 想确认什么     | 看哪里                                                                                                                                                                                                      |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 查询解析过程   | `~/.pi/logs/pi-session-tree_<YYYYMMDD>.log`                                                                                                                                                                 |
| 当前会话结构   | `/tree-stats` 输出                                                                                                                                                                                          |
| `j` 定位过程   | 同上日志的 `locate:` 行：`node / row / block / via(block\|text) / blocks / lines`；`via=text` 表示序号对齐失败、走了正文兜底                                                                                |
| 标签状态行重算 | 同日志的 `pi-session-tree:label-refresh`（字段 `trigger` / `nodes` / `items` / `shown`）；`trigger` 只允许 `session_start` / `turn_start` / `turn_end` / `session_tree` / `agent_end` 五个值（ADR-0178 D4） |
| 自动打标命中   | 同日志的 `Auto-tag applied (turn_end):`（规则命中明细）；可见反馈由常驻标签状态行承担（ADR-0178 D6）                                                                                                        |
| 打标动作       | 同日志的 `Label applied`（字段 `targetId` / `label`）                                                                                                                                                       |

## 已知边界

- 只读会话文件，**不修改**会话树。
- `j` 定位只在 **fullscreen** 模式有效（regular 模式 transcript 在终端 scrollback，程序无法控制）；
  且依赖 Pi 未公开的 transcript `ScrollView` 句柄（`getPrimaryScrollView()` / `currentLayout` /
  `layoutRoot` 三段探测）。探针全部失败时面板提示「定位不可用」并 `log.warn`，Pi 升级后需回归本用例。
- 依赖 Pi 的会话格式版本；Pi 升级改变 entry 结构时需要同步（见 ADR-0067 的同类教训）。
- **标签状态行**：整行（含前缀 `| 会话标签: `）宽度上限是源码常量 36 列，不新开配置项；开关交给 `/wrangle`（key `pi-session-tree-label`，旧的 `whimsical` 隐藏偏好一次性失效）。`N 轮前` 的 `N` 是**距 leaf 的 entry 跳数**（不是 turn 数）。
- 标签文本里的双宽 emoji 会被剥除（口径同 ADR-0084 §1 / ADR-0155 2026-12-12 裁决），含国旗、肤色修饰符、键帽与子区旗；C0/C1 控制字符（含 8-bit CSI/OSC）与方向覆写符一并剥除。
- **已知风险**：用户手写以 `#` 开头的会话标签，会被 `setLabels` 的合并逻辑在下一次规则扫描时清掉（只按前缀判来源，分不出是谁写的）——根治需另开 ADR（见 ADR-0178 D7）。
- 状态栏的**渲染**只有真 TUI 能看见：自动化覆盖的是「写什么」（单测断言文本与 key）与「何时重算」（e2e 断言 `pi-session-tree:label-refresh` 日志），渲染本身在 UAT 时肉眼确认（`-p` 下 `hasUI` 为假，状态栏不落屏）。

## 依赖与版本

- 运行时依赖：见「安装」。
- 随包共享库：`@zenone/pi-config`、`@zenone/pi-logger`、`@zenone/pi-state`、`@zenone/pi-tui-helpers`。
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0067 pi 版本基座变更面](../../../docs/adr/0067-pi-0.85-to-1.4-change-surface-and-compat.md)
- [ADR-0178 标签状态行与快速打标归 pi-session-tree](../../../docs/adr/0178-label-status-line-and-quick-label-in-session-tree.md)
