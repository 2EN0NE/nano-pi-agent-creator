# ADR-0124: resources-tree 的 prompt 组成按「静态/动态」分区检测

- 状态：accepted（2026-11-22 实现落地，见修订记录）
- 日期：2026-11-22
- 关系：延伸 ADR-0066（`systemPromptOptions` 就地裁剪的语义）；不取代任何 ADR；消息级注入归因不在本文范围，未来另立
- 术语：静态区 / 动态区 / 强制 prompt / `~k` 估算口径（见 `GLOSSARY.md`「resources-tree（资源树面板）」）

## 背景

`resources-tree` 面板的 `Prompt` 列自称展示"prompt"，实际只读一个字段：

- `extensions/context/resources-tree/index.ts:190-196`：`before_agent_start` 里取 `event.systemPromptOptions.contextFiles`，写进 `state.loadedContextFiles`；
- `extensions/context/resources-tree/widget/core.ts:98`：折叠行 `Prompt N`，N = `contextFiles.length`（**文件个数**）；
- `extensions/context/resources-tree/widget/prompt.ts`：展开视图按目录列文件名。

即：它检测的是 **AGENTS.md 链**，而"prompt 组成"远不止这一项。以本机一条真实会话的**请求侧 transcript** 看分量分布：`project_context` 约占静态成本的一半，另一半（工具声明 + 其余 section）现状完全不显示，其中工具声明成本今日 **100% 未被检测**。

> **数值不进决策**：精确字符数、token 数、占比与逐 section 分解会随插件增删、配置与 pi 升级变化，属**易变观测**。最近一次观测、测量环境与重跑方法见 [`docs/resources-tree-prompt-measurements.md`](../resources-tree-prompt-measurements.md)。本文只用它的**量级**（"约一半"），不复制具体数值——需要数字时去那份文档，它才是这些数字的家。

同时，pi 的若干实现事实决定了"补全"该怎么做，这四条是本 ADR 的事实底座（其中的文件行号与字段名对 **pi 1.5.0** 有效，仅用于排查；契约本身以文字语义为准，行号漂移不代表契约失效。本仓 `resources-tree` 的源码行号同理，只对应写下这段时的实现）：

1. **prompt 结构是 `role:"system"` 的增量补丁**：首轮 `content:""` + `sections: {preamble, tools, rules, docs, project_context, skills, addendum, cwd}`（`addendum` 由启动参数 `appendSystemPrompt` 生成），之后每次 `before_agent_start` 只写变化的 section（`agent-session.js:1345` 用 `diffSystemPromptSections`；`pi-ai/dist/types.d.ts` 的 `sections: Record<string, string | null>`）。**这条 system 消息会以 `type:"message"` 写入会话文件**（`agent-session.js:1346` 构造 `{role:"system", content:"", sections, toolsAdded}` → `appendMessage`；实测会话 jsonl 里确有 `"role":"system"` 条目，命中计数与取数命令见观测文档），`buildSessionProjection().messages` 也保留它（`session-manager.js:171-172` 的 `role === "system"` 分支）。所以结构有两处可读：会话分支与请求侧 transcript。D2 选**请求侧** `context_with_system` 的 `messages`（其类型注明 "the full transcript including system messages"），理由是它就是本次请求真正要发的结构，避免与"会话投影 + 压缩/`context_edit` 重算"两个真相互相漂移。`getCurrentSystemMessage` / `getSystemMessageText` 从 `@earendil-works/pi-ai` 根导出。
2. `buildSystemPromptSections` **未导出**给扩展（`@earendil-works/pi-coding-agent` 的 `exports` 只有 `.` 与 `./rpc-entry`，`dist/index.d.ts` 只导出类型 `BuildSystemPromptOptions`）。"自己重放一遍 pi 的基线"这条路不存在。
3. `ctx.getSystemPromptOptions()` 返回 `_baseSystemPromptOptions`（`agent-session.js:2862`），而 `before_agent_start` 交给 handler 的是**拷贝**（`extensions/runner.js:1118`）——它是**加载器基线**，看不见运行时裁剪（preset 裁 `skills`、prompt-editor 重建）。**且它只在命令 ctx 上存在**：事件 ctx（含 `before_agent_start`、`context_with_system`）上 `ctx.getSystemPromptOptions` 为 `undefined`（ADR-0066 的实测定论），事件侧只能拿到 `event.systemPromptOptions` 拷贝。
4. 任何扩展 `return { systemPrompt }` 会写入 `forceSystemPrompt`（`runner.js:1147`），请求侧结构退化为一段文本；但 `buildSystemPromptSections` 完全不看该字段（`system-prompt.js:68-76`），所以**逐请求重放的 sections 不受强制 prompt 影响**（强制 prompt 只改文本，不改结构记录）。

