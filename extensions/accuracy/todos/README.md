# todos 文件式待办管理：工具读写 + TUI 列表 + 状态栏 widget

**一句话**：文件式待办管理：工具读写 + TUI 列表 + 状态栏 widget。
**解决什么**：长任务里“做到哪一步”只存在于对话里，压缩后就丢了。
**别用它**：它不是项目管理工具：只维护本会话相关的待办文件，不做跨会话排期。

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-journal`、`@zenone/pi-logger`、`@zenone/pi-selector`、`@zenone/pi-tui-helpers`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/todos`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称     | 说明                                                          |
| ---- | -------- | ------------------------------------------------------------- |
| 工具 | `todo`   | 增删改查待办条目（list/get/create/update/claim…）             |
| 命令 | `/todos` | 打开待办面板（会话/项目/全局/设置）                           |
| 帮助 | `?`      | 面板内列出 `/todos`；`Enter` 只回填，不执行（搜索输入态让位） |

## 面板交互

`←→` 切标签、`↑↓` 选择、`Enter` 操作、`/` 进入搜索（搜索态里 `?` 是文字，`Esc` 退出搜索并保留关键词）、
`alt+s`/`alt+d` 切排序。详情是**面板内二级页**（`Esc` 返回，`Enter` 处理待办，`↑↓`/`←→` 滚动），
不再另开覆盖层。footer 里的 `Enter 操作`、`/ 搜索` 是命令等价动作，固定用 accent + 文字。

## 配置

- 文件：`<cwd>/.pi/extensions-data/todos/config.json`——**两个消费面共用这一份**：
    - 待办设置（`gc` / `gcDays`）只读**项目级**，用户级同路径的这两个键不生效；
    - 面板偏好（`widgetShow` / `widgetScope` / `widgetDisplay` / `sortField` / `sortDirection` / `compactView`）由 `/todos` 设置面板写入**用户级** `~/.pi/agent/extensions-data/todos/config.json`，两层合并。

| 键                         | 类型    | 默认           | 作用                                                                              |
| -------------------------- | ------- | -------------- | --------------------------------------------------------------------------------- |
| `gc`                       | boolean | `true`         | 是否自动清理已完成待办（项目级）                                                  |
| `gcDays`                   | number  | `7`            | 已完成条目保留天数（项目级）                                                      |
| `widgetShow`               | boolean | `true`         | 状态栏 widget 是否显示                                                            |
| `widgetScope`              | string  | `'session'`    | widget 统计范围：会话/项目/全局                                                   |
| `widgetDisplay`            | string  | `'summary'`    | widget 展示：摘要/详情                                                            |
| `sortField`                | string  | `'created-at'` | 列表排序字段                                                                      |
| `sortDirection`            | string  | `'desc'`       | 列表排序方向                                                                      |
| `compactView`              | boolean | `true`         | 紧凑视图                                                                          |
| `completionJudge`          | string  | `'remind'`     | 完成判定：`off` 关闭 / `remind` 提醒主模型 / `judge` 判定模型直接完成（ADR-0162） |
| `completionJudgeThreshold` | number  | `0.90`         | 判定概率门槛，可调区间 `0.70-1.00`（步进 0.05）；低于 0.70 会被夹回               |
| `completionJudgeProvider`  | string  | 自动           | 显式指定判定模型 provider（缺省按可用性自动选）                                   |
| `completionJudgeId`        | string  | 自动           | 显式指定判定模型 id                                                               |

### 完成判定（ADR-0162）

`/todos` → 设置 → 完成判定 三态可切（判定相关键锚会话 cwd：项目级可覆盖用户级；**`Space` 切换模式、`Enter` 编辑阈值/模型**，二级页顶部一行写明当前「模型接管」状态）：

- **关闭**：不判定也不提醒。
- **提醒**（默认，既有行为）：关键词句级打分过门槛后，发一条 followUp 提醒主模型自己核对并标完成。
- **判定模型**：关键词仍作**前置过滤**（没声称完成就不花模型），再用判定模型带证据逐条判定；概率达到阈值即由插件**直接写完成**。

`judge` 的硬边界：只对本会话归属的未关闭待办生效；候选最多 3 条（**超出上限的条目本轮进不了判定，所以「一条都没命中」时会退回提醒而不是静默**，否则它们会永久卡在 `open`）；写入走非交互路径（抢不到锁就跳过，**不弹确认框**；崩溃残留的过期锁（>30 分钟）静默抢占，避免该条永久无法自动完成）；无人值守只停写权、**退回提醒**；首次开启必须通过一次真实试调用（`/ui-decision` 停用时零请求）。故障（超时/无凭证/总控停用/无人值守）**退回提醒**；只有「判定成功但概率不足」才静默。

新增状态字段（front matter）：`resolved_by`（`human` 手动 / `model` 会话 / `policy` 判定模型）、`resolved_at`（完成时间，GC 据此判删）、`resolved_note`（如 `typesafe/jev-latest p=0.93`）。`/todos` 的「恢复」会清空这三项。

- 旧路径 `<todosDir>/settings.json`（`todosDir` = 项目级 `.pi/todos/` 或全局 `~/.pi/todos/`）存在时，首次读取会自动迁移到上面这份并删除旧文件

## 可观测性

| 想确认什么                            | 看哪里                                                                                                                                                                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 提醒发了没 / 为什么没发               | `~/.pi/logs/todos_completion_<YYYYMMDD>.log`（`completion action skipped: <reason>`）                                                                                                                              |
| 判定请求与回包（概率/阈值/延迟/答案） | `~/.pi/logs/todos_judge_<YYYYMMDD>.log`（`judge request` / `judge response` / `judge HIT` / `judge PASS`）                                                                                                         |
| 自动完成了哪几条、写没写成功          | `todos_completion_*.log`（`judge auto-resolved N todo(s)`；撞锁等原因跳过记 `judge write skipped`）；会话事实流 `detail.route=completion-judge`（**只在至少一条写入成功时落**，按 `detail.resolved` 计数不会高估） |
| 这条是谁标的、什么时候标的            | 待办文件 front matter 的 `resolved_by` / `resolved_at` / `resolved_note`，正文末尾 `<!-- auto-done: … -->`                                                                                                         |
| 总控是否挡住了判定                    | `todos_completion_*.log`（`judge skipped: ui-decision disabled or unreadable`）                                                                                                                                    |
| 设置页读接管状态失败                  | `todos_settings_*.log`（`判定模型接管状态读取失败: <原因>`；页内同时显示「状态不可读取」）                                                                                                                         |

## 已知边界

- 待办存放在 `.pi/todos/`（已被 `.gitignore` 忽略），不进版本库。
- 完成状态默认由 agent 主动更新；`judge` 模式下也可能由判定模型代写，但入口与依据都留在文件里，可用「恢复」撤销。
- GC 按 `resolved_at ?? created_at` 判删：完成时间缺失的老文件仍按创建时间算。
- 判定模型看不到「关键词表没收录的表述」：关键词是前置过滤，没命中就不会调用模型。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
- [ADR-0162 待办完成判定：判定模型可代写完成，但须留痕可撤销](../../../docs/adr/0162-todos-completion-judge.md)
- [ADR-0140 判定模型能力总控](../../../docs/adr/0140-ui-decision-model-capability-gates.md)
