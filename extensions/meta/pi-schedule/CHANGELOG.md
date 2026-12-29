# Changelog

## 0.2.0 (2026-12-29)

- 控制态升级（ADR-0187 D3）：`config.json` 升为 v2（读取兼容 v1），追加每任务持久化执行规则（`rules`）与单次跳过截止时刻（`skipUntil`，UTC ISO）；`checkScheduleGate` 新增 `schedule-skipped-once` 拦截原因并回传 `until`（后台只读比对 `now < skipUntil`，到期自动恢复，不修改控制态文件）；新增 `setTaskSkipUntil`/`clearTaskSkip`、`effectiveTaskRule`/`readTaskRule`/`setTaskRule`/`clearTaskRule`（修改/恢复规则自动清除未到期单次跳过）；损坏/宽松权限保持 fail-closed。
- 周期原语：新增 `period.mjs` 提供 `windowBounds`/`isInWindow`/`windowKeyFor`/`nextTriggerDate`/`computeSkipUntil`/`describeTriggerSpec`（本机时区解释、跨午夜窗口、`calendar` 单次槽位跳过），全部按 UTC ISO 持久化。
- 运行历史与健康诊断（ADR-0187 D6）：新增 `history/<taskId>.jsonl`（0600、按任务独立锁、保留最近 20 条，记录 `trigger: scheduled|manual`、`status`、`reason`、`reasonText?`、`durationMs?`、单行纯指标 `summary?`（限长 80 字、清洗换行））；`recordTaskRun` 同步登记表 `lastRun` 快照；新增 `describeScheduleReason` 公共原因码中文映射、`evaluateTaskHealth`/`collectTaskHealth`/`summarizeAnomalies`（规则与 OS 同步一致性、OS 状态、凭证就绪度、连续失败次数、日志路径与异常列表）。
- `cleanupLegacyOsSchedule`/`detectLegacyOsSchedule` 统一原语（旧 label plist 与旧 cron 标记块），消费方不再直接调用 `launchctl`/`crontab`。
- `/schedule` 面板升级为 Master-Detail 两级主视图（ADR-0187 D6 / `docs/ui/pi-schedule.md`）：一级任务列表 → 二级三 Tab（概览与运维 / 执行规则 / 运行记录）；全视图恒定 20 行、纯横线顶底边框、`[x]`/`[~]`/`[ ]`/`[!]` 状态标记、三行自解释页脚、`? 帮助`（回填 `/schedule` 与 `/schedule audit`）、`Enter`/`Space` 严格分键（`Space` 弹闹钟式「只跳过下一次 / 以后都关闭」）、`Esc` 逐级返回并保留视图状态、运行记录 `Ctrl+Shift+O` 展开且切焦点自动折叠、规则字段编辑（`ctx.ui.input` 标题带当前值、空回车保留、已注册任务先进度帧再自动同步 OS、失败保留规则并标待重新同步 OS）。
- 自定义 cron 审计引擎与门禁（ADR-0187 D8）：`src/audit.mjs`（零依赖纯 Node）四类 ERROR（系统调度命令 / plist 触发字段 / 第三方 cron 库 / 半接入）+ 两类 WARN（≥10 分钟 `setInterval`、5 段式 cron 字面量）；带理由行内豁免 `schedule-lint-ignore: <原因>`（空理由不生效）；CLI `audit.mjs [目录] [--json] [--error]`；新增 `/schedule audit [目录]` 只读子命令；接入 `scripts/check-schedule-compliance.mjs` + `npm run lint:schedule` 并挂入 `npm run check`。
- 内嵌技能 `skills/pi-schedule/SKILL.md`（`pi.skills` 声明，安装式分发）：覆盖新插件接入清单（默认规则与允许形态、凭证/静态环境隔离、discover 协议、独立入口五步链、原生 Node 与双平台约束）与存量自定义 cron 巡检迁移 SOP。

## 0.1.0 (2026-12-27)

