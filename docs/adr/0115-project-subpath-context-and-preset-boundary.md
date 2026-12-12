# ADR-0115: 项目子路径上下文按需注入，且后代技能服从 preset 的 skills 策略

- 状态：superseded by ADR-0152（部分：D1 的边界取值、D2 的文件名与每目录份数；其余 D2–D5 仍然有效——ADR-0152 转 accepted 前本条继续约束实现）
- 日期：2026-11-15
- ⚠️ **部分被修订**（2026-12-12，ADR-0152）：D1 的**边界取值**（原「cwd 之下」→ 祖先段覆盖 git 仓库根 → cwd；下方 D1 正文「cwd 自身的与祖先的仍由 pi 原生加载，插件刻意跳过」一句作废，后代段仍严格在 cwd 之下）与 D2 的「每目录一份 + 仅 AGENTS.md」被取代；D1 的「边界不进配置」、D2 的 tool_result 载体与同版本只发一次、D3 触发面、D4 后代技能的 preset 判定、D5 不写事实仍然有效。
- 关系：延伸 ADR-0049（preset 是 skills 维度的唯一策略声明者）、ADR-0107（埋点普查表 D4 的「不重记 journal 已有痕迹」）
- 涉及路径：`extensions/context/project-subpath-context/`、`extensions/meta/preset/skills.ts`

## 背景

pi 原生只加载 **cwd 及其祖先**的上下文文件（`AGENTS.md`）与 `.agents/skills`。这意味着一个 monorepo
或分层目录的项目里，「`packages/api/` 的规范只对 `packages/api/` 生效」这件事无法表达——要么把所有
分层规范堆进根文件（每个回合都付全文 token），要么让模型改到某个子包时**不知道该子包的规矩**。

`mkusaka/pi-lazy-agents`（v0.0.3, MIT）给出了一个可行的机制：在 `tool_call` 里发现目标文件所在
目录链上的后代上下文文件，把文本追加到**那一次的工具结果**里。它相对「改 system prompt」的关键
性质是**前缀缓存友好**——注入物进会话历史、只发一次、不重发。

我们把它收为自维护插件（`project-subpath-context`），并需要同时回答四个本仓特有的问题：

1. **注入载体**：pi 1.5 已支持 system prompt 的 section 增量补发，看起来比「塞进工具结果」更"正统"。
2. **触发面**：上游在 `read`/`edit`/`write` 三个工具上都触发，且 `edit`/`write` **不论成败**都并入注册表。
3. **技能归属**：上游连后代 `.agents/skills` 一起注入——而本仓 ADR-0049 规定 skills 维度只有 preset
   一个策略声明者。
4. **可观测**：不埋点是否符合 ADR-0107。

## 考虑过的选项

- **注入载体**
    - **A（采纳）：追加进 tool_result**。增量 O(N)：每条指令一生只发一次；时机最准（模型刚读到该目录的文件，正是要动它之前）。
    - **B：追加进 `systemPromptOptions.contextFiles`（渲染为 `project_context` section）**。被否决——section 是**整体重发单位**，本仓根 `AGENTS.md` 是 60KB 量级，每新发现一个后代文件就要连带重发整段，单会话可能白烧几十万 token；且 provider 支持不一致（不支持会话中途 system 消息的会整体 cache miss）。
    - **C：`before_agent_start` 返回 `display:false` 的 custom message**。被否决——注入时机推到"下一轮开始"，比 A 晚一拍，且每条都占历史；它的可观测收益由 `/subpath` + `log.debug` 覆盖。
- **触发面**
    - **A（采纳）：默认仅 `read`，`edit`/`write` 走配置且默认关**。`read` 是唯一「我即将基于文件内容做判断」的时机。
    - **B：三工具全开但修成"成功才并入"**。被否决——收益与 `read` 高度重叠（真实场景几乎不会只写不读），却要为 `write` 新建文件的全新目录路径维护一整套 `allowMissing` 分支与三份测试。
    - **C：照抄上游（三工具全开、不看成败）**。被否决——`edit`/`write` 失败（越界、权限、磁盘满）也会把该目录的规范塞进上下文，模型随后误以为"这个目录的规矩我已经看过"。
