# Changelog

## 0.3.1 (2026-12-29)

- 摘要生成期间若会话分支被切换（如 review 循环收尾落点回主线），取消本次压缩（`{cancel:true}`），不再把旧分支摘要写到新分支——成功与所有回退路径（空摘要/模型报错/异常）都做分支守卫；分支无法确认（`getBranch` 为空或抛错）时保守取消
- 分支守卫基线取 preparation 快照 `event.branchEntries` 末条 entry 为起始 leaf（live `getLeafId()` 仅 fallback），避免入口 leaf 已切到主干时把主干误当基线
- 压缩取消/中止按非失败处理（不弹「Compaction failed」、不记失败记录、不触发冷却）；判定只用扩展自身取消标志与 `session_compact_failed.aborted` 稳定字段，不看错误文案/名称；strict 模式下方法失败（有 `methodFailure`）即使被 pi 标成 aborted 仍按失败处理
- 压缩完成时若分支已变则跳过 auto-continue（避免 `invisible-continue` 在新分支续跑旧任务）
- 经事件总线（`pi.events` 通道 `custom-compaction:state`）在 `session_before_compact` 阻塞摘要前/后广播压缩态：pi 按扩展加载顺序串行 await 各 handler，排在本扩展之后的扩展（如 review 的压缩追踪器）在摘要期间不会被调用，需靠该信号观测压缩中
- 补充可观测日志与回归用例（分支切换取消、基线取值、事件广播）

## 0.3.0 (2026-12-28)

- 常规主动压缩迁至 `turn_end` 无中断边界：内置执行体（自建摘要 / Pi 原生模板 / `passthrough`）直接提交压缩草稿落盘，不再中断运行中的工具链；外部适配器与切点准备不可用时回退 `agent_end` 中断式路径
- `turn_end` 无中断路径不触发 `aftermath.autoContinue`（工具链自然继续，续跑交由 `/goal`、`/loop` 等后续边界）
- `turn_end` 摘要期间展示工作线进度（方法名与上下文用量），透传中止信号（`Esc` 取消记为中止、不进入失败冷却），完成后刷新状态栏并给出 token 变化通知
- 决策记录新增可选 `boundary`（`turn_end` / `agent_end`）标明发起边界；切点为空归类 `not-applicable` 不触发失败冷却
- 设置面板「评估点」说明同步为 `轮末 turn_end（外部适配器回退 agent_end）`

## 0.2.0 (2026-12-20)

- 为自动规则建立稳定身份、语义指纹与决策命中绑定；规则条件或原方法变化后旧反馈失效
- 规则定位与 `decide()` 同口径（存在 `modelGroups` 时只搜分组行，决策记录带 `group` 字段）；原文件缺 `policy.rows` 不再抛错；撤销移除采纳时补写的稳定 `id`，并把撤销后的候选移入 `undoSuppress`（更晚的人工确认才重提）
- 新增 `/custom-compaction-rule`：明确人工反馈形成规则级方法替换候选，支持预览、确认写入、陈旧预览拒绝与安全撤销，并可忽略候选；已有候选/撤销记录时仍可进入「提交新反馈」入口；手动压缩、重压、回退不产候选
- 撤销时若撤销记录落盘失败，明确回报「配置已撤销但撤销记录更新失败」并先刷新内存策略，不再被当成通用命令错误
- 采纳/撤销确认的取消写入审计日志（`rule promotion adopt cancelled` / `rule promotion undo cancelled`）
- `/custom-compaction-rule` 的候选/撤销列表、反馈方法选择、采纳与撤销确认统一走底部主视图列表/详情/确认（不传 overlay），`Esc` 逐级返回并保留选中项
- 规则提升面板补齐主题配色（顶边框、标题、选中项、上下文 accent；分隔线与说明 dim）与三行页脚（本页说明 / 选中项上下文 / 键位）
- `/custom-compaction-rule` 改为横排「反馈 / 建议 / 撤销」页签：默认按可反馈命中落反馈页，方法选择不预选替代项，提交后停留反馈页显示进度；预览确认默认焦点在返回
- 规则分组首页新增可进入的「规则反馈与提升 · 待看 N 条」入口

## 0.1.0 (2026-12-19)

- 建立插件级版本台账基线；此前的变更记在仓库根 `CHANGELOG.md`。