参照实现 `pi-context-view`（本机 npm 已装）的口径与此一致：以 pi 原生记录的结构为基线、`ctx.getSystemPrompt()` 只用于强制 prompt 检测、section 定位 fence-aware、强制 prompt 且标记不可定位时**拒绝归因**。

## 考虑过的选项

- **选项 A（采纳）**：静态区 = 请求侧 transcript 里 pi 原生记录的 prompt 结构（`sections`，含 `addendum`）+ 工具声明；动态区 = 强制 prompt 造成的整段替换 + 对话历史计数；sections 之外的文本只报来源计数、不报 token。结构与文本一律来自 pi 自己的记录，`options` 只提供身份信息。
- **选项 B**：以 `ctx.getSystemPromptOptions()` 作为结构来源。被否决——它是加载器基线（事实 3），preset 裁 `skills` 后静态区会显示未裁剪的值，且没有 section 边界。
- **选项 C**：自己重放 `buildSystemPromptSections` 造基线。被否决——函数未导出（事实 2）；要复制其实现才能做到，等价于把 pi 的内部拼接逻辑在插件里维护一份。
- **选项 D**：静态区冻结首轮快照（数字恒定可比）。被否决——静态 section 在会话中途确实会变（同一会话中途出现过只含 `skills` 一条 delta 的 system 消息，见观测文档），冻结会让"改了 AGENTS.md 却显示旧值"成为新的检测不实；而 per-part diff 已能表达变化。
- **选项 E**：强制 prompt 时按 section 锚点对齐、强行归因到插件。被否决——区分不出"追加"与"重建噪声"，会把 preset 的重建误差报成"某插件注入 20k"。权威实现同样明确拒绝（整段 prompt 不构成任何块/追加的证据）。
- **选项 F**：把 `/context injections` 的能力（逐项预览、可交互详情）在 widget 里重做一遍。被否决——展开视图是 3 列并排、每列仅 `(fullWidth-2)/3`（80 列时 26 字符），预览不可读；且 widget 是纯被动 `setWidget`，没有逐行选中/滚动能力。重复建设约上万行。
- **选项 G**：本次一并做消息级注入归因（`tool_result` 里的 `<system-reminder>`、压缩、隐藏 custom message）。延后——它与本主题不同：归因要解析各插件的消息约定，属独立决策，另立 ADR。

## 决策

### D1 分区定义

**静态区** = pi 原生记录的 prompt 结构（`sections`）+ 工具声明（`toolsAdded`）；**动态区** = 请求侧相对静态的差额（强制 prompt 带来的整段替换）+ 对话历史计数。

两种"追加"必须在口径上分得开，否则同一个词会指两笔钱：

- **section 内的追加**：`appendSystemPrompt` 与自定义 section 在 pi 里就落成 section（`system-prompt.js` 写 `promptSections.addendum`），所以是**静态项**，逐字计入 `Prompt ~k`；
- **sections 之外的文本**（later system message 的 `content` 等非常规注入）：这是本文所说的**外部追加**，只报**来源计数 `+N`**，**不参与任何 token 加总**。

判据：① 任何把外部追加的 token 加进 `Prompt ~k` 的实现，在有 later system `content` 时会让"两列和 = 静态区"失衡——这是可直接观察到的违约；② 任何把消息（对话历史）算进静态区的实现，会在没有 preset/配置变化的情况下让静态区数字自己跳动。

### D2 数据源分层

**结构**取自 `context_with_system` 事件的 `messages`：`getCurrentSystemMessage(event.messages)` 给 `sections`，同一消息上的 `toolsAdded`（`Tool[]`，完整工具声明）给工具声明规模，同一事件的 `messages` 也用于对话历史计数。`ctx.sessionManager.buildSessionProjection()` **只**用于"当前分支"的边界与历史条数，不作为结构来源（它会话分支里同样有 system 消息，但那是投影 + `context_edit`/压缩重算后的结果，与本次请求的实际结构可能错位，见事实 1）。

