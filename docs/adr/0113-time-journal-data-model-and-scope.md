# ADR-0113: 时间账本的数据模型、口径与导出作用域

- 状态：accepted
- 日期：2026-11-15
- 关系：修订 [ADR-0104](0104-analytics-export-artifacts.md) 的 `D7`（导出落点从"仅用户级、跨 cwd 统一"改为"默认用户级，项目级导出可显式锚 repoRoot"）
- 被修订：[ADR-0122](0122-time-journal-calendar-windows.md)（日历档 `window=W|M` / `view=period`）与 [ADR-0123](0123-time-journal-nonadditive-metrics.md)（不可加指标周期片内整段重算）部分扩展与修正本条 `D9` 的导出契约与口径——`D9` 原文保留不改，以两条新 ADR 为准

## 背景

pi 现在能回答"花了多少 token / 多少钱"（`session-analytics` 的用量快照、`usage` 条目），**不能回答"过去 N 天我把精力投在哪些项目、以什么形式投入"**。要补的不是又一个报表，而是一份**时间账本**。

定这份 ADR 前先核实了四组事实（都可复跑）：

1. **journal 已含足够的时间骨架**：每条 entry 有 ISO `timestamp`，assistant 消息带 `durationMs`（monotonic 响应总时长）与 `usage`，toolResult 带 `toolName`。近 7 天实测 23,558 条事件 / 914 条人类 prompt / 163 个 cwd，按 10 分钟 gap 聚类得 232 段、26.1 小时。
2. **但"人在不在场"完全不在 journal 里**：pi 原生只有 `input.source`（`interactive`/`rpc`/`extension`）与 `ctx.ui.onTerminalInput`（编辑器每次按键都会到扩展）能区分人与插件；焦点与滚屏只能来自 herdr（`pane_focused` / `pane.scroll_changed`），而 herdr **不存历史**。
3. **按 cwd 归国会碎成渣**：近 30 天 529 个 cwd 只对应 14 个 git 仓库，508 个非 git cwd 绝大多数是 `/var/folders/.../pi-clone-test-wt-*` 这类测试临时目录。本仓 6 个 worktree 各自持有独立 `.pi`。
4. **pi 有官方可观测契约但未接线**：`@earendil-works/pi-telemetry` 提供 span/metric 契约、参考实现与适配器一致性测试套件，`pi-ai` 依赖它并定义 `AI_TELEMETRY_SCHEMA`；但 `pi-coding-agent` **不依赖它、也不传 telemetry context**，实际全程走 NOOP——**能复用词汇，拿不到数据**。

外部同类（WakaTime 的 Claude Code / Codex 插件、`vibetime`、`claude-activity`）要么上传到外部平台，要么只做摘要热力图，**没有本地的人/Agent 双轨时间段视图**。

性能也先量过：按键处理器 0.10 µs/次；一整天（288k 按键聚合成 480 桶 + 2,000 点事件）9.3 ms CPU / 50 KB；全量历史回填 ≈240 MB/s（1,177 MB ≈ 5 s）。

## 考虑过的选项

- **全事件流**（每次按键一行）：被否决——一天约 28 万行，写入量与隐私面都变差，而 episode 的合并粒度本就是分钟级，秒级无收益。
- **span 开闭记法**（采集期就闭合区间）：被否决——崩溃会留悬挂 span，参数被写死在 span 里无法事后重算。
- **单轨 episode 为主键**（人的在场段当骨架，Agent 挂在上面）：被否决——长程自主 Agent（`goal`/`loop`/auto-continue）下骨架断裂，会造出 `human=0` 的怪 episode，或让"介入次数"虚高。
- **按项目分账本**（每仓库一份，全局时合并）：被否决——herdr 事件跨 pane/跨仓库、回填要扫全部 sessions、worktree 归属有歧义，并引入"孤儿数据 / 同一事件写两处"。
- **配置只读用户层**：被否决——理由是"worktree 各自有 `.pi`"，但仓规早已规定仓库级配置锚 `repoRoot`；用"只读用户层"绕过是把工具问题当原则问题。
- **缺 `durationMs` 时用墙上时间退化并标注精度**：被否决——不兼容老会话，缺失就记 `NULL`；仅新会话缺失时落 `gen_missing` 让契约违反可见。
- **在 CSV 序列化层中和公式注入**（前置 `'`）：被否决——会破坏"同一份快照在 CSV/HTML 里逐值相等"。
- **只对齐 `pi-telemetry` 词汇、不实现契约**：被否决——它是 pi 官方的观测契约，按官方接口实现才是正确标准。
- **新增第五个 `episodes.csv`**：被否决——四件套是仓规写死的产物集合，加文件属基础设施改造；episode 靠 `key` 编码即可机读重建。
- **接 WakaTime / 云端**：出界——本地优先是本设计的前提，接外部等于把"口径可事后重算"交给别人的服务端。

