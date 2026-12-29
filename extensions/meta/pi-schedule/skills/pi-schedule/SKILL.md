---
name: pi-schedule
description: 把插件接入 pi-schedule 定时任务总控（执行规则、闹钟式单次跳过、0600 私有凭证、运行历史），或用内置审计引擎巡检/迁移存量自定义 cron。当用户要求「新插件接入定时任务」「加一个定时调度」「巡检/清理自定义 cron」「把 cron 收口到 pi-schedule」时使用。
---

# pi-schedule 接入与巡检

`@zenone/pi-schedule` 是本仓所有系统定时任务的**用户级唯一总控**：统一保管执行规则（`window` / `calendar`）、三态运行开关（已启用 / 单次跳过 / 持续停用）、OS 调度项（macOS LaunchAgent / Linux crontab 标记块）、0600 私有调度环境与运行历史。业务插件不再直接调用 `launchctl` / `crontab`、不引入第三方 cron 库、不在 `/sleep settings` 之类业务面板里重复编辑夜间开关或窗口时间。

## 一、新插件接入清单

按以下顺序完成，任何一步缺失都会让 `/schedule` 面板显示 `[!]` 异常或审计报 ERROR（`half-integrated-task`）。

### 1. 声明默认执行规则与允许形态

- 插件只用 `defaultSpec` 表达**默认规则**（例如 `{ kind: 'window', start: '03:00', end: '06:00', intervalMinutes: 60 }`），它只是缺省值，**不是**真相源；真正的生效规则由 `effectiveTaskRule(taskId, { defaultSpec, allowedSpecKinds }, root)` 从控制态读取（持久化规则优先，非法/不允许形态回退默认）。
- `allowedSpecKinds` 声明本任务允许编辑的规则形态（默认仅 `[defaultSpec.kind]`）；不需要多形态就不要放宽，避免面板出现无意义的切换行。
- 不要解析任意 cron 表达式：只支持 `window`（窗口内按间隔尝试）与 `calendar`（每日/每周固定点）。

### 2. 凭证变量与静态环境隔离

- 只把**变量名**声明在 `envNames`；真实密钥值绝不写入 plist / crontab / `staticEnv`。
- `staticEnv` 只能放非密钥静态值（如 `PI_SLEEP_MEMORY_HOME`），且不得与 `envNames` 重名（注册期会被 `secret-in-static-env` 拒绝）。
- 凭证由总控面板显式确认后写入 `<root>/env/<taskId>.env`（目录 0700、文件 0600）；独立进程启动时用 `loadTaskEnv(taskId)` 加载。权限放宽时 `loadTaskEnv` 返回 `env-file-insecure` 并按 fail-closed 拒绝。
- 声明了 `envNames` 但私有 env 文件还未同步时，独立入口应以 `no-env-file` 跳过并留痕，而不是带着缺失凭证继续跑。

### 3. 响应任务发现协议（`pi-schedule:discover`）

- 在扩展加载期注册监听：
    ```ts
    pi.events?.on('pi-schedule:discover', (reply) => {
      reply({
        taskId, plugin, label, description,
        spec: defaultSpec, allowedSpecKinds: ['window'],
        envNames, osLabel, entry: { command: [...] },
        staticEnv, logDir,
      });
    });
    ```
- `taskId` 必须匹配 `SAFE_TASK_ID`（字母数字开头，仅允许 `.` `_` `-`，不可含 `..`），且在全局唯一（建议与插件名一致）。
- `osLabel` 用 `defaultOsLabel(taskId)`（`com.zenone.pi-schedule.<taskId>`），不要沿用旧 label。
- `entry.command` 是独立入口的完整 argv（`node` 路径 + CLI 路径 + `run --scheduled` 等），由总控在注册时构造 plist / crontab 触发。

### 4. 独立入口串联（不可跳步）

独立运行进程（launchd/cron 拉起的那个入口）必须按顺序：

1. **总控门**：`checkScheduleGate(taskId, root)`；被拒时按 `reason` 留痕（可能是 `schedule-gate-disabled` / `schedule-gate-unreadable` / `schedule-skipped-once` + `until`）。
2. **私有环境**：`loadTaskEnv(taskId, { root })`；失败/未同步（`env-file-insecure` / `env-file-invalid` / `no-env-file`）跳过并留痕。
3. **生效规则与窗口**：`effectiveTaskRule(...)` → `isInWindow(spec, now)` / `windowKeyFor(spec, now)` / `nextTriggerDate(spec, now)`，一律按本机时区解释。
4. **业务执行**。
5. **运行结果上报**：`recordTaskRun(taskId, { trigger: 'scheduled' | 'manual', status, reason, reasonText?, durationMs?, summary? })`。`summary` 只能是单行纯指标（限长 80 字，自动清洗换行），**严禁业务正文或密钥**。

