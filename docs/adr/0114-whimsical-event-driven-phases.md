# ADR-0114: whimsical 工作提示改为事件驱动的当下状态相

- 状态：accepted（2026-11-14 落地，实施期勘误见修订记录）
- 日期：2026-11-14
- 关系：延伸 ADR-0108（隐形 marker 由中央 handler 摘除）同一「消费 pi 事件」主题；不取代任何既有 ADR
- ⚠️ **部分被修订**（2026-12-12，ADR-0154）：D2 的命令对象从「**第一个 token**」改为「动词 + 形状受限的子命令词」（`cd /x && npm test` 不再显示 `cd`）。D2 的原意（对象必须收敛、不把 bash 参数里的凭证送进 TUI）保留，改的只是收敛规则。规则细目以 ADR-0154 D1 及其「裁决注记」为准，本条不复述。
- ⚠️ **部分被修订**（2026-12-12，ADR-0155）：D4 的「**不使用**状态栏作为第二展示位」收窄为「第二展示位只放分支级、跨轮稳定的状态，瞬时相仍只在 working 行」；widget 与 header/footer 的禁令不变。D4 的原意（不为自己说不了的东西编文案、不为瞬时态开第二展示位）保留。规则细目以 ADR-0155 D1/D5 为准，本条不复述。
- ⚠️ **部分被修订**（2026-12-20，ADR-0178，ADR-0178 仍 proposed，采纳后生效）：收回 ADR-0155 对 D4 的例外，D4 禁令恢复原文；本条 D5（状态不落盘）不受影响，ADR-0155 D5 随该条一并失效。

## 背景

`whimsical` 在 streaming 期间用 `setWorkingMessage` 改写 pi 的 working 行。它的文案库是 4 维 × 3 档 × 5 句 = 60 句，选句由 `pickWorstDimension()`（取 z-score 绝对值最大的维度）决定。可核查的现状事实：

1. **四维全是会话统计量，与「当下在干什么」正交**：`thinkingSteps`（累计思考块数）、`userQuestions`（累计提问数）、`toolTypesUsed`（用过**几种**工具）、`avgTurnsPerQuestion`（`turn_end / input` 派生比率，分母只在提问时增长，会来回跳）。
2. 后果是**因果脱钩**：正在执行 `bash: npm test` 时，屏幕显示什么由「提问数比历史均值高 2σ」决定，于是冒出「马拉松模式进行中」。
3. **60 句里没有一句含具体对象**（工具名 / 文件名 / 命令 / 错误 / 轮次 / 耗时）。
4. `toolTypesUsed-*` 三档措辞（「一把螺丝刀搞定」/「十八般武艺全上」）描述的是整场会话的工具**种类数**，不是正在用的那个工具。

同时 pi 侧的能力与边界（决定本决策可行域）：

- `setWorkingMessage` 的生效条件是 `activeStatusIndicator?.kind === 'working'`——compaction 与自动重试期间 pi 会换成自己的 indicator，此时写入被**静默忽略**。
- `agent_end` 就 `clearStatusIndicator("working")`，而带 `aborted` 的 `agent_settled` 在其**之后**触发 → 想在 `agent_settled` 里写「被你按住了」永远没有展示位；且 pi 自己在 abort 时已把 `Operation aborted` 写进流式块与 pending tool 块（红块）。
- workflow 子 agent 由 `createAgentSession` 在**独立 session** 运行，其工具调用不打到主 session 的扩展事件总线；TUI 下 `streamToolUpdates = !ctx.hasUI` 为假，走 `setWidget` 面板，连 `tool_execution_update` 都没有 → **能看到「派活」，看不到里面**。
- working 行由 `StatusIndicator.renderInBorder` 单行渲染：`super.render(width + 2)[1]` 只取第一行再 `truncateToWidth`，长文本**被尾部裁掉而非换行**。

## 考虑过的选项

