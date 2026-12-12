# ADR-0121: review 增加 sinceCommit 审查目标

- 状态：accepted
- 日期：2026-11-21
- 关系：延伸 ADR-0106（循环修复目标降级）；修订 ADR-0105 D2（其「本次不新增 section」的范围限定由本文 D2 的 `## sinceCommit` 段承接）
- ⚠️ **部分被修订**（2026-12-12，ADR-0153 D1）：D6 的闸门（`supportsLoopFixing: false` 的方案不渲染该档、命令入口同一条谓词拦住）**机制不变**，但它排除的对象已不存在——`adr-review` 改提供循环修复，`## sinceCommit` / `## sinceCommitWithTitle` 也从占位文案换成真实取数指令。所以 D2 里「永不渲染该档的 `adr-review`」与「两段只是满足白名单的占位」两句仅作为当时的实现记录阅读；下文遇到时按本条注记理解。

## 背景

`review` 扩展的审查目标只有 6 档（`extensions/verification/review/index.ts` 的 `TARGET_VALUES`）：
`staged` / `uncommitted` / `baseBranch` / `commit` / `pullRequest` / `folder`。

真实需求是「以某次提交为地基，审它之后的一切」——典型场景：ADR 提交落定后，希望审阅此后产生的
代码改动（其后的提交、已暂存、未暂存、未跟踪文件）。

现状能拼出来，但要**手工制造副作用**：

- `commit` 档只审**那一次提交自身**，且 `isLoopCompatibleTarget()` 显式排除它
  （`return target.type !== 'commit'`）——修复工作区不会改变那个提交，第二轮看到的内容相同，无法收敛。
- `baseBranch` 档语义上最接近：取 merge-base(HEAD, 分支) 后让模型跑 `git diff <mergeBase>`，而
  `git diff <sha>`（无 `..HEAD`）天然覆盖「锚点之后的所有提交 + staged + 未暂存」。但它**只接受分支**——
  选择器列的是 `git branch --format=%(refname:short)`。要锚在任意提交，用户必须自己
  `git branch anchor <sha>` 造一个分支，用完再删。
- 未跟踪文件默认不进入范围：`localChanges` 段（含 `git status --porcelain` /
  `git ls-files --others --exclude-standard`）只在**循环修复轮**与 `baseBranch` / `pullRequest`
  分支拼接；单跑一次时 `git diff <sha>` 看不见 untracked。

即：机制存在、入口缺失，且「所有内容」这句话当前不成立。

## 考虑过的选项

- **选项 A（采纳）**：新增独立目标档 `sinceCommit`，语义 `anchor..工作区`，纳入未跟踪文件，允许循环修复。
- **选项 B：按提交顺序逐个审（anchor 之后每个 commit 各审一次）**——被否决：后一个提交常常已经修掉
  前一个提交的问题，同一处代码会审 N 遍；而修复落在工作区（全程无 `git add`），使后续每个提交的复审
  失去意义。「每个提交独立合格」应由提交前跑 `/review` 的 `staged` 档保证，不该塞进这一个入口。
- **选项 C：复用 / 扩展 `baseBranch` 接受提交或 tag**——被否决：`baseBranch` 的锚点是**分支**、
  且 merge-base 未必等于用户心里那个提交；混进去会让「基分支」这个术语不可预测（有时锚分支、有时锚某提交），
  也破坏 GLOSSARY 里「审查方案 / 审查目标」一档一义的既有口径。
- **选项 D：选择器支持自由输入 sha / tag**——被否决：已有模糊输入框（`fuzzyFilter`）覆盖近距回溯，
  自由输入的边际收益低，却引入「非法 ref」的失败路径与额外校验分支。
- **选项 E：连续滚动加载全部历史，不设上限**——被否决，实测依据见 D5：`SelectList.render()` 的
  成本是 **O(总条数)/帧**，不是 `git log` 的延迟。

## 决策

### D1 新增第七档目标 `sinceCommit`

`ReviewTarget` 增 `{ type: 'sinceCommit'; sha: string; title?: string }`。

审查范围 = `anchor..工作区`，**anchor 自身那次提交不含在内**（它是已认可的地基）。判据：目标提示词里
出现的是 `git diff <sha>` 而非 `git diff <sha>..HEAD`，且明确写出「该提交自身不在审查范围内」。

### D2 未跟踪文件必须显式纳入

目标提示词（自包含段 `## sinceCommit`）必须同时要求三类覆盖：`git diff <sha>`（含已提交、已暂存、未暂存）、
`git status --porcelain`、`git ls-files --others --exclude-standard` 逐个读取未跟踪文件。

