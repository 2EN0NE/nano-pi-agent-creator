# ADR-0129: 模型指导包的声明与载体

- 状态：accepted（设计已定，尚未落地）
- 日期：2026-11-22
- 关系：延伸 ADR-0127（装配器身份）、ADR-0066（就地裁剪 `systemPromptOptions` 的语义风险）；装配器落地后，面板入口描述随 ADR-0006 §1 及附录 B 中的旧面板契约一并由 ADR-0127 D4 取代（本 ADR 不再单独「修订 ADR-0006」）
- 涉及路径：`docs/model-guidance/`、`extensions/meta/preset/prompt-editor.ts`、`extensions/context/smart-context/`

## 背景

装配器选定包之后，必须把指导文本装进模型能读到的地方。三条事实决定了这件事不自由：

1. **`prompt-editor` 只在「有内容要改」时才整段强制 system prompt**：`preset/prompt-editor.ts:771` 的 `before_agent_start` handler 先 `discoverComponents(...)`，接着 `if (!hasChanges && !hasPresetInstructions) return;`（`:789`）——`hasChanges` 只统计**已有 override**（`:780-787`），`hasPresetInstructions` 依赖 `globalThis.__presetApi.getInstructions()`（`preset/index.ts:1473`，即 `activePreset?.instructions ?? null`）。于是「活跃 preset 只声明 `tools`（本机 `raw` 预设即如此）或根本没有 preset，且用户没动过 `/prompt`」时**不 force**：装配器即使把组件 push 进 `discoverComponents`，也不会被 `rebuildPrompt` 读到，指导**静默丢失**。而 `preset` 在 **user-install profile** 里（`scripts/sync-profiles.yaml:95`），即默认对所有项目生效。
2. **扩展 handler 按加载顺序执行，pi 不排序**（`readdirSync` 决定，ADR-0066 已记录）。于是「装配器用 `sections` 注入」变成与加载顺序对赌：排在 prompt-editor 之后能活，排在它之前被整段覆盖且**无任何报错**。
3. **`rebuildPrompt` 不做排序**：`prompt-editor.ts:279-292` 无 `.sort(`，`order` 字段只用于面板显示，最终顺序由 `discoverComponents` 的 **push 顺序**决定。

另外，pi 原生 context 文件（`AGENTS.md` 等）由 pi 静态加载，插件无法「换掉」，只能叠加（`docs/configuration.md:41-47`）；原生格式是纯 markdown，没有 frontmatter 协议。

## 考虑过的选项

- **选项 A（采纳）：mapping 单一真相 + 送达责任交给 prompt-editor（其内部按「会/不会 force」二选一）+ 加载期探针 + 延迟自检。**
- **选项 B：装配器直接 `return { systemPrompt: event.systemPrompt + pack }`** —— 否决：与 `prompt-editor` 的 force 抢，胜负由加载顺序决定，失效静默。
- **选项 C：改用会话消息承载（`custom_message`）** —— 否决为主路径：指导强度从系统层降到对话层，且每会话都烧进历史。无 prompt-editor 时指导仍走独立 section；会话消息只承载可选预热，不作为指导的降级载体。
- **选项 D：带 frontmatter 的 markdown 作为唯一声明** —— 否决：绑定、说明、预算会分散到每个文件头，与 `mapping.json` 形成两份真相；且 frontmatter 是本仓自定义格式，与 `AGENTS.md` 生态不一致。
- **选项 E：改 `preset` 暴露通用的 `registerComponentSource(fn)`** —— 否决（本轮）：把一次小改动升级为公共 API 设计，收益是「将来别人也能用」，属未请求的灵活性。

## 决策

### D1 声明形态：`mapping.json` 是唯一真相

```text
docs/model-guidance/
├── mapping.json          # 唯一真相：绑定、label、description、预算、default
├── models/<family>.md    # 模型层（每模型 ≥0~1 份）
├── tasks/<task>.md       # 任务层（可选，实验臂才有）
└── warmup/<name>.md      # 预热（可选，见 D5）
```

正文是**纯 markdown**，不带头部元数据。

**落点与锚**：包存放在 `<repoRoot>/docs/model-guidance/`，`repoRoot` 用 `git rev-parse --path-format=absolute --git-common-dir` 的父目录（沿用 pi-worktree `getRepoRoot()`）——worktree 由此读主仓库那一份，编辑集中在一处。以**会话所在仓库**解析，扩展安装位置不影响查找。非 git 会话或该仓库没有 `mapping.json` 时按 `no-mapping` 处理；没有声明 `default` 就不装配、计一次并通知（ADR-0128 D4、ADR-0130 D6）。面板显示查找路径；无法解析仓库根时显示原因。**不得**用 `import.meta.url` + `../..` 反推仓库根（ADR-0074 D3：该路径在安装态不存在，功能会静默失效）。