- 建立 `@zenone/pi-schedule` 基础组件：用户级总控门（全局总闸 + 单任务开关，损坏 fail-closed）、0600 私有调度环境、任务登记表与最近运行摘要。
- 提供 macOS LaunchAgent / Linux crontab 标记块统一注册、注销与回读原语，支持 window / calendar 触发规格。
- 新增 `/schedule` 总控 TUI 面板与 `pi-schedule:discover` 运行期发现协议；面板只读缓存（render 不再起 `launchctl`/`crontab` 子进程），打开与动作后刷新；各视图 `render()` 行数恒定（`PANEL_ROWS = 20`），登记表不可读时在标题行明确提示。
- 锁与错误处理：`withFileLock` 按 mtime 回收陈旧锁、写失败时释放锁，锁冲突以 `ELOCKED` 错误码区分；gate/registry 保存失败写 `*-save-failed` 事件留根因；`recordTaskRun` 缺登记项时返回 `task-not-registered` 而不是静默丢弃；`registerTask` 把 `upsertTask` 失败（登记表不可读）透传为失败并写 `schedule-registry-save-failed` 事件；`upsertTask` 的 `lastRun` 合并移入文件锁内。
- 审查修正：面板 `render()` 同样缓存总控门（不再每帧读盘）；凭证就绪度文案抽为 `describeTaskEnv` 供总控面板与消费方共用；`appendEvent` 裁剪失败写 stderr 留痕（不再静默）；配置路径/raw JSON 读写作为 ADR-0187 D2 例外登记进 `scripts/check-config-compliance.ts`（门禁扫描范围同步覆盖 `.mjs`，避免豁免被静默绕过）。
- 审查修正（二）：面板打开先渲染「正在读取调度状态…」进度帧、初始 OS 状态读取推迟到下一 tick（不再在 `custom` 工厂内静默阻塞，读取中不接受动作按键）；Linux 下批量查询复用一份 `crontab -l` 快照（`ScheduleDeps.crontab`），不再按任务数重复 spawn；`loadTaskEnv` 的 `loaded` 只列实际从私有 env 文件加载的变量（进程已有同名变量被跳过的不计入）；`defaultRoot` 支持 `{ home, env, plugin, envVar }` 选项供消费方按同一规则推导数据根。
- 审查修正（三）：`osLabel` 增加字符集校验（`SAFE_OS_LABEL` / `isValidOsLabel` / `assertOsLabel`），注册/注销/状态推导遇非法 label 返回 `invalid-os-label`，避免 LaunchAgents 路径越界与任意 plist 删除；`writeTaskEnv` 在无任何可写/可保留变量时不创建空 env 文件（返回 `reason: 'missing'`，保留消费方 `no-env-file` 语义）；`window` 规格显式非法的 `intervalMinutes`（0/负数/非整数）按非法规格 fail-closed（不再静默回退 60 分钟）；面板关闭（Esc/帮助回填）会取消挂起的刷新/动作定时器并跳过已关闭面板的回调；`api.d.ts` 补齐 `ScheduleDeps.crontab` 与 osLabel 校验函数声明，去掉调用点 `as never`。
- `window` 触发点上限提为 `MAX_WINDOW_TRIGGERS=96` 且超限 fail-closed（不再静默截断为 12 个）；cron 标记块按整行精确匹配（`hasCronBlock`/`stripCronBlock` 复用 `hasMarkedBlock`/`stripMarkedBlock`）；`readCrontab` 仅当 stderr 明确匹配 `/no crontab/i` 才判空表，其余读失败 fail-closed（避免空表基线回写清掉用户 crontab）；`writeTaskEnv` 对当前环境缺失但已保存的变量保留旧值并在结果里报告 `preserved` 与面板文案；`buildLaunchAgentPlist`/`buildCronBlock` 的 `logsDir` 有默认值；导出 `hasMarkedBlock`/`stripMarkedBlock`/`hasMalformedMarkedBlock`/`readCrontab` 供旧版清理使用，并补齐 `api.d.ts` 声明。
