# ADR-0189: 审查循环恢复点：显式恢复、分支作用域与不重放旧报告

- 状态：accepted
- 日期：2026-12-27
- 关系：延伸 ADR-0136（循环修复的 `main`/`branch` 两模式）与 ADR-0146（报告、判定与轮次上限）；修订 ADR-0147 D4（以显式 `/review resume` 取代「不提供从第 N 轮续跑」，仍不做自动重试）；沿用 ADR-0147 D1 的失败落点与 D5 的报告 `outcome` 四值；不改变 ADR-0135 的 fix 交接与 ADR-0106 的目标降级
- ⚠️ **部分被修订**（2026-12-29）：D1/D2/D4 针对 `stopReason: error` 增补「同分支冷却退避重试（`30s → 60s`，2 次，按 `Esc` 中止）」与恢复点可选字段 `branchLeafId`——审查轮遇 `infra-error` 自动回主线时，主线补写副本记录失败旁支叶子 id；`/review resume` 对带 `branchLeafId` 的 `reviewing(N)` 恢复点默认跳回原旁支发短续跑提示（保住已读上下文），节点不可达时自动降级新起旁支重审。`aborted` 与 `fixing(N)` 语义不变。

## 背景

循环修复（`runLoopFixingReview`）由命令处理器内的循环驱动：每轮在 `executeReview` 里经 `navigateTree(firstUserMessage.id)` 进入新审查旁支、发出审查提示词，等待模型回合结束后由代码解析阻塞结论；判定阻塞则把审查报告原文注入修复回合（`main` 模式先 `navigateTree(originId)` 回主线，`branch` 模式就地修复）。用 Esc 中止回合、或模型服务/网络等基础设施故障时，循环以 `aborted` / `infra-error` 退出，已跑轮次、策略快照与当前阶段只活在闭包与模块变量里，用户只能从第 1 轮重新冷读。需要一条显式恢复路径，同时满足「不误认、不误覆盖、无额外副作用」。

三个 pi 运行时事实约束了方案边界：

1. **`/continue` 只续模型回合，不是续循环**。它由 continue 插件发送隐形 custom 消息（空内容、`display: false`、`triggerTurn: true`），pi-journal 将其从模型请求滤掉；不携带 review 的轮次/上限/目标/模式，review 循环早已退出。
2. **事件钩子拿不到循环所需的导航能力**。`turn_end` / `agent_settled` 等事件收到的 `ExtensionContext` 没有 `navigateTree` / `waitForIdle`，只有命令处理器的 `ExtensionCommandContext` 有；循环下一步必须导航（`main` 模式回主线交接、每轮审查另起新旁支），故恢复入口必须是命令。
3. **assistant 输出格式不能充当触发或归属信号**。`analyzeBlocking` 是 fail-open（无结论词时 `blocking: false`）；被 Esc 打断的残文会作为独立 assistant 消息落盘，续写是另一条新消息；fix 交接逐字内嵌审查报告（含结论词与 `[P1]` 行），普通对话引用报告即可命中格式。以「任意消息 + 格式」驱动循环会在闲聊里误触发修复或错误收敛。

另外，会话 entry 会原样复制到 `/fork`、`/clone` 的新会话（仅 `sessionId` 变化）；`/tree` 可回到旧旁支让本应失效的恢复点重新可见；ADR-0147 D1 的基础设施故障自动回主线会让原审查旁支上的状态从主线不可见（D2 的落点补写规则处理）。

## 考虑过的选项