- **选项 A（采纳）：纯事件驱动状态机**——原生事件派生「当下相」，相 + 收敛过的对象决定文案。
- **选项 B：保留 σ 选维，只把 60 句措辞改得更贴切**。否决——根因是因果脱钩而非措辞；改词后仍会在「跑 bash 时显示提问数异常」的句子上复发。
- **选项 C：双层（相定家族 + σ 只做染色 / 稀有变体）**。否决——σ 的语义（相对历史异常）与「当下」正交，当调味必然出现「某些时刻莫名冒出一句不相干的话」，正是本 ADR 要消除的现象；且要多维护一整套历史统计与恢复链路。
- **选项 D：把 `pi-eventlog` 的事实流水当实时数据源**。否决——事实写入点在 `agent_settled` 与各插件动作点，落盘时 working 行已隐藏；实时读 journal 同样只能看到上一轮。
- **选项 E：另开一个状态栏 key 展示常驻摘要**（含 abort 事后回显）。否决——abort 已有红块表达；状态栏已被 goal / custom-compact / permission-gate / sandbox / rate-limiter / org 六个插件占 key；把瞬时信息钉进常驻位会在任务结束后继续挂着变成噪声。
- **选项 F：`slow` 用 `tool_execution_end.durationMs`**。否决——工具跑 3 分钟时，有用的时刻是第 20 秒；结束时再报「磨了 180 秒」是废话。

## 决策

### D1 选句判据只能是「当下相」，不得是历史统计量

文案由单一当前状态 `{phase, object}` 决定。**禁止**任何以会话累计量、派生比率或相对历史均值的统计量（z-score / σ）作为选句依据——包括「取最大异常维」这类间接用法。判据：给定同一串事件序列，选出的句子只依赖事件本身与随机种子，不依赖磁盘上任何历史文件。

### D2 相集合为六相加两个边界相，对象必须收敛

主相：`消化` / `想` / `说` / `准备动手` / `动手`（内部按工具族细分）/ `派活`。
边界相：`出岔子`（工具 `isError`）/ `磨太久`（执行超阈值）。

原草案里的 `等你`（`ui_prompt_start`）**已删除**：fullscreen 下 working 行嵌在 editor 里
（`setEditorWorkingStatusIndicator`），而 `showSelector` 会先 `editorContainer.clear()`，
整行在对话框期间不可见。见修订记录。

对象只允许四种收敛形式：命令的**第一个 token**、文件的 **basename**、workflow 的**模式名**、真实**秒数**。禁止整条命令、绝对路径、错误正文。

理由之一是可读性（working 行尾部会被裁掉，信息量必须前置），之二是不把 `bash` 参数里的凭证送进 TUI。

### D3 刷新纪律：key 变则急换，key 不变不刷

刷新键是「相 + 工具族」。key 变化立即刷新；key 不变**不刷新**（一轮里连跑 5 个 `read` 不得每跑一次就换句）；同一 key 持续超过 5s 才在同一族内慢换，且排除上一句。

`message_update` 每 token 触发，**只允许在 `assistantMessageEvent.type` 变化时处理**，不得逐帧处理。

### D4 展示位边界：不为自己说不了的东西编文案

只为**执行期**的相编文案。compaction / 自动重试期间 pi 自己的 indicator 占线（写入被忽略），abort 时 indicator 已消失——这三态**不编句子**，不设「隐藏文案」等无效兜底。不使用状态栏、widget、header/footer 作为第二展示位。

### D5 状态不落盘

相纯派生自事件，不写入任何历史或中间态文件。`/reload` 发生在任务中途时相会丢，退回 pi 默认 working 文案，直到下一个事件接管。不为这条代价保留 fs 读写与恢复链路。

### D6 负面语义中性化，不染色

工具报错（`isError`）与执行超长各有独立文案族，措辞为中性调侃，颜色保持既有 accent，**不使用**错误色 / 警告色——这条线是装饰性的，染色会被读成系统故障，而多数 `isError` 只是「没匹配到」。耗时要带真实秒数，因为 tool 结果块不显示时长，这是纯增量信息。

### D7 超长判定用执行期定时器，不用 `durationMs`

`动手` 相开始时记下起点并起一个阈值定时器，到期若仍在同一工具执行中即切 `slow` 并继续递增秒数；工具结束 / agent 结束 / 会话关闭必须清掉定时器。

### D8 「派活」独立成相，且只声称派了

`workflow` 工具的调用独立成相。文案可以声称「派出去了 / 派的是什么模式 / 派了多久」，**不得**声称子 agent 的进度或内部活动——那不在本 session 的事件总线里。

## 权衡

选择「只反映当下、不落盘、不占第二展示位」，放弃了三样东西：跨会话的「今天第几个会话」这类稀有变体、`/reload` 中途的状态连续性、以及任务结束后的事后回显。三者都是为了装饰性文本而引入持久化或额外展示位，与简洁优先冲突。

