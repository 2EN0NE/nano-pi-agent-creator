# ADR-0153: review 循环修复对 ADR 评审开放：判定规则、模式次序与主列表状态可见

- 状态：accepted
- 日期：2026-12-12
- 关系：修订 ADR-0136 D1（模式次序）与 D6（新用户默认 `off`）；修订 ADR-0121 D6（`sinceCommit` 闸门排除的对象已不存在）；延伸 ADR-0146 D5（设置二级页的划分不变，入口行新增状态摘要）；延伸 ADR-0106 D1（「修复会改变审查对象」这条可收敛判据同样适用于 ADR 文稿）；延伸 ADR-0087（判定结束条件仍由 profile 的 `verdict.json` 参数化）。
- ⚠️ **部分被修订**（2026-12-14，ADR-0176）：D1 的成立前提加了一条——ADR 评审参与循环修复只在「修复形态能真正消除发现」时成立（草稿整段重写 / 已发布就地否决针），否则循环不收敛。

## 背景

三条可核查的现状：

1. **`adr-review` 是唯一声明 `supportsLoopFixing: false` 的方案**（`extensions/verification/review/config.json`）。这个声明连带三处后果：没有 `verdict.json`（加载期会 fail-fast 要求它）、`## sinceCommit` 两段是「本方案不提供该目标」的占位文案、设置页不渲染循环那三行。但它的 `## fix` 段**早就写好了**完整的返工规则（允许补元数据 / 只追加论证 / 新开 ADR 取代 / 窄例外补 supersede 链接，禁止改写决策句）——也就是说，「不循环」是登记表上的一个开关，不是缺能力，那段提示词从写下起就不可达。
2. **模式次序把代价最大的一档放在第一下 `Space` 上**。三态是 `off | main | branch`（ADR-0136 D1），面板 `Space` 按此循环，于是「不开 → 主线修复 → 分支修复」。而主线修复会让修复过程的工具输出进入主线上下文、此后每轮请求都背着它（ADR-0136 背景的量级约 2×10^5 字符/turn）；分支修复只动审查旁支。代价递增的方向与按键顺序相反。
3. **三个开关搬进二级页后，主列表读不到它们的状态**（ADR-0146 D5 的结果）。入口行文案是「设置 · 循环修复 / 轮次上限 / 自定义审查指令」，而 `SelectList` 主列固定 30 列，实际渲染被截成「设置 · 循环修复 / 轮次上限 /」——连完整名称都读不全，更读不到「现在是哪一档、上限几轮」。

## 考虑过的选项

- **选项 A（采纳）**：`adr-review` 开循环修复并补齐它缺的三件（`verdict.json`、真实 `sinceCommit` 段、设置行）；模式次序改为 `off → branch → main` 且默认 `branch`；主列表入口行内嵌状态摘要。
- **选项 B：为 ADR 文稿另造一条「文稿专用循环」通道**。否决——修复流程、报告卡、收敛判定、失败落点四套机制都要各写一份；两份实现必然漂移，而漂移的那一份（ADR 侧）恰好没有门禁盯着。
- **选项 C：`adr-review` 保持不开循环**。否决——`## fix` 段是死路径；且「评审 → 返工 → 再审」正是 ADR 评审最常见的动作（评审发现 P1 后改 ADR，再确认改对了没有）。
- **选项 D：新增独立能力标志（如 `supportsSinceCommit`）而不是给 `adr-review` 补真实段**。否决——为一个案例增加能力维度，立刻多出「能循环但不能 `sinceCommit`」这种需要额外解释给用户的组合态；而 ADR 的修复产物就是新 ADR 文件或修订记录，`git diff <anchor>` 恰好看得见它们。
- **选项 E：只在选择器列表里不列「某提交之后」**（保留占位文案）。否决——`/review since <sha>` 直接构造目标、复用上次方案，能绕开列表拿到占位段（ADR-0121 修订记录已记过这条实测）。
- **选项 F：只改模式次序、不改默认值**。否决——用户明确要「以分支修复为先」的默认，只改次序会让新用户第一次打开循环仍需按两下 `Space`。
- **选项 G：列表里加一行**只读**状态**。否决——`SelectList` 没有不可选行，它只会变成一个「选中后什么都不做」的条目，且要额外的光标跳过逻辑。
- **选项 H：让设置行直接 `Space` 切模式（不进二级页）**。否决——一行承载三个开关需要再设计一个「选字段」键；而且 `Space` 在设置页已有「切当前行取值」的语义，两处置法不同会让同一个键在两屏做不同的事。

## 决策

### D1 `adr-review` 提供循环修复，并补齐它缺的三件

