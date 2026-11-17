# ADR-0076: session-analytics 只统计 tool/skill，命令维度与行为级变更不可观测

- 状态：**accepted**（2026-11-03）
- 相关组件：`extensions/observability/session-analytics.ts`（`BreakdownView` / `MeasurementMode` / `parseSessionFile`）
- 术语：见 `GLOSSARY.md`「session-analytics（会话用量看板）」节

## 背景

session-analytics 原本只分析会话数 / 消息数 / token / 成本，按模型、目录、星期、时段分面。要支撑的判断是"某个 dev 周期的工具体系是否被真正用起来、UAT 是否足够，可以发 main"——这需要**能力维度**（tool / skill / command）的用量。

问题在于三类能力在会话记录里的可见性**完全不同**，这不是实现难度差异，而是 pi 本身的数据模型差异。

## 事实（pi 1.5.0 源码 + 本机会话实测）

| 维度        | 可观测信号                                                                                                                           | 实测样本                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| **tool**    | `message.content[]` 的 `{type:'toolCall', id, name, arguments}`；结果侧 `role:'toolResult'` 带 `toolCallId` / `toolName` / `isError` | 近 90 天 80,206 次调用，981 个会话                                                           |
| **skill**   | ① 用户 `/skill:<n>` 调用 → pi 在 user 消息里注入 `<skill name="…" location="…">` 块；② Agent 自主读取 `…/skills/<n>/SKILL.md`        | ① 精确（`grill-with-docs` 156 次）；② 召回高但需判据（`commit` 读取 124 次 vs marker 24 次） |
| **command** | **无**                                                                                                                               | —                                                                                            |

command 零痕迹的两个源码依据（均在 pi 的 `dist` 里可直接核对）：

1. `AgentSession.prompt()` 中 `if (expandPromptTemplates && text.startsWith("/") && await this._tryExecuteExtensionCommand(text)) return;` —— 扩展命令在 `_runInputHandlers` **之前**被消费并直接返回。既不落 session entry，也不触发 `input` 事件。
2. `expandPromptTemplate()`（`dist/core/prompt-templates.js`）把 `/name args` 替换为模板正文，**命令名被丢弃**。
3. `dist/core/extensions/types.d.ts` 的 48 个扩展事件里没有任何 command 执行事件。

另外两个影响判据的数据特征：

- **tool 没有来源归属**：`tools-config` / `preset-state` 只记工具名列表，事后无法得知某名字是内置还是哪个扩展注册的。skill 则不同——`skills-cache` 每条带 `sourceInfo.source`（`auto` / `npm:<pkg>` / `extension:<x>` / `local`）。
- **测试会话不污染 tool 统计**：近 90 天有 97% 的 session 文件 cwd 已不存在，但它们合计只有 1,364 次 toolCall（1.7%）；98.3% 的调用来自 cwd 仍存在的真实会话。这些合成 session 是 e2e/vitest 直接写文件的 `hello → hi` 样本，正文里没有 `toolCall`。因此**不需要**引入 cwd 存在性过滤或测试目录过滤。

## 决策

1. **D1 范围只做 tool 与 skill**。command 与 prompt 模板明确不做——它们事后不可观测，为它们造任何近似值都是在没有数据的地方伪造数据。
2. **D2 不做 tag 筛选 / 周期基线 / 仓库收窄 / 门禁判定**。`tag` 一旦作为筛选器就必须同时回答"哪个仓库的 tag"和"数据要不要跟着收窄"，把时间过滤与仓库归属耦合在一起；且次数阈值会把人的发布决策伪装成数据。面板保持"看板"定位，**是否够格发布由人判断**。
3. **D3 分面即视图**：`tool` / `skill` 作为 `BreakdownView` 的新成员接入既有 `↑/↓` 循环，日历色相 = 该日的主导能力，亮度 = 量。
4. **D4 metric 轴按视图切换**：tool/skill 视图下为 `calls`（调用总次数）/ `sess`（出现过该能力的会话数）；其他视图保持 `sess / msg / tok`。切换视图时 metric 必须回退到该视图的合法值。token / cost **不做**能力级归因——一条 assistant message 可含 N 个 toolCall，call 级归因在数据上不存在。
    - **能力视图的表格固定展示 `calls` 与 `sess` 两列**，metric 只决定排序、`share` 的分母与日历色相/亮度。原因：若让 metric 决定「数值列显示哪一档」，则在 `sess` 口径下表头会出现**两个同名 `sess` 列**（数值列 + 会话列），直接歧义。
    - **日历亮度与表格同口径**：`calls` 口径 = 当日能力调用总数；`sess` 口径 = 当日**至少用过该维度任一能力**的会话数（`sessionsWithToolCalls` / `sessionsWithSkill`），不是当日会话总数——否则「聊了两句没调工具」的日子会被算成采纳量，与表格的 `sess` 列对不上。
    - **窗口内零调用时 `calls` 口径不回退**：日历全空、摘要如实显示 `0 tool calls` / `0 skill activations`。回退到会话口径会让亮度取自「有会话」而色相取自空调用集，画出一格自相矛盾的“有亮度却空白”。