生效内容 = 模型层文件 + 任务层文件（可选），按此顺序拼接。`default` 是**包**（`models/default.md` 这类整包），不是拼接片段：当前模型在 `mapping.json` 里没有声明任何包（`no-mapping`）时，整包**退化为** `default`，不与模型层/任务层叠加（同 ADR-0128 D1 的 `defaultPackId` 语义）。

### D2 预算

模型层 ≤ **4KB**、任务层 ≤ **2KB**、预热 ≤ **2KB**、每包拼接后合计 ≤ **6KB**（预热不计入合计，它每会话一次）。`default` 兜底包按模型层口径计（≤ 4KB），因此 4KB + 2KB 恰为合计上限、不会与 `default` 挤出超预算；任一上限被突破即判 `over-budget`。

超预算按 `over-budget`（ADR-0128 D4）处理：**不装配 + notify**，不允许「截断后装上」——截断掉的可能是关键规则。

### D3 三条可机检的一致性约束

1. `mapping.json` 引用的文件必须存在（`dangling-ref`）；
2. 目录里的 `.md` 不得是孤儿（未被任何映射引用）；
3. 同一文件不得被模型层与任务层同时引用（重复装载会重复计费且语义含混）。

三条都由 `npm test` 里的一个表驱动用例守住（毫秒级），不进 pre-push。

### D4 载体：送达责任归 prompt-editor，两支 + 加载期探针 + 延迟自检

- **判据是「prompt-editor 是否在场」，不是「它会不会 force」**：加载期全局 `globalThis.__promptEditorApi`（`prompt-editor.ts:674-691`，preset 侧早已在用它做漂移检测，见 `preset/index.ts:529-534`）与 handler 顺序无关，可当稳定探针。它在场时，送达责任整体交给 prompt-editor；不在场时（CI 沙箱 / 离线包 / 未装 preset）才由装配器自己写 `systemPromptOptions.sections['model_guidance']`（节名合法：`/^[a-z][a-z0-9_-]*$/` 且非 `preamble`，`dist/core/system-prompt.js:7,71-75`；Pi 在 section 之间做 diff，独立 `model_guidance` 段的变化不会连带重发 `project_context`；ADR-0115 选项 B 改的是整个 `project_context`，不能套用本段的成本结论）。
- **按本次请求交接，不依赖 handler 注册顺序**：模型策略先确认最终模型（ADR-0127 D2），送达方再向装配器按请求标识和最终 `provider:id` 取得指导。只接受与这两个键均匹配的已校验结果；到原截止时间仍未就绪、模型未确认或结果不匹配时，清空旧指导，不写新预热。不得用上一请求的结果兜底。prompt-editor 不在场时，装配器自己送达，也遵守同一顺序和校验。
- **prompt-editor 在场时由其内部二选一，装配器不参与载体选择**：prompt-editor 通过 `globalThis.__contextAssemblerApi` 取得上述本次结果，再按是否 force 选择载体。
    - **会 force**（`hasChanges || hasPresetInstructions`）：`discoverComponents` 在 `preset_instructions` 之后、`footer` 之前**物理 push** `{ type: 'model_guidance', label: '模型指导', source: 'smart-context', toggleable: true, editable: false }`，由 `rebuildPrompt` 拼进 system prompt。`editable: false` 是硬约束：`overrides.components` 会持久化进会话分支（`prompt-editor.ts:60-80`），一旦被编辑，`ov?.content ?? comp.content`（`:287`）会永久冻结该文本，**切模型后指导不再更新且界面上毫无提示**。
    - **不 force**（`:789` 早退，即背景事实 1 的「preset 未声明 instructions」）：**不得**据此早退，而是把同一份内容写进 `options.sections['model_guidance']`。这是唯一能把指导送达的路径；**不得**为送达把 `hasChanges` 硬置真——那会把所有这类会话从 section-diff 切成整段强模式（每次变化即整段重放 + cache miss），为一个局部需求改掉全局语义。
    - 两个分支都必须尊重 `/prompt` 的 override：`ov.enabled === false` → 不送达（sections 分支同样跳过，否则会出现「面板关了却在注入」的静默不一致）；`model_guidance` 只接受 `enabled` override；忽略恢复或导入的 `ov.content`，且不得因该无效字段触发 force。启用时始终读取当前装配结果。
