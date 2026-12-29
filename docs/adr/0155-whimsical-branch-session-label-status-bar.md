# ADR-0155: whimsical 分支标签状态栏：第二展示位只放分支级会话标签

- 状态：accepted（2026-12-12 裁决后落地）
- 日期：2026-12-12
- 关系：**部分修订** [ADR-0114](0114-whimsical-event-driven-phases.md) 的 D4（第二展示位禁令收窄为「只放分支级、跨轮稳定的状态」）；D4 的原文与理由保留。不取代 ADR-0114 的 D1/D2/D3/D5/D6/D7/D8
- ⚠️ **待取代**（2026-12-20，ADR-0178 仍 proposed）：ADR-0178 采纳后本条状态改为 superseded by ADR-0178，全部决策 D1–D5 由她取代；在此之前本条仍生效，正文按「论证层不改写」保留。
- 裁决（2026-12-12）：走原选项 ① —— **标签里的双宽 emoji 一律剥除**，与 [ADR-0084](0084-tui-visual-spec-completion.md) §1 的字符白名单保持一致；不动 0084、不动 `check-tui-compliance.ts` 的 `EXEMPT_FILES`（选项 ② 的三件套不落地）。按 `docs/adr/README.md`「论证层不改写」，D1 判据正文保留原样，裁决内容见 D1 后的「2026-12-12 裁决注记」；本条据此转 accepted。
- 与 ADR-0101 的关系：0101 背景里「状态栏是**此刻在发生什么**」（用于移除沉淀进度 / 阈值）只约束它自己的 key（`gate`）；本条 D5 把**whimsical 自己第二个展示槽**的准入门收窄为「只放分支级、跨轮稳定的状态，瞬时相仍只在 working 行表达」，不是对那句话的推翻（0101 头部已加指回注记）
- 术语：`GLOSSARY.md` 的「whimsical（工作提示俏皮话）」节（分支标签状态栏 / 会话标签 / 规则标签）；正文的「分支会话标签」读作该节的「会话标签（Session Label）」，代码标识符一律 `sessionLabel`（2026-12-12 补注，不造 `branchSessionLabel`）
- 适用面（2026-12-12 补注）：本条的「第二展示位」= whimsical 自己的状态栏槽（key `whimsical`）；其它插件已有的状态栏 key（如 `pi-session-tree-tag`，`turn_end` 写入、下一轮无新标签时清空）**不在本条门禁范围**，D5 判据只对本条自己的槽生效（与 ADR-0101 头部同形；完整出处见「修订记录 · 2026-12-12 澄清（D5 的作用域）」）
- 同一批的姊妹条：命令对象动词化见 [ADR-0154](0154-whimsical-command-object-verb-and-subcommand.md)；两条互不依赖，可分别采纳或否决

## 背景

`whimsical` 在 streaming 期间改写 pi 的 working 行。working 行是单行、尾部被裁，宽度已被中文措辞吃掉大半，因此「再往 working 行塞东西」不是免费的。可核查的现状事实：

1. **「标签」在本仓有两个来源，其中一种会写进同一个 label 字段**：
    - **会话标签**：pi 原生 label，落 JSONL 的 `label` entry，`ctx.sessionManager` 可直接读（`getLabel`、树节点的 `label`），由 `/tree` 与 `session-tree-label`（GOOD/BAD）写入；
    - **规则标签**：`extensions/meta/pi-session-tree/tag-engine.ts` 按配置规则算出的匹配结果（`applyRules`）；`pi-session-tree` 在 `turn_end` 把它们以 `#<label>` 形式合并写入 pi 原生 label（`createSessionTreeWithPi.setLabels` → `appendLabelChange`），因此**与用户标签共用同一 label 字段，靠 `#` 前缀区分**。
2. **pi 没有「label 变更」事件**：`docs/extensions.md` 的运维事件表里只有 `/tree` 导航的 `session_tree`。因此任何读 label 的展示位都必须自己定重算触发点，「秒级可见」只能靠轮询 JSONL 或对端广播换。
3. **状态栏已有一条同类信息**：`pi-session-tree` 在 `turn_end` 写 key `pi-session-tree-tag`（`|打标:xxx`），下一轮无新标签时清空。它讲「规则刚命中」，是瞬时事件，不是「本分支已标注」。
4. **ADR-0114 D4 现在禁止第二展示位**：原文「不使用状态栏、widget、header/footer 作为第二展示位」，理由之一是「不为瞬时信息开常驻位」。要开状态栏这一位，必须先把该禁令收窄成一条可判定的准入门（D5），而不是默认读者会同意。

