# ADR-0168: 离线模型评分档案、加权选模型与分类器 TUI 闭环

- 状态：accepted
- 日期：2026-12-15
- 关系：延伸 [ADR-0170](0170-pi-bifrost-vendor-internalization.md)、[ADR-0172](0172-model-router-capability-scope.md)、[ADR-0166](0166-model-router-evaluation-form.md)；补充 [ADR-0140](0140-ui-decision-model-capability-gates.md) 的接入能力（新增 `pi-model-router:classifier`）；修订 [ADR-0172](0172-model-router-capability-scope.md) D4 的用户级画像文件与上游写入归属、[ADR-0166](0166-model-router-evaluation-form.md) D5 下新生成配置的离线默认态
- ⚠️ **部分被修订**（2026-12-17，ADR-0169）：D1 / D7 / D10 增补独立授权的可选池内选模及逐阶段归因；本地策略仍可独立运行。
- 涉及路径：`extensions/auto/pi-model-router/`（含 `upstream/` 本地补丁）、`extensions/meta/ui-decision/`（只读协议消费）、`docs/ui/pi-model-router.md`、`docs/specs/0006-pi-model-router.md`

## 背景

线上版 pi-bifrost 的决策依赖 TypeSafe/Jev 分类器与外部域名；离线部署环境只有少量内网/本地部署的大模型，`TYPESAFE_API_KEY` 不可用、也没有公网域名可访问。当前 UAT 的实测事实是：

- 用户级 `config.json` 只有一个自定义档位 `general20261215` 与 5 个模型，没有 `classifier` 块；
- `runtime/state.json` 仍带旧字段 `classifierEnabled:false`，与配置默认 `true` 冲突，分类器按 `legacy-conflict` 暂停，决策记录全是 `tierSource:"fallback"`；
- 自定义档位缺少 `classifier.criteria`，即使打开分类器直连后端也会因缺少 criteria 拒绝，最终退回 regex/default；
- 面板「分类」只按 `config.classifier.enabled !== false` 显示，看不出现实冲突、后端与 criteria 缺失；
- 上游 `init`/`config reconcile`/`classifier` 命令仍写旧 `.pi/bifrost.json`，与本仓的 `config.json` 双层路径不统一；
- 模型能力没有结构化评分，离线环境无法把「推理、编码、大海捞针、上下文窗口、工具调用、成本、速度」作为选择依据。

同时，本仓的 TUI 规范要求核心能力在 `/model-router` 面板一一可见可改，模型型判定能力要按 ADR-0140 接入 `/ui-decision`，文案按语义着色而非装饰着色。

## 考虑过的选项

- **离线决策形态**：A) 纯本地确定性评分；B) 纯本地 LLM 分类器；C（采纳）混合：同一份评分档案既驱动本地确定性加权选择，也能派生 classifier criteria 给可选的本地 LLM 分类器。
    - 否决 A：离线无分类器时无法利用语义判断，也不符合「保留核心功能」。
    - 否决 B：离线模型调用有延迟与额度成本，且本地分类器缺失时无法路由。
- **评分档案存放**：A) 扩展 `config.json` 顶层 schema；B（采纳）独立用户级 `model-profiles.json` 作为画像唯一事实源，派生的 criteria 写入 `config.json`。
    - 否决 A：大块评分进入上游 schema 会扩大与 pi-bifrost 同步的冲突面，且评分是本仓离线扩展而非上游能力。
- **评分作用层**：A（采纳）保留 tier，tier 内按评分加权选模型；B) 评分替代 tier 直接选全池模型。
    - 否决 B：会破坏上游的档位/规则/分类器/策略/回退语义，无法在 TUI 一一对应；单档位场景 A 自然退化为全池加权。
- **prompt 维度权重来源**：A（采纳）档位固定权重 + 一组显式可见、可关闭/可改 boost 的本机规则；B) 全部由隐藏特征推断。
    - 否决 B：黑箱且难以复算；A 保留确定性，规则表可审计。
- **classifier 默认态**：A（采纳）新生成配置默认 `classifier.enabled:false`，面板显式启用；B) 保持 true 并静默降级。
    - 否决 B：离线环境会反复产生不可用后端日志与误导性状态；显式开关同时保住 `/ui-decision` 的模型接管语义。
- **本地确定性机制是否进 `/ui-decision`**：A（采纳）不进；B) 也注册能力位。
    - 否决 B：`/ui-decision` 管的是模型型判定能力；本地加权不调模型，不应承担路由开关职责。

## 决策

### D1 离线混合决策链

