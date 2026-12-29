# 插件 TUI 设计稿

这里归档带终端界面的插件在设计讨论中形成的**低保真 TUI 稿**，供评审、实现和回看决策。按插件名建 `<plugin>.md`，优先维护一份主稿；公共规范不复制进插件稿。

每份稿件至少保留：

- **纯文本字符线框**：用 `text` 代码块画出主要页面和关键状态，标明入口、默认焦点、键位、返回路径及窄屏取舍。不能只贴截图或口头描述。
- **决策原因**：说明目标、为何选这种交互以及拒绝的替代方案。区分已确认、待定和已实现；线框不是渲染快照或实现验收。
- **验收线索**：写出要验证的场景和可观察结果；如涉及策略语义或兼容性变更，链接对应 ADR，未有 ADR 时标为待补，不把设计稿当作现行契约。

从 [可复制模板](template-ui/TEMPLATE.md) 起稿；公共设计原则、交互、合规与测试见 [template-ui/AGENTS.md](template-ui/AGENTS.md)。

## 设计稿索引

- [Pi TUI 交互语言：首批四个样板（设计已批准）](interaction-language-pilots.md)
- [插件 TUI 迁移待办总表：65 个单元的分类、批次与关键项](tui-migration-backlog.md)
- [TUI 交互一致性问题清单与改动计划（口径 A/B/C/D 与批次 0–4）](tui-interaction-audit-plan.md)
- [preset：默认预设选择与治理页（v1 已实现）](preset.md)
- [permission-gate：设置入口与规则提升（v1 已实现）](permission-gate.md)
- [custom-compaction：规则、方法库、设置、历史与规则反馈草图](custom-compaction.md)
- [review：方案与目标两屏的选项顺序、默认焦点与文案语义](review.md)
- [pi-sleep-memory：夜间概览、记忆审阅与联动设置（讨论中）](pi-sleep-memory.md)
- [pi-schedule：定时任务总控面板（已实现）](pi-schedule.md)
