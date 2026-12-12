# ADR-0152: 项目子路径上下文的双段规则：祖先段进 system prompt、后代段进工具结果

- 状态：proposed
- 日期：2026-12-12
- 关系：修订 ADR-0115（D1 的边界取值、D2 的文件名与每目录份数）
- 涉及路径：`extensions/context/project-subpath-context/`

## 背景

ADR-0115 落地的插件只覆盖一件事：工具访问 **cwd 之下**的路径时，把该路径目录链上的 `AGENTS.md`
与后代 `.agents/skills` 追加到**那一次的工具结果**。三个约束是写死的：文件名只能是 `AGENTS.md`、
每个目录最多一份、方向只有「cwd → 目标」。

用户提出的需求打破了这三条里的两条：文件名要可配（`README.md`、`docs/**/*.md`），方向要双向
（「用户级目录 → cwd」这一段可以作为**前缀**常驻）。要判断这个需求是否成立，必须先核清 pi 原生对
各类资源在**路径方向**上的既有行为——否则会把现有的活重做一遍：

- **上下文文件**：`loadProjectContextFiles` 先读全局 `agentDir` 的上下文文件，然后从文件系统根 `/`
  一路到 cwd 逐个前插（前缀序），候选名固定五个（`AGENTS.override.md` / `AGENTS.md` / `AGENTS.MD` /
  `CLAUDE.md` / `CLAUDE.MD`）。**祖先链已由 pi 完成，且范围到 `/`。**
- **skills**：`collectAncestorAgentsSkillDirs(cwd)` 逐级上溯 `.agents/skills`，**止于 git 仓库根**
  （找到仓库根即停），另加全局 `~/.agents/skills`；`.pi/skills` 只有 cwd 一级。
- **prompts / themes**：只有 `~/.pi/agent/<type>` 与 `<cwd>/.pi/<type>` 两个固定位置，**没有任何祖先链**。
- **可写性**：`systemPromptOptions.contextFiles` 在 `before_agent_start` 时是可变对象（渲染为
  `project_context` section），`resources-tree` 与 `preset/prompt-editor` 都在读它。

由此得到需求的两条判定：**「祖先段的 AGENTS.md」是零增量**（pi 已做，插件再写只会重复）；
**「祖先段的非候选名文件」是真空白**（pi 认不出 `README.md`、`docs/**`）。

## 考虑过的选项

- **祖先段是否值得做**
    - **A（采纳）**：祖先段默认**空**，只在用户显式写入非 pi 候选名时才生效，注入前按 realpath 与 pi
      已加载的 `contextFiles` 去重，只追加、不删除。
    - **B**：祖先段默认也是 `AGENTS.md`，靠去重退化成空。被否决——语义是假的，面板里会出现「配了但
      永不生效」的幽灵项。
    - **C**：让插件成为上下文文件的唯一权威（从 `contextFiles` 里删掉 pi 加载的、按自己规则重放）。
      被否决——越权接管 pi 原生行为，且会连带改变 `resources-tree` / `preset/prompt-editor` 的面板数据，
      属于另一个 ADR 级决定。
- **`docs/` 这类规则指什么**
    - **A**：目录链内相对（读到 `docs/adr/x.md` 时才找 `docs/` 里的文件）。
    - **B**：项目级常驻（不读 `docs/` 也在上下文里）。
    - **C（采纳）**：A 与 B 都表达，但**不新增第三套机制**——后代段规则解释为「链上目录**内部**的相对路径」，
      祖先段规则解释为「相对**每个祖先目录**的路径」，而祖先链含 cwd 本身，所以 `docs/**/*.md` 这类
      项目级常驻需求落在**祖先段**里。
- **每目录几份**
    - **A**：每目录一份，按规则顺序先命中者胜。
    - **B（采纳）**：每目录可多份，按规则顺序拼接。代价是注册表覆盖语义、渲染排序、去重判据都要重写。
- **祖先段的载体**
    - **A（采纳）**：`before_agent_start` 里 append 进 `systemPromptOptions.contextFiles`。
    - **B**：也走工具结果，首次工具调用发一次。被否决——祖先规则「对整棵树恒真」，绑在某次工具上语义错位。
    - **C**：`return { systemPrompt }` 整段钉死。直接否决——失去 section diff。
- **资源类型边界**
    - **A（采纳）**：只做**可注入类**（上下文文件双向可配）；skills 维持现状（只后代，祖先由 pi 承担）；
      prompts / themes **明确不做**。
    - **B**：skills 也做成双向。被否决——祖先 `.agents/skills` pi 已覆盖，再叠一层只产生重复登记与
      trust 口径冲突。
    - **C**：prompts / themes 懒注册（子目录 `.md` 变成 `/command`）。被否决——注册类资源属 preset
      封闭集管辖（ADR-0049），插件偷注册会撞上「限制权只有 preset 与三个子工具」。
