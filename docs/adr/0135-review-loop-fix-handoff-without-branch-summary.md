# ADR-0135: 循环修复的 fix 交接改为注入审查报告原文，不再走 pi 分支总结

- 状态：accepted
- 日期：2026-11-25
- 关系：延伸 ADR-0106（同为循环修复的机制修正，那份改「审什么」，这份改「怎么交接」）
- ⚠️ **部分被修订**（2026-12-04，ADR-0146 D1、D6）：「后果·已知限制」中「循环结束时仍走 pi 分支总结、同样的 `length` 风险仍在」的挂账已消除——收尾改为 `summarize: false` 返回主线，并写一条会话内确定性报告；D1 的 fix 交接路径不变。
- ⚠️ **部分被修订**（2026-12-04，ADR-0147 D3）：D5 的「面板里的手动路径保留 `summarize: true`」**主路径不变**，但「返回并总结」/「返回并修复发现项」在总结失败时自动降级为 `summarize: false` 返回并通知，理由是模型不可用时也得有一条回主线的路。
- 补充（2026-12-05，pi 1.8.0 的分支总结修订与本条的关系）：1.8.0 起 `/tree` 导航到 **user / `custom_message`** 目标时，
  `resolveTreeNavigationTarget()` 先把 leaf 移到该消息的**父节点**（正文回填编辑器），于是
  `collectEntriesForBranchSummary()` 得到的 `commonAncestorId` 是「选中消息的父」、`entriesToSummarize`
  **包含被选中的那条消息**（1.7 及之前把 target 本身当共同祖先，这条消息被漏在总结之外）。
  **结论不变、无需改代码**：本插件的两条「返回并总结」路径的导航目标都不是「被放弃路径上的 user 消息」——
  `/end-review` 的 origin 是发起时的 leaf（fresh-session 路径还把 origin 变成审查分支的**旁支兄弟**：
  `executeReview` 先 `navigateTree(firstUserMessage)`，pi 把 leaf 放到它的父节点、插件随后清空编辑器再发提示词），
  `doc-review` 同理（`navigateTo()` 的注释已记录这个副作用）。因此 D5 保留、下方「已知限制」的 `length` 挂账不撤销。
  若将来把总结目标改成「回到用户上一句提问」这类**祖先 user 消息**，那条消息才会进总结；
  届时判据是总结请求的 payload 里出现该消息原文（取证：pi 1.8.0 `dist/core/agent-session.js` 的
  `resolveTreeNavigationTarget` 与 `collectEntriesForBranchSummary` 调用点）。

## 背景

循环修复（`runLoopFixingReview`）的每一轮都是「审 → 回到原分支 → 修」的往返。回到原分支这一步原先走
`ctx.navigateTree(originId, { summarize: true })`，即 **pi 内置的分支总结**。

这条路在长审查分支上会稳定失败，用户看到的现象是：

```
Loop fixing pass 1: found blocking findings, returning to fix them...
Error: 总结失败：Branch summarization failed: generation hit the token cap and the summary is incomplete
```

失败机理（读 pi 1.6 源码可直接核对，不是推断）：

- **事实 1**：分支总结是**单次** LLM 调用（`generateBranchSummary`），没有分段/续写；
- **事实 2**：输出上限就是模型的 `maxTokens`（`pi-ai` 的 `buildBaseOptions` → `clampMaxTokensToContext`；
  1M 上下文窗口下这一步不会收紧，天花板恒等于 `maxTokens`）；
- **事实 3**：该调用**继承会话的思考级别**（`agent-session._getSummarizationRequestAuth` 回传
  `thinkingLevel`），而思考 token 与答案**共享同一个 `max_tokens`**（`pi-ai` 的 `openai-completions`
  对无 `thinkingTokenBudgetField` 的 provider 不发送思考预算，注释原文即「Reasoning and the answer share
  max_tokens here」）。本仓默认 `thinkingLevel=high`，思考预算 16384 已超过常见模型的 8192 输出上限；
