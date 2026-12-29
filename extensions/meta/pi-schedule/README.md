# pi-schedule 定时任务总控与跨平台调度原语

**一句话**：用户级唯一的定时任务总控——管执行规则、闹钟式三态开关（已启用 / 单次跳过 / 持续停用）、OS 调度项、0600 私有凭证与最近 20 条运行历史，并内置自定义 cron 审计引擎与接入技能。
**解决什么**：插件不必各写一套 launchd/crontab、窗口判定与凭证环境；用户在一个入口看清并管理全部接入与残留定时任务。
**别用它**：不替插件管理业务配置（模型、保留期等），也不运行常驻守护进程——每个任务仍由 OS 直接唤醒插件自己的入口。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`、`@zenone/pi-tui-helpers`（宿主机提供，包内不声明）
- 独立运行时层是零依赖 `.js`（`api.js` / `src/*.mjs` / `audit.mjs`），Pi 与 OS 唤醒的原生 Node 进程共用同一份实现
- 随 `user-install` profile 同步；作为 `@zenone/pi-schedule` 被消费方引用（`piCopySafe: true`）
- 内嵌技能 `skills/pi-schedule/SKILL.md`（`pi.skills` 声明，安装式分发）：新插件接入清单 + 存量自定义 cron 巡检迁移 SOP

## 接口

| 类型 | 名称        | 说明                                                                                                                                                                                |
| ---- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 命令 | `/schedule` | Master-Detail 两级面板（一级任务列表 → 二级三 Tab：概览与运维 / 执行规则 / 运行记录）；子命令 `/schedule audit [目录]` 只读巡检指定目录（默认当前 cwd）是否存在绕过总控的自定义调度 |

面板键位与语义（遵循 `docs/ui/template-ui/tui-interaction-patterns.md`）：

- `↑↓` 选择 · `Enter` 进入详情/编辑字段/触发动作确认（**不静默改状态**）· `Space` 专职三态开关 · `g` 全局总闸（一级）· `Tab`/`←→` 切二级 Tab · `Ctrl+Shift+O` 展开/收起运行详情 · `?` 呼出全部斜杠命令（回车只回填不执行）· `Esc` 逐级返回并保留视图状态。
- `Space` 三态：已启用 → 弹「只跳过下一次（明示截止时刻，到期自动恢复）/ 以后都关闭」；单次跳过 → 「恢复下一次运行 / 以后都关闭」；持续停用 → 一键恢复。
- 所有视图固定 20 行（顶框嵌英文名 + 三行自解释页脚 + 纯横线底框）；`render()` 只读缓存，耗时动作先渲染进度帧再执行。

- 运行期发现协议：`pi.events.emit('pi-schedule:discover', reply)` 收集已加载插件的任务元数据（taskId / plugin / label / description / spec（defaultSpec）/ allowedSpecKinds / envNames / osLabel / entry）。
- 面板合并「运行期发现 ∪ 磁盘登记表」：当前未加载插件的残留系统任务标注「插件未加载」，仍可查看状态、切换开关、执行规则或注销。

## 核心 API（`@zenone/pi-schedule`）

- **控制态**：`readGate` / `checkScheduleGate(taskId, root, { now })`（返回 `schedule-gate-disabled` / `schedule-gate-unreadable` / `schedule-skipped-once` + `until`）`setGlobalGate` / `setTaskGate` / `setTaskSkipUntil` / `clearTaskSkip`（后台只读比对 `now < skipUntil`，到期自动恢复）。
- **执行规则真相源**：`effectiveTaskRule(taskId, { defaultSpec, allowedSpecKinds }, root)` / `readTaskRule` / `setTaskRule`（自动清除未到期单次跳过）/ `clearTaskRule`（恢复默认）。
- **周期原语**：`isInWindow` / `windowKeyFor` / `windowBounds` / `nextTriggerDate` / `computeSkipUntil` / `describeTriggerSpec`（一律按本机时区解释，持久化为 UTC ISO）。
- **运行历史**：`recordTaskRun(taskId, { trigger, status, reason, reasonText?, durationMs?, summary? })`（同时更新登记表 `lastRun` 快照与 `history/<taskId>.jsonl`，保留最近 20 条；`summary` 单行纯指标、限长 80 字、严禁业务正文）。
- **健康诊断**：`evaluateTaskHealth` / `collectTaskHealth`（规则与 OS 同步一致性、OS 状态、凭证就绪度、连续失败次数、日志路径与异常列表）。
- **OS 调度原语**：`registerTask` / `unregisterTask` / `getScheduleStatus` / `cleanupLegacyOsSchedule` / `detectLegacyOsSchedule`（旧 label plist 与旧 cron 标记块）。
- **审计引擎**：`runAudit(dir)` / `formatAuditReport(result)` / `auditSourceText(file, text)`，CLI：`node extensions/meta/pi-schedule/audit.mjs [目录] [--json] [--error]`。

## 配置

用户级目录 `~/.pi/agent/extensions-data/pi-schedule/`（0700，`PI_SCHEDULE_HOME` 可覆盖，测试用）；项目级配置不参与读取或写入。全部数据文件 0600：

| 文件                     | 内容                                                                                                                                                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config.json`            | 控制态：全局总闸 + 单任务开关（`tasks`）+ 单次跳过截止时刻（`skipUntil`，UTC ISO）+ 持久化执行规则（`rules`）。文件缺失表示未设限制（允许）；损坏/权限异常/不可读 fail-closed（`schedule-gate-unreadable`） |
| `registry.json`          | 任务元数据与最近一次运行快照（不含业务正文），供插件未加载时仍能管理残留系统任务                                                                                                                            |
| `history/<taskId>.jsonl` | 按任务独立、保留最近 20 条运行历史（自动/手动来源、可读原因、纯指标摘要），不同任务零锁竞争，损坏不影响控制态                                                                                               |
| `env/<taskId>.env`       | 0600 私有调度环境；plist 与 crontab 中零密钥明文；权限宽松（`(mode & 0o077) !== 0`）时拒载（`env-file-insecure`）                                                                                           |
| `logs/events.jsonl`      | 控制态/登记表/规则/运行事件留痕（只含结构/计数，不含密钥与业务正文）                                                                                                                                        |

## 可观测性

| 想确认什么             | 看哪里                                                                                        |
| ---------------------- | --------------------------------------------------------------------------------------------- |
| 总控/规则/单次跳过     | `config.json`，或 `/schedule` 面板任务行 `[x]` / `[~]` / `[ ]` / `[!]` 与页脚上下文           |
| 执行规则与 OS 是否同步 | 二级「执行规则」Tab 的 `下次：… · OS 已同步 / 待重新同步 OS`；不同步时列表行显示 `[!]`        |
| 系统调度状态           | `/schedule` 二级「概览与运维」的健康诊断（以 `launchctl print` / `crontab -l` 回读为准）      |
| 最近运行               | 二级「运行记录」Tab（本机时区倒序 20 条，`Ctrl+Shift+O` 展开详情）；`history/<taskId>.jsonl`  |
| 操作留痕               | `~/.pi/logs/pi-schedule_<YYYYMMDD>.log` 与 `extensions-data/pi-schedule/logs/events.jsonl`    |
| 自定义 cron 巡检       | `npm run lint:schedule`（仓库门禁）、`/schedule audit [目录]`、`node audit.mjs <目录> --json` |

## 已知边界

- 触发规格只支持 `window`（窗口内按间隔尝试）与 `calendar`（每日/每周固定点），不解析任意 cron 表达式；`window` 触发点上限 `MAX_WINDOW_TRIGGERS=96`，超限 fail-closed。
- 注册/注销拒绝 SSH 远程会话与 Windows/WSL；其余平台状态显示为不支持。
- 私有 env 只在人类于 TUI 显式确认时写入；后台/启动/保存普通配置不会静默抓取凭证。
- 密钥值按 JSON 字符串编码写入 0600 env 文件；日志与 registry 不记录密钥值。
- 单次跳过到期自动恢复依赖独立进程只读比对 `now < skipUntil`，不会修改 `config.json`（零并发写竞态）。

## 依赖与版本

- 运行时依赖：见「安装」
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0187 pi-schedule 定时任务收拢到 meta 基础组件与用户级总控](../../../docs/adr/0187-pi-schedule-control-and-primitives.md)
- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
- [ADR-0140 判定模型能力总控](../../../docs/adr/0140-ui-decision-model-capability-gates.md)
- 设计稿：[`docs/ui/pi-schedule.md`](../../../docs/ui/pi-schedule.md)