违反时的表现：agent 只跑 `git diff`，新建文件（修复产物常处 untracked）整批漏审，却仍然在结论里写「无阻塞发现项」。

该段落的**落点**：`prompt.md` 的 `## sinceCommit` section，名字进 `PROMPT_SECTIONS` 白名单（与 `staged` /
`baseBranch` / `commit` 同型），`buildReviewPrompt()` 走 `fillTemplate(p.get('sinceCommit')!, { sha })`。
不内联进 `buildReviewPrompt()`：全部目标段的措辞都住在 profile 资产里，内联会让 `sinceCommit` 成为唯一例外，
改措辞要动代码而不是改 `prompt.md`。

`title` 存在时按 `commit` / `commitWithTitle` 的既有两段式处理：白名单同时加 `sinceCommit` 与
`sinceCommitWithTitle`，后者写 `{sha}` + `{title}`。不合并成一段——`fillTemplate()` 只替换显式传入的变量，
未传的占位符会原样留在提示词里（模型会看到字面量 `{title}`）。

由此承担的既有成本（ADR-0105 D2 已记录）：`PROMPT_SECTIONS` 是**硬白名单**，`loadProfile()` 对每个方案逐一
校验，缺段直接抛错（`profile "X" 缺少 prompt section: Y`，整个 review 扩展起不来）。因此**全部方案都必须补**
`## sinceCommit` 与 `## sinceCommitWithTitle`，包括按 D6 永不渲染该档的 `adr-review`——它的两段内容各写成一句
不可达说明（「本方案不提供该目标」），不写任何审查指令。新增 profile 时这两段是必填项。

### D3 该档**永不**追加 `localChanges` 段

`buildReviewPrompt()` 的 `sinceCommit` 分支直接返回自包含段，忽略 `includeLocalChanges`。
理由：该段已包含 untracked 指令，叠加会让模型收到重复且措辞冲突的两组指令。
`localChanges` 继续只服务 `baseBranch` / `pullRequest` 的循环轮。

### D4 允许循环修复，且不做目标降级

工件是工作区（修复会改变被审内容），符合 ADR-0106 的收敛前提，因此 `degradeLoopTarget()` **不新增分支**；
`isLoopCompatibleTarget()` 保持 `target.type !== 'commit'` 即可放行。每轮 `executeReview` 重算提示词，
新一轮 diff 自动纳入上轮修复。既有 `Loop pass %d effective target` 日志已覆盖留痕，不新增埋点。

### D5 选择器：连续滚动 + 软上限 1000 条

**适用范围**：本节定的「触底自动加载 + 软上限」，对所有 `SelectList` 长列表生效，不限 `sinceCommit`；
上限值与下面的实测表在此维护，其他面板（本插件其它列表、同类长列表）只引用本节的数字，不各自另立。

- 触发：**触底自动加载**，20 条/批（`git log --oneline -n 20 --skip=<已加载>`）。
  必须在委托 `selectList.handleInput` **之前**拦截 `tui.select.down`，因为 `SelectList` 在末项会 wrap 回
  index 0（`selectedIndex === length - 1 ? 0 : +1`），事后拦截永远等不到「越过末项」。
- **不得占用 `PgUp` / `PgDn`**：它们已被 `tui.select.pageUp/pageDown` 绑成页内移动
  （`SelectList.handleInput` → `getSelectPageIndex`）。
- 上限 1000：实测 `SelectList.render()` 成本为 O(总条数)/帧——
  601 条 2.35ms、2k 7.6ms、10k 37ms、50k 187ms；归因打点 `getPrimaryColumnWidth()` 占 99%（n=10000 时
  22.74ms/次，而 `getVisibleRange()` 0.001ms）。该实现 1.5.0 与 1.6.0 逐字节相同，属上游现状而非本项目 bug。
  1000 条对应约 3–4ms/帧，仍有手感；10k 起明显掉帧。
- 到顶表现：**不新增行**（铁律①行数恒定），把「已到 1000 条 · 更早的提交请用『对比基分支』」写进既有固定提示行。
  不造「不可选项」——`SelectList` 没有 disabled 概念。

### D6 该档只在提供循环修复的方案下出现

`supportsLoopFixing: false` 的方案（当前仅 `adr-review`）不渲染该档，跳过时 `log.info` 留痕。
用现有能力标志当闸门，不新造「目标能力声明」机制。理由：`adr-review` 的准则是面向文稿的，拿它去审代码会给出误导性结论。

