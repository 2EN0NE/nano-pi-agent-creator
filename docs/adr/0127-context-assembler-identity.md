# ADR-0127: smart-context 改为上下文装配器（Context Assembler）

- 状态：accepted（设计已定，装配器尚未落地）
- 日期：2026-11-22
- 关系：装配器落地前沿用旧契约；落地后仅取代 ADR-0006 第 1 节及附录 B 中 smart-context 的旧路由与 Tab 展示契约，以及 ADR-0103 D6 的旧命令及联动开关契约。ADR-0006 §2 / §3 与其余压缩 fail-open、验证约束不受本次替代影响。
- 涉及路径：`extensions/context/smart-context/`
- 补充（2026-11-25，路径迁移）：D4 引用的主视图规范现见 [TUI 设计规范](../ui/template-ui/AGENTS.md) §7.3.1 ③，键位规范现见 [TUI 交互模式](../ui/template-ui/tui-interaction-patterns.md) §3.6；面板决定不变。

## 背景

`smart-context` 的现有身份是「模型路由 + 提示压缩」。本机观察确认路由不可用，但不能据此判断压缩路径不运行：

- **路由是死的**：`router.ts` 的 `CLASSIFICATION_PROMPT` 把 chat 模型当分类器，配置里 5 处模型引用写的是 provider `deepseek`，而 `~/.pi/agent/models.json` 只有 `cli-proxy-api`。`ctx.modelRegistry.find('deepseek', …)` 恒返回 undefined，`pick()` 返回 null。2026-11-22 的日志全文只有两行：`Router pick started` + `Classifier model not in registry`，随后 `No route — keeping current model`。**用户侧完全不可见**。
- **压缩独立保留**：ADR-0103 记录了 2026-11-13 在 `aggressive` 臂下多次出现 `Context compressed … saved=`。本次没有足够的采样范围与臂信息来判断压缩频率，不以路由失效或缺少日志为由移除压缩路径。
- **作用面本来就窄**：`models.json` 只声明了两个同通道同参数的 deepseek 变体，`README` 自评分类路由价值 ⭐（「flash/pro 差距较小」）。

同时，2026-08-11 的 `ed7c064a` 曾实现过 5 个路由策略臂（`classifier` / `tree-escalation` / `pure-signals` / `conservative` / `project-first`），整批被以「未成熟功能」回退，**没有留下任何臂间胜负数据**。

用户提出的真实诉求是另一件事：**按当前模型动态装载不同的指导文件**（AGENTS.md 类上下文），而不是「把同一个模型换掉」。

## 考虑过的选项

- **选项 A（采纳）：改为「上下文装配器」** —— 输入 = 当前模型（+ 可选任务类型），输出 = 这一次请求该带哪些指导文件（+ 可选会话语义预热）。移除旧模型路由，压缩作为独立的运行期体积治理能力保留。
- **选项 B：只修 router 的 provider 配置** —— 最小改动，但作用面仍是两个同款模型，且重犯「路由收益有限」的判断错误。
- **选项 C：先做 A 的最小切片（只做按模型选文件）** —— 更省，但用户明确要求「直接全改，和名字相符合」。
- **选项 D（否决）：保留旧身份，另起新插件** —— 否决理由：旧插件的压缩与 pi-lab 接线是可复用资产，另起一份会造成第二套压缩实现。

## 决策

### D1 身份与边界

`smart-context` 的职责是**装配**：决定「这一次请求该带哪些指导内容」，并把它们装到位。

- **装配输出只有两类**：① 指导文本（system prompt 段）② 会话语义预热（会话内消息）。
- **不装配工具、不装配技能**。限制权仍只属于 `preset` 与它的三个子工具（ADR-0049 / ADR-0065）；装配器做的是**增补文本**，不是缩减能力。
- **装配器不切换模型**：模型是只读输入，移除旧 `router.pick()` → `pi.setModel()` 路径。压缩流水线独立启停，不随装配开关变化。

### D2 触发点

`session_start`（含会话恢复）、`model_select`、`/smart-context` 命令及面板内的重新判定可以更新预览。**预览不是送达依据**。所有动作作为 `/smart-context` 子命令，并在面板提供等价入口（ADR-0112 无沉默字段，见 D4）。

