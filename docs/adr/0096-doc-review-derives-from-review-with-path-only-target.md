# ADR-0096: doc-review 从 review 派生，目标收敛为文稿路径，路径补全走共享本地包

- 状态：accepted
- ⚠️ **部分被修订**（2026-12-27，[ADR-0190](0190-review-absorb-doc-review.md)）：doc-review 已正式吸收进 `review`（`review/doc/` 按需加载），不再是独立插件；目标维度仍只有路径一档，路径补全仍走 `@zenone/pi-tui-helpers`。

`/doc-review` 要评审的不是 `git diff` 语义的变更，而是**文稿本身**（成稿快照）：技术文章、全文提炼稿等。因此它从 `review` 派生（复用「方案 profile + 目标选择 + 循环修复 + 结束返回」的骨架），但把目标维度从 6 档 git 概念收敛为**路径一档**，并把「路径输入」抽成共享本地包里的补全组件。

## 决策

1. **目标维度只有「文档评审目标 = 路径」**（MVP 只接受**单个文件**；目录展开留待后续——多文件 × 分块会让轮次成本成倍上升，当前用明确提示而非静默只审第一个文件）。`staged` / `uncommitted` / `baseBranch` / `commit` / `pullRequest` 五档连同 `getMergeBase` / `checkoutPr` / 分支与提交选择器一律不带过来。
2. **粘贴原文不是第二套流程，而是「落盘后按路径走」**：`ctx.ui.editor()` 取文本 → 写入 `<cwd>/tmp/.doc-review/<sessionId>/input*.md`（每次粘贴落一个新文件名 `input.md` → `input-2.md` → …，避免路径缓存串味；见 ADR-0080 的快照布局与自忽略 `.gitignore`）→ target 类型仍是路径。
3. **路径补全组件 `PathInputPanel`（导出入口 `promptPath`）放在 `@zenone/pi-tui-helpers`**（不是 doc-review 私有、也不是仓库根 `src/tui/`）。
4. **补全引擎用 pi-tui 自带的 `CombinedAutocompleteProvider`**（不自研补全）：相对/绝对路径、`~/`、目录优先都由引擎处理，普通路径补全按目录 `readdir`（非 git 目录、笔记库同样可用）。不预置全仓清单；也不暴露 `fdPath`——`fd` 只服务 `@` 前缀的文件附件补全，而本组件把输入框整体当一条路径（`@` 是字面字符，见文末修订）。

## 考虑过的选项

- **保留 git 目标维度**：被拒。文档评审的真实入口是「我手上这篇/这批」；保留会让非 git 目录（笔记库）直接不可用（`/review` 前置的 `git rev-parse` 检查会硬拦），并带来三个永远用不到的选择器。
- **粘贴走独立流程**：被拒。循环修复要求「同一份东西能被再次读取」——裸粘贴的文本只存在于已发出的 prompt 里，第二轮没有载体可读。落盘后复用同一条路径逻辑，也让分块逻辑只有一份实现（ADR-0087 拒绝「两命令各自独立」的同一理由）。
- **候选来源用 `git ls-files` 预置清单**（plannotator-tui 的做法）：被拒。与非 git 目录、跨目录模糊匹配的取舍见下。
- **自研惰性补全**（`expandHome` / `splitPathInput` / `completionState` 那一套）：先实现后被替换。它只做「当前目录前缀过滤」，`~`、软链目录、跨目录模糊搜全靠自己补，而 `CombinedAutocompleteProvider` 就是主输入框在用的那套——复用它省掉整层自研逻辑（见文末修订）。
- **`PathInput` 放仓库根 `src/tui/`**：被拒，违反 ADR-0074——扩展不得引用自身目录之外的仓库路径，共享单元必须是带 `package.json` 的本地包。

## 后果

- doc-review 的 git 相关代码量为零；「不是 git 仓库」不再是评审前置条件。
- 粘贴模式对大稿不友好（编辑器无长度上限，但手工粘贴体验差）：大文档的正路是路径。
- `PathInput` 复用的是 `Input` 而非自绘输入组件——`pi-tui` 的 `Input` 不暴露光标位置，故**整个输入框就是一条路径**，不做「一行多路径、补全光标所在段」。`Tab` 需在包装层用 `matchesKey` 抢先拦截（`Input` 不处理 Tab）。
- 路径补全只有「按目录前缀匹配」（`readdir`），**拿不到跨目录模糊搜**：pi-tui 1.5.0 里 `fd` 只服务 `@` 前缀的文件附件补全（`getFuzzyFileSuggestions` 是其唯一调用点），普通路径分支不经过它。那类需求归 plannotator-tui 的候选集选择器，不是路径输入。
- **键位分工固定**：`tab` = 补全，`enter` = 只确认（两者共用一次按键就无法表达「就要现在这串」），`↑↓` = 在候选间移动（到顶/到底夹住，不环绕）。候选区**行数恒定**（8 行 + 空行补齐），避免 fullscreen 下高度抖动触发整屏重绘。
- 面板顶部渲染调用方给的 `context`（已确定状态摘要，如 `类型：… · 文稿：…`）：摘要文本由调用方（doc-review 向导的 `contextLine`）生成，组件只负责渲染。
- 后续模块（分块计划、P0/P1 判定）的决策不在此 ADR 内。

> 2026-11-04 修订：原决策写的是「单个文件或目录」，实现期确认 MVP 只做单文件（`/doc-review` 对目录给明确提示）。目录展开需要与分块计划、覆盖统计一起重新设计，不放进 MVP。
>
> 2026-11-04 修订（补全引擎）：决策 4 原写「自研惰性 `readdir` 补全」，实现期改为 pi-tui 的 `CombinedAutocompleteProvider`，`PathInputPanel` 因此不再暴露 `expandHome` / `splitPathInput` / `completionState` 等自研函数（`readDir` 选项也换成 `provider`）；同一轮补记新增的 `↑↓` 候选选择、恒定行数与 `context` 摘要行。
>
> 2026-11-04 修订（`fdPath` 移除）：决策 4 与后果条目曾写「给了 `fd` 就能跨目录模糊搜」。读 pi-tui 1.5.0 的 `dist/autocomplete.js` 后确认：`fd` 只被 `getFuzzyFileSuggestions` 使用，而后者唯一调用点在 `@` 前缀分支。而本组件的探针串前置了未闭合双引号（见 `path-input.ts` 文件头第 4 条），`@ty` 会被解析成 `@` 前缀的模糊查询，但 `applyCompletion` 拿到的 `prefix` 与探针长度差一个引号，补全值会残留前导 `"`。`fdPath` 因此成为「传了会产错值、仓库内又无调用方」的死选项，已删除；`@` 前缀按字面路径处理（无模糊补全）。
>
> 2026-11-04 修订（`@` 开头按字面补全）：上一轮删掉 `fdPath` 后，**值**以 `@` 开头时仍会命中引擎的 at-prefix 分支（`extractAtPrefix`），候选恒为空——「`@` 是字面字符」在补全路径上并不成立。现改为：值以 `@` 开头时给探针前置 `"./`，让它落到普通路径分支；补全结果再由 `normalizeCompletion` 依次剥掉引擎包的外层引号与这个哨兵（`node_modules/@ty` 这类 `@` 不在首位的路径本来就走普通路径分支，不受影响）。`test/vitest/tui-testing/path-input.test.ts` 有对应用例。