5. **D5 skill 使用 = marker + catalog 校验过的读取**。读取侧只承认 `read` 工具的结构化 `path` 参数**精确等于**该会话 `skills-cache` 登记 filePath 的 `SKILL.md` 读取（相对路径先按会话 cwd 解析成绝对路径再比对）。这使"加载技能"与"在本仓库里翻看/编辑技能源文件"得以区分（后者路径不在 catalog 里）。**不按参数序列化做子串匹配**：`edit`/`write` 的正文、`bash` 的 `cp`/`diff` 命令里出现安装路径并不代表技能被加载，按子串计会把自研 skill 系统性刷高（30 天真实数据里 15% 的命中来自非 `read` 工具）。会话缺少 `skills-cache` 时退化为 marker-only，**必须在 UI 上标注该退化**，不可静默给出偏小数字。
    - **catalog 存在但读取路径未登记同样必须可观测**：本机实测约 20% 的 `read …/SKILL.md` 落在 catalog 之外（同名技能的另一份已安装副本、相对路径）。这些读取仍**不计入**激活（判据不放松，否则仓库源文件会污染自研技能），但**不得无痕丢弃**——看板的退化行要分别报出「未登记的读取次数」与其中「父目录名命中已登记技能名的次数」（后者提示这个数字可能偏小）。**不按名字自动归并**：同名不同路径既可能是另一份安装副本，也可能是正在开发的同源仓库文件，产物端无法区分，静默计入就是伪造数据。
    - **marker 必须锚定消息正文开头**：pi 注入的 `<skill name="…">` 块始终是 user 消息正文的首个内容，而描述 / 粘贴的格式说明里也会出现同一字面量（含占位符 `<skill name="...">`），按任意位置匹配会造出伪技能进入表格与 `totalSkillCalls`。
    - **读取侧按会话去重**：同一会话内重复读取同一份 `SKILL.md`（压缩后重读、多次查看）只计 1 次。因此技能侧的 `calls` 是**两个口径的混合**：marker 是精确出现次数，读取是「每会话至多 1 次」的近似（≈ 加载次数，不是读取次数）。长会话里反复加载同一技能的强度会被抹平，读数字时需知情。
    - **同一会话内两种信号取并集（`max`，不叠加）**：marker 与目录校验读取往往是**同一次加载**的两种痕迹，相加会把一次激活算成 2 次。故该会话对该技能的计数 = `max(marker 次数, 1)`。
    - **来源列跨会话取并集**：`skillSources` 按技能聚合成集合，渲染时排序去重后逗号连接（如 `auto,local`）。不取「最后一次写入」：会话文件遍历顺序由 `readdir` 决定，同名技能分布在多来源时取值会随机器/重跑而变。
6. **D6 tool 表带 `err%`**（`isError` / `calls`），skill 表不带——pi 不记录 skill 加载失败，这是数据约束不是取舍。
7. **D7 表格带「首见」列，只算统计窗口内**：窗口内更早出现的记为 `≥Nd`（"至少 N 天前已出现"）。不为此扩大扫描范围。

8. **D8 能力视图的调色板锚定 30 天窗口，不随所选窗口变化**。图例明写 `Top tools (30d palette)`。取舍：颜色标识的是「这个工具/技能是谁」，跨 7/30/90 天切换时同一工具必须保持同色，否则每次切窗口都要重新认图；与既有 model/cwd 视图的调色板行为一致。

9. **D9 能力表必须能看全量，且能倒过来看**。这是对初版「只展示头部 N 行」的硬修正：头部永远是 `bash` / `read` / `edit` 这些恒定的高频项，**恰恰挤掉了本看板唯一想回答的「新做的东西到底有没有被用」**。具体两条：
    - **翻页**：可视 8 行、`PgUp`/`PgDn` 翻窗口内的**全量**条目。表尾常驻 `rows a-b of N · sort: <口径> <方向> · s reverse`，防止把「前 8 名」误读成全量。
    - **排序方向**：`s` 在「多到少 / 少到多」之间切换。**少到多时同量级按「首见更晚」优先**，不是按字母序——低用量项天然大量并列（很多工具都是 1 次），只按名字排等于把新工具又埋回去；按首见降序做同量级 tiebreak，新东西自己浮到头部。
    - 翻页偏移只在当前排序下有意义，因此切视图/窗口/口径/排序方向一律回到首页。