## 考虑过的选项

- **选项 A（采纳）**：分支会话标签进一个独立的状态栏 key，并把 0114 D4 的禁令收窄为按「瞬时 / 分支级」准入。
- **选项 B：命令也搬进状态栏，working 行只留俏皮话**。否决——working 行是「当下相」的唯一展示位，命令是秒级信息；搬到状态栏会让同一个 key 同时承担秒级（命令）与分支级（标签）两种刷新节奏，两者的失效时机完全不同。
- **选项 C：标签塞进 working 行，不新增展示位**。否决——整句宽度已被中文措辞吃掉大半，再塞标签必然把两者一起截断，等于用损失信息的方式避免新增展示位。
- **选项 D：把 pi-session-tree 的规则标签也并进来**（新建 `__sessionTreeApi` 弱依赖桥）。否决——规则标签已以 `#` 前缀存在于同一 label 字段（见背景 1），把它当会话标签渲染等于为面板派生视图多开一处渲染面：规则调整后，面板与状态栏的显示会不一致。而且它立刻拉出「规则文件变了怎么重算」的额外链路。
- **选项 E：为了「当轮秒级可见」轮询 JSONL 或让 `session-tree-label` 广播**。否决——为一个装饰性状态栏付文件轮询 / 跨插件广播的成本，收益只有「早一轮看到」。
- **选项 F：加 `extensions-data` 配置（开关 / 标签数量 / 宽度）**。否决——`/wrangle`（widget-wrangler 拦截 `setStatus`）本来就能按 key 关掉任何状态栏，再叠一层自己的开关等于两套开关管一件事。

## 决策

### D1 分支标签状态栏：独立状态栏 key，唯一数据源是 pi 原生 label

**分支标签状态栏（Branch Label Status，正文简称标签状态栏）** 是 whimsical 的第二个展示位。它承载的数据叫**分支会话标签**——两者不是同义词：「分支会话标签」指数据，「分支标签状态栏」指展示位，写文档与起变量名时不要混用。

读当前分支（root→leaf 路径）上的 pi label，**离叶子最近的优先**，最多显示两个，其余折叠成 `+N`。状态栏 **key 是字面量 `whimsical`**，文本形如 `|label:重构阶段 +1`——以半角 `|` 开头（TUI 规范）、词根用「会话标签」对应的英文 `label`，与 `pi-session-tree-tag`（规则标签提醒）在字面上就分得开。

判据：

- 读到的 label 先按 `,` 拆分并**丢弃以 `#` 开头的片段**（那是 `pi-session-tree` 规则标签的落盘形式），只显示非 `#` 部分：单测覆盖 `a,#rule,b` → 显示 `a`、`b`，`#rule` 不计入 `+N`；
- 当前分支无任何 label 时，**不写空串**：用 `setStatus(key, undefined)` 删条目（`setStatus(key, '')` 会留一条永久空状态行——这是 permission-gate 已经踩过的坑）；
- label 数 **> 2** 时状态栏出现 `+N`，N 与未显示的数量一致；**恰好 2 个时显示两个、不出现 `+N`**；
- label 文本先剥 ANSI 与控制字符；含双宽 emoji 时**保留内容**，靠 `visibleWidth` 裁剪保证不撑爆行宽（禁硬编码双宽 emoji 的规范约束的是我们自己的图标，用户写的标签属于数据）。

裁决注记（2026-12-12，D1 判据第 4 条 · 标签里的双宽 emoji）：D1 判据第 4 条原文写「含双宽 emoji 时**保留内容**」，与 ADR-0084 §1 的字符白名单（双宽 emoji 禁止）相反。裁决走 ①：

1. **先剥除**：标签文本中的双宽 emoji、变体选择符（U+FE0F / U+FE0E）、零宽连接符（U+200D）及其组合序列、以及 ANSI / 控制字符一律剥除；
2. **再裁剪**：剥除后按 `visibleWidth` 裁剪到状态栏宽度上限（源码常量），不靠 emoji 的宽度猜测；
3. 0084 §1 与 `check-tui-compliance.ts` 的 `EXEMPT_FILES` **都不改**——标签是运行时数据，源码里没有 emoji，门禁本来就看不见它，故靠单测而非门禁守住这条。

裁决同轮必须落地的单测输入：`🚀阶段` → `阶段`（剥除后不残留变体选择符）；`✅ 完成` → `完成`；纯中文标签原样保留。

### D2 标签只在四个事件上重算，不追求当轮秒级