**身份信息**（`contextFiles` 路径、工具名与 `customPrompt` 名称）只在 `before_agent_start` 的 `event.systemPromptOptions`（拷贝）里取并缓存进状态。注意 `options.toolSnippets` 是**一行说明文本**，只能用来取**键名**（工具名），**不用于计量**——工具声明的规模唯一来源是 transcript 上的 `toolsAdded`。缓存生命周期：`session_start` 清空、`before_agent_start` 重建、run 内复用，不跨 `/reload` 沿用——`before_agent_start` 每个 run 一次、`context_with_system` 每次 provider 请求一次，同 run 内两者不会错位。

两类证据分开写、不互相当理由：事件 ctx 上 `ctx.getSystemPromptOptions()` 恒为 `undefined`（ADR-0066 的实测定论）；`ContextWithSystemEvent` 只带 `messages`（类型定义决定，不是实测）。`ctx.getSystemPrompt()` **只用于强制 prompt 检测**（与基线重放比较是否相等）。字段名对 **pi 1.5.0** 有效：若将来 `toolsAdded` 改名或消失，按 D4 的保底处理（`Prompt —`、工具列不报 `~k`），**不得**回退到从 `options` 估算。

判据：① 若某实现从 `options` 取文本，切 preset 裁剪技能后静态区仍显示裁剪前的技能正文；② 若某实现在 `context_with_system` 里读 `ctx.getSystemPromptOptions()`，那里恒为 `undefined`——身份信息必须来自更早缓存的 `before_agent_start` 副本；③ 若某实现从 `buildSessionProjection()` 取 section 结构，`/compact` 或 `context_edit` 改写后会与本次请求实际结构不一致（两个真相互相漂移），且丢掉"请求侧已发生的变化"；④ `/reload` 后首屏把项目追加块全部标成 `?`，说明身份缓存没在 `session_start` 清空、没在 `before_agent_start` 重建；⑤ `Tools ~k` 塌到每个工具几十字符，说明量的是 `options.toolSnippets` 而不是 `toolsAdded`——两者差两个数量级。

### D3 每轮最新 + per-part diff

静态区数值永远是最新一次请求的量（不冻结、不累计计数）；与上一次相比的变化以 **per-part 标记**表达，标记渲染在展开视图的对应 section 或来源的**行尾**：

| 标记 | 含义           | 出现条件                                          |
| ---- | -------------- | ------------------------------------------------- |
| `+`  | 本轮新增       | 上一轮没有、这一轮出现的 section 或来源           |
| `-`  | 本轮移除       | 上一轮有、这一轮消失的 section 或来源             |
| `!`  | 本轮内容被替换 | 同名 section 仍在但字符数变化超出估算误差（±15%） |

替换标记用 `!` 而不是 `~`：`~` 已占用为 token 估算前缀（`~<k>`），两者同屏会读混。

per-part 标记**不进折叠行**：折叠行只保留 D7 那套语义标记（`*` / `F` / `—` / `?`），否则会拼出 `Prompt F*!` 这类无法解读的叠写。

判据：折叠行数字允许跳动但不得"只跳不解释"——任何跳动都必须在展开视图里找到对得上的 `+` / `-` / `!` 行；两者对不上（比如数字涨了但无 `+`）即为违约。

### D4 section 定位规则

结构可用时按 pi 的拼接顺序计算 offset（不搜索文本）；外部追加（D1 定义的 sections 之外的文本）的块切分**只在 section 之外的空白区域**进行，按行首锚定 + 闭合标签、fence-aware（跳过 fenced code block 与已消费区间）。

**结构不可用**的判据写死为：`getCurrentSystemMessage(event.messages)` 返回 `undefined`，或其 `sections` 为空对象。此时**不扫描、不归因、不给 `~k`**，`Prompt` 列显示 `—`（标记表见 D7）。按 D2 的数据源，这属保底情形（请求时首条 system 消息是常态，runner 甚至在 handler 丢掉它时直接报错）——保底宁可"不显示"，不能"显示错数"。

判据：本仓 `AGENTS.md` 自身含 `<project_instructions …>`、`<available_skills>` 等示例文本，不跳过 fence 的实现会把 `project_context` 切碎；而结构不可用时若退化成整段扫描，就会凭空造出 `~k` 并对切碎的片段归因——正确行为是显示 `Prompt —`。

### D5 强制 prompt 分级