只读入口（状态查询 / 体检 / 预检 / 上下文注入、`--dry-run`）**严格不写盘**：不触发配置迁移、不写控制态/运行历史。

### 5. 运行时与平台约束

- 独立入口必须能在**原生 Node 24**（无 tsx、无 `@zenone/*` 解析）下执行：入口与它 import 的模块用纯 `.mjs` / `.js` 或把依赖打进产物；审计脚本同理（零第三方依赖）。
- 平台仅支持 macOS（LaunchAgent）与 Linux（crontab 标记块）；Windows / WSL / SSH 远程会话在 `canManageSchedule` 处拒绝注册。
- OS 调度状态一律以系统回读为准（Mac 用 `launchctl print`，Linux 用 `crontab -l`），不缓存在内存里猜。
- 时间持久化用 UTC ISO，面向用户展示转成本机时区（`formatLocalTime` 等），禁止直接展示带 `Z` 的 ISO 串。
- 关键失败（总控门拦截、凭证异常、注册/注销失败、sync 失败）必须写日志，便于定位根因。

## 二、存量自定义 cron 巡检与迁移（SOP）

### 1. 扫描

- 仓库内门禁：`npm run lint:schedule`（扫本仓库，零豁免应通过）。
- 任意目录 / 外部插件仓库：
    ```bash
    node extensions/meta/pi-schedule/audit.mjs /path/to/plugins            # 人类可读
    node extensions/meta/pi-schedule/audit.mjs /path/to/plugins --json     # 机器可读
    node extensions/meta/pi-schedule/audit.mjs /path/to/plugins --error    # 有 ERROR 即退出码 1
    ```
- Pi 内：`/schedule audit [目录]`（只读，默认当前工作目录）。

### 2. 研判规则

| 级别  | 规则                         | 含义                                                                                                 |
| ----- | ---------------------------- | ---------------------------------------------------------------------------------------------------- |
| ERROR | `os-scheduler-command`       | 直接调用 `crontab` / `launchctl` / `schtasks` / `systemctl ... .timer` / `at`                        |
| ERROR | `os-scheduler-path-or-plist` | 直接构造/读写 `Library/LaunchAgents`、`StartCalendarInterval`、`StartInterval`、`/var/spool/cron` 等 |
| ERROR | `third-party-cron-library`   | 依赖或 import `node-cron` / `cron` / `node-schedule` / `croner` / `agenda` 等                        |
| ERROR | `half-integrated-task`       | 响应了 `pi-schedule:discover`，但插件目录内从未调用 `checkScheduleGate` 或 `recordTaskRun`           |
| WARN  | `long-interval-timer`        | `setInterval` 常量间隔 ≥ 10 分钟（短周期进度/心跳不报）                                              |
| WARN  | `cron-expression-literal`    | 5 段式 cron 表达式字面量                                                                             |

- 自动跳过：测试文件（`*.test.*` / `*.spec.*`）、`node_modules`、`.git`、`dist/build/coverage`、`.pi`、`tmp/temp/.scratch`、`extensions/meta/pi-schedule` 本体。
- 合法短定时器（UI 进度条、心跳、1 分钟内的轮询）不会命中 WARN；只有 ≥ 10 分钟的进程内定时器才提示接入总控。
- 迁移期确实需要临时保留的调用，用带**非空理由**的行内豁免：`// schedule-lint-ignore: <原因>`（`#` 注释同样支持）。空理由不生效。

### 3. 迁移与验证清单

- [ ] 把默认规则与 `allowedSpecKinds` 写进 `discover` 描述；旧业务设置里的重复开关/窗口字段删除或收敛为只读摘要 + `/schedule` 引导。
- [ ] 老配置一次性幂等迁移（写 `.bak` 备份 + 迁移日志 + 标记位），不覆盖 pi-schedule 已有显式选择；只读入口零写入。
- [ ] 独立入口按「总控门 → 私有 env → 生效规则 → 业务 → `recordTaskRun`」串联；`summary` 仅纯指标。
- [ ] 旧版 OS 调度项清理改调 `cleanupLegacyOsSchedule` 原语，业务插件源码中不再出现直接 `launchctl` / `crontab` 调用。
- [ ] 跑 `npm run lint:schedule` 无 ERROR；`/schedule` 面板该任务 `[!]` 异常为 0；`/schedule audit` 可在任意目录只读执行。