## 权衡

- 放弃了「按提交粒度独立验收」：逐提交审的语义被明确排除（选项 B）。代价是「某一个中间提交自身是否合格」
  不再由这个入口回答，改由提交前的 `staged` 档负责。
- 放弃了「无上限地翻到任意历史提交」：1000 条以外要靠 `baseBranch` 兜底（需手工造锚点分支）。
  这是用可达性换掉了每帧 O(n) 的渲染成本。
- 放弃了自由输入 ref：只能从列表里选。若将来有人需要「锚在一个很久以前且不在翻页范围内的提交」，
  这个选择会明显不适——届时再评估是否放宽 D5 的输入方式，而不是偷偷改上限。
- 「不降级」前提是修复一律落在工作区。若将来有流程在循环中途自动 `git commit`，锚点语义会退化为
  「每次都在完整重审」，此决策需重新评估。

## 后果

- 正向：ADR 落定 → 之后的所有改动可一条命令进入「审 → 修 → 再审」的收敛回路，不需要造临时分支；
  未跟踪文件不再静默漏审。
- 代价 / 已知限制：`baseBranch` 与 `sinceCommit` 语义相邻但不同（一个锚分支、一个锚提交），
  文档与提示词必须各自写清，否则使用者会混用。翻页上限之外的提交需要手工兜底。
  D2 把该段放进 `PROMPT_SECTIONS` 白名单，代价是**每个方案**（含永不渲染该档的 `adr-review`）都要补一段，
  新增 profile 时是一处必填项——换来的是「目标段措辞一律住在 `prompt.md`」这一条不被破坏。
- 验证方式：
    - vitest：`buildReviewPrompt('sinceCommit')` 输出含 anchor sha 与 `git ls-files --others`，且
      `includeLocalChanges: true` 时**仍不含** `localChanges`；`title` 存在时走 `sinceCommitWithTitle`
      （输出含 title、不含字面量 `{title}`）；`degradeLoopTarget` 第二轮不降级；
      `isLoopCompatibleTarget` 对 `commit` 仍 false、对 `sinceCommit` true；`buildSelectorItems(adrReview)` 不含该档。
    - vitest（白名单）：`loadProfiles()` 不抛错，即三个方案（含永不渲染该档的 `adr-review`）的 `prompt.md`
      都含 `## sinceCommit` 与 `## sinceCommitWithTitle`——这是 D2 里「进白名单」的直接可检后果，缺一即抛
      `缺少 prompt section`。
    - vitest（headless snapshot）：80 / 120 两宽度不超宽、两宽度下行数相同；末项 `dispatchInput(down)`
      触发 `loadMore` 且筛选非空时不触发；到 1000 条后不再加载且提示行含上限文案。
    - e2e（TUI）：用命令入口 `/review since <sha>` 跑完整链路（多级覆盖层导航易假失败），
      断言 `MOCK_LLM_DUMP_PAYLOAD` 里模型**实际收到**的提示词含 `git diff <sha>` 与
      `git ls-files --others --exclude-standard`，过程留 `[tui-stage]` 阶段日志；另有面板侧断言
      「目标列表出现某提交之后一档、既有档位不缺失」。
    - 日志：`effective target: sinceCommit` 出现在每轮循环的 `Loop pass %d` 记录里。

## 修订记录

只追加，不改写已有条目：

- 2026-11-21：初版（grilling 收敛；被否决的替代方案见「考虑过的选项」A–E，逐条带否决理由）。
- 2026-12-12（ADR-0153 D1）：`adr-review` 改提供循环修复，`## sinceCommit` / `## sinceCommitWithTitle`
  由占位文案换成真实取数指令（反推 ADR 目录 → `git diff {sha} -- <ADR 目录>` → 未跟踪 ADR 文件）。
  D6 的闸门本身不变，仍按 `supportsLoopFixing` 裁剪该档；只是当前三个方案都过闸门，故没有方案被拦。
- 2026-11-21 实现期补充（三条，都是实现时才暴露的约束）：
    1. `## sinceCommit` 与 `## sinceCommitWithTitle` **两段都必须三个 profile 都补**：`PROMPT_SECTIONS`
       在加载期强制每段齐全（缺一段即 `profile "xxx" 缺少 prompt section`），而解析器只认白名单内的
       `## ` 标题。因此 `adr-review` 也保留两段占位文案，运行期永不渲染。这是 D6「按方案裁剪目标列表」的代价。
    2. 补 `/review since <sha> [title]` 子命令。既有 5 档都有子命令，缺它会让 e2e 只能依赖多级覆盖层
       按键序列，也让脚本化审查无法入口对齐。
    3. 提交列表补齐到固定 21 行（铁律①），因此原登记在 TODO-605d7495 的「面板行数随滚动抖动」在
       **本面板已关闭**（通用 `SelectList` 的条件滚动行仍在，其他面板仍需自行补齐）。