强制 prompt（forced，即 handler `return { systemPrompt }` 写入的 `forceSystemPrompt`）按标记可定位性分三级：

- 标记仍可定位（纯追加，或重建保留了 `<section>` 包裹）：正常定位 + 归因，折叠行加 `*`；
- 标记不可定位（整段替换、无 XML 包裹）：整段当作一块 `F`，**不做归因**；
- 被强制 prompt 覆盖掉的、会话里记录过的 section 编辑：以 0 token 行标注"被覆盖"。

判据：在不可定位的文本上归因，会把重建噪声报成"某插件注入 X"——展开视图出现无法自证的来源名即为违约。

### D6 归因唯一性

只有当块内**唯一**命中"已注册工具名 / 命令名（≥3 字符）"或"完整路径"时才归因到该来源；多个或零个命中一律归入 `?` 未归因，整体计作 1 个来源。归因一律视为猜测，UI 必须体现（行首 `?`、折叠行计入来源数）。

判据：宽松匹配会把所有含 `read`/`bash` 的文本块归到内置工具——用一节普通文档夹具即可捕获。

### D7 折叠行口径

- `Prompt <section数>+<来源数> ~<k>`；无外部来源时省略 `+n`。`~k` **只计 `sections`（含 `addendum`）**，**不**含 `toolsAdded`、**不**含 sections 之外的文本（后者只计入 `+n` 的计数）。
- `Tools <active>/<total> ~<k>`：工具声明成本归此列，来源是 transcript 上的 `toolsAdded`。
- `Skills <xml>/<fs> ~<k>⊂`：个数 + **技能清单文本**（`sections.skills`）的成本。这笔钱**已含在** `Prompt/Context ~k` 里，故尾随 `⊂` 标记「从属于 Context」，**不参与任何加总**。只报个数（不给 `~k`）的情况：拿不到结构，或 `sections` 里没有 `skills`（不猜 0）。量的是清单（name/description/path），不是技能正文——正文按需加载、不进 system prompt。
- `~` = `chars/4` 估算，**仅用于跨轮对比**，不作为预算结算依据（±15% 量级误差）。
- **恒等式**：`Prompt ~k` + `Tools ~k` = 静态区成本，且**在任何输入下都成立**（靠 `+n` 不参与加总保证）。这是 D1 与 D7 自洽的唯一检验点：一旦哪个实现把外部追加的 token 也加了进去，恒等式就会在有 later system `content` 的会话里破。

标记语义（可叠加，如 `Prompt F*`）：

| 标记 | 含义              | 出现条件                                                                             |
| ---- | ----------------- | ------------------------------------------------------------------------------------ |
| `*`  | 本轮是强制 prompt | handler `return { systemPrompt }` 生效（D5 第一级）                                  |
| `F`  | 整段不可定位      | 强制 prompt 且无 `<section>` 包裹（D5 第二级），不做归因                             |
| `—`  | 无结构、不检测    | `getCurrentSystemMessage` 返回 `undefined` 或 `sections` 为空（D4），**不显示 `~k`** |
| `?`  | 来源未归因        | 只出现在展开视图的块来源上（D6），不影响 `~k` 的可信度                               |
| `⊂`  | 从属于 `Context`  | 只出现在 `Skills ~k` 上：这笔成本已含在 `Context ~k` 内（2026-11 修订，见修订记录）  |

判据：① `Skills` 列出现 `~k` 却**不带 `⊂`**、或带了 `⊂` 却**把它从 `Context ~k` 里减掉** → 与口径不符；`Context ~k` 漏 `skills` section、或含 `toolsAdded` → 与口径不符；② 结构不可用时仍显示 `~k`、把不可检测写成 `?` 而不是 `—`、或在可信数值旁混用 `?` → 标记误用；`Skills ~k` 在结构不可用（或无 `skills` section）时出现 → 从属标记被当成了"总能算"；③ `Context ~k` + `Tools ~k` ≠ 静态区（在带外部追加的会话里出现差值）→ 加总口径破，查是否把 `+n` 算进了 token（`Skills ~k` 是从属视图，**加总时一律不计**）。

### D8 详情深度

widget 展开只到"行 + token + `project_context` 按 `contextFiles` 拆成的文件链"；不做原文预览、不做可交互详情页。详情指路 `/context injections`，用 `pi.getCommands()` 探测存在性并缓存结果，不存在时不硬编码安装提示。

判据：在 `(fullWidth-2)/3` 宽度内出现被截断的半句预览，即违约。