- **单一送达方**：prompt-editor 在场时装配器不写 sections；不在场才由装配器写入。没有可送达的包、模型未确认或指导已禁用时，送达方不保留旧 `model_guidance`。若其他扩展的整段 force 仍导致标记缺失，按下述自检报告，不将自检当成补送。
- **标记串**：组件 `label` 不随 `rebuildPrompt` 送达；section 路径有 `<model_guidance>` 标签，但标签不含 `packId`，所以标记必须进文本本体：装配器在拼接结果前置一行 `<!-- smart-context:pack=<packId> -->`。这是**注入串**，不是包文件格式——D1 的「纯 markdown」约束只针对 `docs/model-guidance/**.md`。
- **启动自检放在 `turn_start`**：`before_agent_start` 内的 `ctx.getSystemPrompt()` 被 runner 改写为「当前 handler 视角」（`dist/core/extensions/runner.js:1121-1128`）——装配器若加载顺序在 prompt-editor 之前，即使一切正常也读不到标记，会误报。可靠口径是 handler 链结束后的 `session.systemPrompt`（`agent-session.js:1089-1091`，`_runSystemPromptOptions` 于 `:1544` 赋值；`buildSystemPrompt` 在 `forceSystemPrompt` 存在时直接返回该文本，`dist/core/system-prompt.js:126-127`），故自检放 `turn_start`：仅当 D4 已判定本请求应送达一个已校验、匹配最终模型且未被禁用的包，才比对 `ctx.getSystemPrompt()` 是否含该 `packId` 的标记；缺失则 `notify` 一次（每会话一次）。未映射且无兜底包、包校验失败、最终模型未确认或用户关闭指导等合法无包情形不报槽位故障，也不消耗此告警额度；装配失败仍按 ADR-0130 D6 处理。

### D5 会话语义预热

预热是**可选**能力，默认关闭；启用时优先走静态文件（`warmup/<name>.md` 或 mapping 内联引用），按下述去重键注入一次。

- 载体：`before_agent_start` 返回 `message`（持久消息、`display: false`）。它是「`display: false` 但内容非空」的**可见延续提示**，按 ADR-0108 D2 不属隐形 marker、不进中央过滤范围；**本插件不自行摘除任何 marker**（ADR-0108 D1）；
- 预览和选包期间只准备候选，不写会话。由 D4 的同请求送达判定确认最终模型与有效、应送达的包后，且预热已开启、去重键未命中时，才提交该请求的预热消息；旧候选作废或本次不送达时，不写预热消息也不写去重条目；
- 去重键 `(sessionId, model, packId)`，只在确认预热消息已提交后才用 `pi.appendEntry('smart-context:warmup', …)` 记录成功，不把生成候选或返回结果当作持久化成功。`session_start` 扫 branch 重建——**去重状态必须可从会话历史重建**，否则 `/reload` 与会话恢复会重复注入；
- 生成式交接摘要（用 `completeSimple` 现算）只作为**实验臂**存在（ADR-0130 D3），不默认开启；
- 面板必须提供开关（`Space`）。关闭预热时，不分配或上报静态／生成式预热实验；装配决策器实验独立判断是否纳入（ADR-0130 D3）。

## 权衡

- **放弃**：指导文件与 `AGENTS.md` 使用同一套发现机制（目录约定）。代价是用户要多维护一份 `mapping.json`；收益是绑定关系显式、可 lint、可解释。
- **接受的风险**：跨包耦合（装配器 ↔ `preset/prompt-editor`）。缓解 = 弱依赖桥接 + 加载期探针 + 延迟自检；一旦送达失效，功能降级而不是静默死亡。
- **代价**：prompt-editor 要接入同请求交接并维护组件与 sections 两个分支；换来的是不需要改动「何时 force」这一全局语义。
- **明确不做**：不做「装配工具/技能」（ADR-0127 D1）；不做 frontmatter；不做指导文件的自动发现。

## 后果

- `extensions/meta/preset/prompt-editor.ts` 增加：探针读取 + `model_guidance` 组件类型 + 不 force 时的 sections 分支 + 尊重 override（约 15 行）；这是**基础设施改动**，完成后需回写 `AGENTS.md` 与 preset README 的说明。
- 新增 `docs/model-guidance/`（首个 `mapping.json` 与 `default.md`），随代码入库并锚**主仓库根**（D1「落点与锚」）；不是每个 worktree 各编辑一份——git 跟踪的文件各持一份副本是常态，要保证的是解析结果指向同一处、编辑集中。
- 面板「配置」条目要显示 `mapping.json` 路径、行数与「打开」出口（ADR-0112 无沉默字段）。
- **送达验收**：e2e 分别覆盖「无 prompt-editor」「在场 + 仅 tools 的 preset，不 force」「在场 + instructions 或其他有效 override，force」。检查 mock provider 实际收到的有效系统提示：正确包标记恰好一次；在场时关闭指导后标记消失；恢复含 `ov.content` 的会话并切模型后，旧内容不出现。`ctx.getSystemPrompt()` 仅供诊断，不作为送达证据。
- **交接验收**：互换装配器和 prompt-editor 的加载顺序，在 force 与不 force 两支分别检查实际 provider 请求。结果就绪时首次请求即含正确包。预热开启时，验证模型回滚后旧候选既不写消息也不写去重条目；最终模型的包未及时就绪则两者都不写，及时就绪且该键首次出现则只提交一次正确预热，并在消息提交后登记去重。另测合法无包不触发自检告警，随后真正缺失预期标记仍能告警。
- **其他验收**：vitest 表驱动守 D3 的三条一致性约束；e2e 删除被引用文件后不装配且 `assembly_fallback` 恰好 +1。