- **事实 4**：`stopReason === 'length'` 被 `getSummarizationFailure` 翻译成错误字符串，`navigateTree`
  **抛错**，`executeEndReviewAction` 返回 `'error'`，循环 `return` —— 整轮审查的结论全部作废。

同时，编码方案（`profiles/*/prompt.md` 的 `## summary` 段）被 `replaceInstructions: true` **整段替换**为
「不要遗漏任何发现：包括每一个已识别的可操作问题」+ 每条发现要带优先级/位置/原因/改法。这与「单次调用、
输出有硬上限」直接对撞：分支越长、发现越多，越容易撞满。

也就是说：**插件把一个它无法控制输出预算的组件，放在了它每轮必过的关键路径上**。这不是配置问题，
换模型只是换一个更大的天花板。

## 考虑过的选项

- **选项 A（采纳）：循环的 fix 交接改为注入审查报告原文**。修复 pass 真正需要的只是发现项，而它已经在
  审查 pass 的最后一条消息里（`getLastAssistantSnapshot().text`）。回到原分支用 `summarize: false`（不产生
  任何 LLM 调用），再把报告原文 + `## fix` 提示词作为一条 user 消息注入。没有任何输出上限可以截断它。
- **选项 B：接管 `session_before_tree`，自己产出 summary**。pi 支持扩展返回 `{ summary: {...} }`，可以
  自己关思考、设预算、甚至 map-reduce 分段总结。否决理由：这是「把有损复述做对」，成本（多一次全分支读 +
  一段新代码）换来一个**本来就多余**的环节——报告原文已经在手，不需要再让模型复述一遍。
- **选项 C：失败降级**（`length` 时退回 `summarize: false`）。否决作为主方案：它保留了一条「先烧一次全分支
  总结、失败后再补救」的路径，把不确定性留在关键路径上，而且失败时的降级语义（交接内容变成空）比一开始就
  注入原文更弱。**但其中「失败不该让整轮作废」的思想被 D3 吸收。**
- **选项 D：只把 `## summary` 写短**。否决：与「不遗漏任何发现」的编码要求冲突；且思考 token 也吃同一份
  预算，写短只是降低概率，不改机理。
- **选项 E：要求用户关闭思考级别再跑**。否决：把插件缺陷转嫁成用户操作约束，`/review` 的可用性不该依赖
  `/thinking off`。
- **选项 F：改 pi 上游（给总结强制关思考）**。方向正确但不在本仓可控范围；记录在「后果·已知限制」作为上游建议，
  不作为本仓的依赖。

## 决策

### D1 循环的 fix 交接一律 `summarize: false` + 注入报告原文

`runLoopFixingReview` 不再调用 `executeEndReviewAction('returnAndFix')`（那条路带 `summarize: true`），改用
`handoffFindingsToFixPass()`：`navigateTree(originId, { summarize: false })` 回到原分支 → `clearReviewState`
→ 把 `buildFixHandoffMessage(verb, reportText, fixPrompt)` 作为 user 消息发出。

判据（违反时能看到什么）：修复 pass 的请求里出现 `<review-report>` 包裹的报告原文，且**不出现** pi 分支总结
的前导语（`The user explored a different conversation branch before returning here.`）。

### D2 报告原文逐字注入，不截断、不改写

`buildFixHandoffMessage` 只做「加固定前后缀 + `trim()`」：报告正文一个字不改。

- 截断会**静默丢发现项**（比失败更糟：修复 pass 会以为只剩前几条）；
- 改写等于把「有损复述」这层重新加回来（选项 B 的问题）。

代价是这条 user 消息可能很长——这是有意的：它就是修复的输入，且用户在 transcript 里能直接读到。

### D3 交接失败不吞掉结论，也不再「整轮作废」