10. **D10 `share` 的分母必须与口径同源**：`share` 恒等于「该行数值 ÷ 该视图该口径的窗口合计」。能力视图的 `sess` 分母是**用过该能力的会话数**（tool → 有过工具调用的会话，skill → 有过技能激活的会话），**不是**窗口内全部会话。
    - 原因（实测教训）：本机 30 天 1652 个会话中 1595 个（97%）是 1-2 条消息就结束的短会话（含大量 e2e/vitest 沙箱会话），把分母写成全部会话会让 bash 的 `share` 显示 **3.3%**，而它实际被 **96.5%** 的有工具调用的会话用过。算术没错，但读数直接反了。
    - 表尾必须写出分母（`share of 57 tool sessions` / `share of 3 skill activations`），不得让 `share` 被读成「96.5% 的会话用了 bash」。
    - 既有 model / cwd / dow / tod 四视图保持原分母（窗口内全部会话）：它们与维度是**一对一归属**（一个会话恰属一个模型/目录/星期/时段），合计≈100%，不存在稀释问题。能力视图是一对多，必须换分母。
    - **全屏模式下必须声明 `capturesViewportInput`，且必须按视图生效**：`tuiMode` 默认是 `fullscreen`，`TuiAltScreen` 的 input listener 抢在焦点组件之前处理 `PgUp`/`PgDn`（拿去滚 transcript），面板挂在 editor slot、不是 overlay，只有声明该能力才会把视口键转给组件。否则按键被吞、表格永远停在第 1 页——`component.handleInput()` 直调的用例发现不了，回归由 `test/vitest/extensions/session-analytics-tool-view.test.ts` 的「全屏视口下的真实键路由」用例（走真实 `handleTerminalInput`）锁定。
        - **不能写成无条件的 `capturesViewportInput = true`**：该标志一旦成立，`TuiAltScreen.shouldDeferViewportInput()` 就把 `PgUp`/`PgDn`、`ctrl+↑/↓`、`ctrl+home/end` **全部**转给焦点组件；而 model / cwd / dow / tod 四个视图没有翻页需求、收到后什么也不做，等于面板打开期间把这些 transcript 翻页键变成死键（鼠标滚轮不受影响）。故实现为 getter（`this.view === 'tool' || this.view === 'skill'`），与 `Editor` 对同一能力的条件 getter 同型；「既有视图行为不变」由同文件 `视口键归属：只有能力视图才捕获` 用例用真实 `scrollTop` 锁定（把 getter 改回无条件时 4 条全红）。

## 考虑过的选项

- **command 前向埋点账本**（命令 handler 里调共享 `recordInvocation`）：能覆盖命令维度，但要改约 30 个扩展的命令 handler，且零历史回填、面板上线即两种不可比口径。**否决**：收益集中在"未来"，而 tool/skill 后置扫描已能立刻给出基线。
- **tag 筛选 + 自动推导"本周新功能清单"**：需解析 `extensions/**` 的 `registerTool` 与 skills 目录，把插件绑死在源码树布局上；且 tag 属于仓库，绑上它就必须连数据一起收窄。**否决**：为日期过滤引入整条仓库归属链，代价远大于收益。
- **skill 只认 `/skill:` 标记**：精确但丢一个数量级（`commit` 只显示 24 次，实际 148 次）。
- **skill 认任意 `SKILL.md` 读取**：召回满，但把"开发 skill 时读源文件"算成使用，恰好让最想测的自研 skill 虚高；按参数子串匹配还会把 `edit`/`write`/`bash` 里的路径引用计成激活。
- **name → 来源 手配映射表 / 从源码推导**：都是给事后不可得的信息造替身——前者是长期维护债与静默失真，后者把插件绑死在仓库布局上。**否决**，改为写清边界。

## 后果与已知边界

- **行为级变更不可观测**：新增一个工具名可见（可画采纳曲线），但同名工具改了实现（`bash` 换沙箱、`edit` 换匹配算法）在数据上**完全没有痕迹**。这类发布的回归保护由 e2e 与 code review 承担，**不得**拿本面板的数字当验收依据。
- **工具名 ≠ 功能来源**：`read` / `bash` 等名字可能被不同扩展替换或包裹，面板不区分。技能读取只认 `read` 的 `path`，因此扩展用 `bash cat SKILL.md` 之类方式加载技能不会被计入（已知低估方向，而非高估）。
- **不归一化/别名合并**：`replace` / `replace_match` / `edit` 各算各的；`lsp_diagnostics` 与 `lens_diagnostics` 也不合并。面板展示原始事实。
- **`≥Nd` 是下界**：恰好早于窗口起点出现的工具会显示 `≥Nd`，看不出到底早多少。需要更精确口径时切到更长窗口，而不是扩大扫描。
- **窄窗口下图例与 tabs 行会被截断**：实测窗口窄于约 70 列时 tabs 行放不下全部视图标签；≤ 46 列时右侧图例不再成立，改走「图例放到图下方」分支（`legendWidth < 22`），48～52 列区间的右侧图例会被裁窄。这是既有 model/cwd 视图**共用**的布局代码路径，不是能力视图引入的。保证有三条：任何宽度不超宽；≥ 72 列时全部视图标签可读；回退分支的图例标题与侧栏一致（两处共用 `legendTitleFor()`，2026-11 修正此前回退分支错显 `Time of day:` 的问题）。