### D9 计算时机与成本

分析在每次 `context_with_system` 里做一次并缓存（身份信息用 D2 在 `before_agent_start` 缓存的副本）；`render` 只读缓存，不做差分或扫描。

判据：render 内做全量差分会在长 prompt（>100KB）上产生可感知的每帧开销。

### D10 非目标

消息级注入归因（`tool_result` 的 `<system-reminder>`、上下文压缩、隐藏 custom message）不在本 ADR 范围；本 ADR 只承诺在展开视图给一行 `对话历史 <条数> ~<k>`。该主题另立 ADR。

## 权衡

- 选"每轮最新"放弃了"折叠行恒定可比"，换来的是与 pi 自身语义（sections 即每轮 delta 结果）一致，且省掉一套冻结/漂移状态机。代价是切 preset、改 AGENTS.md 后的下一轮数字会跳，需要 per-part 标记解释。
- 选"归因是猜测"放弃了确定性：真相只在 `/context injections` 的逐项视图里。代价是用户可能看到 `? 未归因` 而无法定位来源；收益是不制造假来源。
- 选"静态区不含消息"放弃了"一个面板看全 context"，换来的是一条清晰的边界：静态区回答"这个项目启动一次要付多少固定成本"，消息成本另算。
- 选"`appendSystemPrompt` 算静态"放弃了"用户自己追加的字单独成列"：两行追加会藏在 `addendum` 这个 section 名下，代价是用户看不出"这块是我加的"。收益是加总恒等式在任何配置下都成立，不需要为追加维护第二套口径。
- 前提失效条件（升级时先看这四条，而不是先怀疑 ADR 写错）：
    - pi 若把 `appendSystemPrompt` 移出 sections（不再生成 `addendum`），D1 的静态归属需重定；
    - pi 若给 `toolsAdded` 改名或移除，D2 必须重审——**会让静态区少算一块且不报错**，退化信号是 `Tools ~k` 塌到接近 0；
    - pi 若不再以 system delta 注入 prompt（改为整段写入、不再暴露 `sections`，或把 system 消息从 `context_with_system` 的 transcript 里拿掉），D2 必须重审；
    - pi 若重命名或新增 section（完整名单见背景事实 1），未知 section 必须原样占位而不是丢弃。

## 后果

- 正向：`Prompt` 列从"AGENTS.md 文件数"变成"prompt 结构 + 外部追加的来源计数"；工具声明成本首次可见（量级：约占静态成本三分之一，精确值见观测文档）；`project_context` 从一坨总量拆到具体文件。
- 代价 / 已知限制：
    - 依赖 `@earendil-works/pi-ai` 的 `getCurrentSystemMessage` / `getSystemMessageText` 与 section 命名；pi 升级可能静默退化（未知 section 按原样显示，不丢弃）。
    - 历史条数与分支边界取 `buildSessionProjection()`，它只覆盖**当前分支**（`/fork` 前的 delta 在父分支），与 pi 自身恢复工具声明的口径一致；结构本身不取它（投影与请求时点可能错位，见事实 1）。
    - `~k` 为 `chars/4` 估算，含 ±15% 量级误差，不用于预算结算。
    - 本文**不携带精确尺寸与占比**：它们会随插件增删与 pi 升级变，只住在 [`docs/resources-tree-prompt-measurements.md`](../resources-tree-prompt-measurements.md)。该文档目前只有一次**一次性观测**（2026-11-14）、尚未提供可复跑探针——复跑前不得把其中数字当作今天的基线。
    - 不实现可交互详情页（依赖 `/context`）；若未安装 `pi-context-view`，详情能力退化到设置面板里的文件清单。
- 验证方式（实现落地时补齐，仅"无报错"不算）：
    - vitest（headless snapshot）：用固定夹具（含 fenced code block 内伪标签的 `project_context`、两条 system delta、一条强制 prompt 追加、一条 sections 之外的 `content`）渲染 → 断言：
        - section 行数与 token 显示、`+N` 来源数、`Prompt F*` 分支、无结构的 `Prompt —` 分支（不渲染 `~k`）；
        - **恒等式**：`Prompt ~k` + `Tools ~k` = 静态区，且在带 sections 之外 `content` 的夹具里仍成立（该内容只增 `+N`、不加 token）；
        - **per-part 标记**：夹具里替换一次 `project_context` → 该 section 行尾出现 `!` 且 token 差值方向正确；删掉一个 section → 出现 `-`；
        - 无行超宽（`assertWithinWidth`）。
    - e2e（真实 Pi，仅 mock LLM）：真实请求后展开 widget → 断言出现 `project_context` 行、`Tools … ~` 、以及外部追加为非零或 `+0` 省略；`/reload` 后再发一轮 → 项目追加块仍能命名（不整片退化为 `?`，验 D2 的缓存生命周期）；产物检查 `.pi/logs/resources-tree_*.log` 里一次请求一条分析摘要。