选择链固定为：本地确定性加权选择始终可用；**模型型分类器只在配置启用且后端可用时参与**（`pi-native` / `typesafe` / `prompt`，按上游自动检测与显式配置规则）；分类器不可用或禁用时走上游规则（regex）→ 默认档位 → 档位内加权。不得因分类器缺失让整轮路由失败或静默改走外部网络。

判据：离线无任何 classifier 凭据时 `/model-router` 仍能按评分选模型且日志不出现反复不可用错误；启用可用分类器后决策记录的 `tierSource` 为分类器来源。

### D2 `model-profiles.json` 用户级画像文件

新增用户级 `~/.pi/agent/extensions-data/pi-model-router/model-profiles.json`（版本 `version: 1`），**不设项目级覆盖**。结构约定：

- `dimensions`: 固定 7 维 id：`reasoning`、`coding`、`longContext`、`contextWindow`、`toolUse`、`cost`、`speed`；
- `models["<provider/id>"]`: `{ scores: { <dim>: 1..5 整数 }, note?: string, updatedAt: string }`；
- `tiers["<tier>"]`: `{ weights: { <dim>: 0..5 整数 } }`；
- `promptSignals`: 数组，元素 `{ id, label, enabled, match, boost: { <dim>: +n } }`，v1 提供内置 3–4 条（代码/调试、长文/大海捞针、简短问答），可关闭与调整 boost，不做任意正则编辑器。

写入必须走原子写 + 写前快照/失败恢复；校验失败（分数越界、未知维度、某档全 0 权重、档位引用不存在）拒绝保存并返回中文原因。评分是模型固有属性，**按模型键全局一份**，不按档位重复打分。

判据：文件损坏/缺字段/越界时决策机制按「无评分/中性」处理而不崩溃；面板保存后文件内容与重开后的读回一致；无项目级 profiles 文件被读取或写入。

### D3 评分的量纲与自动预填

7 维统一 1–5 整数（5 为最好；`cost` 5=最便宜、`speed` 5=最快）；每个模型可有可选自由文本备注。创建/添加模型进入评分向导时，能从 Pi registry 元数据（`cost`、`contextWindow`）推导的项自动预填参考分，其余由用户确认或填写；向导全程离线，不自动发起任何网络探测；可跳过，之后在配置视图补评分。未评分模型按各维中性 **3** 处理并标记「未评分」。

判据：评分向导在无网络环境可完成并落盘；未评分模型参与选择时不会崩溃或权重除零；面板明确显示「未评分」。

### D4 内建 `weighted` 策略

在保留上游 7 种策略的基础上新增内建策略 `weighted`（`ALL_STRATEGIES`、config schema enum、routing 实现与上游测试一并扩展）。计算规则：

- 总分 = Σ(评分ᵢ × 权重ᵢ) / Σ(权重ᵢ)；
- 维度权重每档 0–5 整数；某档权重全 0 在保存时拒绝；
- 同分按配置模型池顺序（稳定，等同 `first`）；
- 档位默认权重模板：`quick`（成本5/速度5/推理2/编码2/长上下文1/上下文窗口1/工具2）、`general`（推理2/编码3/长上下文3/上下文窗口3/工具4/成本5/速度4）、`frontier`（推理5/编码5/长上下文4/上下文窗口4/工具4/成本1/速度2），可在面板逐档编辑；
    - **部分修订（2026-12-27）**：`general` 模板由「7 维均 3」调整为偏成本/速度（推理2/编码3/长上下文3/上下文窗口3/工具4/成本5/速度4）。原因：均 3 会让 `general` 与 `frontier` 在未配置 `tiers` 时生成逐字相同的分类器 criteria（「T01 根因修复」），失去档位区分度；已加单测锁定模板差异。
- 新生成的配置默认 `strategy: "weighted"`；用户仍可在面板/配置切回上游任意策略。

判据：给定固定评分与权重，`/model-router preview` 与单元测试能复算选中的模型；同分、未评分、全 0 权重三种边界均有测试；切回 `first`/`cheapest` 等策略行为与上游一致。

### D5 上下文窗口硬过滤

选择前对候选池做硬过滤：仅当 registry 明确给出模型 `contextWindow` 且估算 prompt tokens 超过 `contextWindow` 时剔除该模型；估算按字符数保守近似并预留 10% + 1024 tokens 给输出/系统开销；窗口未知不剔除。若某档全部候选都被窗口过滤，回退到未过滤候选池并在决策记录标记 `context_window` 跳过原因，不让本轮直接硬失败。估算口径与常量写入测试与文档，避免各端漂移。

