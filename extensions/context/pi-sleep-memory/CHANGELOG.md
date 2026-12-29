# Changelog

## 0.3.0 (2026-12-29)

- 定时配置彻底收口到 `@zenone/pi-schedule`（ADR-0187 D3/D6）：旧版本地 `config.schedule.{enabled,start,end}` 在非只读入口（`session_start` / 面板打开 / `run --manual|--scheduled`）一次性幂等迁移到控制态（写 `.bak` 备份 + `schedule-migrated` 日志 + `migrated` 标记），已存在 pi-schedule 显式规则/开关时不覆盖；只读入口（status / doctor / `--dry-run` / inject）严格不写盘。
- 窗口判定与生效规则统一走 `@zenone/pi-schedule`（`effectiveTaskRule` + `isInWindow`/`windowKeyFor`）：在 `/schedule` 改窗口或设置单次跳过后夜间链路立即生效；scheduled 入口的总控门检查覆盖 `schedule-skipped-once` 拦截并留痕。
- `/sleep settings` 移除重复的夜间开关与窗口开始/结束字段（保留模型、端点、保留期、项目授权等业务设置），改为「夜间调度（规则/开关）→ 由 /schedule 管理」回填入口；`/sleep schedule` 收敛为只读摘要（生效规则、运行状态含单次跳过截止、系统任务、凭证就绪度）并回填 `/schedule`。
- 运行历史按新协议上报：scheduled 与 manual 均写 `recordTaskRun`（来源 `trigger`、`reasonText` 中文原因、单行纯指标 `summary`，不含记忆正文）；`schedule-skipped-once` 补中文原因映射。
- 0.1.0 旧调度项探测/清理改调 `cleanupLegacyOsSchedule`/`detectLegacyOsSchedule` 统一原语，源码彻底移除直接调用 `launchctl`/`crontab`。

## 0.2.0 (2026-12-27)

- 项目归属改为项目锚点（ADR-0187 D1）：git 仓库内归并到主仓库根（覆盖主仓/全部 worktree/子目录，submodule 独立），非 git 精确匹配 realpath 目录且不向上继承；采集授权、采集缓冲、候选/正式记忆作用域与注入匹配、夜间分批四处统一，项目级 denyCapture 同时检查 cwd 与锚点。
- 存量 worktree 数据在非只读生命周期点（会话启动、打开面板、非预检运行）自动幂等迁移到主仓库根：写盘前生成时间戳备份并写日志留痕，已删路径原样保留；doctor/status/--dry-run/context 保持严格只读。
- 调度实现收敛到 @zenone/pi-schedule：移除重复 launchctl/crontab 实现，OS 标签统一为 com.zenone.pi-schedule.pi-sleep-memory；夜间入口串联总控门 → 0600 私有调度环境 → 整理 → 运行摘要；接入 pi-schedule:discover；/sleep schedule 展示总控与凭证就绪度并支持注册/注销/同步/清除凭证。
- 审阅后底部状态栏即时联动刷新（面板内数据变更触发 onChanged，面板关闭兜底刷新）。
- 升级兼容：注册/注销时自动探测并清理 0.1.0 旧 label（默认 `com.zenone.pi-sleep-memory.nightly` 或配置自定义 label）的 plist 与旧 cron 标记块 `# BEGIN/END pi-sleep-memory-nightly`，`/sleep schedule` 显示旧版调度项提示；`/sleep schedule` 菜单计数与 6 项一致（夜间开关说明/返回概览可选中）；调度迁移在 `session_start` 也触发；凭证就绪度只认 0600 私有 env 文件（交互进程 env 仅提示）；项目锚点缓存加容量上限；存量迁移的配置读取移入 store 锁内。
- 审查修正（五）：夜间批量整理（`authorizedProjects`）改按原授权键目录做 `captureDecision`（同时检查该目录与锚点两层策略），修复 worktree/旧子目录的 `denyCapture` 在无 cwd 夜间路径被忽略的信任边界回归；存量迁移对「旧目录被项目级 denyCapture 收紧」的锚点不再授予采集授权（事件日志记录 `policyDenied` 计数）；`loadSleepTaskEnv` 透传 `deps.env`（与 `sleepEnvReadiness` 同口径）。
- 审查修正（四）：夜间入口在声明了 `apiKeyEnv`、但 0600 私有 env 文件不存在（从未同步凭证）时以 `no-env-file` 跳过并留痕（不再进入整理后落到 `credential-missing`）；`sleepDataRoot`/`sleepScheduleRoot` 改用 `@zenone/pi-schedule` 导出的 `defaultRoot({ home, env, plugin, envVar })`，不再自写一份路径推导。
- 审查修正（三）：新增的调度跳过原因（`schedule-gate-disabled`/`schedule-gate-unreadable`/`env-file-insecure`/`env-file-invalid`/`no-env-file`）补中文映射，`lastAttempt` 展示不再出现裸英文重复；设置页「项目策略」改用 `readEffectiveProjectPolicy` 与 `captureDecision` 同口径（cwd 与项目锚点双查），worktree 下不再出现「未禁用」与「关闭 (project-deny)」自相矛盾。
- 审查修正（二）：`/sleep schedule` 注册/移除系统任务前先渲染「正在…」进度帧再进入同步 OS 调用；调度总控与凭证就绪度缓存到 `refreshSchedule()`（`render()` 不再每帧同步读盘）；凭证摘要复用 pi-schedule 导出的 `describeTaskEnv`；打开面板存量迁移用例改为真实 worktree 数据与迁移结果断言（替换恒真断言）。
- 审查修正：项目锚点缓存改为进程内永久（不再 30s TTL 后在 TUI render/输入热路径同步 spawn git），面板打开与配置重载时预热 cwd 与所有已授权项目键的锚点；`--path-format=absolute` 不可用（git < 2.31）时退回相对 `--git-common-dir` 并 `log.warn`；存量迁移完成后写 `data/migrations.json` 标记，后续 `session_start`/开面板/运行 O(1) 短路；同步私有凭证时当前环境缺失的变量保留已保存旧值并回报 `preserved`。