## 修订记录

只追加，不改写已有条目：

- 2026-11-22 实现落地（状态 proposed → accepted）：按 `D1..D10` 落地 7 个 ticket（`.scratch/resources-tree-prompt-composition/issues/01..07`）。验证方式逐条满足：vitest 5 个文件 44 用例（`resources-tree-composition` / `-prompt-column` / `-widget` / `-history-detail` + 既有窄宽回归）覆盖分段计量、文件链、fence-aware 追加、forced 三级、per-part diff、历史行与详情指路；e2e（真实 Pi + 仅 mock LLM，`--ext resources-tree --tui`）断言折叠行 `Prompt N ~k`、`project_context`、`Tools a/t ~k`、末屏无 `Prompt —`、日志含 `prompt composition … forced=…`。落地时的一处口径微调：`+N` 计入 `?` 未归因，因此"一个插件的两段追加"会显示 `+2`（与 D6 一致，已在 vitest 固化为用例）。

- 2026-11-22 勘误（同为 proposed、未进入发布，故就地改正）：背景事实 1 原写"system 消息不写入会话文件 / 全库检索命中 0 个文件"及"`buildSessionProjection().messages` 不含 system 消息"，两者均与实测不符——system 消息以 `type:"message"` 持久化（`agent-session.js:1346`），`buildSessionProjection` 也保留它（`session-manager.js:171-172`），实测 131 个会话 jsonl 命中 `"role":"system"`。D2 的**决策不变**（结构取请求侧 `context_with_system`），但理由改为"避免投影与请求时点两个真相互相漂移"；D2 判据 ③ 与后果里的对应措辞同步更正；观测文档的"复跑方法"由"必须写临时扩展"改为直接读会话 jsonl。
- 2026-11-22 评审修正（本身为 proposed、未进入发布、无外部引用，故就地改正）：① D1 明确 `appendSystemPrompt` 落成 `addendum` section ⇒ 属静态，`+N` 降为来源计数不参与 token 加总；D7 把原来的"三列互不重叠"换成**恒等式**（原"`~k` 只计 sections 与外部追加"与 D1 把外部追加列入动态区自相矛盾）；② D2 工具声明规模的来源由 `toolSnippets` 更正为 transcript 上的 `toolsAdded`（前者是 `options` 上的一行说明，不承载完整声明，量它会把 `Tools ~k` 量成加载器基线）；③ D3 补 per-part 标记符号表（`+` / `-` / `!`）与"不进折叠行"的约束，D7 判据补恒等式一条；④ 背景与后果里的精确尺寸、占比、pi 行号改为"易变观测"，数值移入 `docs/resources-tree-prompt-measurements.md`，ADR 只留量级与指针（含"该观测尚未复跑"的已知缺口）。

- 2026-11-22 实现口径的两处偏差（记录而非改写 D4/D5）：① D4 原写"行首锚定 + 闭合标签 + fence-aware 扫描"，实现改为**按 section 原文顺序 `indexOf` 定位**——因为结构始终来自 transcript（有 replay），原文逐字出现在请求文本里，`indexOf` 比标签扫描更简单且天然免疫 fenced 伪标签（vitest 有用例固化）；标签扫描只在"没有结构、只有文本"时才需要。② D5 的"被吃掉的 section 以 0 token 行标注"实现为 `name (已被替换)`（opaque 视图内，不显示 token 数字），语义等价、少一列噪声。