判据：超窗模型不被选中；窗口未知模型可被选中；全部超窗时仍尝试原候选池且决策记录含 `context_window` evidence。

### D6 promptSignals 对权重的显式微调

`promptSignals` 在本机对 prompt 匹配后，以 `boost` 累加到对应维度权重（eff 权重可超过 5，仅记录/计算用，不回写基础权重）；信号是否命中、boost 值、最终有效权重必须出现在决策记录的可选 `selection` 字段里，面板配置视图可见并可逐条开关。v1 不允许任意正则编辑，避免把配置变成不可审计的脚本。

判据：代码信号/长文信号命中后选中结果与未命中不同且能由 `selection.boosts` 复算；关闭信号后结果回到基础权重。

### D7 决策记录与加权明细

保留 `decisions/<日期>.jsonl` 现有固定字段与向后兼容；`strategy:"weighted"` 时追加可选：

```json
{ "selection": { "strategy": "weighted", "weights": {}, "boosts": {}, "scores": {} } }
```

未选候选在 `skipped` 中记录 `reason: "weighted_score"` 与可复算 `evidence`（如总分比较/窗口过滤 `context_window`）。决策视图 `^⇧O` 展开时展示每个候选各维贡献与总分；bench/审计只读 jsonl 即可复算最终模型。

判据：给定决策记录与 `model-profiles.json` 能独立复算出 model 字段；旧记录无 `selection` 字段仍可被面板与 bench 读取。

### D8 TUI 一一对应与离线评分向导

`/model-router` 面板保持 15 行纯横线与语义着色（accent/success/warning/dim），顶部常驻 tab 扩展为六个：`状态 池健康 决策记录 成本 配置 分类器`（60 列内完整显示）。

- **配置视图**：保留 `a`/`n`/`d`/`s`/`b`；新增 `w` 编辑选中档位 7 维权重、`e` 编辑选中模型评分（7 维 1–5 打分 + 可选备注 `t`）；按 `b`/`a` 添加模型后对未评分模型自动进入评分向导（`Esc` 可跳过，之后 `e` 补）；评分/权重子模式用 `1–5` 打数、`↑↓`/Tab 换项、`Enter` 保存/下一个、`Esc` 取消。档位权重、promptSignals 在配置视图可见可改（可关闭信号）。
- **分类器 tab**：显示并由 TUI 操作 开关（`o`/Enter）、后端（显示自动检测结果与原因，可选 `auto/pi-native/typesafe/prompt`）、判定模型（prompt/pi-native 选择器）、criteria（按档自动生成 + 可编辑 + `g` 重新生成）、接管状态（只读，注明总控由 `/ui-decision` 管理）。
- **状态视图**的 `分类` 字段必须显示**实际** enablement（配置关闭/旧状态冲突/运行态不可读/后端与模型可用性），不得再用仅看 config 的假「开」。
- **离线模型来源**：Pi registry 当前可用模型 ∪ 面板手工输入任意 `provider/id`；不自动联网。

判据：60/80/120 宽度不超宽且无方角/竖线；关键操作有 headless snapshot 与真实扩展接线测试；`/model-router` 面板入口覆盖决策闭环全部配置项，运维命令（`init`/`reconcile`/`migrate`/`cache`/`debug`/`probe`）仍可按命令执行并在面板中可发现。

### D9 分类器默认态、criteria 与旧状态修复

新生成的配置默认 `classifier.enabled: false`，由面板显式启用；面板检测到可用后端（Pi 管理 TypeSafe 凭据或选定本地模型）时提示“可用，一键启用”。`classifier.criteria` 按档位权重 + 模型备注生成中文模板（每档一条，可在分类器页手动改），修改后的覆盖文本不回写 profiles。分类器设置与其它面板修改一样写用户级 `config.json`（失败恢复）。旧运行态 `classifierEnabled` 冲突必须可见并在面板提供迁移/修复路径（清理旧字段或显式启用），不再让用户面对「分类显示开但实际 fallback」。

判据：全新配置生成后 classifier 关闭且无不可用错误日志；检测到可用后端时面板出现启用提示；手工修/清理旧 `state.json` 后分类器状态立即正确显示；criteria 缺档位时保存前可被提示/生成。

### D10 `/ui-decision` 单能力位接入