## 决策

### D1 采集层用「分钟桶 + 点事件」混合模型

高频信号（唯一高频的是按键）进分钟桶，键 `(minute, cwd, writer)`，值 `{keys, scroll, output}` **分列计数**；离散语义事件（`prompt`/`appr`/`tool`/`gen`/`focus`/`scroll`/`agent_status`）逐条落点事件。事件类型是**封闭集**，无 `other` 兜底，加类型必须升 `v`。时钟统一 epoch ms。

判据：桶里**不得**出现合成后的"在场"布尔——多信号在采集期合并即违反 D3。

### D2 单一全局账本 + per-writer 分片 + journal 可回填

raw log 只有一份（用户级），项目只是**过滤维度**，不是数据分割。日志按 writer 分片（`events-<writer>.jsonl`），单一写者因此不需要锁/并发协商。历史回填**只依赖 journal**（≈5 s 全量），不依赖采集器存活。

判据：删掉采集器后仍能从 journal 重建出人 prompt / 工具 / 生成跨度（只是丢掉 keystroke/focus/scroll）。

### D3 人 / Agent 双轨不合并，派生期取并集

`human 区间集` = union(keystroke, focus, scroll, approval-window)，gap 默认 10 min；`agent 区间集` = union(gen span, tool span, `agent_status=working`)，gap 默认 60 s。两者互不折算。派生层给每段打 **mode**：`driving` / `supervising` / `autonomous` / `reviewing` / `idle-suspect`。三个计数口径互不冒充：`human episodes` / `agent runs` / `agent turns`。

判据：长程自主段必须计入 `agent runs`，且**不得**增加人的"介入次数"。

### D4 项目两级归并，三桶全部可见

一级 = git 仓库根（`git rev-parse --path-format=absolute --git-common-dir` 的父目录；**不得**用 `--show-toplevel`，worktree 内会返回 worktree 自身），二级 = worktree/cwd。归并在**派生期**发生（raw 只存 cwd，故改规则可重算历史）。三个桶在报告里都可见：`named`、`__noise__`（命中噪声规则）、`__ungrouped__`（非 git 且未登记）。

判据：`__noise__` 与 `__ungrouped__` 的占比必须出现在导出里（静默吞掉未记账精力是不可接受的）。

### D5 配置三层，仓库级锚 repoRoot

用户级（全局阈值 `gaps`、噪声规则默认集）/ **仓库级**（归并策略、`nonGit` 登记表覆盖，锚 `repoRoot`）/ 可选目录级（纯偏好，需显式声明 `// config-scope: session-cwd`）。登记表进 `pi-state` 的 user scope，与阈值规则分开。

判据：在 worktree 内与主仓库内读到的仓库级配置必须相同。

### D6 herdr 订阅为主 + snapshot 恢复 + 轮询降级

接入深度：`events.subscribe` 为主，`session.snapshot` 只做 bootstrap/恢复，订阅失败回退 10 s 轮询，再失败退化为纯 pi 信号。实测事件率 ~9/min（28 pane 安静期），不构成写盘压力。`pane.scroll_changed` 是**滚动位置变化**（`offset_from_bottom > 0` 才算翻看），不是输出变化。焦点是 server 全局单值、事件不携带 client 身份，**herdr 没有任何"人已离开"信号** → "有焦点但人离开"由派生层用 `idle-suspect` 判定。

判据（诚实边界）：**无 herdr 时"读输出/审视"时间结构上不可见**，只能落 `idle-suspect`；低估的绝对量无 ground truth，不得在报告里虚构百分比。

### D7 Agent 侧投入 = 生成跨度 ∪ 工具耗时（并集，非相加）

并行工具调用与流式生成会重叠，相加会凭空造出时间。token/cost 作附注，次数只作旁证。维度按工具名 / skill / 模型三层，**不按子 agent 拆**（子 agent 调用已计入父 tool span）。不兼容老会话：缺 `durationMs` 即 `NULL`，仅新会话缺失时落 `gen_missing` 可见事件。