此选择在两种前提下会失效：① pi 把 working 行改成多行渲染（尾部截断的约束消失，对象可以更长）；② pi 事件总线开始暴露子 agent 内部活动（`派活` 相可以升级为「派活 + 进度」）。

## 后果

- 正向：屏幕上的字第一次与屏幕外正在发生的事对齐；`派活` 与 `耗时` 补上了 pi 界面本来没有的信息（长任务期间原本 60 句里没有任何一句能说明「我在等子 agent」）。
- 代价 / 已知限制：`/reload` 中途丢相；abort、compaction、自动重试、工具内对话框四态永久沉默；用户机上历史 `sessions.json` 成为孤儿文件（不主动删用户数据）；`派活` 只能说到「派了」，说不到进度。
- 验证方式：
    - `npm test` 中 `describeTool` 表驱动（含空 args、带目录路径、超长 MCP 工具名、非字符串 args）、状态机相序列（含 key 不变不刷、假时钟验 `slow` 定时器）、文案池不变量（12 key 全覆盖 / 槽数匹配 / 渲染后 `visibleWidth ≤ 28` / 无双宽 emoji）、`pickMessage` 不连续重复。
    - `CI=true bash test/e2e/scripts/run-e2e.sh --ext whimsical`：真实 pi + mock-llm，断言日志中相序列顺序（`digest → speak → ready → tool.bash`）与 `phase=failed`。**不靠屏幕文本**。
    - 日志口径：每次切相 `debug`，仅相变化 `info`，字段 `phase` / `obj` / `rendered` / `turn` → `.pi/logs/whimsical_*.log`。

## 修订记录

只追加，不改写已有条目：

- 2026-11-14 实施期勘误（宽度预算）：草案在「决策」与工单里写的整句上限 `visibleWidth ≤ 16` **不可成立**——对象上限 12 列 + 中文措辞（半年都带「第 N 轮」）最短的合规句也有 17 列。实测 48 句全部超限。改为 **28**（实测最宽 25，留 3 列余量）。这条是草案算错，不是 pi 行为变化。
- 2026-11-14 实施期删相（`等你`）：`ui_prompt_start` 在默认 fullscreen 下**没有展示位**。证据链：`showWorkingStatusIndicator` 先试 `setEditorWorkingStatusIndicator`（fullscreen 下返回 true，indicator 嵌进 editor 边框）→ `showSelector` 执行 `editorContainer.clear()` 再挂选择器 → 该行随 editor 一起消失。故按 D4「不为自己说不了的东西编文案」删除该相。**若将来切到 `tuiMode: "regular"`**，indicator 走的是独立的 `statusContainer`（不在 editorContainer 里），这一相可以复活。
- 2026-11-14 实施期勘误（D3 的适用面）：pi 里「一次 assistant 消息 = 一个 turn」，于是串行工具调用**天然一轮一个**，`turn_start` 会重置相——D3 的「同族不刷」实际只对**单个 assistant 消息里并发多个工具调用**生效。e2e 因此改锁「每个 turn 都从 `digest` 起跑」，「同族不刷」由 vitest 的状态机测试覆盖。
- 2026-12-12 提案（D2）→ **通过**（2026-12-12 裁决，ADR-0154 转 accepted）：见 **ADR-0154**。提案内容：对象收敛规则改为「动词 + 形状受限的子命令词」（动因：首 token 规则在 `cd <dir> && <cmd>` 形态下让对象恒为 `cd`，占掉唯一信息位）。提案不推翻 D2 的安全理由（不把 bash 参数里的凭证送进 TUI），改用形状白名单而非枚举。**规则细目（跳过列表、白名单字符、宽度阈值）以 ADR-0154 D1/D2 为准，本条不复述**——复述必然与它漂移。结局回填约定：ADR-0154 结案时（通过 / 否决）在本条行首补 `→ 通过` / `→ 否决`；否决则同时删除头部的 ADR-0154 ⚠️ 行。
- 2026-12-12 提案（D4）→ **通过**（2026-12-12 裁决，ADR-0155 转 accepted）：见 **ADR-0155**。提案内容：D4 的「不使用第二展示位」收窄为「第二展示位只放分支级、跨轮稳定的状态」，只解禁状态栏，widget 与 header/footer 的禁令不变。**规则细目以 ADR-0155 D1/D5 为准，本条不复述。**结局回填约定同上：ADR-0155 结案时（通过 / 否决）在本条行首补结局；否决则同时删除头部的 ADR-0155 ⚠️ 行。