`config.json` 去掉 `supportsLoopFixing: false`；新增 `profiles/adr-review/verdict.json`；`## sinceCommit` / `## sinceCommitWithTitle` 改成真实取数指令（反推 ADR 目录 → `git diff {sha} -- <ADR 目录>` → 未跟踪的 `git ls-files --others --exclude-standard -- <ADR 目录>`，并声明「空 diff 不等于无 ADR 可审」）。

判据（违反时能看到什么）：ADR 报告进 `analyzeBlocking()` 能给出 `tag` 与 `verdict` 两路判定；`buildReviewPrompt(adr-review, sinceCommit)` 的输出含 `git diff <sha>` 且不含「本方案不提供」；加载期 `assertLoopRules` 通过（缺一块规则整个插件起不来）。

`verdict.json` 的词表取自 ADR 报告自己的词汇，不套代码审查的：结论章节 `整批结论`，结论词 `可收工`（安全）/ `需返工`、`阻塞`（阻塞）；发现章节 `逐条` 与 `集合发现`。

### D2 同一方案可以有多个并列的发现章节，全部计入

`getFindingsSectionBounds()` 在发现段内遇到**另一个发现章节标题**时继续扫描，不再按「标题层级 ≤ 发现章节层级」截断。

理由是可核查的：ADR 报告的 `## 逐条` 与 `## 集合发现` 同级，而 `S1 未裁决矛盾` 定级 P0。按层级截断会让「集合发现里的 P0」既不入计数、也不产生 `blockingLines`，于是报告摘要写「阻塞 0」而整批结论写「阻塞」——正是 ADR-0146 D2 判为违反的「计数与判定分叉」。

不为此新造「多段发现声明」的配置结构：当 `findings.headings` 里列出多个标题时，行为就是「这些都是发现段的一部分」（YAGNI，第二个消费者出现前不泛化）。

### D3 模式切换次序是 `off → branch → main`

按**代价递增**排：分支修复只动审查旁支，主线修复把修复过程的工具输出写进主线上下文。三档的审查行为仍完全相同（ADR-0136 D1 不变），本决策只改呈现与 `Space` 的顺序。

判据：`nextLoopMode('off') === 'branch'`、`nextLoopMode('branch') === 'main'`、`nextLoopMode('main') === 'off'`；`/review setting mode` 的报错文案列出的顺序同此。

### D4 未记录过模式的方案默认取 `branch`

只对「**没有任何**存量记录」生效：历史条目里的 `loopFixingEnabled: false` 仍读成 `off`（用户显式关过），三态值原样读回，未知值仍 fail-safe 到 `off`（版本回退时不猜）。

判据：`migrateLoopFixingMode({}) === 'branch'`、`migrateLoopFixingMode({ loopFixingEnabled: false }) === 'off'`、`migrateLoopFixingMode({ loopFixingMode: 'BRANCH' }) === 'off'`；`getProfileSettings()` 的缺省值取自同一常数（`DEFAULT_LOOP_FIXING_MODE`），不允许两处各写一份。

**修订（审查轮，同日）：默认值不当作「用户的选择」。** 实现后发现一条本决策未覆盖的后果：「审查某个提交」档在循环开启时被硬拦（修复落在工作区，历史不变，循环不收敛），而默认值改成 `branch` 之后这成了**开箱状态**——干净仓库停在默认分支时 `getSmartDefault()` 正是 `commit`，用户第一次 `/review` 回车就只得到一条错误并被弹回列表；`/review commit <sha>` 同样走不通。故加一条区分：会话 entry 里带 `loopFixingModeExplicit` 才算用户选过（`/review setting mode` 与面板 `Space` 会写它）。显式开着 → 仍拦（他要的就是循环，不能默默不循环）；只是默认值 → 本次按不循环审查并 `notify` 告知，**不改设置**（改选其他目标时循环仍生效）。判据：`isLoopModeExplicit()` 在未设置时为 false；`showTargetSelector` 选「某个提交」时默认值下能进提交列表且不报错，显式设置后仍报错。

### D5 主列表的「设置」入口行内嵌当前状态

`label = 设置 · 循环修复：<模式>`（`SelectList` 主列 30 列内可完整显示），`description = (上限 N 轮 · 判定 P0/P1 · Enter 进入)`；不提供循环修复的方案保持「设置 · 自定义审查指令」。

从设置页按 `Esc` 回到列表时**就地改 label**（`SelectList` 每帧按对象引用渲染），不重建列表——重建会丢掉筛选文本与光标；也不在每次按键时重读配置。