- 2026-11-22 同日复盘：上一条「两处口径偏差」**收回**，代码按 D4/D5 原文补齐（上一条仅作过程记录保留）。① D4 的两段式实现为：**原文顺序精确 `indexOf`（等价于按拼接顺序求 offset，可达路径上逐字等价）+ 行首闭合标签回退**；回退分支 fence-aware（fenced code block 内伪标签不参与），并同时接受多行 `<name>…</name>` 与单行形态，覆盖"section 被就地改写但保留包裹""section 被重排"两种原文匹配不到的情形。② D5 的 0 token 行在**部分定位**下实现（`name  ~0  (已被替换)` + `(结构未完整定位：N/M 段在请求中)` 计数行）；**一段都没定位到**时折叠为一行 `(整段被替换，无法归因)`——此时逐段列全是 0，属噪声而非信息。opaque 仍**不归因**（D5 硬约束不变）。vitest 已固化：改写保留包裹仍可归因、fenced 伪标签不参与定位、partial 与全丢两种渲染。

- 2026-11-22 Context 语义统一（同日，D1–D10 不变，只改命名与启动头）：① 面板列名 `Prompt` → `Context`，正文里的 `Prompt ~k` 一律读作 `Context ~k`，恒等式 `Context ~k + Tools ~k = 静态区成本` 不变；模块随之更名 `widget/prompt.ts` → `widget/context.ts`（导出 `contextHeaderLabel` / `renderContextColumn` / `buildContextLines`），e2e 断言同步为 `Context N ~k`。② 启动头原 `[Context]` 拆成 `[Context Files]`（AGENTS 链）与 `[System Prompt]`（`SYSTEM.md` / `APPEND_SYSTEM.md`），并把 header 的 context 发现从"两个硬编码路径的 `AGENTS.md`"换成 pi 自己的 `loadProjectContextFiles`——原实现漏掉祖先链（实测 `<worktree>/AGENTS.md` 20.2k 完全不可见）、`AGENTS.override.md`/`CLAUDE.md` 候选与 worktree 遮蔽去重；全局配置根改用 pi 的 `getAgentDir()`（尊重 `PI_CODING_AGENT_DIR`，写死 `~/.pi/agent` 会报出 pi 并不加载的那一份）；`[System Prompt]` 两份**互斥**而非叠加——按 `ctx.isProjectTrusted()` 判定哪一份生效，未生效的一方就地标 `(未生效：项目未 trusted)` / `(未生效：项目文件优先)`，不再只在两份都存在时给一句笼统提示；"存在但未生效"的候选以 `(被遮蔽 N)` 计数呈现、明细进日志。③ 术语分层写进 `GLOSSARY.md`：「启动发现」（header，磁盘一次性）与「运行期组成」（面板，每请求）自此是两个词。④ `tools` section 行加后缀`（清单）`以区分 `Tools` 列的工具声明成本；未归因追加补块数 `? 未归因 N 块`（不列候选来源名，D6 不变）。

- 2026-11-22 文档收尾（D1–D10 与状态均不变，只修文面）：① 删除修订记录末尾一行编辑残留（上一条 bullet 结尾的半句重复 + 两个非法字节，渲染为乱码前缀「级与指针…」）；② 背景事实 1 里的会话命中计数（131 / 5）移入 [`docs/resources-tree-prompt-measurements.md`](../resources-tree-prompt-measurements.md)，正文只留"确有该条目 + 计数见观测文档"——与本 ADR 自己援引的"易变内容只引用，不复制"一致；③ 背景的事实底座补一句：本仓 `resources-tree` 的源码行号与 pi 行号同属会漂的坐标，只对应写下这段时的实现；④ 错字「塔到接近 0」→「塌到接近 0」。

- 2026-11-28 **D7 修订：`Skills` 列显示从属成本**（D1–D6、D8–D10 不变；恒等式不变）。原口径「`Skills` 只报个数、不报 token」的动机是「避免同一笔钱两列重复显示」，但它有一个前提被忽略了：**折叠态是常态**，而成本只在展开的 `Context` 逐段视图里才看得见——于是「技能清单占多少」在绝大多数时间不可见。改法不是把 skills 从 `Context` 里拆出去（那会破坏 `Context ~k` + `Tools ~k` = 静态区这个自洽检验点），而是把它定为 **`Context` 的子集视图**：`Skills <xml>/<fs> ~<k>⊂`，尾随 `⊂` 标记「已含在 `Context ~k` 内，加总时一律不计」。附带约束三条：① 拿不到结构、或 `sections` 里没有 `skills` 时不显示 `~k`（不猜 0，与 `Context —`/`Tools` 的空成本同口径）；② 展开视图给一次 `⊂` 的释义行，折叠行的宽度预算（`(width-2)/3`，80 列时 26 格）放不下释义；③ 判据同步改成「出现 `~k` 却不带 `⊂`」「带了 `⊂` 却把它从 `Context ~k` 里减掉」两个反例。验证：vitest（折叠单元格 `Skills 5/3 ~1.2k⊂`、以下路径逐条固化：无结构 / 结构可用但无 `skills` section / `opaque` 且 `skills` 已被替换 / 窄宽度截断仍带标记 / 极窄宽度（`cw ≤ 2`）尾缀不出场 / 展开视图标题 + 释义行 / `Context` 合计仍为全量）+ e2e（预置一个技能后断言 `Skills <n>/<m> ~…⊂`，标记与数字**绑定**在同一个正则里）。