- 2026-11-22 评审后修正（两轴 review 的 P1/P2/P3）：
    1. **[P1]** `## sinceCommit` / `## sinceCommitWithTitle` 两段补上 rubric 空 diff 例外的字面量触发
       短语（「同时包括本分支中的本地工作区变更」）+ 「`git diff {sha}` 为空但 `git status --porcelain`
       非空仍须继续」。否则锚点=HEAD 或锚点后只新增文件时，rubric 会按「无变更可审」早退，正好是 D2
       要防的漏审形态；循环第二轮还会因此被判定收敛。rubric 的括号说明同步改为「分支 / PR / 某提交之后」。
    2. **[P2]** 固定文案改为**宽度感知**（`Text` 折行不可逆）：窄终端先退短句、再截断加省略号；
       `render()` 超预算时只回收补位空行，不再整行丢弃（原实现会把「更早请用『对比基分支』」
       这类唯一可执行指引静默裁掉），回收完仍超则 `log.warn` 留痕。
    3. **[P2/bug]** `PgUp` / `PgDn` 之前没被转发给 `SelectList`（落到 `searchInput` 被当文本吞掉），
       与 D5 承诺相反；现已转发，用例断言 `(11/30)` 证明真的移动了。
    4. **[P3]** 上限用例改为先用 PgDn 走到末项（以滚动信息 `(1000/1000)` 为证据）再按 ↓，
       消除「`calls === 0` 恒真」的假绿；`getUserFacingHint` 的 sinceCommit 分支补 title；
       `DIFF_CASES` 补 sinceCommit，使「所有 diff 目标含通用 rubric、不含快照 rubric」两组契约覆盖新档。
- 2026-11-21 实现期补充之二（来自代码评审，三条）：

    1. D6 的闸门在命令入口还要再拦一次：`buildSelectorItems()` 不列出该档只是 UI 层，
       `/review since <sha>` 直接构造目标并复用 `lastProfileId`，能绕开列表拿到 `adr-review` 的占位段
       （实测提示词全文就是「本方案不提供……」）。因此 `handler` 在方案确定后对 `sinceCommit`
       校验 `supportsLoopFixing`，不支持则 `log.info` + `notify` 并回退。
    2. 触底加载的失败态与「到底」必须分开：`git log` 非零退出若折成空数组，UI 会给出确定性的假结论
       「已到最早的提交」并永久禁掉重试（`exhausted` 抑制 `canLoadMore`）。`getRecentCommits()` 因此
       返回 `null` 表示失败，组件保留可重试状态并把「按 ↓ 重试」写进固定提示行。
    3. 组件的异步加载必须自己请求一帧：外层 `handleInput` 的 `requestRender()` 在 Promise 落地前就
       执行完了，而 pi-tui 只在 `requestRender` 时渲染（16ms 节流，无周期性重绘）——不补则新加载的
       提交不出现，而 `selectedIndex` 已前移，回车会确认屏幕上看不到的那一条。

- 2026-11-22 第二轮评审后修正（4 条）：
    1. 生成物 `docs/extensions-reference.md` 重新生成并纳入提交：CI `config-compliance` 的
       「生成物过期检查」（`npm run docs:extensions && git diff --exit-code`）是阻塞步骤，
       而 pre-commit / pre-push 都不跑它——命令描述改了不同步，本地全绿、CI 必红。
    2. 删除 `loadMore` 里不可达的「到上限返回 `[]`」分支：上限由组件 `canLoadMore()` 唯一持有，
       重复判的返回值只能靠 `[]`/`null` 编造，而这两个值分别表示「到底」与「失败」，用错即假结论。
    3. 渲染越界告警按宽度去重（`warnedWidth`）：渲染发生在按键时，逐帧写会把一次性布局回归信号
       刷成日志噪声。
    4. 三处弱断言补强：`git diff <sha>` 精确匹配且不含 `..HEAD`（原断言 `git diff ` 连
       `git diff HEAD` 也放过）、有标题分支断言不含字面量 `{title}`、上限文案直接断言
       `已到 1000 条`（原标题取 12 字符，exhausted/failed 也以它开头，等于没断言上限）。
