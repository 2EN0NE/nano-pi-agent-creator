# ADR-0128: 可插拔决策器（Decider）与降级链

- 状态：accepted
- 日期：2026-11-22
- 关系：延伸 ADR-0127（装配器身份）、ADR-0111（判定模型作为可选决策输入的工程范式）；复用 `custom-compaction` 的 adapter 范式
- 涉及路径：`extensions/context/smart-context/src/deciders/`

## 背景

装配器必须回答「这一次装哪个包」。这个问题有三种现实载体，且用户明确要求**可插拔**：

1. **机械规则**：模型 family → 包，查表即可，零成本、永不失败。bench 与 CI 环境没有 classifier 凭证（2026-11-22 实测：64 个 catalog classifier 只有 `typesafe/jev-latest` 有凭证），没有它就没有对照组。
2. **判定模型（classifier）**：pi 已提供四条原生通道 + 开放联合 —— `typesafe-system-one` / `cloudflare-workers-ai-system-one` / `llama-cpp-classify` / `openai-decisions` / 任意自定义 api（`pi-ai/dist/types.d.ts:24`）。自定义 provider 可声明 `type: "classifier"` + `classifiers[api].classify`（`docs/custom-provider.md:101-115`）——**自训练模型（GGUF / 自建 HTTP / 自实现）无需改装配器代码**。
3. **外部实现**：别人的判定逻辑（可能是规则、可能是脚本、可能是另一个模型），由扩展注册进来。仓里已有同型范式：`custom-compaction` 的 `CompactionAdapter`（`id/name/description/register/beforeCompact/profile`）+ 配套技能 + 面板模板生成。

旧实现只有 chat 模型当分类器这一条（`CLASSIFICATION_PROMPT` 要求「仅回复一个词」），既不可靠也不可替换。

## 考虑过的选项

- **选项 A（采纳）：`rule` + `classifier` + `adapter` 三类内置，不内置 `llm`。**
- **选项 B：只 `rule` + `classifier`，adapter 留接口不实现** —— 否决：「可插拔」是用户明确诉求，留空接口等于把口子焊死，将来还要改契约。
- **选项 C：四类全内置（含 `llm`，即今天的 chat 模型判定）** —— 否决：`llm` 存在的唯一理由是「classifier 不可用时的降级」，而那正是不可靠的文本分类。真需要时写一个 5 行的 adapter 即可。
- **选项 D：只 `rule` + `adapter`，把 jev 也做成 adapter** —— 否决：classifier 是最高性价比的可插拔形态（四条通道 + 自定义 api 全在 pi 的模型目录里，装配器只管从 registry 挑），降级为 adapter 反而要复制这份挑选逻辑。

## 决策

### D1 契约

```ts
interface Decider {
	id: string; // 配置与实验引用的身份
	label: string; // 面板人话名
	/** 成本/延迟画像：必须声明，面板与状态栏据此显示「你付了什么」 */
	profile: { cost: 'free' | 'cheap' | 'expensive'; latency: 'instant' | 'fast' | 'slow' };
	/** 返回 null 表示「本次不作决定」，由降级链下一环接手；抛错视同 null 但必须留痕 */
	choose(input: AssemblyInput, ctx: DeciderContext): Promise<AssemblyDecision | null>;
}
interface AssemblyDecision {
	packId: string;
	confidence?: number; // 有概率就填，没有就留空（不要伪造 0.5 之类的占位值）
	reason: string;
}
/**
 * 决策器输入：由装配器解析 `mapping.json` 后传入，决策器自己不读文件
 * （否则每类决策器各复制一份解析逻辑与缓存，`adapter` 尤其）
 */
interface AssemblyInput {
	model: { provider: string; id: string }; // 当前模型（唯一真相，见 ADR-0127 D2）
	taskType?: string; // 任务层选择；仅 `rule+task` 类实验臂会填
	packs: Array<{ id: string; label: string; description?: string }>; // 本模型可用候选集
	defaultPackId: string | null; // 兜底包；null 表示 mapping 未声明
	budgetBytes: number; // 拼接预算（ADR-0129 D2）
	previousPackId?: string; // 上一次装配的包，供 `stale-ref` 判定
}
```

### D2 降级链

配置形如 `deciders: ["classifier:typesafe/jev-latest", "rule"]`，**链尾必须是纯本地查表的 `rule`**（无外部依赖，无匹配时返回 `null`）。

配置校验在加载期做：链尾不是 `rule`（或 `deciders` 为空）→ `log.warn` 点名配置与位置，**实际生效链替换为内置单环 `rule`**，面板「配置」条目显示「降级链非法：已回退内置 rule」。不 fail-fast 拒绝启动（ADR-0069 D6：任何单项失败不得让 pi 无法启动）。

- 没有模型映射 → 直接走 `no-mapping`，不运行决策器；有映射时，任一环返回 `null`、抛错、超时、无凭证、答案不符或置信度不足 → 记录单环诊断并顺延下一环。
- 有映射但整链无有效选包结果 → 按 `decider-unavailable` 回落 `default`。仅在最终处置时计入 `assembly_fallback`，不按单环次数累加。选中的包校验不通过则按 D4 整包拒绝，不静默换成 `default`。