- **选项 A（采纳）**：新增显式命令 `/review resume`；恢复点作为 append-only custom entry 写当前分支，按当前分支读取、绑定 `sessionId` 与工作区身份、按 `runId` 全会话最新终态遮蔽；恢复从不重放旧报告，而是重审当前工作区或按预算直接收尾。
- **选项 B（否决）**：用 `/continue` 或任意消息后的输出格式自动推进。否决：① `/continue` 不承载循环状态且不保证存在/不被同名命令挤掉；② 事件钩子无导航能力，无法维护「每轮新旁支」与 `main` 回主线；③ 格式解析 fail-open 且 fix 交接内嵌报告，误触发代价高；④ `main` 模式中止后主线上下文没有审查 rubric，普通续写产不出合规审查报告。
- **选项 C（否决）**：只按 `sessionId` 或当前分支存一份全局点，不绑定身份、不做终态遮蔽、不校验 schema。否决：`/fork`、`/clone` 复制条目会误认；`/tree` 回旧旁支会让已收敛/已放弃的循环复活；旧版本条目缺字段会静默按错语义恢复。
- **选项 D（否决）**：重放旧修复报告或采信被中止残文；每次恢复重新读策略配置。否决：被中止的修复未完成，旧报告不能当已修复结果；残文不是完整报告；中途改配置等于让恢复后的循环与中止前不是同一个循环。
- **选项 E（否决）**：普通 `/review` 遇可恢复点时静默覆盖或自动续跑。否决：静默丢弃用户可能想要的恢复点；自动续跑违背「无副作用」——用户发 `/review` 可能就是想重开。

## 决策

### D1 唯一恢复触发是显式命令 `/review resume`

`/review resume` 是唯一会推进遗留循环状态的入口：不接受额外参数，要求交互模式（`ctx.hasUI`）；只在循环正在进行（`reviewLoopInProgress`）时按守卫拒绝。因中止而残留的活跃审查状态（如审查旁支上的 active 状态）不算进行中的循环——恢复入口接管它，先清除残留状态再继续，不要求用户先 `/end-review`，也不能被 `/review` 的「已在审查中」守卫挡住。不做自动重试；任意用户消息（含 `/continue`）后的模型输出只做普通对话，不改变恢复点、状态栏、审查旁支或报告。

判据：存在可恢复恢复点时发送任意非 `/review resume` 消息并让模型输出含结论词/`[Pn]` 的文本，上述状态均无变化；中止留在旁支（active 状态仍在）时 `/review resume` 不被「已在审查中」挡住并可重做该轮；循环运行中 `/review resume` 被拒。

### D2 恢复点契约与分支作用域

恢复点是 append-only 的会话 custom entry `review-loop-state`（不参与 LLM 上下文），schema 带版本号 `v: 1`，条目无删除与 TTL：

| 字段                                          | 取值 / 约束                                                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `runId`                                       | 循环起点（第一轮审查提示词发出前）生成一次，恢复沿用同一值；报告条目共用                                                                         |
| `status`                                      | `reviewing` / `fixing` / `finished`                                                                                                              |
| `pass`                                        | 当前轮次 N                                                                                                                                       |
| `profileId`、`mode`                           | 审查方案与修复落点模式（`main` / `branch`）                                                                                                      |
| `target`、`extraInstruction`                  | 审查目标与附加指令，恢复时原样还原、不重弹选择器                                                                                                 |
| `maxPasses`、`blockingLevels`                 | 策略快照，恢复后不随当前配置漂移                                                                                                                 |
| `originId`                                    | 本轮审查的返回目标条目 id：`main` 为当轮起点叶子，`branch` 为循环起点叶子                                                                        |
| `sessionId`、`cwd`、`repoRoot`                | 身份绑定，任一不符即拒绝恢复                                                                                                                     |
| `branch`、`headSha`                           | 分支名不符即拒绝；`headSha` 变化只提示；无提交仓库可缺省 `headSha`                                                                               |
| `passes`                                      | 已完成轮次的累计记录；审查阶段不含 N，修复阶段含 N                                                                                               |
| `targetDegrades`、`branchLabels`、`remaining` | 已完成轮次的累计事实（目标降级、旁支标签、最后一次审查的未修复阻塞条目原文）；审查阶段不含第 N 轮未完成事实                                      |
| `resumedCount`                                | 成功进入循环的恢复次数                                                                                                                           |
| `savedAt`                                     | 写入时的 UTC ISO；面向用户显示时转本机时区                                                                                                       |
| `finishReason`、`failureDetail`               | 仅 `finished` 可带；`finishReason` 取 `converged` / `not-converged` / `abandoned`（这是恢复点终态值，不是报告 `outcome` 枚举；放弃不产生新报告） |