- `pin <pack>` / `auto` 控制手动固定；`status` 分别显示装配和压缩状态。
- `on|off` 只控制装配，不影响压缩；`compression on|off` 只控制消息及工具结果压缩，不影响装配。关闭压缩后，`context` 与 `tool_result` 不再改写正文；关闭装配后，下一次请求清除生效的指导段，不新增预热，也不删除既有会话消息。

`pin` 是装配器层的**覆盖**，不是第四个触发机理：存在 pin 时直接取该包、不跑 decider 链（固定包仍须在送达前校验是否适用于最终模型）；状态由 `pi.appendEntry` 落盘、`session_start` 重建、`auto` 解除，状态栏以 `| ctx:<packId>` 显示。

**送达以本次 provider 请求的最终模型为准**。会话恢复不触发 `model_select`；preset 可回滚模型，不能假定任一 `before_agent_start` handler 所见的 `ctx.model` 已是最终值。模型策略先收敛，送达方再取得绑定本次请求及最终 `provider:id` 的结果（ADR-0129 D4）。装配中模型发生变化时立即丢弃旧候选；若发送前能确认最终模型且原截止时间内还有预算，就为最终模型重算，不重置计时（ADR-0128 D2）。否则清除指导段、不写新预热，本轮无包发送，下一轮重算。验收抓取实际 provider 请求：切换 preset 或发生模型回滚时，有预算且最终模型有已校验的包则首条请求带正确包，来不及则无包；不得带旧模型的包。

### D3 与既有规则机制的关系

`pack` 的文件**声明**归装配器自己的配置（`mapping.json`），**生效位置**借用 `prompt-editor`：会 force 时走它的组件槽，不 force 时走它的 `model_guidance` sections 分支；prompt-editor 不在场时装配器自写 `systemPromptOptions.sections`（见 ADR-0129 D4）。原生 `AGENTS.md` 仍由 pi 静态加载，装配器只在其后叠加，不替换。

### D4 面板范式

面板走**主视图**（`ctx.ui.custom(factory)` 不传 `overlay`），即本仓「下半部分主视图」范式（`docs/tui-design-principles.md` §7.3.1 ③），信息架构为 master-detail：

- **一级**：判定历史 20 条（滚动切片，分页信息 `(1-12/20)`）+ 底部两个固定条目（配置 / 开关）；
- **二级**：单次判定的详情与动作，固定三项——`pin`/解除固定（状态开关）、重新判定（`r`）、打开该包文件（出口）；
- 页脚固定三行（本页说明 / 选中项上下文 / 键位），各视图行数恒定，`Enter` 进入、`Space` 开关、`Esc` 逐级返回。

二级动作与 `/smart-context` 子命令互为出口（命令与面板都不得是唯一入口），键位语义按 `docs/tui-interaction-patterns.md` §3.6。完整工单拆解在 `.scratch/context-assembler/spec.md`——**`.scratch/` 被 `.gitignore` 排除、不进仓**（同 ADR-0113 的先例），所以上面这段 IA 才是本 ADR 自足的版本。

装配器落地时，此面板取代 ADR-0006 的旧 3-Tab 形态；落地前仍按旧契约。

## 权衡

- **放弃的东西**：落地时移除 `/smart-context-profile`（balanced/fast/quality 档位）和 `/smart-context-toggle`，不兼容转发，避免把旧联动操作误当作新开关。用户需改用 D2 的子命令；旧三 Tab 无需迁移，但新面板仍需实现。
- **接受的风险**：装配器与 `preset`、`prompt-editor` 形成跨包依赖（弱依赖桥接），`preset` 的接口变化会波及装配器 —— 用启动自检兜底（ADR-0129 D4）。
- **明确不做**：不复活 8 月那套「策略矩阵」（signals × strategies）。本轮只做「一个装配器 + 可插拔决策器」，判据先行（ADR-0130）。

## 后果

- `GLOSSARY.md` 需新增：装配（Assembly）、模型指导包（Model Guidance Pack）、会话语义预热（Warm-up）、失败分级（Failure Grading）；决策器 / 降级链 / 判定模型三条由 ADR-0128 声明。「Smart Context Panel」词条按 D4 说明新旧形态及切换时点。
- `extensions/context/smart-context/README.md` 需整体重写（现内容全部描述旧身份）。
- 存量 8 个 vitest 文件按新身份分批迁移，不整体废弃（可复用：fail-open、pipeline、lab、summarizer、tool-*）。
- 增量工作流：`.scratch/context-assembler/issues/`。
