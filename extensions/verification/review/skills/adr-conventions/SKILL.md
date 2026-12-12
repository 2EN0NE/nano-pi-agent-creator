---
name: adr-conventions
description: 把 ADR 写作与评审的约定文件（docs/adr/README.md）落到目标仓库。当用户要求「给这个仓库建立 ADR 约定 / 补一份 ADR README / 让 ADR 评审用上本项目的规矩」时使用；也用于回答「/review 的 ADR 评审到底按什么标准判」。
---

# ADR 约定文件（docs/adr/README.md）

`/review` → 选「ADR 评审」的判据分两层：**默认约定**写在方案提示词里，
**项目约定**从仓库里读——优先级从粗到细是：

1. 仓库根 `AGENTS.md` 里标了 ADR 的小节；
2. **ADR 目录内的 `README` / `CONVENTIONS` / `GUIDELINE` / `CONTRIBUTING`**（本技能负责这一层）；
3. 都没有时用默认约定，并在评审输出的覆盖声明里写明。

本技能把第 2 层落到目标仓库：把 [templates/docs-adr-README.md](templates/docs-adr-README.md) 复制成
`<repo>/docs/adr/README.md`（ADR 目录不是 `docs/adr` 时用实际目录）。

## 步骤

1. **先看有没有**：`ls <ADR 目录>`。已有 `README.md` / `CONVENTIONS.md` 等约定文件时**不要覆盖**——
   读出它，挑出与默认约定冲突或缺失的条目，给用户一份 diff 建议，由用户决定改不改。
2. **确认目录**：ADR 目录若不是 `docs/adr`（例如 `docs/decisions`、`adr/`），按实际路径落文件，
   并在文件开头写明「本目录即本仓库的 ADR 目录」。
3. **复制模板**：把模板原样写入，**只做必要的项目化替换**（标题里的仓库/目录名、状态词表若项目有自定义值）。
   不要顺手加规则——多出来的每条硬线都会在评审里变成可定级的发现。
4. **告知用户**：文件已落在哪、`/review` → 选「ADR 评审」时从下一次评审起会读它、以及之后改它等价于改判据。

## 不要做

- 不要自动创建（用户没要求就不落文件）。
- 不要写 ADR 正文或写作教学 —— 写作约定见 `domain-modeling` 技能的 `ADR-FORMAT.md`。
- 不要把模板内容抄进 `AGENTS.md`（那是第 1 层，两份会漂移）。

## 评审怎么用

`/review` → 选「ADR 评审」→ 选目标（暂存 / 未提交 / 基分支 / 某提交之后 / 提交 / PR / 文件夹）。
该方案提供循环修复（ADR-0153 D1）：「评审 → 返工 → 再审」闭环可用，返工动作按提示词 `## fix` 段的
白名单执行（补元数据 / 只追加论证 / 新开 ADR 取代 / 窄例外补 supersede 链接），
**不允许改写已存在的决策正文**。不开循环时只有报告与档位，返工走 `/end-review` 的「返回并修复发现项」。