- 2026-11-28 评审收口（D7 修订本身不变，补三条实现约束与一条测试纠正）：① **窄宽度不得丢标记**——折叠单元格统一走 `truncateToWidth` 从右截断，会把 `⊂` 吃掉却留着 `~k` 数字，正是本修订要防的误读；改法是把尾缀排除在截断预算外（`fitCell(label, keep)`），先按 `cw - |keep|` 截头部再拼回标记，`Skills 12/45 ~123k⊂` 在 50 列（单元格 16 格）下渲染成 `Skills 12/45 ~…⊂`。**窄到放不下「字符 + `…` + 标记」（`cw ≤ 2`，即终端 5–10 列）时尾缀不出场**：此时头部会被截成光秃瘪的 `…`，孤立的 `⊂` 既没有数字可属、还把 `S…` 这个单元格身份摸掉了；再窄（`cw ≤ 1`）保留它更会宽出 1 格——pi-tui 对超宽行是 `throw`（`tui-main-screen.js`「Rendered line … exceeds terminal width」），整个 TUI 会停下。vitest 因此在 5–10 列锁死「不超宽且无孤立标记」，11 列锁死「`S…⊂`（身份与标记同时在场）」。② **`opaque` 时不给成本**：`forced === 'opaque'` 且 `droppedSections` 含 `skills` ⇒ 该段不在本次请求里，此时 `Context` 报的是请求文本（`F*`）、展开视图标 `(已被替换)`，Skills 列再宣布「~k 已含在 Context」就是同一帧两个互斥结论。③ **e2e 断言纠正**：原「孤立 `⊂` + `demo-skill` 出现」两条都验不到 Skills 列——`demo-skill` 会被 pi 启动横幅的 `[Skills]` 分组命中（`header.ts` 的 `add('Skills', …)` 列的就是技能名），折叠态 widget 从不渲染技能名；而 `⊂` 在全仓渲染路径里只有本 widget 会发（另一个 `会话 ⊂ 项目 ⊂ 全部` 只存在于 permission-gate 的源码注释），单独出现也不构成验收——本修订的口径是「标记必须与数字同现」。故改为对 Skills 单元格做一条同时绑数字与标记的正则（`~` 有 `~153` / `~1.2k` 两形态，故 `k?`），删掉 `demo-skill` 断言。

- 2026-11-28 评审收口二（上一条的「`cw ≤ 2` 边界」**收回**）：标记的出场条件不是「宽度够不够放 `字符 + … + 标记`」，而是**截断后 `~` 数字还在场**。实测 `Skills 12/45 ~123k⊂`（20 字符）在 35 / 41 / 47 列（单元格 11 / 13 / 15 格）分别渲染成 `Skills 12…⊂` / `Skills 12/4…⊂` / `Skills 12/45 …⊂`——**标记在场、数字完全不在场**，正是本条修订要消除的那类误读，而 40 列上下（tmux 分栏、半屏终端）是常态宽度，不是边角。故 `fitCell` 改为：按 `cw - |标记|` 截头部，仅当截断结果仍含 `~` 时才拼回标记，否则回落到「整标签截断」（此时标记不出场，数字残片 `~…` 仍在，读者不会把它读成「已计入」）；`cw ≤ 2` 只是这条规则的自然推论，不再是独立边界。vitest 改为全区间不变量：5–60 列逐列断言「标记出现 ⇒ 同格有 `~`」+ 50 / 47 / 35 三处定点形状。同批两处非代码修正：① `skillsHeaderLabel` 与释义行判据改为共用一次 `skillsSectionTokens` 取值（否则口径分叉会出现「有 `⊂` 没释义」）；② ADR-0126 背景、CHANGELOG `Unreleased` 与基座版本号同步到 1.7.0。
