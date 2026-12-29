# ADR-0187: 定时任务收拢到 meta 基础组件与用户级总控

- 状态：proposed
- 日期：2026-12-27
- 关系：延伸 ADR-0140（判定模型能力总控只管理开关，插件保留业务裁决权）与 ADR-0137（自包含插件包、可副本化）；修订 ADR-0183 D1/D4 的调度注册与环境注入语义

## 背景

仓库原本只有 `pi-sleep-memory` 一个插件使用系统定时任务（macOS LaunchAgent / Linux crontab 标记块），调度原语、状态回读、0600 落盘与凭证环境都写在该插件内部。需要让其它插件也能接入定时任务而不重复实现 OS 适配，同时提供一个像 `ui-decision` 那样的用户级总控入口，用于集中查看、暂停与卸载已登记的系统定时任务。

两处已实测的硬约束决定实现形态：

1. 定时任务在 Pi 退出后由 OS 唤醒**独立 Node 进程**，没有 Pi 事件总线；总控门必须是磁盘可直读的用户级状态。
2. 自包含物化包把 `@zenone/*` 拷进插件 `node_modules`，而 Node 24 原生 TS 剥离拒绝执行 `node_modules/` 下的 `.ts`（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），因此独立进程可用的运行时必须是 `.mjs` + `.d.ts`。

此外，launchd 与 cron 都不继承交互 shell 的凭证环境变量；把密钥直接写进 plist 或 crontab 行内会留下明文（crontab 还会出现在 `crontab -l` 等运维输出里）。

## 考虑过的选项

- **选项 A（采纳）**：`extensions/meta/pi-schedule/`（`@zenone/pi-schedule`）提供**用户级总控 + 跨平台调度原语**；每个任务仍是各自独立的 OS 注册项，OS 直接唤醒插件自己的入口。
- **选项 B（否决）**：中央常驻调度器（OS 只注册一个每分钟唤醒的 runner，由它读清单再拉起各插件子进程）。额外守护进程与生命周期/升级复杂度，且把故障域集中到单点。
- **选项 C（否决）**：总控放进 `ui-decision` 或 `pi-config`。`ui-decision` 语义是判定模型能力开关；`pi-config` 不携带 OS 调度语义，二者职责都不匹配。
- **选项 D（否决）**：把密钥写进 plist `EnvironmentVariables` 或 crontab 命令行。双平台两套机制且留下明文。
- **选项 E（否决）**：调度命令包一层登录 shell（`zsh -lc`）加载 `.zshrc`。隐式执行任意启动脚本、跨平台脆弱。

## 决策

### D1 项目锚点（sleep 同期修订 ADR-0182 D2）

`pi-sleep-memory` 的采集授权、采集缓冲、记忆作用域与夜间分批统一按**项目锚点**匹配：git 仓库内为主仓库根（`git rev-parse --path-format=absolute --git-common-dir` 的父目录；submodule 用自身顶层），非 git 为 `realpath` 归一后的精确目录，不向上继承父目录。项目级 `denyCapture` 同时检查当前目录与项目锚点，任一收紧即禁采。

### D2 双层模块形态与可副本化

`@zenone/pi-schedule` 分两层：**独立运行时层**是零外部依赖的 `.mjs` + `.d.ts`（总控门、私有调度环境、任务登记表、OS 调度原语），Pi 内扩展与 OS 唤醒的原生 Node 进程共用同一份；**Pi 总控扩展层**（`index.ts`）注册 `/schedule` 命令并打开面板，`ui.ts` 的 `collectTasks` 发出 `pi-schedule:discover` 事件收集任务描述。包声明 `piCopySafe: true`（无进程级可变单例、不长期持文件句柄、不独占 `globalThis`）。

与 AGENTS.md「所有扩展必须用 `@zenone/pi-config` 的 `createConfigStore<T>()`，禁止手写路径拼接与自造 deepMerge」的冲突裁决：独立运行时层在原生 Node 进程下不能 import `@zenone/*`（node_modules 内 TS 类型剥离限制），因此总控门/登记表/私有 env 自己维护用户级 `extensions-data` 路径、raw JSON 读写、原子写与 0600/0700 权限；该例外已登记在 `scripts/check-config-compliance.ts` 的 `EXEMPT_FILES`（同时门禁扫描范围覆盖 `.mjs`，避免豁免被静默绕过）。