读取只认当前分支（`getBranch()` 倒序取最新），不做跨分支回溯。写入时机：

1. 进入审查旁支后、发出审查提示词前写 `reviewing(N)`（`passes` 等不含 N 的未完成事实）；
2. 判定阻塞后、发出修复提示词前写 `fixing(N)`（`passes` 含 N）：`main` 模式在 `navigateTree(originId)` 回到主线并清理审查状态之后，`branch` 模式就地写在本轮旁支；
3. 正常终态（`converged` / `not-converged`）在落点分支写 `finished`（带 `finishReason`）。

**基础设施故障的落点补写**：ADR-0147 D1 让基础设施故障自动返回主线。若导航成功落在与当前最新恢复点不同的分支（例如从审查旁支回到主线），在落点分支追加一条同 payload 语义的当前最新阶段恢复点副本（`reviewing(N)` 或 `fixing(N)`，保持 `status`/`pass`/`originId`/累计事实；若该轮尚无恢复点则复制上一条有效恢复点，没有则无副本），使主线成为唯一读取基准；导航被取消、失败或未发生时不补写。补写后 `/review resume` 与提示在主线仍成立。

> **修订注记（2026-12-29）**：schema `v: 1` 增加向后兼容的可选字段 `branchLeafId?: string`（非空字符串）。当审查轮已发出审查提示词且因 `infra-error` 自动返回主线时，主线补写的 `reviewing(N)` 恢复点副本顺带记录返回前的审查旁支叶子条目 id（仅非 user / 非 `custom_message` 节点，确保 `navigateTree` 精准落位不回退到 parent）。`fixing(N)` 与 `aborted` 不写 `branchLeafId`。

判据：恢复点绝不落在非当前分支；`main` 修复中断的 `fixing(N)` 在主线可读，`branch` 修复中断的 `fixing(N)` 在本轮旁支可读；基础设施故障自动回主线后，主线叶子可读到对应 `reviewing(N)` / `fixing(N)` 副本并被 `/review resume` 接受；恢复点不出现在模型请求上下文中。

### D3 身份绑定、校验顺序与终态遮蔽

`/review resume` 按固定顺序校验，任一不通过则拒绝并说明具体原因：

1. 无 UI 沿用既有守卫；循环正在进行则拒绝；
2. 当前分支无 `review-loop-state`；
3. schema 版本不支持或字段残缺/非法；
4. `sessionId` 与当前会话不符；
5. `cwd` / `repoRoot` 不符；
6. `profileId` 与当前 `lastProfileId` 不符；
7. 同一 `runId` 在整会话 `getEntries()` 的最新状态已是 `finished`；
8. 分支名已变；
9. `originId` 条目在会话中不存在。

`headSha` 变化不拒绝，只提示「将按当前工作区继续复审」；`target` 与 `extraInstruction` 从恢复点原样还原。

**有效可恢复点**指通过上述 2–9 全部校验（HEAD 漂移不阻止）的当前分支最新条目。普通 `/review` 与启动提示只在存在有效可恢复点时拦路/提示；任一校验不通过的点（含 `/fork`、`/clone` 复制来的 `sessionId` 不符点，以及 cwd/repo、方案、终态、分支、起点不匹配）对它们视同不存在（忽略、不拦路、不提示）；显式 `/review resume` 才给出具体拒绝原因。

`sessionId` 绑定同时是运行期防线：模块级循环/审查状态在 `session_start` 检测到会话变化时重置；每次写恢复点、终态或报告前再次核对 `sessionId`，不符则本地循环静默中止，不向新会话写任何条目。单会话同时只允许一个循环。

判据：每种不匹配都有稳定拒绝文案且不修改会话；fork 副本上普通 `/review` 行为与干净会话一致；`/tree` 回到带旧 `reviewing` 条目的旁支后，若同 `runId` 已有终态，`/review resume` 仍拒绝；运行中切换会话后新会话不出现旧循环的恢复点或报告。

