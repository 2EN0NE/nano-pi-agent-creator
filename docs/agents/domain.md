# 领域文档（Domain Docs）

工程类技能在探索代码库时，应如何消费本仓的领域文档。

## 探索之前先读这些

- 仓库根目录的 **`GLOSSARY.md`**，或
- 仓库根目录的 **`GLOSSARY-MAP.md`**（如果存在）——它按上下文（context）各指向一份 `GLOSSARY.md`。挑与当前主题相关的那些读。
- **`docs/adr/`** —— 读与你要动的这块区域相关的 ADR。多上下文仓库还要看 `src/<context>/docs/adr/` 里的上下文级决策。

上述文件不存在时，**静默继续**。不要报告"缺文件"，也不要在开工前先提议创建它们。`/domain-modeling` 技能（经 `/grill-with-docs` 与 `/improve-codebase-architecture` 抵达）会在术语或决策真正被定下来时按需创建。

## 文件结构

单上下文仓库（多数仓库如此）：

```text
/
├── GLOSSARY.md
├── docs/adr/
│   ├── 0001-event-sourced-orders.md
│   └── 0002-postgres-for-write-model.md
└── src/
```

多上下文仓库（根目录存在 `GLOSSARY-MAP.md`）：

```text
/
├── GLOSSARY-MAP.md
├── docs/adr/                          ← 系统级决策
└── src/
    ├── ordering/
    │   ├── GLOSSARY.md
    │   └── docs/adr/                  ← 上下文级决策
    └── billing/
        ├── GLOSSARY.md
        └── docs/adr/
```

**本仓：单上下文。** 根目录 `GLOSSARY.md`（2026-11-17 由旧名 `CONTEXT.md` 改名，`git mv` 保留历史；
老文档/老会话里出现的 `CONTEXT.md` 都指这一份）+ `docs/adr/`，没有 `GLOSSARY-MAP.md`。

改名的原因：上游 `/domain-modeling` 只认 `GLOSSARY.md` 且**不读本文件**——留着旧名它会看不见词表，
另行新建一份，把词汇劈成两半。

## 用术语表里的词汇

当你的产出要指名某个领域概念时（issue 标题、重构提案、假设、测试名），用 `GLOSSARY.md` 里定义的术语。不要漂移到术语表明确回避的同义词上。

如果你需要的概念还没进术语表，这本身是个信号——要么你在发明项目不用的语言（重新考虑），要么这是个真实的空白（记下来交给 `/domain-modeling`）。

## 撞上 ADR 冲突要显式提出

如果你的产出与某份现有 ADR 相矛盾，明确摆出来，而不是悄悄覆盖：

> _与 ADR-00XX（该决策的标题）矛盾——但值得重开，因为……_

## 本仓补充说明

- **引用 ADR 写成 `ADR-00XX <slug>`**，不要只写编号。`docs/adr/` 历史上存在跨 worktree 的编号撞号，
  老引用的映射表在 `docs/adr/RENUMBERING.md`。
- **ADR 是 append-only 的**：引用层（编号、链接、带日期的勘误行）可就地修，但论证层（背景 / 决策 /
  权衡 / 后果）永不改写——只能追加带日期的注记，或新开一份 ADR。