重算点：`session_start`（含 reload/resume）、`turn_start`、`session_tree`（`/tree` 导航后）、`agent_end`。除此之外不在渲染路径上读树。

判据：四个事件之外不得出现 `label-refresh` 日志行（日志口径见「后果 · 验证方式」）；「`/label` 打标最迟下一轮可见」写进 `extensions/tui/whimsical/README.md` 的「已知边界」节（该节已存在）。

### D3 零新增依赖：不建 pi-session-tree 桥

whimsical 不 import `@zenone/pi-session-tree`，也不消费 `globalThis.__sessionTreeApi`。标签来自 pi 原生 `ctx.sessionManager`。

判据：删掉 pi-session-tree 的安装后，whimsical 的标签状态栏照常工作（有 label 就显示，无 label 就不显示），且不产生任何 warn/error 日志。

### D4 不加配置项，开关交给 `/wrangle`

标签数量、宽度上限都是源码常量。要关掉这条状态栏就用 `/wrangle`。

判据：`/wrangle` 面板里出现 key `whimsical`，并可通过 `Space` 隐藏。

### D5 0114 D4 的第二展示位禁令收窄为「只放分支级状态」

允许新增第二展示位的前提是它承载**分支级、跨轮稳定**的状态；瞬时相（含 abort、compaction 期间）仍只能在 working 行表达，且这三态继续不编文案（ADR-0114 D4 的其余内容不变）。本条**只解禁状态栏**——ADR-0114 D4 对 widget 与 header/footer 的禁令不变，要动它们另开 ADR。

判据：第二展示位上不出现相名、秒数、工具名这三类瞬时信息。

## 权衡

- **选择「只显示非 `#` 的会话标签」放弃了在状态栏呈现规则标签**：规则标签虽与用户标签同落一个 label 字段，但按 D1 判据被 `#` 前缀过滤掉，规则命中仍只由 `pi-session-tree-tag` 的瞬时提醒说明。**前提失效条件**：若用户要「规则标签也常驻状态栏」，必须先把这条 `#` 前缀过滤换成更明确的区分规则（谁写、什么形状、什么时机重算），否则两套显示会互相污染。
- **选择「四个触发点」放弃了秒级**：`/label` 之后要等到下一轮才看得到。**前提失效条件**：pi 若将来提供 label 变更事件，D2 应立刻简化为监听该事件。
- **新增一个状态栏 key 的代价**：状态栏已被多个插件占据（goal / custom-compact / permission-gate / sandbox / rate-limiter / org 等），多一个 key 就多一行。缓解手段是 `/wrangle` 可关 + 无标签时不占行。

## 后果

- 正向：`/tree` 标过的阶段名在长任务期间可见，不必为「我在哪一步」反复打开面板；分支级信息不再挤占 working 行的宽度预算。
- 代价 / 已知限制：`/label` 打标不即时；同屏可能同时出现 `pi-session-tree-tag`（规则刚命中）与本 key（本分支已标注），两者含义不同，靠词根（`tag` vs `label`）区分，仍存在误读成重复的可能；状态栏多占一行。
- 验证方式：
    - 单测（`test/vitest/extensions/whimsical.test.ts`）：标签格式化在 0 个 / 1 个 / 2 个 / 3 个 label 下的产物（含 `+N` 只在 > 2 时出现、去 ANSI、无标签返回 `undefined`）。
    - 日志口径：标签刷新在 `.pi/logs/whimsical_*.log` 记 `label-refresh`，字段 `trigger=session_start|turn_start|session_tree|agent_end`、`labels=<n>`、`shown=<k>`；e2e 断言 `trigger=` 的取值集合与行数，四个事件之外出现该行即 FAIL。
    - e2e（`test/e2e/extensions/whimsical/smoke.test.sh`）：标签链路用环境变量驱动的 helper 扩展（沿用 `test/e2e/helpers/session-namer.ts` 的写法，`E2E_SESSION_LABEL` 缺省即记 error、不设回落值）写入 label，断言日志出现 `label-refresh` 行且 `shown=1`。
    - 文档项（可判）：`extensions/tui/whimsical/README.md`「已知边界」节存在一句话，说明 `/label` 打标最迟下一轮可见——这是 D2 判据里同一要求的**可判形态**（D2 判据原文保留未改，核对时以本行为准）。
    - 不做屏幕像素断言：状态栏在 `-p` 下不稳（该结论已写在现有 `smoke.test.sh` 抬头）。
- 人判项：D3 靠「卸载 pi-session-tree 后标签照常显示」这一个动作即可复核，不依赖任何人的记忆。