`handoffFindingsToFixPass` 的失败面只剩「导航被取消 / `navigateTree` 抛错」，两者都通过返回值 `'cancelled'` /
`'error'` 让循环停下并告知，不静默继续。原先由总结抛错导致的「一整轮审查白跑」不再存在——因为关键路径上
已经没有 LLM 调用。

### D4 留痕：一条 info 日志 + 一条 journal 事实（`detail` 只放锚点与长度）

- 日志：`Loop fix handoff: review report injected verbatim (report_chars=…, message_chars=…, summary_skipped=true)`
- journal：`kind: 'inject'`，`detail.route = 'review-fix-handoff'`，含 `profile` / `report_chars` / `message_chars`

不复制正文（ADR-0107 的 `detail` 约定）。`report_chars` 是「报告有多大」的可核查锚点，用于事后判断某轮是否异常。

### D5 手动 `/end-review` 的「返回并修复」不动

面板里的手动路径**保留** `summarize: true`：那条路是人主动选择「离开审查分支并留下总结」，分支总结在这里是
目的而非手段；循环里它是每轮必经的中间环节，性质不同。要改它属于另一个决策（若要改，先按 D1 的判据评估
「人是否仍需要树上那段总结」）。

## 权衡

- **放弃**：返回后在树上留一段「这次审查干了什么」的 branch summary。放弃它是可接受的：审查分支本身完整留在
  树里（可 `/tree` 回看、可 `/rewind`），而 fix pass 需要的发现项由注入消息显式携带。
- **放弃**：报告里可能夹带的「审查过程叙述」（例如逐文件走查的中间结论）不再被压缩成摘要，而是原样进入 fix
  pass 的上下文。代价是输入更长；收益是不会丢发现项、且不需要一次全分支总结的读入成本。
- **前提失效条件**：① pi 上游若给总结强制关思考或按 `reserveTokens` 切分输出，则选项 F 成立，本条可被简化；
  ② 若将来 fix pass 需要的上下文超出「发现项」范畴（例如需要审查时读过的文件清单——当前 `## summary` 段要求
  列出，注入原文则不保证），需重新评估是否补一个**结构化**（非 LLM 复述）的交接块。
- **不受影响**：循环的审查目标降级（ADR-0106）、判定结束条件（ADR-0087 的 `verdict`/`findings` 规则）均不变。

## 后果

- 正向：`length` 这一类失败从结构上不可能再发生在 fix 交接上；循环的成功与否不再取决于「当前模型的输出上限
  够不够写一份不含遗漏的总结」。
- 正向：每轮少一次全分支读入的 LLM 调用（成本与延迟都降）。
- 代价 / 已知限制：**循环结束时**（「无阻塞发现项」→ `returnAndSummarize`）仍然走 pi 分支总结，同样的
  `length` 风险仍在；那时失败的表现是「修复已完成但返回失败」，用户可再次 `/end-review`，不丢已完成的修复。
  彻底消除它需要上游改动或选项 B，超出本决策范围（挂账）。
- 验证方式：
    - 单测 `test/vitest/extensions/review-fix-handoff.test.ts`：报告逐字、`<review-report>` 包裹、fix 提示词在后、
      无总结前导语、首尾空白不产生空段。
    - e2e `test/e2e/extensions/review/tui-expect.smoke.test.sh` 的「循环修复的 fix pass 直接收到审查报告原文」：
      预置 `loopFixingEnabled` 的会话 + 脚本化 mock LLM，断言修复 pass 的 payload 里有 `<review-report>` +
      报告原文 + `## fix` 提示词、**没有**总结前导语，且请求数 ≥ 4（审查 → 修复 → 再审 → 收尾，证明循环真的越过
      交接继续跑）。
    - 日志检查点：`<cwd>/.pi/logs/review_<YYYYMMDD>.log` 里的 `Loop fix handoff:` 行。
- 人判项：判断「这条交接是否够用」只需问一句——修复 pass 若失败，是因为报告里没写清某条发现，还是因为它根本
  没拿到报告？本条只保证后者不再发生。