### D3 用户级总控门、执行规则真相源与单次跳过（fail-closed）

用户级控制态只存在于 `~/.pi/agent/extensions-data/pi-schedule/config.json`（0600，仅人类交互或一次性迁移写，后台独立进程**只读**），项目级不参与读取或写入。控制态统一承载三件事，不触碰模型/保留期等业务参数：

1. **全局总闸 + 单任务三态开关**：每个任务处于「已启用」「**单次跳过**（记截止时刻 `skipUntil`，UTC ISO）」「持续停用」三态之一。`config.json` 缺失表示未设限制（允许）；损坏、权限异常或不可读时按 **fail-closed** 禁止（`schedule-gate-unreadable`）；停用返回 `schedule-gate-disabled`；未到期的单次跳过返回 `schedule-skipped-once`。
2. **闹钟式「单次跳过」周期语义**：`window` 任务跳过即将到来的整个窗口（若当前正在窗口内则跳过本次剩余触发点，截止至本窗口结束）；`calendar` 任务跳过即将到来的那一次触发槽位。独立进程只读比对 `now < skipUntil`，不修改 `config.json`（零并发写竞态，到期或电脑休眠错过窗口后均自动恢复）。修改执行规则时自动清除未到期的 `skipUntil` 并提示用户。
3. **执行规则真相源**：任务何时触发的**执行规则**（`window` / `calendar`）由 `pi-schedule` 统一持久化在 `config.json` 的 `rules` 中；插件仅在 `discover` 与登记时提供 `defaultSpec` 及 `allowedSpecKinds`（默认仅允许 `defaultSpec.kind`）。消费方运行期的窗口判定与 `windowKey` 均从 `@zenone/pi-schedule` 读取生效规则实时计算；若任务已注册 OS 调度，在 `/schedule` 修改规则后自动同步重注册 OS 调度项，同步失败时保留已保存规则并标记「待重新同步 OS」，由健康诊断高亮提示重试。旧版消费方（如 `pi-sleep-memory` 的 `config.schedule.{enabled,start,end}`）在非只读入口一次性幂等迁移（带 `.bak` 备份与日志）并收敛原有重复编辑入口。

### D4 跨平台 0600 私有调度环境

macOS 与 Linux 统一把凭证放在 `~/.pi/agent/extensions-data/pi-schedule/env/<taskId>.env`（目录 0700、文件 0600），plist 与 crontab 中零密钥明文。写入只在人类于本地 TUI 显式确认时发生（注册确认、同步当前环境凭证、清除凭证），后台运行与保存普通配置不静默抓取或写入。独立进程加载前校验权限，`(mode & 0o077) !== 0` 时拒绝加载并返回 `env-file-insecure`（fail-closed），不覆盖进程已传入的同名变量。

### D5 OS 调度原语与触发规格

统一由 `@zenone/pi-schedule` 封装 macOS LaunchAgent 与 Linux crontab 标记块（`# BEGIN/END pi-schedule:<taskId>`）的注册、注销、回读以及旧版 OS 调度项清理（`cleanupLegacyOsSchedule`，消除消费方裸调 `launchctl`/`crontab`）；OS 标签统一 `com.zenone.pi-schedule.<taskId>`。触发规格支持 `window`（窗口内按间隔尝试）与 `calendar`（每日/每周固定点）两类，不解析任意 cron 表达式。状态一律以系统回读为准；SSH 远程会话与 Windows/WSL 拒绝注册。

### D6 任务登记表、独立运行历史与 Master-Detail 总控面板

为隔离控制态与后台高频写入的故障域，磁盘数据拆为三份独立 0600 文件：

- `config.json`：控制态（总闸、三态开关、执行规则），后台进程只读；
- `registry.json`：任务元数据（`defaultSpec`、`allowedSpecKinds`、`entry`、`envNames`、`osLabel`、`osRegistered`）与最近 1 次快照 `lastRun`；
- `history/<taskId>.jsonl`：按任务独立的运行历史（最多保留最近 20 条，记录本机可展示的 UTC 时间、`trigger: 'scheduled' | 'manual'`、`status`、`reason`、`reasonText?`、`durationMs?` 及限长 ≤ 80 字的纯指标 `summary?`，严禁业务正文），不同任务零锁竞争，历史损坏不影响总控门或规则。