- **后代技能**
    - **A：砍掉，只做上下文文件**。被否决——monorepo 子包自带技能的场景真实存在（本仓 `extensions/auto/org` 就用运行期技能贡献表达"目录即技能边界"）。
    - **B（采纳）：保留，但 preset 一旦声明 skills 策略就整体不注入**。对齐 ADR-0049 的封闭集语义：运行时才发现、名字不在白名单里的技能，视为禁用。
    - **C：逐名过滤**。被否决——后代技能名永远不在 pi 收集的 `allSkills` 里，规则退化为"永久禁用"，行为看起来像 bug。
    - **D：fail-open**（策略未就绪时先注入）。被否决——注入后又在下一轮消失，模型会困惑且不可撤回。
- **埋点**
    - **A（采纳）：不写事实**。注入文本随 tool result 落 journal，`grep 'directory-instructions'` 即可还原，属 ADR-0107 D4「能从 journal 既有痕迹读出的不重记」。
    - **B：每个 settle 汇总写一条 `inject` 事实**。被否决——信息 journal 里已有，却每个 settle 多写一条隐形条目。

## 决策

### D1 范围与边界是常量，不可配置

插件只处理**严格在 cwd 之下**（`boundary: "cwd"`）的目录链上的 `AGENTS.md` 与 `.agents/skills`；
cwd 自身的与祖先的仍由 pi 原生加载，插件刻意跳过（避免重复）。边界**不进配置**——放开成"祖先/任意路径"
等于让模型借一次 `read` 把 cwd 之外的整棵树拉进上下文。符号链接一律经 `realpath` 归一，逃出 cwd 的
目标直接丢弃。

### D2 注入载体是 tool_result 追加

注入文本以 `<system-reminder type="directory-instructions">` 包住全部条目，追加到**触发那次工具结果**
的 `content` 末尾；每条指令以 `<instruction path="..." scope="...">` 携带 cwd 相对路径与作用域，
父 → 子排序（更具体的目录优先）。同一文件版本（`mtime + size`）**只发一次**；`session_compact` 后清空
已发集合，让下一条工具结果重发全部在用指令。

### D3 触发面默认只有 `read`

`tools` 配置默认 `["read"]`。`edit`/`write` 若要开启须显式配置，且**仅当操作成功时**才并入注册表
（修正上游"不论成败都并入"的缺陷）。`write` 新建文件时目标目录可能尚不存在，路径解析经最近的已存在
祖先完成；遇到悬空符号链接直接拒绝，不得借此绕过边界。

### D4 preset 声明 skills 策略时，后代技能整体不注入

三态语义（消费 `@zenone/pi-skills` 暴露的 `__skillsApi` 只读访问器）：

| `__skillsApi` 状态                   | 后代技能                                                                      |
| ------------------------------------ | ----------------------------------------------------------------------------- |
| 不存在（未装 preset）                | 注入——无策略源即无限制，与 ADR-0049「无 preset = 不施加任何限制」同口径       |
| 存在但 `isLoaded()` 为 `false`       | **fail-closed：本次不注入**，并 `log.warn` 一次「策略未就绪，已跳过后代技能」 |
| 存在且就绪，`hasSkillsPolicy()` 为真 | **整体不注入**（封闭集：运行时才发现、不在白名单里的技能视为禁用）            |
| 存在且就绪，`hasSkillsPolicy()` 为假 | 注入                                                                          |

`hasSkillsPolicy()` 的判据是**preset 是否声明过 skills 白名单**（overlay 存在），**不是**「有效可见集 ≠ 全量」：
用户用 `/skills` 手工关掉几个技能是偏好，不该让后代技能整体消失。

### D5 不写事件事实，可观测由命令与日志承担

注入不触发 `pi-eventlog` 事实条目（理由见 ADR-0107 D4）。替代面：`/subpath` 列出当前注册表
（路径 / mtime / size / 已发未发）、状态栏 `| subctx:N`（仅 N>0）、注入时 `log.debug`、跳过时
`log.warn` 且只带固定原因码（`too-large` / `invalid-utf8` / `not-a-file` / `unreadable`），不含路径与正文。

## 权衡

- 选择：**缓存效率优先**（D2）与 **策略单一来源优先**（D4），代价是注入物活在工具结果里——被压缩
  后就只剩历史里的旧副本，靠 `session_compact` 重发兜底；以及 `edit`/`write` 前置发现默认关闭时，
  "盲写"场景拿不到该目录规范。