- **祖先段边界**
    - **A（采纳）**：git 仓库根 → cwd（与 skills 同口径），另加 `~/.pi/agent` 一级。
    - **B**：与 pi 的上下文文件同口径到 `/`。被否决——pi 敢到 `/` 是因为那五个名字罕见；本插件引入的是
      **任意名字**，`README.md` 会把 `/Users/…`、`/Users` 级文件拉进上下文。
- **读不出时的覆盖语义**
    - **A（采纳）**：区分「不存在」与「读不出」。不存在 → 从注册表移除；读不出（`too-large` /
      `invalid-utf8` / `unreadable`）→ 保留旧条目并标 `stale`。
    - **B**：一律覆盖。被否决——某目录 3 份匹配文件里 1 份超限，会让该条目在注册表里忽隐忽现。
    - **C**：一律不删。被否决——文件已删除却仍留在上下文里，比抖动更糟。

## 决策

### D1 两段两载体

**祖先段**（git 仓库根 → cwd，**含 cwd 自身目录**，加 `~/.pi/agent` 一级）在 `before_agent_start` 里写进
`systemPromptOptions.contextFiles`，随 `project_context` section 下发；**后代段**（**严格在 cwd 之下** → 目标，
不含 cwd 自身）继续追加到那一次工具结果的 `content` 末尾。

`cwd` 归祖先段的理由：`docs/**/*.md` 这类「项目级常驻」需求必须有一条与「读了哪个文件」无关的落点（见
「考虑过的选项 · `docs/` 这类规则指什么」C）；反过来，cwd 目录内部的文件不得再进后代段——否则同一文件既
常驻又随工具结果再发一遍，本条的判据（后代段命中不出现在 `resources-tree`）也无法满足。

判据：把祖先段的一次规则命中删掉后，`resources-tree` 的 `Context` 列与 `preset/prompt-editor` 的组件列表
应同步减少；反之后代段的命中不应出现在这两处（它只活在历史里）。

### D2 两段各自一套规则，顺序即优先级

配置键 `ancestorFiles`（默认 `[]`）与 `descendantFiles`（默认 `["AGENTS.md"]`），各自有序数组；
祖先段 pattern 相对**每个祖先目录**解析，后代段 pattern 相对**链上每个目录内部**解析；两段均支持
`*` 与 `**`，**不支持 `!` 排除**（`!` 会让「先命中者胜」的语义崩掉）。同一文件被多条规则命中时按
realpath 去重，先命中者胜；**跨两段同样按 realpath 去重**（cwd 是符号链接、或祖先目录 realpath 后落在 cwd 之下时，
两段会看到同一文件），先命中段胜。不自写 glob 匹配器（具体库为实现细节，须在插件 `package.json` 声明；
当前选 `picomatch`）。

判据：两段共用一份列表、或支持 `!`、或自写 glob 匹配器，都算违反。

### D3 同目录多份按序拼接

排序 = 目录深度（浅 → 深）→ 规则序号 → 路径字典序；渲染时每份文件一个独立的
`<instruction path="…" scope="…">` 块，**不合并**同目录的多份（合并会让「这段来自哪个文件」在历史里
不可追溯，也让 mtime 级重发粒度变粗）。

判据：同目录两份文件应产出两个 `instruction` 块且共享同一个 `scope` 值。

### D4 不重复 pi 原生已做的活

祖先段注入前按 realpath 与 pi 已加载的 `contextFiles` 去重，**只追加不删除**；skills 的祖先链不复做；
prompts / themes 不归本插件。这条边界必须在 TUI 里面向用户写明（面板首屏固定一节），不能只躺在 README。

判据：面板里删掉这一节说明、或在 `ancestorFiles` 里写 `AGENTS.md` 后产生与 pi 重复的条目，都算违反。

### D5 stale 条目语义

`apply()` 区分「不存在」与「读不出」：文件不存在 → 移除；读不出 → 保留旧正文并标 `stale`，原因码固定
（`too-large` / `invalid-utf8` / `unreadable`），面板与 `/subpath` 报告都必须显示该标记。

存在但不是常规文件（目录、悬空符号链接、FIFO）走第三条路：按 `not-a-file` **从注册表移除**，不复用 `stale`
路径，也不留在注册表里等下一轮重试（该码沿用 ADR-0115 D5 的码表）。

判据：把某文件改到超限后，条目仍在注册表里但标 `stale`；删掉该文件后条目消失。两者搞反即违反。

### D6 配置可写且按层可选

面板可写配置，写哪一层由用户在面板里选（`pi-config` 的 `save(config, scope)` 原生支持 `user` /
`project` / `session`），当前层必须在面板顶部常驻显示；某键在另一层已有值时，编辑界面同时显示下层值。
`/subpath on|off` 是例外：仍只写用户层（总开关是跨项目偏好，规则列表才是项目级事实）。

判据：面板改了项目层之后，另一项目启动时看不到该改动；`on|off` 改了之后，所有项目共享该状态。