### D4 恢复只重审当前工作区，从不重放旧报告，预算不刷新

- **从 `reviewing(N)` 恢复**：清除残留审查状态后重做第 N 轮审查，不采信被中止残文，累计 `passes` 不重复计 N；返回目标使用恢复点 `originId`（`main` 为当轮起点、`branch` 为循环起点）。第 N 轮的目标降级与旁支标签按本次重做重新生成，不重复累加。
- **从 `fixing(N)` 恢复**：若 `N < maxPasses`，按当前工作区重审为第 N+1 轮——不把旧修复回合文本或旧审查报告当作结论，也不要求旧修复已跑完；`main` 模式以恢复执行时的当前叶子作为本轮起点，`branch` 模式仍以恢复点保存的循环起点作为返回目标。若 `N = maxPasses`，直接按预算收尾 `not-converged`（不发新审查提示词、不伪造第 N+1 轮、不增加模型请求），报告与 `finished` 写当前分支，落点沿用 `not-converged` 不主动导航的规则。

> **修订注记（2026-12-29）**：当 `reviewing(N)` 恢复点带有 `branchLeafId`（仅由审查轮 `infra-error` 自动回主线写入）时，`/review resume` 优先 `navigateTree(branchLeafId, { summarize: false })` 回到原审查旁支，重挂活跃审查状态与 `reviewing(N)` 恢复点，并发送短续跑提示（Pi 会自动跳过 `stopReason: error` 消息、完整保留该旁支已完成的工具调用与代码阅读上下文），避免重新冷读 200K+ 上下文。若 `branchLeafId` 节点已不可达或导航失败，记录 warn 日志并自动降级为新起旁支重审第 N 轮；`aborted` 留下的无 `branchLeafId` 恢复点与 `fixing(N)` 维持原语义不变。

恢复后的循环沿用恢复点中的 `maxPasses` / `blockingLevels` 快照、`mode`、`target` 与 `extraInstruction`，不因当前配置文件变化漂移，也不重置已用轮次。不做工作区 diff 指纹：`branch` 变化拒绝、`headSha` 变化仅提示，恢复即按当前工作区重新审查。

恢复后的最终报告沿用同一 `runId` 合并累计 `passes`；`LoopReportData` 增加可选 `runId`、`resumedCount`、`resumable`（旧条目缺字段仍可渲染）。旧 `aborted` / `infra-error` 报告保留不删；`resumable: true` 仅表示收尾时留下了有效恢复点，其展开态提示 `/review resume`；`resumedCount > 0` 时展开态显示已恢复次数；摘要行布局不变。

判据：`fixing(N)` 恢复不会把旧修复回复当成第 N+1 轮审查结果；`fixing(maxPasses)` 恢复不产生新的模型请求；恢复报告的 `passes` 连续且不重复计数；恢复期间修改配置文件不改变本次循环的上限/阻断等级。

### D5 终态、放弃与普通入口互斥

正常收敛/未收敛在当前落点分支写 `finished`。`/end-review` 在成功结束当前审查并落回主线之后，把该循环（若存在恢复点）写成 `finished(abandoned)`，防止 `/tree` 回到旧旁支复活；导航/总结被取消或失败时不作废恢复点。普通 `/review` 检测到当前会话存在有效可恢复点时拒绝静默覆盖，并提示两条出路：`/review resume` 继续，或 `/review <target> --fresh` 放弃并重开；`/review setting` 不受此拦路。`--fresh` 是 `/review` 的布尔标志，只在真正开始新循环时才把旧点写 `finished(abandoned)`（打开选择器后取消不作废）；`/review resume --fresh` 视为非法用法。命令帮助（选择器 `?` 与无 UI 文本帮助）列出 `resume`。

判据：有效可恢复点上直接 `/review <target>` 不启动新循环；`--fresh` 后旧点不可恢复；`/end-review` 成功退出后从 `/tree` 回到审查分支执行 `/review resume` 被终态遮蔽拒绝；`/end-review` 取消时恢复点仍可恢复。

### D6 提示、日志与可观测