- 放弃：system prompt section 的"语义正统"（D2 选项 B）、三工具全开的覆盖面（D3 选项 B/C）、
  逐名过滤的"看起来更精细"（D4 选项 C）。
- 失效前提：**若本仓根 `AGENTS.md` 缩到很小、且主流 provider 都稳定支持会话中途 system 消息**，
  section 路线的重发成本会消失，D2 值得重新评估。

## 后果

- 正向：monorepo 分层规范可按需进入上下文且不破坏前缀缓存；preset 对技能的权威没有出现第二个声明者；
  journal 里不留重复事实。
- 代价 / 已知限制：
    - 后代技能的注入与 pi 原生技能清单**不去重**，也不注册为 `/skill:name` 命令（沿用上游限制）——
      清单里出现的后代技能只能靠 `read` 其 `SKILL.md` 使用。
    - 上下文文件按 pi 的安全口径**不受 project trust 约束**（`docs/security.md`），后代 `AGENTS.md`
      同样不判 trust；只有后代技能判 trust。
    - 元数据缓存无法识别「size 与 mtime 都没变的同大小改写」，这类编辑不会触发重发。
- 验证方式：
    - `test/vitest/extensions/project-subpath-context/`（路径边界、符号链接逃逸、超大、非 UTF-8、去重、
      父→子排序、mtime 重发、`edit`/`write` 成功才并入）
    - `test/e2e/extensions/project-subpath-context/smoke.test.sh`：`MOCK_LLM_TOOL_SCRIPT` 让模型真发
      `read`，`MOCK_LLM_DUMP_PAYLOAD` 断言**模型实际收到的第二次请求**里 `<instruction path="sub/AGENTS.md"`
      恰好出现一次（只 grep 日志不算）；cwd 外路径注入为零；preset 有 skills 策略时后代技能不出现、
      清除后出现。

## 修订记录

**现行结论（2026-11-22）**：下方前两条勘误已撤回。Pi 在 section 之间做 diff；修改 `project_context`
仍会连带重发根 `AGENTS.md`，修改独立的 `model_guidance` 不会。D2 不变。

只追加，不改写已有条目：

- 2026-11-22 勘误（ADR-0129 D4）：「考虑过的选项 → 注入载体 B」中「section 是**整体重发单位**」的判断与
  `docs/extensions.md` 不符——`before_agent_start` 段明确 Pi 对 sections 做 diff，只追加变化段。**勿以此理由否决
  `sections` 载体**；本 ADR 的决策（载体走 `tool_result`）不变，其真实依据是注入时机（模型刚读到该目录的文件时
  才用得着），不是重发粒度。
- 2026-11-22 补充勘误：上条「权衡 → 失效前提」中「若本仓根 `AGENTS.md` 缩到很小……section 路线的重发成本会消失」同样
  建立在「section 每次整段重发」上，已随上条一并失效（Pi 只补发变化段，成本不随 `AGENTS.md` 体积放大）；该失效前提
  只剩「主流 provider 稳定支持会话中途 system 消息」一半仍成立。
- 2026-11-22 更正：撤回以上两条对重发成本和失效前提的修正。Pi 1.5.0 在 **section 之间**做 diff，不在 section 内按文件做 diff。
  选项 B 向 `contextFiles` 加入后代文件会改变整个 `project_context`，实测补丁仍含根 `AGENTS.md`；单独修改
  `model_guidance` 才不会连带重发根文件（ADR-0129 D4）。D2 不变。
- 2026-12-12 部分取代（ADR-0152）：文件名与「每目录一份」不再钉死——新增 `ancestorFiles` / `descendantFiles`
  两段有序规则（D2）、同目录可多份按序拼接（D3）、读不出时保留 `stale` 条目（D5）；祖先段另起一条载体
  （写进 `systemPromptOptions.contextFiles`，ADR-0152 D1），本 ADR 的 D2「后代段走 tool_result」原样保留。
  D1 的「边界不进配置」不变，但**边界取值被改**：祖先段读 git 仓库根 → cwd（含 cwd 之上的祖先目录，
  `ancestorFiles` 只补 pi 认不出的非候选名），原 D1「祖先的仍由 pi 原生加载、插件刻意跳过」不再适用于祖先段；
  不外扩到 `/`，见 ADR-0152 D1（边界）与 D4（与 pi 去重）。后代段仍严格在 cwd 之下。
