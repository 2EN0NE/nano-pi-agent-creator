# ADR-0082: doc-review 的报告只进会话，由代码渲染，不进文件

- 状态：accepted

`/doc-review` 的结论留在会话里（不新增 `report.md`）。但"留在会话里"不能靠模型复述：分块模式下发现散在 N 轮回复里，数字（审了几块、几项 P0）由模型转述必然漂移。决定：**代码解析发现条目、自己算数，用 `pi.appendEntry` + `registerEntryRenderer` 把报告作为一个自定义 entry 渲染进会话**。

## 决策

1. **报告是会话里的自定义 entry**：`pi.appendEntry('doc-review-report', data)` + `pi.registerEntryRenderer('doc-review-report', renderer)`。依据 pi 的 API 注释——custom entry **不参与 LLM 上下文**，所以报告再长也不烧 token、不会误导后续对话。
2. **数字由代码算**：覆盖块数、P0/P1 计数、去重后条目清单都来自代码解析结果；模型只提供"全局裁决"（结构/重复/矛盾）那一段文字。
3. **阻塞判定不看模型自述结论**：代码数解析出的 P0/P1 条目。`/review` 那套"解析 `correct` / `needs attention` 结论词"只在**一条条目都没解析到**时兜底。
4. **每条发现必须带位置**：`[P1] L88 · 问题 · 建议`；markdown 文稿额外给章节锚点（`§2.3`）。**缺位置的条目不计入阻塞计数**，单列在「未定位发现」区（避免"某处可能有问题"式的模糊项卡住循环）。
5. **不落任何报告文件**；`tmp/.doc-review/<sessionId>/` 只存快照（ADR-0080）。

## 考虑过的选项

- **写 `report.md`**：多一份可留档产物，但与"只在会话里输出"的诉求相反，且产物与屏幕内容有两处漂移来源。
- **让模型在最后一条回复里打印整份报告**：模型看不到代码解析出的聚合清单（除非再喂一遍），数字和条目会漂移；且长报告进入 LLM 上下文。
- **`pi.sendMessage({customType})`（custom message）**：会作为消息参与会话，报告长时占用上下文；`appendEntry` 的 custom entry 明确不参与上下文，更适合"给人看、不给模型看"。

## 后果

- 需要写一个 entry renderer（`Component`）：纯横线边框、`truncateToWidth` 兜底、单宽字符，遵循 ADR-0084 与 TUI 规范；配 headless snapshot 测试（40/80 列宽 + 条目多时的高度上限）。
- 报告不可跨会话检索（会话内可 `/resume` 看到）；需要留档时由用户自己复制。
- 条目解析器（`parseFindings`）与阻塞计数是纯函数，可单测：畸形条目、缺位置、代码块内的伪条目、多优先级同行。