## 0.1.0 (2026-12-20)

- 首个全 TypeScript 版本：显式项目采集授权、手动/夜间整理、候选与正式记忆审阅、中文 TUI 与设置、macOS 调度管理、中英文语言 bench。
- 设置页改为「配置整理模型」向导：合并端点/模型/协议/凭证变量；支持 Pi 模型选择与手动配置、凭证和本机代理目的地提示、本地预检与显式确认的合成样例测试（不含采集材料），显示「夜间尚未验证」，测试失败阻止应用；不保存实际 token。
- 运行详情与概览按本机时区显示时间；失败显示中文原因、响应诊断与可操作提示（如推理模型输出上限过小导致空响应）；运行元数据追加到有上限的 `logs/runs.jsonl`。手动整理显示阶段/项目进度并自动进入运行详情。
- 输出 token 上限默认改为自动（OpenAI 省略 `max_tokens`，Anthropic 回退 4096），设置页支持留空/`0` 恢复自动、64–8192 显式收紧。
- 新增有上限的诊断事件日志 `logs/events.jsonl`（run-start/model-request/model-response/model-test/run-end/config-saved，仅元数据/结构/耗时/用量）；响应解析支持 content 数组，并区分 `invalid-response-body`。
- 参考上游 `pi-sleep-agent` v0.8.31（MIT）的分层思路重建，不依赖 Python，不读取旧 `~/.sleep` 数据。

### 第二轮：记忆生命周期闭环与 Linux 调度（ADR-0185）