判据：同一段时间内 `agent 分钟数` 不得超过墙上时间。

### D8 派生层实现官方 `pi-telemetry` 契约（T1），但受三条约束

约束：① **presence 采样不进契约**——官方只有 span / counter / upDownCounter / histogram，无采样原语，故 keystroke/focus/scroll 的分钟桶仍用 D1 的自有格式；② **自有命名空间** `pi.tj.*`，**不冒用** `pi.ai.*`（那是 `pi-ai` 的领域，事后重建却发同名 span 会让消费者误判），但字段名与单位对齐（`stop`/`usage.*`/`cost.total`；ms/USD/token）；③ raw 分层不变，适配器只作用于派生层的内存表示，持久化仍由我们写盘（不使用 `InMemoryTelemetryContext`）。

判据：`createTelemetryAdapterConformance`（`@earendil-works/pi-telemetry/testing`）通过。

**撤回的假设**：曾以为"pi 未来接线 telemetry 我们自动升级"——实测 `ExtensionAPI` 无任何 telemetry 注入点，pi 未来的适配器不会路由到扩展。本决策的实得只有"官方一致语义 + 免费一致性测试"。

### D9 导出一致性与作用域

- 导出**严格四件套**（`daily.csv` / `breakdown.csv` / `run-meta.json` / `index.html`）；episode 明细用 `view=episode` + `key=<date>#<seq>#<project>#<mode>` + `metric=start_ms/end_ms/human_ms/agent_ms` 编码，**不新增第五个文件**。
- `scannedAt`（窗口锚定时刻）与 `exportedAt`（按键时刻）是两件事，不得合并；`fingerprint = sha256(JSON.stringify({daily, breakdown}))` 且必须出现在 `index.html`。
- 导出函数**不得**接受"当前视图/窗口"参数：全量快照 = 7/30/90 × 全部 view 的合法 metric。
    > 2026-11-22 更新：窗口集已扩为 `7/30/90/W/M`（[ADR-0122](0122-time-journal-calendar-windows.md) `D2`），且 `episodes` / `human_episodes` / `agent_runs` / `projects` 是**不可加指标**、必须在周期片内整段重算（[ADR-0123](0123-time-journal-nonadditive-metrics.md) `D1`）。本行原文保留，实施以两条新 ADR 为准。
- **作用域**：默认全局（用户级 `exports/`）；项目级导出显式触发且锚 **`repoRoot`**（非 cwd——本仓 6 个 worktree 的 `.pi` 独立，锚 cwd 会把同一份全局账本的导出散成多份互不相见的目录）。两个落点各自保留 20 份。
- 写前探测目标是否被 git 忽略；不被忽略则**警告但照写**，并记 `run-meta.json` 的 `gitIgnored: false`。
- 导出时把 home 前缀替换为 `~/`（`index.html` 是可分享语义的产物，否则每份都带用户名与完整目录结构）；raw 仍存绝对路径。

判据：同样数据 → 逐字节相同的 CSV；`index.html` 与 CSV 逐值相等（含标签规范化后的值）。

### D10 隐私与保留

keystroke 只落时间戳与计数（不落内容）；prompt 只落 `len` + `src`；工具只落 `name`/`ms`/`err`（**不落参数**，`bash` 的 command 会直接泄密）；会话标题落 `session_info.name`（来自 journal 既有条目，非新增采集）并**无差别进 HTML 与 CSV**，但入快照前规范化开头的 `= + - @ TAB CR`（防公式注入，同时保住 CSV/HTML 逐值相等），`run-meta.json` 记 `labelNormalized` 与原始长度。raw **永久保留** + 提供 `purge`（**不做自动裁剪**：自动裁剪会造成"按天精度不同"的隐性断层，趋势图会出现假拐点）。开关 `PI_TIMEJOURNAL=off`，测试沙箱默认关闭。目录 `0700`、文件 `0600`。

判据：`purge --before <date>` 后目标日期不再出现在报告里；`PI_TIMEJOURNAL=off` 时不产生任何新落盘。

## 权衡

选择"分钟粒度的双轨区间集 + 派生期归并"，放弃的是：秒级精度（无用）、"时间归属单一真相"（人和 Agent 的时间本来会重叠，强行归一必然谎报）、以及"完全准确的个人时间账本"这个承诺（见下）。