单次请求的初始装配预算为 **500 ms**（整链、同轮重算及包校验共用一个截止时间），每个外部决策器最多 **400 ms**。外部环还受剩余预算限制，必须给链尾本地 `rule` 和校验留出余量；余量不足时跳过外部环，直接尝试 `rule`。同轮重算不重置截止时间。到截止时间若仍没有经校验、适用于最终模型的包（包括 `default`），就无包发送，不为迟到结果延长等待或覆盖本次结果。已选定适用于最终模型的候选（含回落选定的 `default`）但校验未完成，按 `validation-timeout` 处理，不写预热、不再换包。旧模型候选被切换作废按 `race` 处理；若为最终模型重算并选出候选，则按新候选的实际校验结果分类。以上是初始预算，不是实测承诺。

### D3 实验臂身份 = decider id

`pi-lab` 的臂是 **decider 身份**（如 `rule` / `rule+task` / `classifier:typesafe/jev-latest`），不是硬编码的「rule vs jev」。

- 配置、锁臂、历史与统计统一使用相同的 decider id。判定模型用 `classifier:<provider>/<modelId>`，短名仅用于展示；
- 决策记录必须存 **decider id + 参数指纹**（模型 id、题面版本、阈值），否则更换判定器后历史不可比；实验分配的臂与实际产出结果的决策器分别记录（ADR-0130 D1）；
- 每次决策立即落 `pi.appendEntry`（跨 `/reload` 可重建），面板与 `/lab` 都从这份记录读。

### D4 失败类别（供降级与计数共用）

| 类别                  | 含义                                           | 期望行为                                                                                                                                                            |
| --------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no-mapping`          | 当前模型没有声明任何包                         | `default` 生效不通知；若未声明 `default`，不装配并通知                                                                                                              |
| `dangling-ref`        | mapping 指向的文件不存在/不可读                | 不装配 + notify                                                                                                                                                     |
| `over-budget`         | 包超过 ADR-0129 D2 的字节预算                  | 不装配 + notify                                                                                                                                                     |
| `validation-timeout`  | 已选定最终模型的包，但校验未在总截止时间前完成 | 本请求无包、不写预热，忽略迟到结果；计一次最终失败，同会话该类只 notify 一次                                                                                        |
| `stale-ref`           | 会话恢复时引用的包已改名/删除                  | 不装配 + notify                                                                                                                                                     |
| `decider-unavailable` | 有映射，但整链没有有效选包结果                 | 用 `default`；未声明 `default` 则不装配；均通知                                                                                                                     |
| `race`                | 装配过程中模型被切走                           | 以 ADR-0127 D2 为准：丢弃旧候选；发送前能确认最终模型且有预算则本轮重算，否则本轮无包、下一轮重算。丢弃的候选只记判定历史，不计失败、不 notify、不写 journal fact。 |

「判不出来」与「内容坏了」必须分开：前者回落 `default`（可接受），后者**不装配**（装了半个包比不装更危险，同 ADR-0103 的损失厌恶逻辑）。`race` 不属失败（见上表），因此失败计数口径是 **6 类**（ADR-0130 D2 的 `assembly_fallback`），计数集合固定为 `no-mapping` / `dangling-ref` / `over-budget` / `stale-ref` / `decider-unavailable` / `validation-timeout`。每次装配最多记录一个最终类别：如果已选定 `default` 但引用坏了、超体积预算或校验超时，按 `dangling-ref`、`over-budget` 或 `validation-timeout` 计数并通知，不再重复计初始回落原因。`no-mapping` 成功回落也计一次，但不通知；未声明 `default` 而不装配时，仍按 `no-mapping` 计一次并通知（ADR-0130 D6）。

## 权衡

- **放弃**：一个「统一的判定接口」，换成「统一契约 + 三类实现」。代价是有 adapter 加载与注册的复杂度；收益是自训练模型零代码接入。
- **接受的风险**：`adapter` 的质量不可控（外部实现可能很慢、会抛错、会写脏数据）。用 D2 的链式降级 + D1 的必填画像把影响限制在「本次决策」范围内。
- **明确不做**：不内置 `llm` decider；不做在线自适应（bandit）——`pi-lab` 已拆除 bandit，`AllocationStrategy` 只有 `stable-hash`（在线倾斜破坏统计有效性）。

## 后果

- 新增模块 `src/deciders/`（`rule.ts` / `classifier.ts` / `adapter.ts` / `chain.ts`），每类都要有 vitest 契约测试（见 issues/04、05、06）。
- 配置新增 `deciders` 字段，面板「配置」条目可见、可改、可看到当前降级链。验收：classifier 超时而 `rule` 命中专属包时，仍送专属包、无最终回落计数；无映射且未声明 `default` 时，不装配、计一次并通知。
- 用可控时钟验证：外部决策器挂起时，链尾 `rule` 仍能在同一截止时间内完成；临近截止才切换模型且来不及校验新包时，无包发送，不开启新的计时窗口，迟到结果不得送达。另测固定模型下及时选出包但校验超时：无包、无预热、只计一次 `validation-timeout`；重复发生仍只通知一次，迟到校验不得改变本次结果。
- `GLOSSARY.md` 新增「决策器」「降级链」「判定模型（classifier）」三者的区分。