- **体检 `doctor`**（只读）：近似重复、矛盾候选（附 `supersede` 建议）、悬空取代指针、超出 120 条合并窗口的积压、按 `kind` 阈值的长期未重学候选、从未被服务候选、被多次服务却无回应的正式记忆、隔离区条目；阈值是代码内常量；CLI `doctor`、`/sleep doctor`、TUI 概览显示发现计数。
- **四个显式动作**：`refuse`（拒绝判定，记可选理由，判定未解除前不可再批准，`--clear` 解除）、`keep`（暂缓，默认 8 周，状态与正文不变）、`demote`（撤回正式记忆，记录保留、原候选回到待审）、`supersede`（只写生效时间窗与取代指针）；TUI 候选详情新增「暂缓 N 周」「拒绝判定（可记理由）」，正式记忆撤回后原候选回到待审。
- **注入记账**：正式记忆被注入时向 append-only 的 `data/served.jsonl` 追加 `{memoryId, at, sessionId}`，同会话同记忆只记一次；注入路径不重写整文件。
- **整理窗口与选择性归档**：每项目只给模型看最新 120 条材料，超窗条数显式报告（预检 + 体检 + 事件）；已有候选摘要（上限 120 条）回喂用于合并去重；结果携带 `pruned: {moved, archived_records, remaining}`，部分项目失败不排空缓冲。
- **跳过留痕与紧急度豁免**：每次夜间尝试写 `lastAttempt`（原因 + 门数）并累计连续跳过数，不改「上次整理」；门 = 记录下限 3 条（永不豁免）+ 最小间隔 6 小时（体检紧急度 ≥ 2 时可豁免）；`--min-urgency N` / `--no-doctor-gate` 恢复平坦策略。
- **双时钟、标签与注入增强**：材料明确写出日期才记 `eventAt`（未写出才留空，等于采集当日仍记）；整理模型可返回 1–4 个小写话题标签；注入块对长记忆只给开篇 + `[+N 字符 · show <id>]` 指针、每行带批准年龄与「所述状态已是 N 天前」、可按当前请求排序、`inject --topic/--query/--max/--full`。
- **隔离区**：提示注入/外泄形状进 `data/quarantine.jsonl`，只存脱敏与遮蔽具体目标后的限长摘录（原报文不落盘），含疑似敏感内容仍整条跳过；默认不自动释放，可人工删除。
- **重复偏好识别 `mine`**：同项目 ≥2 个不同会话、相似度达阈值的输入产出线索（无模型调用，只供参考）；采集记录新增会话标识。
- **弱化评测 `replay`**：`replay plan` 生成两臂对照计划文件到 `reports/`，`replay record` 记录人工结论（helps/hurts/tie）；不起子进程、不发模型调用。
- **Linux 调度**：cron 标记块（`# BEGIN/END pi-sleep-memory-nightly`）只读写自己的块，注册/注销/状态以 `crontab -l` 回读为准；远程会话仍拒绝，Windows 不纳入。`/sleep schedule` 在 Linux 本机同 macOS 语义。
- **审查修正（第二轮）**：所述时刻改为按条归属（模型可回报 `source` 材料序号；未指明/该材料未写日期即留空，不再整批盖上批次最新日期）；`already-ran-window` 这类窗口内重触发不再计入 `skipCount`、不覆盖 `lastAttempt`（健康夜间不再显示「连续跳过 2 次」）；暂缓窗口（默认 8 周）内的候选不再被候选保留期（默认 30 天）提前清理；`below-record-floor` / `too-soon` 补中文原因与提示、`lastAttempt` 展示也走中文译文；`cli keep` 的暂缓时刻按本地时区显示；`--min-urgency` 缺值报用法错误；`mine` 线索的 `score` 反映真实相似度；`served-ignored` 对个人全局记忆跨项目匹配重新学到；未来日期的所述时刻不再渲染负数天数。
- **审查修正**：标记块不成对（缺 `END`/多个 `BEGIN`）时拒绝注册并保留用户 crontab（`cron-block-malformed`），cron 命令里的路径 `%` 转义；保留期只清理未审候选，已批准/已拒绝记录保留（ADR-0185 D2，撤回仍能把原候选重开为待审）；`candidates`/`memories`/`state`/日志的读-改-写加跨进程互斥锁 `data/store.lock`（同进程可重入，拿不到锁大声失败 `store-locked`）；`quarantine.jsonl` 超过 256KB 按行裁剪到最近一半；`candidates-written` 事件改记真实接受数并补 `droppedSensitive`；`--min-urgency` 非法数值返回用法错误；全局记忆确认页与列表范围文案改为「所有项目」（与实现一致）。
- **审查修正（第三轮）**：macOS 注销改为先回读确认 `bootout` 生效再删 plist（失败时保留 plist 并报 `bootout-failed`），plist 缺失但 launchd 仍在加载时状态报 `unknown`（`detail: loaded-without-plist`）而不是「未注册」；`served.jsonl` 的追加也进 `store.lock`，避免裁剪期间的并发追加被快照覆盖；夜间窗口 `start === end` 不再注册任何系统任务（`invalid-window`），TUI 保存前拒绝该配置；`eventLagDays` 的变量名/注释改为它实际比较的批准日语义；概览的体检结果改为缓存，不再每次 `render()` 重算 `runDoctor`。
- **审查修正（第四轮）**：`context` 钩子的注入记账整段纳入边界（`recordServed` 抛错时记 `log.warn` 而不是穿出钩子），否则 Pi 只记错误并丢弃该次注入返回；敏感判定提到隔离判定之前（同时命中敌意形状与敏感内容仍整条跳过，不进隔离区）；TUI「拒绝判定」写盘失败在输入回调里就地显示原因，不再穿出按键处理；`describeRunReason` 补 `no-candidates` 中文映射；`reload()` 同时失效体检缓存；`localDay` 收拢到 `src/format.ts`；设计稿调度小节改为 macOS/Linux 已实现并补 `/sleep doctor` 命令示例。
- **运行上限自动推导（第五轮）**：`llm.maxInputChars` 与 `llm.callsPerNight` 默认改为 `0 = 自动`。单次输入上限按从 Pi 模型目录选模型时记录的 `llm.contextWindow` 推导（窗口 × 0.3 − 4000，夹 2000–100000；窗口未知回退 12000）；每晚调用上限按本次待整理项目数取值（夹 1–8）。设置页两项显示自动生效值，留空/`0`/`auto` 恢复自动，显式数字仍优先；`previewRun.callsRemaining` 用自动值，`run-start` 事件记录生效值及 `maxInputCharsAuto`/`callsPerNightAuto`。
- **审查修正（第六轮）**：`eventAt` 恢复「所述时刻等于采集当日也记录」（只有未写出才留空，按 ADR-0185 D5）；候选摘要外发前补 `sanitizeForModel` 脱敏（ADR-0183 D3）；TUI 确认回调改为先包 Promise 再执行，同步抛错也会被面板边界捕获；`run --dry-run` 未显式传 `--cwd` 时按所有已授权项目预检（不再被 `process.cwd()` 默认值锁到单项目）；体检「未重学/被服务无回应」文案显式写明仅基于留存采集材料（保留期短于 kind 阈值）；「外泄指令」启发式不再把「输出 token …」这类普通中文误判；`ensurePrivateDir` 不再改写已存在目录（避免把 `~/Library/LaunchAgents` 改成 0700）。
- **审查修正（第七轮）**：`addCandidates` 去重基线排除 `rejected`（被拒文本不再永久吞掉同项目相近新候选）；矛盾体检把带更正措辞的一条固定作为取代方（不再按钟点误判方向）；`cli` 取值参数缺值/后接 `--` 时返回用法错误（`--root` 不再静默回落默认数据目录）；WSL 环境按平台边界文档拒绝系统调度注册；TUI 手动整理确认页与运行详情显示超窗/剩余材料量；删除未使用的导出（`editCandidate`、`loadRegisteredSchedule`、`splitSentences`、`projectKey`）。
- **立即整理进度刷新（第八轮）**：模型调用等待期间按秒刷新 `等待：N/60 秒`，开启夜间候选质检时逐条回调并显示 `进度：候选质检 1/N · 项目 X/Y`；`RunProgress` 区分 `calling-model` / `quality-check` 两个阶段，TUI 用 1 秒 ticker 重绘（unref，不阻止退出）。单次整理仍只发起一次模型调用，材料逐条进度不可观测，未改变调用粒度。
- **候选忽略动作（第九轮）**：TUI 候选详情把「暂缓 8 周」改为「忽略一段时间」，点击后弹出周数输入（默认 8，可改 1–520 整数周），详情时间行改为「忽略至」，提示改为「已忽略 N 周」；底层 `keepUntil` 与 CLI `keep --weeks` 语义不变。`拒绝判定` 仍是持久否决（status=rejected），不是时间段忽略。
