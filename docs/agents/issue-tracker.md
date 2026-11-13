# Issue tracker：本地 Markdown

本仓的 issue 与 spec（你可能习惯叫它 PRD）都以 markdown 文件形式存放在 `.scratch/` 下。

> `.scratch/` 在本仓是 gitignore 的——这些文件只存在于本地，不跨机器、不跨 worktree 共享。
> 这是有意的：本仓没有公开的 issue 工作流。

## 约定

- 一个特性一个目录：`.scratch/<feature-slug>/`
- spec 是 `.scratch/<feature-slug>/spec.md`
- 实现类 issue 一个工单一个文件，放在 `.scratch/<feature-slug>/issues/<NN>-<slug>.md`，从 `01` 开始编号——**不要**把多个工单合写进一个文件
- triage 状态写在每个 issue 文件靠顶部的 `Triage:` 行（角色字符串见 `triage-labels.md`）
- 评论与对话历史追加到文件末尾的 `## Comments` 标题下

## 当技能说"publish to the issue tracker"

在 `.scratch/<feature-slug>/` 下新建文件（目录不存在就创建）。

## 当技能说"fetch the relevant ticket"

读取被引用路径上的那个文件。通常用户会直接把路径或 issue 编号给你。

## Wayfinding（`/wayfinder`）操作

由 `/wayfinder` 使用。**map** 是一份文件，每个工单对应一个 **child** 文件。

- **Map**：`.scratch/<effort>/map.md`——承载 Notes / 已定决策（Decisions-so-far）/ 未知区（Fog）正文。
- **Child 工单**：`.scratch/<effort>/issues/NN-<slug>.md`，从 `01` 开始编号，待解决的问题写在正文。`Type:` 行记录工单类型（`research`/`prototype`/`grilling`/`task`），`Status:` 行记录 `claimed`/`resolved`（`Status:` 管认领态、`Triage:` 管 triage 角色，是两个字段，勿混用）。
- **阻塞**：靠顶部的 `Blocked by: NN, NN` 行。它列出的每个文件都变成 `resolved` 后，该工单才算解除阻塞。
- **Frontier（前沿）**：扫描 `.scratch/<effort>/issues/`，挑出未关闭、未阻塞、未被认领的文件；编号小的优先。
- **认领（Claim）**：动任何手之前先把 `Status:` 设为 `claimed` 并保存。
- **解决（Resolve）**：在 `## Answer` 标题下追加答案，`Status:` 设为 `resolved`，再把一条上下文指针（要点 + 链接）追加到 `map.md` 的已定决策区。
