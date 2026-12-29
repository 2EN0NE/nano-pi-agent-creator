# ADR-0195: pi-model-router 运行期 TUI 文案全中文化与上游豁免收口

- 状态：proposed
- 日期：2026-12-27
- 关系：部分修订 [ADR-0170](0170-pi-bifrost-vendor-internalization.md) D2（将用户可见面的去上游名与中文约束从面板与命令名扩展至运行期 TUI 通知、告警、进度反馈与子命令输出）；对齐 [GLOSSARY.md](../../GLOSSARY.md)「模型路由」术语表
- 涉及路径：`extensions/auto/pi-model-router/`、`docs/specs/0006-pi-model-router.md`

## 背景

[ADR-0170](0170-pi-bifrost-vendor-internalization.md) D2 落地时，为避免一次性修改上游数百条断言，把运行期诊断与提示文案（`ctx.ui.notify`、`throw new Error("Bifrost: …")`、`uiBusy` 进度文案与子命令输出）作为豁免保留了上游英文及 `Bifrost` 产品名。实际日常使用中，用户频繁在 TUI 看到类似 `Warning: Bifrost: pi-native classifier did not meet its confidence threshold...` 的英文告警：

- 与项目面向用户的中文交互约定和已中文化的 `/model-router` 六 tab 面板割裂；
- 暴露已内化废弃的上游产品名 `Bifrost`，且概念词与 `GLOSSARY.md`「模型路由」术语表不一致；
- 耗时操作（档位判定、池内选模、探测、目录刷新）缺乏统一友好的中文进度提示，部分时间显示未统一转为本机时区。

## 考虑过的选项

- **选项 A（采纳）：建立集中式中文文案词典层，将所有 TUI 可见运行期提示与子命令输出全量中文化并去 `Bifrost`，保留 JSONL 机器枚举与两个既有工具名。**
- **选项 B：继续保持英文豁免，仅在配置调好后减少触发频率。** 否决：无法消除超时、熔断、退避、子命令诊断等正常场景下的中英文混杂与品牌名泄漏。
- **选项 C：连同内部符号、文件名、JSONL 枚举与 `bifrost_config` / `bifrost_diagnostics` 工具名一次性全改。** 否决：破坏既有决策 JSONL 与 `bench/` 复算兼容性，且制造超大无信息 diff，违背 [ADR-0170](0170-pi-bifrost-vendor-internalization.md) D3 的增量维护原则。

## 决策

### D1 TUI 用户可见面全量中文化并严格对齐术语表

以下面向用户的 TUI 表面全部改用中文并去除 `Bifrost` 标识：运行期 `ctx.ui.notify` 通知与告警、面向用户的错误提示、`uiBusy` 耗时进度文案、状态栏文本与 `/model-router` 全部子命令输出及诊断报告。

文案统一收口到独立中文词典与格式化模块，严格对齐 `GLOSSARY.md`「pi-model-router（模型路由）」规范词汇（模型路由、能力档、模型池、选择策略、分类链、档位判定、池内选模、派发、接管、退避、钉住、决策记录、池健康、健康熔断、亲和、成本记账），不得混用禁用词；面向用户的时间统一按本机时区格式化。

判据：运行期触发低置信度回退、超时、熔断、预设退避及全部 `/model-router` 子命令时，TUI 界面不再出现 `Bifrost` 产品名或英文提示句；耗时操作均有中文进度文案并在结束或异常时恢复。

### D2 明确保留的机器契约与内部边界

以下边界刻意保持英文标识符不变，避免破坏兼容性与上游同步面：

- 决策记录 JSONL 的字段名与枚举值（如 `dispatch`、`outcome`、`weighted_score`、`model-mismatch` 等）；
- 已注册的两个工具名 `bifrost_config` 与 `bifrost_diagnostics`（其描述文案保持中文）；
- 上游源码文件名、内部符号与底层调试日志键名。

判据：历史决策 JSONL 文件无需迁移即可被面板、汇总命令与 `bench/` 复算脚本正常读取；工具调用契约无破坏性变更。

### D3 同步更新上游测试断言与 SPEC-0006 C1

中文化改造分批落地并同步更新上游测试套件中逐字断言旧英文提示的用例（不通过跳过测试来换绿灯），并同步修订 `docs/specs/0006-pi-model-router.md` C1 收口英文提示豁免。

判据：`npm run test:model-router`、`npm test`、`npm run lint:tui` 与 TUI headless 快照测试全部通过，且无新增跳过用例。

## 权衡

更新上游断言会增加未来合并上游 `pi-bifrost` 变更时的冲突面（这是触发 [ADR-0170](0170-pi-bifrost-vendor-internalization.md) D3 评估因素之一）。通过将所有中文文案集中在独立词典模块、上游调用点只做薄函数替换，可以把合并冲突面压到最低，同时换取一致的中文用户体验。

## 后果

- 正向：用户交互层（面板、通知、进度反馈、子命令）实现 100% 统一中文与规范术语，不再泄漏 `Bifrost` 品牌名。
- 代价 / 已知限制：上游套件中涉及提示文案的数百处断言需随批次同步维护；后续新增或同步上游提示时必须经过文案词典，避免回潮。
- 验证方式：运行全量上游测试、本仓 vitest 单测、TUI 合规检查与 headless 快照；静态扫描运行期通知/进度调用点不再含 `Bifrost` 或英文硬编码。
- 人判项：评审新增用户可见提示时，对照 `GLOSSARY.md` 检查是否使用规范术语、是否避免暴露内部枚举、是否按本机时区显示时间。