## 修订记录

（首版，无历史版本修订；以下为首次提交前 ADR 评审返工时的记载。）

- 2026-12-12 评审返工（背景 1 / 选项 D / D1 判据 / 权衡已直接改入正文）：原背景写「规则标签…只在面板里存在，**不落盘、不进 pi label**」，与代码相反——`pi-session-tree` 的自动打标在 `turn_end` 走 `createSessionTreeWithPi.setLabels`，把规则标签以 `#<label>` 合并写入 pi 原生 label（`extensions/meta/pi-session-tree/index.ts`），与用户标签逗号共存于同一 `getLabel()` 返回值。正文相应改为：背景 1 陈述该落盘事实；D1 新增「丢弃 `#` 片段」判据（否则配置过 tag 规则的会话会把规则标签当会话标签显示并计入 `+N`）；选项 D 的否决理由改以「同一 label 字段多开一处渲染面」为依据；权衡改为「不呈现规则标签」。**D1 判据第 4 条的双宽 emoji 冲突（S1 / P0）本次未动，仍以文末「待裁决」条为准，待人裁决。**

- 2026-12-12 澄清（D5 的作用域）：D5 所称「第二展示位」指 **whimsical 自己的第二个展示槽**；其它插件已有的状态栏 key（例如 `pi-session-tree-tag`，`turn_end` 写入、下一轮无新标签时清空）不在本条门禁范围内，不进这条准入判断，D5 判据只对本条自己的槽生效。**若本意是全仓门禁，须另开一条 ADR 处理**，并把 `pi-session-tree-tag` 这类存量瞬时 key 明确列为例外；那个方向不属于本条。
- 2026-12-12 澄清（D5 的旧措辞）：头部「与 ADR-0101 的关系」原写「**通用**准入门——瞬时**或**分支级」，与 D5 正文「只放分支级」字面相反；头部该行已改写为与 D5 正文一致的表述。第「考虑过的选项」里选项 A 的「按「瞬时 / 分支级」准入」属论证层，保留原文不改，读作**两分**（瞬时相归 working 行、分支级归第二展示位），不是「瞬时信息也进第二展示位」。
- 2026-12-12 待裁决（D1 判据 · 双宽 emoji，**未裁决**）：D1 判据第 4 条「含双宽 emoji 时**保留内容**，靠 `visibleWidth` 裁剪保证不撑爆行宽」与 **ADR-0084 §1 的字符白名单**方向相反——0084 对双宽 emoji 的结论是「**禁止**。宽度不确定（单宽/双宽随终端变化）」，其豁免是**逐文件的封闭清单**且明写「门禁脚本 `check-tui-compliance.ts` 的 `EXEMPT_FILES` 与此处保持一致」，清单里没有 whimsical。两条互斥，走法只有两种，**须由人裁决，本条不自选**：① 按 0084 剥离标签里的双宽 emoji；② 在 0084 的豁免清单与 `EXEMPT_FILES` 里登记 whimsical 并说明「标签是用户数据」。**裁决前本条不得转 accepted**——转了就成「两种实现方向同时被认为正确」。门禁看不见这条冲突：标签内容来自运行时用户输入，源码里没有 emoji，`check-tui-compliance.ts` 恒绿，0084 的三层验收在这一条上静默失效。
- 2026-12-12 澄清（术语 · 「分支会话标签」=「会话标签」）：D1 正文用的「分支会话标签」**不是新概念**，等同 `GLOSSARY.md` 的「会话标签（Session Label）」——正文用它是为了强调读取范围是当前分支（root→leaf），数据、字段、时机都没有第二套。写文档优先用「会话标签」，代码标识符一律用 `sessionLabel`（不造 `branchSessionLabel`）；同时不把「分支标签状态栏」（展示位）与它混称。
- 2026-12-12 勘误（引用层 · D1 判据序号）：上三条把争议项的序号写作「判据第 3 条」，错——D1「判据」四条依次为 `#` 前缀过滤 / 无 label 不写空串 / `+N` 折叠 / 双宽 emoji，emoji 规则是**第 4 条**（`:44`），第 3 条是 `+N` 规则（`:43`）。已就地改为「判据第 4 条」（头部「待裁决」行 + 两条修订记录），判断内容未动。
- 2026-12-12 补记（裁决选项 ② 的落地形状，**未选边**）：选项 ② 若采用，不能就地改 ADR-0084 §1 的决策正文——`docs/adr/README.md`「写错了怎么改」规定论证层不改写、只能追加带日期注记或新开 ADR。正确落地是：另开一条 ADR 声明 whimsical 标签为受豁免的运行时数据 + 在 0084 头部追加带日期注记 + 同步 `check-tui-compliance.ts` 的 `EXEMPT_FILES`，三者同期落地，缺一不可。
- 2026-12-12 评审返工（头部闸门 / 验证方式，**未改决策与判据正文**）：① 头部「待裁决」行只写了「裁决前不得转 accepted」，未写「未裁决期间实现以哪条为准」，与姊妹条 ADR-0154 的写法不对称；现于该行末尾补「本条未通过前，标签里的双宽 emoji 一律按 ADR-0084 §1 剥离；D1 判据第 4 条不得实现」。② D2 判据里的「写进 `README.md` 已知边界节」是不可判的文档交付项（属 SPEC/实施步骤），本次**未删该句**（删判据等于改决策），改为在「后果 · 验证方式」追加一条可判形态；核对时以该行为准。
- 2026-12-12 评审返工（头部 · 适用面与术语，未改决策与判据正文）：① D5 的「第二展示位」原先只在本条文末「澄清（D5 的作用域）」里自限为 whimsical 自己的槽，只读决策段的读者会把 D5 当全仓门禁、判定 `pi-session-tree-tag`（`turn_end` 写入、下一轮清空的瞬时 key）违规并去改别的插件；现把该边界提到头部「适用面」行。② 头部「术语」行原先只列 GLOSSARY 的节名，而 D1 正文用的「分支会话标签」与 GLOSSARY「写文档、起变量名一律用『会话标签』」的规定不同形，读者会起出 `branchSessionLabel` 或以为存在第二种 label 数据源；现于该行补一句读法映射。两处均未改 D1/D5 正文。
- 2026-12-12 评审发现（验证方式 · 判据无可判形态，**未改正文**）：`:82` 的单测表只有 0/1/2/3 个 label 的格式化产物，**没有 emoji 用例**，于是 D1 判据第 4 条（`:45`）在本条内没有任何可判形态——`check-tui-compliance.ts` 扫的是源码、标签内容来自运行时用户输入，恒绿。裁决同轮必须补一例「label `🚀阶段` → 剥除后 `阶段`（若裁决改为放行，期望值为原样保留）」，否则闸门一撤就再没有东西会红。
- 2026-12-12 评审发现（D2 判据 · 文档项双判据，**未改正文**）：`:51` 仍把「『`/label` 打标最迟下一轮可见』写进 `extensions/tui/whimsical/README.md` 的『已知边界』节」列为 D2 判据，与「后果 · 验证方式」里那条自称「核对时以本行为准」的可判形态（`:85`）并存、互相覆盖：按 `:51` 要改 README，按 `:85` 又不判它。把文档交付项移出决策段属改写决策正文，留待人处理；在此之前核对 D2 只看 `:85`。
- 2026-12-12 裁决（D1 判据第 4 条 · 双宽 emoji，**追加注记不改正文**）：走选项 ①「剥除」，与 ADR-0084 §1 一致，不动 0084 与 `EXEMPT_FILES`；判据见 D1 后的「2026-12-12 裁决注记」。头部闸门行改为「裁决」行，状态转 `accepted`。裁决同轮要求落地的三组单测输入随实现落地（见 `test/vitest/extensions/whimsical-labels.test.ts`）。
- 2026-12-12 实施期勘误（验证方式 · 单测位置，**未改正文**）：「后果 · 验证方式」把标签格式化的单测位置写作 `test/vitest/extensions/whimsical.test.ts`，实施时该纯函数层单独成文件，0/1/2/3 个 label 的产物用例落在 `test/vitest/extensions/whimsical-labels.test.ts`（`whimsical.test.ts` 只留状态机与 `commandObject` 表）。按本行核对 D1 判据的格式化用例，正文按「论证层不改写」保留原样。
- 2026-12-12 实施期勘误（D1 裁决注记第 1 条 · 剥除集合，**未改正文**）：裁决注记只写「双宽 emoji … 一律剥除」，实施时发现 `\p{Extended_Pictographic}` 覆盖不到四种双宽形态——国旗（`\p{Regional_Indicator}`）、肤色修饰符（`\p{Emoji_Modifier}`）、键帽的 U+20E3、子区旗的 tag 字符（U+E0020–U+E007F）。实现侧把这四类并入剥除集，单测按形态各锁一例（`🇨🇳中文` → `中文`、`👍🏽好` → `好`、键帽 → 基字符、子区旗 tag 字符 → 空）。