判据：进入设置页 `Space` 切一档、`Esc` 返回列表后，入口行显示新模式；`visibleWidth(label) ≤ 30`（主列 32 列减 2 列间隔）；窄于 **47** 列时说明列被丢弃（`SelectList` 要求 `width > 40` 且剩余列 `> MIN_DESCRIPTION_WIDTH 10`），此时仍能看到模式。实测：40 / 46 列无说明列，47 列起有。

二级页与四个命令入口的作用域划分**不变**（ADR-0146 D5 仍然成立）：本决策只让列表这一行**可读**，不改变任何一项的写入路径。

## 权衡

- 放弃了「默认不替用户先选」（ADR-0136 D6 的立场）：默认 `branch` 意味着新用户第一次 `/review` 就会进入循环，会多次调用模型。缓解是 D5——模式就写在入口行上，`Enter` 进设置后 `Space` 一下即 `off`（列表页里 `Space` 没有绑定，不能一步关掉）；且 `maxPasses` 仍是硬上限（默认 10）。默认值也不参与「单条提交」档的拦截判定（D4 修订），所以那条常见路径不会因默认值而断。
- 放弃了「ADR 是文稿、不面向之后改了什么」的判断（ADR-0121 D6 的理由）：ADR 的返工会落成新文件或修订记录，`git diff <anchor>` 正是看这些。**前提失效条件**：若 ADR 评审的修复方式改成「只产报告、不改文件」（只读评审），`sinceCommit` 对该方案的价值消失，D1 应重新评估。
- D2 是为一个消费方加的引擎行为：将来若出现「发现章节层级嵌套」（发现里有子发现段）的需求，这版「同级继续扫描」不够用，需要真正的段树——现在不做。
- D5 的代价：主列只能放模式，上限与判定等级在窄终端（说明列被丢弃时）读不到。牺牲的是最不常改的两个字段。

## 后果

- 正向：三个方案的循环语义一致，不再有「这个方案不能循环」的特例分支（`supportsLoopFixing` 机制保留给将来新增方案）；ADR 评审进入「评审 → 返工 → 再评审」闭环；模式、上限、判定等级在列表页一眼可读，不必为「确认状态」按两次键。
- 代价 / 已知限制：`adr-review` 的报告结构与代码审查不同（逐条 + 集合发现 + 整批结论），判定全靠 `verdict.json` 的词表，措辞改动有回归风险；`评级` 若写成提示词里的枚举原文（`可收工 | 需返工 | 阻塞`），逐词命中会读成阻塞——方向是 fail-closed，但代价不是「多跑一轮」而是**跑满 `maxPasses`**（默认 10 轮审查 + 修复），故模板行同句要求「只写实际命中的那一个，不要照抄枚举」（回归用例钉住这句话）。修这条路不能靠给 `hasEnumerationMarker()` 加 `|`：中文报告里的表格行（`| 评级 | 需返工 | 阻塞原因 |`）同样含两个结论词与一个 `|`，加了就翻成 fail-open。
- 验证方式：`npx vitest run test/vitest/extensions/review-*.test.ts`，其中六条分别是**这件事成立**的直接证据：① `analyzeBlocking` 对 ADR 报告样本给出 `tag`（集合发现的 P0）与 `verdict`（评级「需返工」）两路；② `nextLoopMode` 的 `off → branch → main`；③ `migrateLoopFixingMode({}) === 'branch'` 且显式 `false` 仍是 `off`；④ 组件级：进入设置页切档、`Esc` 返回后入口行显示新模式；⑤ 交互级：默认值下「某个提交」能进提交列表且不报错，显式设置后仍拦（`review-target-selector-loop.test.ts` 的两个 probe 用例）；⑥ 往返：`/review setting mode` 实际 append 的条目再喂回 `session_start` 重放后仍是「显式设置」（同文件「设置重放」用例——只测重放侧抓不到「把默认值也写成显式」那侧漂移）。运行时痕迹：`/review setting` 打印当前模式与两项来源，并在模式行标注**「默认值 / 已显式设置」**（那正是本决策修订的判据，e2e 用 `，默认值）` 钉住）；默认值降级时 `log.info('Loop mode %s degraded to off for target=%s')`，每轮循环 `log.info('Loop pass %d effective target: %s')` 见 `.pi/logs/review_*.log`。
- 人判项：D4 的「默认 `branch` 是否让新用户意外」只能靠使用反馈判断。若出现「为什么每次 `/review` 都在自己改文件」这类抱怨，应把默认退回 `off` 并**保留** D3 的次序——这两条是可分开撤销的，撤销时在本文追加修订记录即可。