中止或基础设施故障收尾通知只在当前分支存在有效可恢复点时附带 `/review resume` 提示；`session_start`（启动、`/reload`、恢复会话）检测到匹配的有效可恢复点时只提示一行，不自动执行、不设置状态栏或 widget。恢复点写入、故障回主线补写、拒绝原因（含具体不匹配字段）、恢复决策（重做第 N 轮 / 重审为第 N+1 轮 / 预算耗尽直接收尾）、放弃作废与会话切换写前校验失败均经插件 logger 记录（`log.info` / `log.warn`），持久化时间字段用 UTC ISO。

判据：重启/`/reload` 后能看到一行提示但循环不自动开始；上述关键节点在 review 插件日志文件中可检索到对应记录。

## 权衡

选择显式命令与分支作用域，放弃的是「打断后随便说句话就能自动接上」的顺手感；换来的是不会在闲聊、续写残文或引用报告时误触发循环，也不会因跨会话复制与 `/tree` 回退产生误认。代价是用户必须记住 `/review resume`，恢复点只存在于当前分支，`/fork` 副本必须回原会话才能恢复。

接受恢复点持久化成本的理由（承接 ADR-0147 选项 E 的挂账）：写入量与轮次上限线性有界（每轮最多一条阶段恢复点，收尾最多一条终态条目，无删除与 TTL），并已复用 `/review` 的既有身份与分支校验；跨会话是否仍有效的风险由 D3 固定校验顺序逐项拒绝兜住。收益是打断后无需重来整轮冷读审查。

前提失效条件：若 pi 未来向事件钩子暴露与命令上下文等价的导航能力，且存在内核级、跨插件稳定的「回合续跑」标记，可重新评估自动恢复；若会话存储不再保持分支作用域或 fork 复制语义变化，D2/D3 的读取与绑定规则需同步；若 review 循环移出命令上下文，D1 的入口形态需重定。

## 后果

- 正向：Esc 中止或基础设施故障后可显式续跑，不必从第 1 轮重新冷读；恢复语义固定为「重审当前工作区」，不产生假的修复结论；fork/clone、`/tree` 回退、HEAD/分支变化与中途改配置都有明确且可审计的处理。
- 代价 / 已知限制：恢复点 append-only 留在会话 JSONL 中，无删除/TTL；跨会话 fork 无法恢复，只能重新 `/review`；`fixing(maxPasses)` 恢复不补跑审查而是直接判未收敛；分支名变化直接拒绝恢复；恢复不检查工作区是否有额外改动，只以 `headSha` 提示告知变化；重做某轮时旧被中止旁支可能保留同名轮次标签（`/tree` 可见同名旁支），恢复报告只列有效轮次标签。
- 验证方式：`npm test` 覆盖恢复点 schema/校验顺序/拒绝文案、`reviewing`/`fixing` 恢复语义、基础设施故障回主线后的恢复点可见性、预算耗尽、报告合并、入口互斥与 `--fresh`/`/end-review` 作废、fork/clone 与 `/tree` 终态遮蔽、会话切换写前校验；`CI=true bash test/e2e/scripts/run-e2e.sh --ext review` 用真实 pi + mock LLM 验证 Esc 后 `/review resume`、修复中断后重审、fork 拒绝与 `/reload` 提示；检查 `review_<日期>.log` 中恢复点写入/补写/拒绝/恢复决策记录。
- 人判项：提示文案是否足够让用户知道当前处于「可恢复」而非「已结束」状态，需要在真实 TUI 中人工确认一次；「是否应该允许自动续跑」属于产品取舍，换执行者时以 D1 与选项 B 的理由为准，不因实现方便而改动。

## 修订记录

- 2026-12-29 部分修订 D1/D2/D4：针对 `stopReason: error` 增加同分支冷却退避原地重试（`30s → 60s`，2 次，按 `Esc` 中止）；恢复点 `v: 1` 新增可选字段 `branchLeafId`，审查轮因 `infra-error` 自动回主线时记录失败旁支叶子，`/review resume` 默认跳回原旁支继续审查（节点不可达时降级新起旁支）。