注册单一能力位 `pi-model-router:classifier`（label 如「模型路由器 · 档位判定」）：按 ADR-0140 D2 在**发起分类请求前**与**采纳结果前**分别查询总控 token；总控禁用或不可读时不发请求、不采纳在途结果，回退到规则/默认档；`ui-decision:changed` 使在途结果失效。面板与 `/ui-decision` 的「是否模型接管」用同一纯函数判定（本地启用 + 后端模型可用 + 实际会参与分类），不得只看配置；只有「模型接管」状态使用 `modelTakeoverLabel` 流动彩色标签（ADR-0140 D4 例外），其余原因保持可读文字，不整段上色。本地确定性加权机制不注册为总控能力（由 `/model-router on|off`、preset 退避与策略控制）。

判据：总控禁用期间分类器模型零请求且在途结果不被采纳；总控禁用/后端不可用/配置关闭/模型缺失时 `/ui-decision` 与面板显示同一原因；解除后仅新请求生效。

### D11 配置写入统一与上游补丁登记

`init` / `config reconcile` / `classifier` 等上游写配置入口必须与本仓面板统一落到 `pi-config` 双层路径（`extensions-data/pi-model-router/config.json` 用户/项目层），不得再写旧 `.pi/bifrost.json` 或 `~/.pi/agent/bifrost.json`；旧文件仅作只读兼容层并 warn 一次。所有上游内部改动按 `UPSTREAM.md` 表格登记（文件 + 原因），并同步修正上游测试，保证 `npm run test:model-router` 2098 条全绿。

判据：执行上述命令后只有用户级/项目级 `config.json` 变化（沙箱断言无旧路径写入）；`UPSTREAM.md` 列出对应本地补丁；上游套件与我们的路由测试全绿。

### D12 当前用户态重置与全流程验收

本次改造落地后在 UAT 前执行一次用户态重置：删除用户级 `config.json` 中的 `general20261215`（按需清空 `models`/`default`/`strategy`）、删除旧的 `runtime/state.json` 与 `runtime/router-opted-in.json`（回到默认派发）、不保留新 `model-profiles.json`；**保留**既有 `decisions/*.jsonl` 到归档位置，不动 Pi 的 `models.json`/`auth.json`。重置后从空池走完整流程：`b` 生成/`a` 加模型 → 评分向导 → 档位权重/信号 → 启用（或不启用）分类器 → 决策记录/成本查看，每一步有 headless、真实扩展接线与（可用时）e2e 证据。

判据：重置后打开面板池为空且无旧 legacy 状态冲突；完整流程可按顺序走通并看到 `model-profiles.json`、`config.json`、`decisions` 的预期变化；审计归档仍可查。

## 权衡

选择了「保留 tier + 档位内加权 + 可选本地 LLM 分类器」的组合：它不破坏 pi-bifrost 既有的档位/规则/分类器/策略/回退语义，离线也能以零模型调用运行；代价是多了一个用户级画像文件（与 `config.json` 两个事实源，需要生成器同步派生 criteria，并在面板/文档中说明各自职责）。

评分是主观输入，不是模型真实能力排名；本决策只承诺「按用户评分与显式权重可复算、可修改」，不承诺选出的模型更强。`weighted` 与 `model-profiles.json` 是对上游内核的本地扩展（需要登记补丁与承担后续同步成本），前提失效条件：上游自己提供等价的模型画像/加权策略时应优先同步上游实现并评估收回本地补丁。

## 后果

- 正向：离线环境有可解释、可审计、零额外模型调用的决策路径；在线/离线都能选择是否启用模型型分类器；分类器状态不再谎报；模型池 CRUD、评分、权重、分类器、`/ui-decision` 在 TUI 一一对应。
- 代价 / 已知限制：多份用户级文件（`config.json`、`model-profiles.json`、`runtime/state.json`）；评分质量取决于用户；`weighted`、criteria 生成、上游写入路径统一都会增加 `UPSTREAM.md` 补丁面；离线不自动探测模型速度/窗口，只能依赖 registry 元数据与人工评分。
- 验证方式：`npm run typecheck`、`format:check`、TUI/ADR/SPEC/lint 门、`npm run test:model-router`（2098+）、新增面板/画像/加权/分类器/ui-decision 集成与失败恢复测试；可用时 `CI=true bash test/e2e/scripts/run-e2e.sh --ext pi-model-router` 走通全流程。
- 人判项：换执行者时，判断「某模型为什么被选中」只需看该轮决策记录与 `model-profiles.json` 即可复算；判断「分类器是否真的接管」只需对比 `/ui-decision` 与面板状态是否一致。

## 修订记录

- 2026-12-15 首次定稿（grilling 三轮对齐后）：离线混合决策、7 维评分档案、`weighted` 策略、窗口硬过滤、评分信号、决策明细、TUI 六 tab 闭环、`/ui-decision` 单能力位、分类器默认关闭与上游写入统一。