`/schedule` 面板采用 Master-Detail 两级主视图（恒定行数、纯横线边框、三行自解释页脚含 `? 帮助`、`Enter` 进详情/编辑与 `Space` 切开关严格分离、`Esc` 逐级返回并保留视图状态）：一级合并运行期 `discover` 与磁盘登记表，按单行展示状态、规则、下次/跳过至与上次结果；二级提供 `概览与运维` / `执行规则` / `运行记录` 三标签页。关闭启用态任务时，按 `Space` 弹出「只跳过下一次 / 以后都关闭」二选一；消费方自身调度页（如 `/sleep schedule`）收敛为只读摘要并引导至 `/schedule`。

### D7 插件侧的接入责任

消费方在独立入口启动时串联：`checkScheduleGate(taskId)` → `loadTaskEnv(taskId)` → `effectiveSpec` / 窗口校验 → 执行业务 → `recordTaskRun(taskId, …)`，并在任一环节失败或被跳过（含 `schedule-skipped-once`）时写入可读原因与纯指标摘要留痕。耗时操作对用户提供进度反馈，时间按本机时区展示，关键失败经日志留痕。

### D8 自定义 cron 审计引擎、仓库 lint 门禁与内嵌接入技能

为避免插件体系中散落绕过 `pi-schedule` 的裸 `crontab`/`launchctl` 或第三方 cron 库：

- `@zenone/pi-schedule` 内置可复用的纯 `.mjs` 审计引擎与 CLI（默认扫描当前目录，支持任意外部插件仓库），分两级报告：**ERROR**（直接调用 OS 调度命令、直接读写 OS 调度目录/plist 触发字段、依赖或导入第三方 cron 库、以及响应 `pi-schedule:discover` 却未调用 `checkScheduleGate` 或 `recordTaskRun` 的半接入）与 **WARN**（疑似超长周期 `setInterval` ≥ 10 分钟或 5 段式 cron 字面量），支持带理由的行内豁免 `// schedule-lint-ignore: <原因>`（空理由仍报错）；
- 本项目新增 `scripts/check-schedule-compliance.mjs` + `npm run lint:schedule` 并挂入 `npm run check`，业务插件零豁免通过；
- Pi 内提供 `/schedule audit [目录]` 只读子命令随时巡检当前工作区；
- 包内提供随插件安装的综合技能 `skills/pi-schedule/SKILL.md`（在 `package.json` 声明 `pi.skills`），覆盖新插件接入清单与存量自定义 cron 审计迁移流程。

## 权衡

选择「总控 + 原语」而非中央常驻调度器，换来无额外生命周期、任务故障域隔离与插件自主；代价是每个任务各自维护一份 OS 注册项，总控面板需合并磁盘登记表才能看见未加载插件。私有 env 文件让 plist/crontab 不含明文，代价是独立入口多一步显式加载，且权限一旦放宽必须 fail-closed。只支持 `window`/`calendar` 两类规格，复杂 cron 需求到来时需扩展而非绕过。

前提失效条件：若 Node 将来允许在 `node_modules` 内剥离 TS 类型，运行时层的 `.mjs` 约束可放开；若 Pi 提供跨进程常驻能力，中央调度器可重新评估；若 OS 调度器可直接引用受限权限文件，私有 env 形态可简化。

## 后果

- 正向：定时任务原语与总控单点收拢，新插件接入只需声明规格、入口与凭证变量名；`pi-sleep-memory` 不再重复实现 OS 适配；总控停用、凭证轮换与权限异常都可观察。
- 代价 / 已知限制：多一个 `meta` 包与用户级数据目录；总控面板依赖 OS 回读，状态无法确认时显示未知而非猜测；Windows/WSL 不开放注册。
- 验证方式：总控门缺失/损坏/禁用三分支单测；私有 env 0600 与宽松权限拒载单测；macOS/Linux 注入 `exec` 的注册/注销/回读与畸形 cron 块拒改单测；物化产物用原生 Node 24 导入 `api.mjs` 实测；`/schedule` 与 `/sleep schedule` headless TUI 渲染与按键测试。
- 人判项：判断某物化产物是否可离线运行时，以「原生 Node 能导入 `.mjs` 且无类型剥离报错」为准，不以本机能跑为准。