### D7 祖先段每轮重扫，变化才通知

祖先段在每次 `before_agent_start` 重扫（只 stat，不重读未变文件），按 realpath 集合比对；集合变化时
一次性 `ui.notify`（如 `祖先规则命中变化 +1 -0`）并写一行日志；状态栏维持常驻 `| subctx:N`，不承载瞬时事件。

判据：祖先目录里新增一个命中的 `README.md` 后，下一条请求的 system prompt 出现该文件，且用户看到一次通知；
无变化时既不通知也不触发 `project_context` section 重发。

### D8 落空规则可见

「落空规则」= 本会话扫描范围内**从未命中任何文件**的规则；与 `stale` 的分别是「从未命中」vs「命中过、当前读不出」。
它必须是可见状态：面板「跳过 · 落空」专区按段分组列出，每条注明所在层与规则原文；每会话首次出现落空规则时
`log.warn` 一次（只带段名与规则序号，不含路径）。规则一旦命中即从落空列表移出。

判据：配一条永不命中的规则（如 `docs/不存在的目录/**/*.md`）后，面板落空区出现该条且日志有一条 `warn`；
该路径出现文件后，落空区该条消失。

## 权衡

- 选择：**两段两载体**（D1）与**祖先段每轮重扫**（D7），代价是祖先集合一变就会让 `project_context`
  这个 section 整段重发——它包含根 `AGENTS.md`（本仓约 60KB 量级）。用户接受这个代价，因为祖先段
  「不常变」，变化是稀有事件。
- 放弃：祖先段的「零 system prompt 扰动」（选项 B 的载体）、skills 的双向覆盖（资源类型选项 B）、
  以及「插件成为唯一上下文权威」的统一模型（祖先段选项 C）。
- 前提失效条件：
    - 若 pi 改成**在 section 内部按文件 diff**，D7 的重发代价消失，「祖先段每轮重扫」可放宽为实时扫描。
    - 若 pi 原生支持**自定义上下文文件名**，D1/D4 的增量面几乎清零，本 ADR 应整体回到 ADR-0115 的形态。
    - 若 pi 把 `.agents/skills` 的祖先链也扩到 `/` 或扩到 `.pi/skills`，D4「skills 祖先不复做」的前提仍成立，
      但需要重核「后代技能」的去重口径。

## 后果

- 正向：非默认文件名的分层规范（`README.md`、`docs/**/*.md`）有了明确的两种落点；「配了不生效」有了
  `落空规则`（D8）与 `stale`（D5）两个可查出口；配置可在面板里按层读写，不再只能改 JSON。
- 代价 / 已知限制：
    - 祖先段规则集合变化会连带重发根 `AGENTS.md`（D7）。
    - 后代段仍是「影响下一次推理，不是当前决策」（继承 ADR-0115 限制）。
    - 后代技能仍不注册为 `/skill:name`，也不与 pi 原生技能清单去重。
    - 元数据缓存按 `mtime + size`，同大小且 mtime 未变的改写不会被发现。
- 验证方式：
    - 单元：`npx vitest run test/vitest/extensions/project-subpath-context/`（两段规则解析、顺序拼接、
      realpath 去重、`!` 被拒、stale 与移除的区分、祖先边界止于 git 仓库根）。
    - e2e：`CI=true bash test/e2e/scripts/run-e2e.sh --ext project-subpath-context`；判据是
      `MOCK_LLM_DUMP_PAYLOAD` 里**模型实际收到的请求**——祖先段文件出现在 system prompt 的
      `project_context` 内，后代段文件出现在工具结果里且整个会话只出现一次；`ancestorFiles` 写
      `AGENTS.md` 时不产生与 pi 重复的条目。
    - TUI：`npm run lint:tui` + headless snapshot（四分区、二级页、空态、`stale` 标记、层标注）。
- 人判项：D4 的「不重复 pi 已做的活」无法机检穷尽（pi 未来新增候选名不会触发失败）。换一个执行者时，
  判断依据是「面板首屏那三行边界说明是否仍与 pi 的实际行为一致」——升级 pi 后必须人工重核一次。

- 2026-12-12 实施落点（本 ADR 自身）：D2 的「匹配用 `picomatch`，不手写 glob」在实现时改为**自带最小匹配器**
  （只实现 `*` 与 `**`，约 20 行 + 单测）。理由是可核查的事实：本仓没有把 `picomatch` 声明为依赖，它只是
  vite/vitest 的传递依赖，而这个插件要装到每台机器的 `~/.pi/agent` 与离线包，靠传递依赖会在干净安装下失效。
  「不自写 glob」的原意是**不要覆盖超出承诺的子集**，这条仍成立：`*` / `**` 之外一律不支持（`!`、字符类、
  花括号都会被当成字面量或直接拒绝），并由此获得「先命中者胜」的确定性。若将来确要完整 glob 语义，正确做法是
  先把依赖声明进插件包，再换实现，而不是继续加特例。
