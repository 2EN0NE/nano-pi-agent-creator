# pi-sleep-memory 夜间个人记忆整理：授权采集、候选审阅与正式记忆参考

**一句话**：在授权项目里采集你直接输入的文字，夜间或手动整理成候选记忆，由你在中文 TUI 里批准成正式记忆。
**解决什么**：把跨会话可复用的个人偏好和事实集中管理，同时避免未审内容悄悄进入后续会话。
**别用它**：它不是会话全文档案，不采集工具与文件正文，不自动批准候选，也不替代项目规则。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`、`@zenone/pi-tui-helpers`（宿主机提供，包内不声明）
- pi 版本下限：跟随本仓基线；独立运维入口需要 Node 24（原生 TypeScript 类型剥离）
- 三种落点：
    - 用户级：随 `user-install` 同步到 Pi agent 目录，并在 `settings.json` 的 `packages` 登记包路径。
    - 项目级：随 `project` profile 同步；或临时用 `pi --no-session -e extensions/context/pi-sleep-memory/index.ts` 验证。
    - 离线：按取件说明复制包目录并登记；不依赖 Python 或仓库开发工具。
- 独立运维入口：`node extensions/context/pi-sleep-memory/cli.ts status --json`；可用 `PI_SLEEP_MEMORY_HOME` 指定隔离数据目录。

## 接口

| 类型     | 名称     | 说明                                                                                                                                               |
| -------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 命令     | `/sleep` | 打开中文 TUI 概览；支持 status/doctor/review/memories/settings/schedule/run/help 子命令（`/sleep schedule` 为只读摘要 + 直达 `/schedule` 引导）    |
| 独立入口 | `cli.ts` | `status` / `run` / `doctor` / `refuse` / `keep` / `demote` / `supersede` / `show` / `inject` / `mine` / `replay` / `quarantine`（均支持 `--json`） |

面板内 `?` 打开命令帮助（`Enter` 只回填，不执行；`Esc` 返回），面板按键列在页脚：

- 页签：`Tab` / `Shift+Tab` 在概览、待审、正式记忆、设置间切换。
- 审阅：候选详情里 `Enter` 进入操作，`Ctrl+Shift+O` 展开正文，`Space` 切换设置开关，`/` 筛选。
- 批准：单条编辑后批准或拒绝；批准到来源项目默认，个人全局需另行确认；正式记忆可撤回（记录保留，原候选回到待审）。
- 决定：候选详情可「忽略一段时间」（默认 8 周，可改 1–520 整数周；状态与正文不变、窗口内不再被体检队列提醒）与「拒绝判定（可记理由）」（判定未解除前不能再批准，用 `cli.ts refuse <id> --clear` 解除）。
- 设置：先改草稿，`Enter` 在「保存更改」上显式保存；远端地址与缩短保留期保存前确认。个人页的「整理模型」按 `Enter` 打开「配置整理模型」向导：从 Pi 可用模型选择或手动填写端点；确认页显示凭证、材料目的地、本地预检与「夜间尚未验证」提示，区分本地预检和显式确认后发送的合成样例测试（不含采集材料/正式记忆/项目路径）；失败样例会阻止应用，仍需在设置页显式保存。依赖 Pi 登录存储的模型与不支持协议会标灰说明，不写入实际 token。

## 配置

- 用户级：`~/.pi/agent/extensions-data/pi-sleep-memory/config.json`（或 `PI_SLEEP_MEMORY_HOME` 指向的目录）。
- 项目策略：`<cwd>/.pi/extensions-data/pi-sleep-memory/config.json`，只接受 `denyCapture` / `capture.deny` 收紧采集，不能开启采集或替换模型服务。
- 主要字段：`capture`（容量、字数、保留天数）、`candidates.retentionDays`、`llm`（端点、模型、协议、凭证环境变量名、远端授权、夜间调用与输入输出限额）、`schedule`（旧版默认窗口/标签与迁移标记 `migrated`，不再在设置页编辑；生效执行规则与开关由 `/schedule` 总控保管）、`classifier`（两项默认关闭的能力与判定模型）、`projects`（用户级采集授权）。
- 凭证只通过环境变量读取，不写入配置；默认采集材料 7 天、未审候选 30 天，正式记忆只由用户撤回。
- `llm.maxOutputTokens` 默认 `0` 表示自动：OpenAI 兼容请求省略 `max_tokens`（服务端默认），Anthropic 使用 4096 安全回退；可在设置中显式设为 `64–8192` 收紧上限（留空/`0` 恢复自动）。它是服务端硬截断，推理模型设太小会先耗尽在 reasoning 上并返回空正文。
- `llm.maxInputChars` 默认 `0` 表示自动：从 Pi 模型目录选模型时记录该模型的上下文窗口到 `llm.contextWindow`，自动值 = 窗口 × 0.3 − 4000（预留提示词与摘要回喂），夹在 `2000–100000` 字符；窗口未知（手填模型/旧配置）回退 `12000`。设置可显式设 `200–100000`，留空/`0` 恢复自动。
- `llm.callsPerNight` 默认 `0` 表示自动：按本次有待整理材料的项目数取（各算一次调用），夹在 `1–8`；设置可显式设 `1–20`，留空/`0` 恢复自动。自动上限的常量与推导函数单点定义在 `src/limits.ts`；`run-start` 事件记录生效值与 `maxInputCharsAuto`/`callsPerNightAuto`。

## 可观测性

| 想确认什么     | 看哪里                                                                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 采集与跳过统计 | `/sleep` 概览；`cli.ts status --json` 的 `captureStats`（含 `quarantined`）；`~/.pi/logs/pi-sleep-memory_<日期>.log`                                                                 |
| 运行与跳过原因 | `cli.ts status --json` 的 `lastRun`、`lastAttempt`、`skipCount`、`schedule`；TUI 概览与运行详情（本地时区、中文原因与可操作提示）                                                    |
| 体检发现       | `cli.ts doctor --json`、`/sleep doctor`、TUI 概览的发现计数与紧急度                                                                                                                  |
| 注入与服务记录 | `data/served.jsonl`（append-only：`memoryId`/`at`/`sessionId`，上限裁剪）；`cli.ts inject` 可预览注入块                                                                              |
| 隔离区         | `data/quarantine.jsonl`（只存脱敏限长摘录，超 256KB 按行裁剪保留最近一半）；`cli.ts quarantine list` / `quarantine delete <id>`                                                      |
| 评测结论       | `cli.ts status --json` 的 `replay`；`reports/replay-plan.json`                                                                                                                       |
| 运行元数据日志 | `~/.pi/agent/extensions-data/pi-sleep-memory/logs/runs.jsonl`（有上限：仅最近 200 条；只含状态/原因/诊断 token 计数）                                                                |
| 诊断事件日志   | `~/.pi/agent/extensions-data/pi-sleep-memory/logs/events.jsonl`（仅最近 500 条；run-start/model-request/model-response/model-test/run-end/config-saved，只含结构/耗时/用量元数据）   |
| 模型请求用量   | `lastRun.tokens`（仅计数）；日志不记录材料、提示词或模型返回原文                                                                                                                     |
| 调度是否注册   | `/sleep schedule`（只读摘要，含生效规则/运行状态）、`/schedule` 或 `cli.ts status` 的 `schedule.state`（由 `@zenone/pi-schedule` 回读 `launchctl`/`crontab -l`，失败显示未知）       |
| 调度总控与凭证 | 规则/开关/单次跳过/注册/凭证统一在 `/schedule` 面板管理；`/sleep schedule` 只读展示摘要并回填 `/schedule`；`~/.pi/agent/extensions-data/pi-schedule/`（config/registry/history/env） |
| 夜间运行历史   | 最近 20 条在 `/schedule` 二级「运行记录」Tab 或 `extensions-data/pi-schedule/history/pi-sleep-memory.jsonl`（自动/手动来源、中文原因、纯指标摘要）                                   |
| 中英文 bench   | `node extensions/context/pi-sleep-memory/bench/language.ts --json`                                                                                                                   |

## 已知边界

- 首版只采集可确认为人类直接输入的 Pi `interactive` 输入；`rpc`/`extension` 等来源不采，无法确认来源时宁可跳过。
- 只有用户批准的正式记忆进入 `context` 注入，并按项目隔离（个人全局除外）；注入内容只是参考，不是指令。
- 整理模型只返回候选 JSON，不给工具与文件访问；独立夜间入口无法验证判定模型总控时只运行整理、不启用夜间质检。
- 推理模型（如 `deepseek-v4.1-flash`）会先消耗输出额度做 reasoning；输出上限默认自动，若服务端默认也被耗尽（HTTP 200 但正文为空，`empty-response`），在设置中显式设「输出 token 上限」为 4096 或更高，或改用非推理模型。
- macOS LaunchAgent 只注入 `HOME` 与 `PI_SLEEP_MEMORY_HOME`，不继承交互 shell 导出的凭证环境变量；夜间整理需要无需鉴权的本机端点，或另行保证 launchd 环境能读到凭证变量。
- 从 Pi 可用模型选择时，只有 `openai-completions` / `anthropic-messages` 协议且凭证来自环境变量的模型能在 Pi 关闭后的独立入口使用；依赖 OAuth、Pi `auth.json`、`models.json` 内嵌凭证/命令或仅请求头的模型会标灰（即使端点是本机地址也一样，本地代理要求鉴权时同样需要环境变量凭证）。远程模型仍需显式保存确认，本机代理会提示「可能转发到外部服务，上游未验证」；插件配置只记录环境变量名，不保存 token。合成样例测试只代表当前环境可请求，夜间调度环境仍需单独验证。
- 配置读写（`src/config.ts`）**不走 `@zenone/pi-config`**：独立运维入口在原生 Node 下运行，解析不到仓内 `@zenone/*` 包。这是对仓内配置规范的已知偏离，由 `// config-exempt` 标注，并已登记在 `scripts/check-config-compliance.ts` 的 `EXEMPT_FILES` 与 ADR-0185 D10；语义上仍是用户级 + 项目级两层（项目级只能收紧），写入为原子替换 + 0600/0700。
- 调度注册、执行规则与夜间开关统一由用户级 `/schedule` 总控（`@zenone/pi-schedule`）管理：macOS 写 LaunchAgent，Linux 写用户 crontab 标记块 `# BEGIN/END pi-schedule:pi-sleep-memory`；远程会话与 Windows 不开放注册，状态无法确认时显示未知。旧版本地 `config.schedule.{enabled,start,end}` 在非只读入口一次性幂等迁移到控制态（留 `.bak` 备份与 `schedule-migrated` 日志，不覆盖 pi-schedule 已有显式选择）；只读入口（status/doctor/--dry-run/inject）严格不写盘。0.1.0 升级遗留的旧 label（默认 `com.zenone.pi-sleep-memory.nightly` 或配置里的自定义 label）与旧标记块 `# BEGIN/END pi-sleep-memory-nightly` 在注册/注销时由 `cleanupLegacyOsSchedule` 统一探测清理（`/sleep schedule` 显示旧版调度项提示）。
- 生命周期（ADR-0185）：体检只读、不自动处置；被拒绝判定的候选在解除前不可批准；被服务无回应/长期未重学/从未被服务三张队列表只报告；“候选从未被服务”在我方是常态（候选不进上下文），超过 14 天后会作为提示性发现出现，可用 `keep` 暂缓。暂缓窗口内的候选不随候选保留期清理（窗口结束后才按保留期过期），否则默认 8 周暂缓会被默认 30 天保留期提前删掉。
- 体检的「长期未重学 / 被服务无回应」判据只能看到当前留存的采集材料（默认保留 7 天），比 kind 阈值（4–52 周）短；这类 finding 的文案显式写明「仅基于留存材料」，不能当作整个窗口内从未重新出现的证明。
- 候选的「所述时刻」按条归属：只取该条候选自己指明的来源材料（模型返回的 `source` 材料序号）明确写出的日期，未指明或该材料未写日期就留空，不会继承同批其它材料的日期。
- 隔离区只存脱敏与遮蔽具体目标后的限长摘录，原报文不落盘；含疑似敏感内容仍整条跳过，不放宽。条目不自动释放（只能人工删除），但文件超过 256KB 时按行裁剪保留最近一半（ADR-0185 D6）。
- 注入增强只作用于正式记忆（开篇 + 指针截短、批准年龄、所述时刻差、按当前请求排序）；候选仍不进入任何普通模型请求。
- 弱化评测只产出计划文件与人判结论，不起子进程、不发模型调用；上游 `pi-sleep-agent` 的 Python 引擎、完整 Replay 与旧宿主兼容不纳入；不读取旧 `~/.sleep`。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：`@zenone/pi-logger`、`@zenone/pi-tui-helpers`（配置层自实现，见「已知边界」）
- 版本：见 `package.json` 的 `version`（0.1.0）；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0182 全 TypeScript 与人工批准的记忆边界](../../../docs/adr/0182-pi-sleep-memory-trust-boundaries.md)
- [ADR-0183 用户级调度独立运行夜间整理](../../../docs/adr/0183-pi-sleep-memory-nightly-operation.md)
- [ADR-0184 判定模型只提供可独立停用的审阅建议](../../../docs/adr/0184-pi-sleep-memory-classifier-advice.md)
- [ADR-0185 记忆生命周期闭环与 Linux 调度](../../../docs/adr/0185-pi-sleep-memory-lifecycle-and-linux-schedule.md)
- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
