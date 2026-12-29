# ADR-0083: doc-review 的命令集与收尾语义照抄 /doc-review 的两命令形态

- 状态：accepted
- ⚠️ **部分被修订**（2026-12-27，[ADR-0190](0190-review-absorb-doc-review.md)）：doc-review 已并入 review，命令面统一为 `/review`（第一屏「文稿评审」项或 `/review doc [...]`）与 `/review-end`。D1 的两命令名与「不复用 `/end-review` 以免跨插件抢注」的前提失效；D2–D5 的循环自动收尾、非循环停留、进度可观测与报告落点语义由 review 沿用。

`/doc-review` 复用 `navigateTree` 把评审轮隔离到新分支，因此和 `/review` 一样存在"什么时候回到原位置"的问题。决定：**命令集与收尾语义与 `/review` 对齐**——`/doc-review` 发起、`/end-doc-review` 收尾；循环模式自动收尾，非循环模式停在评审分支等用户决定。

## 决策

1. **D1 两个命令**：`/doc-review`（交互式或带参）、`/end-doc-review`（菜单：仅返回 / 返回并总结）。不复用 `/end-review`——那是 review 扩展注册的命令，跨插件抢注会与 review 冲突。
2. **D2 循环模式自动收尾**：判定无阻塞后自动返回原位置，并把报告 entry append 在原分支。
3. **D3 非循环模式停在评审分支**：用户可就具体发现继续追问（"第 7 块你看到了什么"），分块上下文还在；`/end-doc-review` 才返回。
4. **D4 进度可观测**：
    - 状态栏 `| doc-review: 块 3/12 · 3 轮`（以 `|` 开头，遵循 TUI 状态栏约定）；
    - 每轮打印 `[doc-review] pass=N chunk=k/M lines=a-b` 日志，供事后核对块推进是否正常。
5. **D5 报告 entry 落在哪个分支**：append 到"当前所在分支"——循环模式即原分支（收尾时），非循环模式即评审分支（用户返回前就在眼前）。

## 考虑过的选项

- **一律自动返回**：省一个命令，但非循环模式下用户刚看完报告就被弹走，追问失去上下文。
- **复用 `/end-review`**：跨插件命令重名冲突。
- **只保留 `/doc-review`、非循环模式也自动返回**：同第一条，牺牲追问能力换命令数；文稿评审恰恰最需要"再来一句解释"。

## 后果

- 两个命令的名字都带 `doc-` 前缀，与 `/review` / `/end-review` 并列时不会歧义。
- 状态栏与日志构成"流程面控制"的可观测证据：块推进、轮次、每块行号范围都能事后核（AGENTS.md 首要前提）。
- 收尾菜单与 `/review` 同构，用户心智模型可直接迁移。

## 修订（2026-11-05）：运行期可见性与「Esc 中断」

UAT 实测：按下 Esc 之后评审**继续发下一块**（一次运行里 32 次 `stopReason=aborted`，仍发了 22 个块），
且状态栏在评审结束后被清空，用户看不出自己停在评审分支上、也不知道要 `/end-doc-review`。

- **Esc = 中断评审**：`sendAndCapture` 返回 `fate`（`ok` / `aborted` / `error` / `timeout`）。
  `aborted` 立刻停止整轮（不再发下一块、不产出报告）；`error` 同样中止并报明原因——**不把空回复
  当成"评审通过"继续推进**。计划轮被中止则直接取消本次评审，不降级。
- **状态栏是唯一常驻提示位**（`setStatus` 统一加前缀 `| doc-review: `）：运行中显示
  `<类型> 评审中（评审分支 · 新会话）· Esc 中断`（未建分支时该括号为「当前会话」），随后逐块更新
  `[循环 ]pass N · 块 k/M · Esc 中断`；结束后保留 `评审分支（新会话）· /end-doc-review 返回`
  （`BRANCH_STATUS`），直到 `/end-doc-review` 才清空。中止/失败时若已建出评审分支，同样留下该提示
  并记下返回点；**循环模式正常收尾不记返回点**（已自行 `navigateTo(originId)` 回到原处）。
- **常驻提示不用 widget**：实测 widget 会吃掉 transcript 可见行数，把报告卡片标题顶出视口
  （e2e `报告卡片未在超时内出现`）。所以「停在评审分支上」这个**常驻**提示走状态栏（不占行），
  也正是 user 期望的「像 /review 那样显示在状态栏」。
  例外：**运行期**允许挂一行单行 widget（`文稿分析中 · 块 k/M`），因为逐块推进只靠状态栏
  不够醒目；代价是老问题，所以约束是**写在报告前的 `appendReport()` 之前必须摘掉**
  （`setBranchWidget(ctx, undefined)`），`runReview` 的 `finally` 只兜中止/抛错的提前退出。
- **状态持久化**：`doc-review-session` custom entry（不进 LLM 上下文）+ `session_start` / `session_tree`
  恢复，`/reload` 后仍能提示并调出 `/end-doc-review` 的返回点。