前提失效条件：

- **不开 pi 的时间在账本里是空白**，且 VS Code / 浏览器里的时间永远采不到（herdr 也看不见）。这是"pi 相关精力账"，不是个人时间账。
- **无 herdr 时**"读输出/审视"不可见（D6 已作为诚实边界写死，不得粉饰）。
- 语义层（"从 entry 到语义"的循环）在两个 observability 成员间各留一份，**漂移风险靠约定而非编译器**保证。

## 后果

- 正向：能得到"某项目某段 = 我推着做 / 它自己跑 / 我在读输出"的时间分解，且口径可事后重算（raw 永久保留 + 归一化派生期）。
- 代价 / 已知限制：
    - 采集器只在 pi 进程内（C1），持久收集依赖 pi 在跑；跨终端只覆盖 herdr 能看见的 pane。
    - 会话标题默认随导出外流（选择了无差别导出），分享 `index.html` 等于分享标题；规范化只消除公式注入，不消除信息泄漏。
    - `purge` 只删本地 raw，已导出的 `exports/` 需手工删。
    - 每次修订都由测量驱动，未实测的环节（herdr 高峰期事件率、server 挂起耗时）已在调研文档的"未验证清单"里登记，不得当作结论引用。
- 验证方式：
    - `npx vitest run test/vitest/extensions/pi-time-journal-*`（按键 → 注入 `exportsRoot` 走真实写盘 → 回显路径即磁盘那份）
    - `CI=true bash test/e2e/scripts/run-e2e.sh --ext pi-time-journal`（真实按键 → 四件套齐全、`daily.csv` 127 行、`run-meta.json` 字段、指纹出现在 `index.html`、HTML 无外部请求）
    - `npm run lint:adr` / `lint:tui` / `lint:config:anchor`

## 实现契约（非决策，指针）

事件字段与桶结构、派生类型、导出列定义、config 形状与验收用例的逐条清单，见本地工作区
`.scratch/pi-time-journal/spec.md`（`.scratch/` 被 gitignore，故不进仓）。实现落地后，其稳定部分应迁入
`extensions/observability/AGENTS.md` 的实现细则节（与 `session-analytics` 同位置）。

## 修订记录

只追加，不改写已有条目：

- 2026-11-15 初版：`D1`–`D10` 由 `.scratch/pi-time-journal/` 的 9 张决策票收敛。
- 2026-11-17 D8 依赖形态补正（ADR 评审 P1）：实测 `@earendil-works/pi-telemetry` **不是 pi 运行时提供的包**
  （`pi-coding-agent` 不依赖它、jiti 别名表里也没有它），安装态下从扩展目录向上解析不到 —— 静态 import 会让
  `/time-journal export` 抛 `MODULE_NOT_FOUND`（npm 也不会为 `file:` 软链依赖安装 peer/普通依赖，故
  「在扩展 package.json 声明依赖」这条修法无效，已实测）。改为**动态加载 + fail-open**：契约实现移入
  `derive/telemetry-contract.ts`（静态依赖该包），由 `derive/telemetry.ts` 动态 import；取不到时记一条 warn
  并降级为「只算聚合值」，`run-meta.json` 的 `telemetry.contract` / `conformance` 如实写 `unavailable`
  （不再自称 `passed`）。判据不变：契约包可用时一致性套件通过。
- 2026-11-22 D9 被两条 ADR 扩展/修正（指针，不改本条论证）：[ADR-0122](0122-time-journal-calendar-windows.md) 新增日历档
  （`window=W|M` + `view=period`，日历档不进 `daily.csv`，127 行不变量与 `date` 列语义均不变；导出 horizon 由 90 天扩到
  8 个自然月，同日新增回填 horizon 同源）；[ADR-0123](0123-time-journal-nonadditive-metrics.md) 修正 `daily.csv` 口径——
  `episodes` / `human_episodes` / `agent_runs` / `projects` 是**不可加指标**，改为按周期片整段重算、跨边界段按段起点归属，
  跨午夜重复计数（±3%，见 ADR-0123 背景第 1 条）随该修正一并消除。同条 `D9` 里
  「全量快照 = 7/30/90 × 全部 view 的合法 metric」这句也已被扩展：全量快照现在是 `7/30/90/W/M × 各自合法 view`，
  其中 `W/M` 的产物只落 `breakdown.csv`（`view=period`）。
