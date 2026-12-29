# ADR 编号去重记录（2026-11-12）

ADR 编号是全仓库共享的自增序号，但各 worktree 独立取号——并行开发「各取下一个号」必然撞号。
2026-11-12 在 `dev` 上做了一次统一去重：**先到先得**（按各文件首次提交时间），最早者保留原号，
其余顺延到当时最大号之后（`0084`–`0101`），并同步替换全仓 `ADR-00XX` 文本引用与 markdown 链接。

## 重编号映射（旧 → 新）

| 旧编号 | 新编号 | 主题                                  | 首次提交   |
| ------ | ------ | ------------------------------------- | ---------- |
| 0023   | 0084   | TUI 视觉规范补全（字符白名单/纯横线） | 2026-08-28 |
| 0025   | 0085   | permission-gate 危险分级与自适应放行  | 2026-09-06 |
| 0025   | 0086   | pi-lab 实验形态分类学                 | 2026-09-06 |
| 0025   | 0087   | review 扩展合并为 profile 驱动        | 2026-09-06 |
| 0026   | 0088   | pi-state 分层持久化底座               | 2026-09-06 |
| 0027   | 0089   | 插件有效性 = 边际价值                 | 2026-09-06 |
| 0028   | 0090   | 多通道外部确认接口                    | 2026-09-06 |
| 0029   | 0091   | 策略面板 scope × 维度两级 Tab         | 2026-09-06 |
| 0030   | 0092   | observability 首批迁移与改名          | 2026-09-06 |
| 0031   | 0093   | preset 吸收 mode-switcher             | 2026-09-06 |
| 0038   | 0094   | pi-rewind 存储与回滚模型              | 2026-09-15 |
| 0039   | 0095   | pi-rewind 架构分层与跨插件边界        | 2026-09-15 |
| 0076   | 0096   | doc-review 只认路径的派生             | 2026-11-12 |
| 0076   | 0097   | permission-gate 模型背书              | 2026-11-12 |
| 0077   | 0098   | 模型背书模式与历史形状                | 2026-11-12 |
| 0078   | 0099   | 规则形状：加为规则的可选粒度          | 2026-11-08 |
| 0079   | 0100   | 模型裁决两侧化（二值分界线）          | 2026-11-09 |
| 0080   | 0101   | 状态栏只显决策计数（人机归因四桶）    | 2026-11-12 |
| 0109   | 0113   | 时间账本数据模型、口径与导出作用域    | 2026-11-15 |

## 保留原号的那些（同组里最早的一份）

| 编号 | 保留的文件（主题）                       |
| ---- | ---------------------------------------- |
| 0023 | pi-lab 被动信号源与信号分层              |
| 0025 | bash 工具默认超时兜底                    |
| 0026 | 离线配对基准（bench）与在线 A/B 的分野   |
| 0027 | 全量命令审计与分层存储                   |
| 0028 | bench 任务形态锁定为真实 repo 改动       |
| 0029 | observability 作为第 8 个扩展顶层分类    |
| 0030 | permission-gate 阻断确认树与策略管理重构 |
| 0031 | bench 后台运行、进度查询与断点续跑       |
| 0038 | agent 框架选型——目录绑定 agent 实体      |
| 0039 | 目录绑定 agent 框架——人类操作台身份模型  |
| 0076 | session-analytics 工具/技能能力视图      |
| 0077 | doc-review 分块策略（用户选、代码验证）  |
| 0078 | doc-review 可配置边界                    |
| 0079 | doc-review MVP 类型与阻塞级别            |
| 0080 | doc-review 原地编辑与代码侧快照          |

> `0081`–`0083` 已被原 doc-review 系列占用（早于本次去重），本次顺延从 `0084` 起。

## 读旧编号的方式

老提交、老文档、老会话记录里的 `ADR-0025`、`ADR-0078` 这类写法，需按上表判断指向：

- 若上下文谈的是 **TUI 视觉/边框/字符白名单** → `0023` 指 `0084`；谈 pi-lab 信号分层 → 指保留者。
- 谈 **permission-gate 危险分级/放行层级/路径出处** → `0025` 指 `0085`。
- 谈 **模型背书/裁决/规则形状/状态栏计数** → `0076`/`0077`/`0078`/`0079`/`0080` 分别指
  `0097`/`0098`/`0099`/`0100`/`0101`；谈 doc-review 则指保留的 `0076`/`0077`/`0078`/`0079`/`0080`。

## 后续人工修正（2026-11-12 审查后已落地）

去重脚本按「文件归属 + 就近关键词」判定引用归属，文件里同时出现保号者与改名者的领域词时会判错。
审查（逐行核对全部 168 处仍引用保号编号的位置）后发现下列漏改/指错，已全部修正：

| 位置                                                           | 原写法                          | 修正为                              | 依据                                                        |
| -------------------------------------------------------------- | ------------------------------- | ----------------------------------- | ----------------------------------------------------------- |
| `GLOSSARY.md`「人机归因」                                      | `ADR-0080 D2`                   | `ADR-0101 D2`                       | 决策计数四桶 = 0101；同一行 `0079→0100` 已改，`0080` 漏改   |
| `GLOSSARY.md`「拒绝即记忆」                                    | `ADR-0077 实测`                 | `ADR-0098 实测`                     | 4/4 历史拒绝数据出自背书历史形状（0098）                    |
| `GLOSSARY.md`「路径补全输入」                                  | `ADR-0076`                      | `ADR-0074`                          | PathInput 住 `@zenone/pi-tui-helpers` = 0074 D2（既有指错） |
| `docs/adr/0099-*.md`（4 处）                                   | `ADR-0077 D1/D2`、`ADR-0079 D3` | `ADR-0098 D1/D2`、`ADR-0100 D3`     | veto / 豁免类 / 替用户拒绝均在背书-裁决系列                 |
| `docs/adr/0101-*.md:6`                                         | `ADR-0076/0077`                 | `ADR-0097/0098`                     | 「模型裁决的来路」= 背书（0097）+ 模式化（0098）            |
| `docs/adr/0101-*.md:52`                                        | `ADR-0079 D5`                   | `ADR-0100 D5`                       | 非人工判断不统计 = 0100 D5                                  |
| `test/vitest/extensions/approval-store.test.ts`（2 处）        | `ADR-0029`                      | `ADR-0091`                          | `getRuleCountsByLayer` / 按层删除 = 策略面板分层（0091）    |
| `test/vitest/extensions/pi-rewind-runtime.test.ts`             | `documents/adr/0039`            | `docs/adr/0095-pi-rewind-…md`       | 路径文字残留旧名                                            |
| `extensions/meta/pi-tui-helpers/path-input.ts`                 | `ADR-0076 决策 3`               | `ADR-0074 D2`                       | 本地包引用通则（既有指错）                                  |
| `test/e2e/extensions/permission-gate/smoke.test.sh`            | `ADR-0039 补充`                 | `ADR-0085 补充`                     | 提升/出处条件 = 0085 第四轴（既有指错）                     |
| `test/e2e/extensions/permission-gate/tui-expect.smoke.test.sh` | `ADR-0038`                      | `ADR-0030`                          | 主菜单取消、设置项并入面板 = 0030（既有指错）               |
| `docs/adr/0071-….md:5`                                         | `部分修订 ADR-0049/0031`        | `部分修订 ADR-0049`（同行括注勘误） | `0031` 在 ADR 侧无可指对象；旧语义载体是 `preset/README.md` |

审查澄清（曾判为问题，实际不是）：

| 位置                   | 原判断                     | 事实                                                                                       |
| ---------------------- | -------------------------- | ------------------------------------------------------------------------------------------ |
| `docs/adr/0100-*:5/61` | 「ADR-0097 D10」是悬空引用 | `0097` 的「## 决定」是 `1.`–`10.` 裸编号列表，第 10 条正是「配置层级只认用户级」；引用正确 |

## 后续如何避免再次撞号

合并 worktree 前跑一次：

```bash
ls docs/adr | sed -E 's/^([0-9]{4}).*/\1/' | sort | uniq -d
```

有输出就是撞号，在**合并前**解决（规则与检查清单见根 `AGENTS.md` 的「ADR 编号」小节）。

## 2026-11-13 撞号处置（并行 worktree）

`wt/observability` 在 `0102` 之后取号 `0103`（分析结果导出），而 `dev` 上 `0103` 已被
smart-context 失败保留（`docs/adr/0103-smart-context-fail-open.md`，先进入 `dev`）占用。
按「先到先得」，`dev` 那份保留 `0103`，worktree 这份顺延为 `0104`：

| 旧编号 | 新编号 | 主题                     | 文件                                 |
| ------ | ------ | ------------------------ | ------------------------------------ |
| 0103   | 0104   | 分析类插件的导出产物契约 | `0104-analytics-export-artifacts.md` |

同一批文件里 `ADR-0103` 的引用按领域判定归属，**不得批量替换**：谈「分析导出 / 全量快照 /
四件套 / 快照指纹」→ `0104`；谈「不可恢复占位符 / 摘要缺失 / 失败保留」→ 仍是 `0103`（smart-context）。

已改位置（各 1 处，`extensions/observability/AGENTS.md` 为 2 处）：`AGENTS.md` 规则节指针、
`GLOSSARY.md`「分析导出」行、`extensions/observability/AGENTS.md`、
`extensions/observability/session-analytics/index.ts`、`export/{html,write,runner}.ts`。

## 2026-11-13 撞号处置（wt/verification，同日第二批）

`wt/verification` 在 `0102` 之后取号 `0103` / `0104`（review 吸收 code-review 检查项、循环目标降级），
而 `dev` 上这两个号已被先进入 `dev` 的两份 ADR 占用（`0103-smart-context-fail-open.md`、
`0104-analytics-export-artifacts.md`）。按「先到先得」，`dev` 那两份保留原号，worktree 这两份顺延：

| 旧编号 | 新编号 | 主题                         | 文件                                          |
| ------ | ------ | ---------------------------- | --------------------------------------------- |
| 0103   | 0105   | review 吸收检查项 + 两级准则 | `0105-review-absorbs-code-review-criteria.md` |
| 0104   | 0106   | 循环修复目标降级             | `0106-loop-fixing-target-degradation.md`      |

同一批文件里 `ADR-0103` / `ADR-0104` 的引用按领域判定归属，**不得批量替换**：谈「review 准则 /
两级准则 / 快照审查」→ `0105`；谈「循环目标漂移 / 有效审查目标」→ `0106`；谈「不可恢复占位符 /
摘要缺失」→ 仍是 `0103`（smart-context）；谈「分析导出 / 快照产物」→ 仍是 `0104`（session-analytics）。

已改位置：两份 ADR 的 H1 与相互关系行（各 1 处）、`GLOSSARY.md` 两行（快照审查 / 循环目标漂移）、
`extensions/verification/review/index.ts`（2 处）、`test/vitest/extensions/review-loop-target.test.ts`（2 处）。

## 增补（2026-11-15）

`pi-time-journal`（observability worktree）与 `custom-compaction`（context 侧）同一天各取到 `0109`。
按「先到先得」：`0109-compaction-policy-model.md` 已在 dev 中，保留原号；
时间账本那份顺延为 `0113`（当时最大号 `0112` 之后），全仓 27 个文件里的 `ADR-0109` / 链接已同步替换
——注意 `ADR-0109` 现在**只**指 compaction 策略模型，时间账本一律是 `ADR-0113`。

## 时间账本日历档与不可加指标（0117/0118 → 0122/0123）

`dev` 的 ADR 索引和 e2e 测试节奏分别保留 0117、0118；集成时 `dev` 最大号为 0121。
以下映射仅适用于时间账本，其他同号引用不变。

| 旧编号 | 新编号 | 主题                          | 文件                                       |
| ------ | ------ | ----------------------------- | ------------------------------------------ |
| 0117   | 0122   | 时间账本的日历档（周/月窗口） | `0122-time-journal-calendar-windows.md`    |
| 0118   | 0123   | 时间账本的不可加指标口径      | `0123-time-journal-nonadditive-metrics.md` |

同步了两份 ADR 的 H1、互引及时间账本相关的文档、源码和测试引用。

## 2026-11-15 撞号处置（wt/tool）

`wt/tool` 携带两份 ADR 时发现 `dev` 已先行占用同号（合并 `dev` 进 worktree 后
`uniq -d` 报出两组）：`0109`（`0109-compaction-policy-model.md`，压缩策略模型）与
`0110`（`0110-compaction-host-layer-coordination.md`，压缩与宿主分工）。按「先到先得」，
`dev` 的两份保留原号，worktree 这两份顺延到 `dev` 当时最大号 `0113` 之后：

| 旧编号 | 新编号 | 主题                                   | 文件                                                  |
| ------ | ------ | -------------------------------------- | ----------------------------------------------------- |
| 0109   | 0114   | whimsical 工作提示改为事件驱动的当下相 | `0114-whimsical-event-driven-phases.md`               |
| 0110   | 0115   | 项目子路径上下文注入 + 后代技能边界    | `0115-project-subpath-context-and-preset-boundary.md` |

**不得批量替换**：`ADR-0109` / `ADR-0110` 在合并后的仓库里另有 compaction 语义（策略模型 / 宿主分工 /
判定模型可选 / 面板作为能力入口），改号只限「whimsical」与「project-subpath-context」两类归属。

已改位置：两份 ADR 的 H1、`GLOSSARY.md`（相 1 行 + 项目子路径上下文 4 行）、`README.md`（whimsical 1 行）、
`extensions/tui/whimsical/`（3 个文件）、`extensions/context/project-subpath-context/`（8 个源文件 + README）、
`extensions/meta/preset/{skills.ts,README.md}`、`docs/adr/0107`（补记里的自引用）、
whimsical 与 project-subpath-context 的 vitest / e2e 共 12 个测试文件。

## 2026-11-22：review sinceCommit 目标（0117 → 0121）

`wt/verification` 分支在 2026-11-21 取了 `0117`，而 `dev` 同日已由 ADR 索引改造占用
`0117-adr-index-and-retrievability.md`。该分支的 ADR 尚未进入 `dev` / `main`、也无仓库外引用，
符合「重编号只允许撞号且目标文件未进入发布版」的例外，按先到先得顺延到当时最大号 `0120` 之后。
改号在合并进 `dev` 时一次完成，分支自身保持连续编号，重编号映射记于此。

| 旧编号 | 新编号 | 主题                             | 文件                                 |
| ------ | ------ | -------------------------------- | ------------------------------------ |
| 0117   | 0121   | review 增加 sinceCommit 审查目标 | `0121-review-since-commit-target.md` |

已改位置：ADR 自身 H1 与自引用、`docs/adr/0105` 的 2026-11-21 修订条目、`GLOSSARY.md`、
`docs/tui-design-principles.md`、`extensions/verification/review/index.ts`（8 处注释）、
该扩展的 e2e 1 个文件与 vitest 2 个文件。`dev` 自己的 `ADR-0117`（ADR 索引）未改动。

## 2026-11-22：resources-tree prompt 组成分区检测（0117 → 0124）

`wt/tool` 分支在 2026-11-22 取了 `0117`，而 `dev` 同日已由 ADR 索引改造占用
`0117-adr-index-and-retrievability.md`（另有 `wt/verification` 的 0117 已顺延为 0121）。
该分支的 ADR 尚未进入 `dev` / `main`、也无仓库外引用，符合「重编号只允许撞号且目标文件未进入发布版」
的例外，按先到先得顺延到当时最大号 `0123` 之后。

| 旧编号 | 新编号 | 主题                                         | 文件                                              |
| ------ | ------ | -------------------------------------------- | ------------------------------------------------- |
| 0117   | 0124   | resources-tree 的 prompt 组成按静态/动态检测 | `0124-resources-tree-prompt-composition-split.md` |

已改位置：ADR 自身 H1 与修订记录、`docs/resources-tree-prompt-measurements.md`、`GLOSSARY.md`、
`extensions/context/resources-tree/`（`composition` / `context-inventory` / `header` / `index` / `state` /
`widget/{context,core,detail}`）、该扩展的 7 个 vitest 文件与 1 个 e2e 文件。
`dev` 自己的 `ADR-0117`（ADR 索引）与 `ADR-0120`（文档分层）未改动。

## 2026-11-22：`wt/security` 的危险标签 ADR（0117 → 0125）

`wt/security` 新增「模型裁决用危险标签」ADR 时取了 `0117`，与 `dev` 上先到的
`0117-adr-index-and-retrievability.md`（另有 `wt/verification` 的 0117 已顺延为 0121）撞号。
该分支的 ADR 尚未进入 `dev` / `main`、也无仓库外引用，符合「重编号只允许撞号且目标文件未进入发布版」
的例外，按先到先得顺延到当时最大号 `0124` 之后。

| 旧编号 | 新编号 | 主题                         | 文件                                         |
| ------ | ------ | ---------------------------- | -------------------------------------------- |
| 0117   | 0125   | 模型裁决的验收基线是危险标签 | `0125-adjudication-danger-labels-and-gap.md` |

已改位置：ADR 自身 H1 与自引用、`docs/adr/0098` / `0100` / `0102`、`GLOSSARY.md`、
`extensions/security/permission-gate/README.md`、`scripts/check-adr-refs.ts`（含术语定义处映射）、
`scripts/replay-endorsement.ts`、6 个 vitest 文件与 `adr-refs.test.ts` 的注释。
`dev` 自己的 `ADR-0117`（ADR 索引）与 `ADR-0120`（文档分层）未改动。

## 上下文装配器草案（0117–0120 → 0127–0130）

`wt/context` 的四份未入库草案原先取了 `0124`–`0127`（当时 `dev` 最大号为 `0123`）。合入前 `dev` 已把
`0124`（resources-tree prompt 组成）、`0125`（危险标签基线）、`0126`（pi 基座 1.6.0）分给别的决策，
按先到先得保留 `dev`，草案顺延到 `0127`–`0130`。
以下映射只适用于上下文装配器，不改变 ADR 索引、e2e 节奏、AGENTS.md 预算或文档分层的同号引用。
变基到含 `0117`–`0126` 原件的集成基线后再合入；若旧 worktree 报这些编号缺失，应先对齐基线，
不要补墓碑或复用编号。

| 草案旧号 | 新编号 | 文件                                                  |
| -------- | ------ | ----------------------------------------------------- |
| 0117     | 0127   | `0127-context-assembler-identity.md`                  |
| 0118     | 0128   | `0128-pluggable-decider-and-fallback-chain.md`        |
| 0119     | 0129   | `0129-model-guidance-pack-declaration-and-carrier.md` |
| 0120     | 0130   | `0130-assembly-metrics-and-experiments.md`            |

同步了四份 ADR 的 H1 和互引，以及 `0006`、`0014`、`0103`、`0115`、`GLOSSARY.md` 和本地装配器 spec／工单中的引用。

## org 与压缩策略撞号（2026-11-26）

实际先合入 `wt/tool`，org 两份 ADR 保留 `0131` / `0132`；`wt/context` 的压缩策略选组与 TUI 两份提案分别从 `0131` / `0132` 顺延到 `0133` / `0134`，同步标题、链接与引用。

`wt/verification` 随後合入，循环修复交接与三态模式分别从 `0131` / `0132` 顺延到 `0135` / `0136`；只更新 review 相关引用，保留 org 原号。

### 合入前的旧方案（未采用）

`wt/tool` 的两份 org 草案取了 `0131` / `0132`，与 `wt/context` 同号（后者已于 `a1cd1c40`
2026-11-25 17:32:40 提交，`dev` 与其余 worktree 的当前最大号仍是 `0130`）。
按先到先得，**顺延方是 `wt/tool` 这两份**——但本工作区尚不合入，先不改号：

- 直接改成 `0133` / `0134` 会在这条分支上留下 `0131` / `0132` 空洞，`lint:adr` 的
  `adr-number-retired` 立刻报「既无文件也无墓碑登记」。按本文件上一节的先例，
  **不要补墓碑、也不要复用编号**——空洞要由对方合入来填。
- 因此本工作区只做两件可独立生效的缓解：① 跨 ADR 引用改用链接形式
  （`[ADR-0131](0131-…-org-…md)`），撞号语境下也不歧义；② 在此登记合入时要执行的映射。

合入 `wt/context` 之后（编号 `0131` / `0132` 已就位），把下面这张表一次做完：改文件名、
改两份 ADR 的 H1 与自引用、改全仓 `ADR-0131` / `ADR-0132` 引用（`0041` / `0042` / `0044` /
`0047` / `0048` / `0066` / `0070` / `0111`、`GLOSSARY.md`、`README.md`、`scripts/check-adr-refs.ts`、
`extensions/auto/org/{briefing,capability}.ts` 与 3 个 vitest 文件），然后 `npm run adr:index`。

| 旧编号 | 新编号 | 主题                                 | 文件                                             |
| ------ | ------ | ------------------------------------ | ------------------------------------------------ |
| 0131   | 0133   | org 归属层与规则送达（每轮尾部块）   | `0133-org-attachment-layer-per-turn-assembly.md` |
| 0132   | 0134   | org 派活顾问（判定模型划标签与路由） | `0134-org-dispatch-advisor-reminder.md`          |

若届时 `wt/context` 的这两份被弃用（不再合入），则本表作废，两份草案保留 `0131` / `0132`——
那时编号并不冲突，不需要改号。

## 第二批（2026-12-05，`wt/bugfix` → `dev` 合并前）

`wt/bugfix` 的 `0138`–`0144` 与 `dev` 上并行的 `0138`（spin-guard 空转检测）撞号。按「后合入侧让号」，
分支侧整体后移一位：`0138`–`0144` → `0139`–`0145`，同步替换全仓 `ADR-01XX` 文本引用与 markdown 链接
（126 个文件）。合并完成后 `0138` 由 `dev` 的 spin-guard ADR 占用，编号无空洞，故 `RETIRED.md` 不登记墓碑
（登记「已删除」会让该编号被禁止再占用，反而与合并后的 `0138` 冲突）。

| 旧编号 | 新编号 | 主题                                         |
| ------ | ------ | -------------------------------------------- |
| 0138   | 0139   | 插件设计语言（pi extension design language） |
| 0139   | 0140   | ui-decision 判定模型能力门禁                 |
| 0140   | 0141   | org 人工接管仅 UI                            |
| 0141   | 0142   | org 有人值守唤醒的 UI 例外                   |
| 0142   | 0143   | 无人值守救援入口迁移                         |
| 0143   | 0144   | preset 面板呈现边界                          |
| 0144   | 0145   | List / Confirm 的归属与场景分工              |

## 第三批（2026-12-12，`wt/observability` → `dev` 合并前）

`wt/observability` 取号 `0150` / `0151`（whimsical 命令对象动词化、分支会话标签状态栏），与 `dev` 上并行的
`0150`（dynamic-pricing 计价规则）与 `0151`（Windows 可移植性基线）撞号。按「后合入侧让号」，分支侧两份整体
顺延到当时最大号之后：`0150` → `0154`、`0151` → `0155`，同步替换全仓 `ADR-01XX` 文本引用与 markdown 链接。

> 撞号不是无害的：合并后 `ADR-0150 D3` 这类引用会被解析到**另一份** ADR（门禁报 49 处
> `adr-ref-unanchored`），`GLOSSARY.md` 里 dynamic-pricing 的 `ADR-0150` 引用首当其冲。故本批只改
> `wt/observability` 侧文件，**不碰** dynamic-pricing / windows-portability 的 `ADR-0150` / `ADR-0151` 引用。

| 旧编号 | 新编号 | 主题                                  | 文件                                                   |
| ------ | ------ | ------------------------------------- | ------------------------------------------------------ |
| 0150   | 0154   | whimsical 命令对象改为动词 + 子命令词 | `0154-whimsical-command-object-verb-and-subcommand.md` |
| 0151   | 0155   | whimsical 分支标签状态栏              | `0155-whimsical-branch-session-label-status-bar.md`    |

合并完成后 `0150` / `0151` 由 `dev` 侧现有 ADR 占用，编号无空洞，故 `RETIRED.md` 不登记墓碑。

## 第四批（2026-12-14，`wt/security` → `dev` 合并前）

`wt/security` 取号 `0150`（Agent 免确认模式：单段生效 + 询问收口），与 `dev` 上并行的 `0150`
（dynamic-pricing 计价规则）撞号。按「后合入侧让号」，分支侧顺延到当时最大号（`dev` 的 `0160`）之后：
`0150` → `0161`，同步替换全仓 `ADR-01XX` 文本引用、markdown 链接与文件名（85 个文件）。
本批只改 `wt/security` 侧文件，**不碰** dynamic-pricing 的 `ADR-0150` 引用（`GLOSSARY.md`、
`scripts/sync-profiles.yaml`、`.gitattributes` 等）。

| 旧编号 | 新编号 | 主题                                  | 文件                                    |
| ------ | ------ | ------------------------------------- | --------------------------------------- |
| 0150   | 0161   | Agent 免确认模式：单段生效 + 询问收口 | `0161-no-agent-confirm-single-stage.md` |

合并完成后 `0150` 由 `dev` 侧 dynamic-pricing ADR 占用，编号无空洞，故 `RETIRED.md` 不登记墓碑。

## 第五批（2026-12-15，`wt/security` → `dev` 合并前）

`wt/security` 取号 `0162`（dev 侧）（沙箱：sandbox-runtime 单后端 + cwd 锚定的分层单调策略），与 `dev` 上并行的
`0162`（dev 侧）（todos 完成判定，`0162-todos-completion-judge.md`）撞号。按「后合入侧让号」顺延：`0162`（dev 侧） → `0163`，
同步替换全仓 `0162 号 ADR` 文本引用、markdown 链接与文件名（27 个文件）。本批只改 `wt/security` 侧文件，
**不碰** todos 的 `0162 号 ADR` 引用。

| 旧编号 | 新编号 | 主题                                                  | 文件                                              |
| ------ | ------ | ----------------------------------------------------- | ------------------------------------------------- |
| 0162   | 0163   | 沙箱：sandbox-runtime 单后端 + cwd 锚定的分层单调策略 | `0163-sandbox-backend-and-cwd-anchored-policy.md` |

合并完成后 `0162`（dev 侧） 由 `dev` 侧 todos ADR 占用，编号无空洞，故 `RETIRED.md` 不登记墓碑。

## 第六批（2026-12-17，`wt/observability` → `dev` 合并前）

`wt/observability` 取号 `0162`（会话内版本快照与工具/技能版本维度），与 `dev` 上并行的 `0162`
（todos 完成判定，`0162-todos-completion-judge.md`）撞号。按「后合入侧让号」顺延：`0162` → `0165`，
同步替换 `wt/observability` 侧文件的 `ADR-0162` 文本引用与文件名。本批只改 `wt/observability` 侧文件，
**不碰** todos 的 `0162` 引用。

| 旧编号 | 新编号 | 主题                              | 文件                               |
| ------ | ------ | --------------------------------- | ---------------------------------- |
| 0162   | 0165   | 会话内版本快照与工具/技能版本维度 | `0165-session-version-snapshot.md` |

合并完成后 `0162`（dev 侧）由 `dev` 侧 todos ADR 占用，编号无空洞，故 `RETIRED.md` 不登记墓碑。

## 第七批（2026-12-19，`wt/verification` → `dev` 合并前）

`wt/verification` 取号 `0162`（review 的 ADR 评审：修复形态分档与已处置对账），与 `dev` 上并行的 `0162`
（todos 完成判定，`0162-todos-completion-judge.md`）撞号。按「后合入侧让号」顺延到当前最大号（`dev` 的 `0175`）之后：
`0162` → `0176`，同步替换 `wt/verification` 侧文件的 `ADR-0162` 文本引用与文件名。本批只改 `wt/verification` 侧文件，
**不碰** todos 的 `0162` 引用。

| 旧编号 | 新编号 | 主题                                         | 文件                                           |
| ------ | ------ | -------------------------------------------- | ---------------------------------------------- |
| 0162   | 0176   | review 的 ADR 评审：修复形态分档与已处置对账 | `0176-review-adr-fix-forms-and-disposition.md` |

合并完成后 `0162`（dev 侧）由 `dev` 侧 todos ADR 占用，编号无空洞，故 `RETIRED.md` 不登记墓碑。

## 第八批（2026-12-20，`wt/observability` → `dev` 合并前）

`wt/observability` 先取号 `0177`（标签状态行归 pi-session-tree）与 `0178`（review 旁支标签落点），与 `dev`
上并行的 `0177`（`0177-router-decision-audit-record.md`，先进入 dev）撞号。按「进入 dev 的先后」
`wt/observability` 一侧让号，整体顺延到 `dev` 当时最大号（`0177`）之后：`0177` → `0178`、`0178` → `0179`，
同步替换 `wt/observability` 侧文件里这两号的 `ADR-####` 形式文本引用与文件名。本批只改
`wt/observability` 侧文件，**不碰** router 的 `0177`。

| 旧编号 | 新编号 | 主题                                   | 文件                                                        |
| ------ | ------ | -------------------------------------- | ----------------------------------------------------------- |
| 0177   | 0178   | 标签状态行与快速打标归 pi-session-tree | `0178-label-status-line-and-quick-label-in-session-tree.md` |
| 0178   | 0179   | review 旁支标签打在本轮旁支节点        | `0179-review-branch-label-on-branch-node.md`                |

合并完成后 `0177`（dev 侧）由 router 的决策审计记录占用，编号无空洞，故 `RETIRED.md` 不登记墓碑。

## 第九批（2026-12-20，`wt/tool` → `dev` 合并前）

`wt/tool` 新增两份 ADR 时基线停在 `790c5664`，而 `dev` 之后已合并三份 ADR：
`0177-router-decision-audit-record.md`、`0178-label-status-line-and-quick-label-in-session-tree.md`、
`0179-review-branch-label-on-branch-node.md`（`dfb51776` / `2cd50aab`，已入 `dev`）。因此本分支：

- **本分支内**两份 ADR 取 `0177` 与 `0178`（连续，无空洞——`lint:adr` 的 `adr-number-retired`
  要求「墓碑 ∪ 现存编号」在 `[最小号, 最大号]` 内无空洞，曾经写成 `0177` + `0180` 留出
  `0178`/`0179` 空洞，已把 0180 那份改回 `0178`）；
- **合入 `dev` 时两支都撞号**，按「后合入侧让号」顺延到 `dev` 当前最大号 `0179` 之后 →
  `0178` 那份变 `0180`，`0177` 那份变 `0181`（正好是两个连续号）。

**不要补墓碑、也不要复用编号**——空洞由 `dev` 合入来填（登记「已删除」反而会禁止 `dev` 的
`0177`–`0179` 被文件占用，与合并后的现状冲突）。

| 旧编号（本分支） | 新编号（`dev` 上） | 主题                                     | 文件                                                             |
| ---------------- | ------------------ | ---------------------------------------- | ---------------------------------------------------------------- |
| 0178             | 0180               | 跨插件的人工确认规则提升：先试点，后抽取 | `0180-human-confirmed-rule-promotion.md`                         |
| 0177             | 0181               | preset 人工确认的偏好沉淀与漂移治理      | `0181-preset-human-confirmed-preference-and-drift-governance.md` |

合入 `dev`（`0177`–`0179` 已就位）时已一次完成：两份都改文件名 + H1，再全仓替换 `ADR-0177` 与
`ADR-0178` 引用（`0049`、`0144` 的修订注记、`INDEX.md`、`GLOSSARY.md`、`docs/specs/0007`、
`docs/specs/0008`、`docs/ui/template-ui/tui-interaction-patterns.md`、
`extensions/meta/preset/{index,governance,locked-toggle}.ts` 与 `README.md`/`CHANGELOG.md`、
`extensions/context/custom-compaction/rule-promotion.ts`、
`extensions/security/permission-gate/{promotion-card.ts,README.md}`、
两份 `preset-governance*.test.ts`、`test/e2e/extensions/tools/tui-expect.smoke.test.sh`），
然后 `npm run adr:index`。

改号时还要顺手改掉**相对文件链接**（`adr-ref-dangling` 只认 `ADR-\d{4}` 记号，查不到这种死链）：
`0178-human-confirmed-rule-promotion.md` 头部 `关系` 行的
`[preset 偏好治理](0177-preset-human-confirmed-preference-and-drift-governance.md)`，
以及 `docs/ui/template-ui/tui-interaction-patterns.md` §3.10 的
`[preset](../../adr/0177-preset-human-confirmed-preference-and-drift-governance.md)`。

> 注：`rule-promotion.ts` 头部注释按归口 ADR 现为 `ADR-0180 / SPEC-0008`；`preset` 侧引用统一为 `ADR-0181`。

## 第十批（2026-12-29，`wt/bugfix` → `dev` 合并前）

`wt/bugfix` 取号 `0187`（turn_end 无中断边界压缩与续跑边界收口），与 `dev` 上并行的 `0187`
（`0187-pi-schedule-control-and-primitives.md`，定时任务收拢到 meta 基础组件与用户级总控）撞号。
按「进入 dev 的先后」`dev` 那份保留原号，`wt/bugfix` 侧让号顺延到 `dev` 当时最大号 `0187` 之后：
`0187` → `0188`，同步替换分支侧 compaction 相关文件的 `ADR-0187` 文本引用与文件名。本批只改
compaction 侧文件，**不碰** pi-schedule 的 `0187`。

| 旧编号 | 新编号 | 主题                                  | 文件                                   |
| ------ | ------ | ------------------------------------- | -------------------------------------- |
| 0187   | 0188   | turn_end 无中断边界压缩与续跑边界收口 | `0188-turn-end-compaction-boundary.md` |

已改位置：ADR 自身 H1、`GLOSSARY.md`（轮末边界压缩 / 中断式压缩 2 行）、
`docs/adr/0110-compaction-host-layer-coordination.md`（2 处修订注记）、
`test/e2e/extensions/custom-compaction/tui-expect.smoke.test.sh`（3 处注释），然后 `npm run adr:index`。

合并完成后 `0187`（dev 侧）由 pi-schedule ADR 占用，编号无空洞，故 `RETIRED.md` 不登记墓碑。

## 第十一批（2026-12-29，`wt/verification` → `dev` 合并前）

`wt/verification` 侧三份 ADR 与 `dev` 上已合入的编号撞号：分支 `0187`（审查循环恢复点）撞
`dev` 的 `0187`（`0187-pi-schedule-control-and-primitives.md`，pi-schedule 总控）、分支 `0188`
（review 吸收 doc-review）撞 `dev` 的 `0188`（`0188-turn-end-compaction-boundary.md`，turn_end
边界压缩），分支原有的 `0189`（插件同前缀规范）也需一并顺延以保持连续。按「进入 dev 的先后」，
`dev` 侧两份保留原号，`wt/verification` 侧三份整体顺延到 `dev` 当时最大号 `0188` 之后：
`0187` → `0189`、`0188` → `0190`、`0189` → `0191`。本批只改 `wt/verification` 侧文件，
**不碰** pi-schedule 的 `0187` 与 turn_end 压缩的 `0188`。

| 旧编号 | 新编号 | 主题                                               | 文件                                       |
| ------ | ------ | -------------------------------------------------- | ------------------------------------------ |
| 0187   | 0189   | 审查循环恢复点：显式恢复、分支作用域与不重放旧报告 | `0189-review-loop-recovery.md`             |
| 0188   | 0190   | review 吸收 doc-review：薄壳懒加载、统一入口与收口 | `0190-review-absorb-doc-review.md`         |
| 0189   | 0191   | 插件多顶层命令共享主命令前缀（同前缀规范与门禁）   | `0191-plugin-command-prefix-convention.md` |

已改位置：三份 ADR 的 H1 与相对链接、`GLOSSARY.md`（薄入口壳 / doc-review 并入 review 3 行）、
`docs/adr/0083` 与 `docs/adr/0096` 修订注记链接、`docs/adr/0147`（3 处修订注记）、
`docs/extension-authoring.md`（2 处）、`docs/ui/review.md`（2 处）、
`docs/ui/template-ui/tui-interaction-patterns.md`、`AGENTS.md`、
`extensions/verification/review/{README.md,runtime.ts,recovery.ts,doc/config.ts,doc/pipeline.ts}`、
`extensions/verification/review/CHANGELOG.md`、`scripts/check-plugin-design.mjs`（2 处）、
`test/e2e/extensions/review/tui-expect.smoke.test.sh`、
`test/vitest/extensions/review-loop-recovery*.test.ts`、`test/vitest/scripts/plugin-design-gate.test.ts`，
然后 `npm run adr:index`。

合并完成后 `0187`/`0188`（dev 侧）由 pi-schedule 与 turn_end 压缩占用，`0189`–`0191` 为本次顺延号，
编号无空洞，故 `RETIRED.md` 不登记墓碑。

## 第十二批（2026-12-29，`wt/tool` → `dev` 合并前）

`wt/tool` 侧四份 ADR 与 `dev` 上已合入的编号撞号：分支 `0187`–`0190` 分别撞 `dev` 的
`0187`（pi-schedule 总控）、`0188`（turn_end 压缩边界）、`0189`（审查循环恢复点）、
`0190`（review 吸收 doc-review）；`dev` 侧另有 `0191`（插件同前缀规范）。按「进入 dev 的先后」，
`dev` 侧保留 `0187`–`0191`，`wt/tool` 侧四份整体顺延到 `0191` 之后：
`0187` → `0192`、`0188` → `0193`、`0189` → `0194`、`0190` → `0195`。本批只改 `wt/tool` 侧文件
（changeset 内）的引用，**不碰** dev 侧的 `0187`–`0191`。

| 旧编号 | 新编号 | 主题                                                  | 文件                                                  |
| ------ | ------ | ----------------------------------------------------- | ----------------------------------------------------- |
| 0187   | 0192   | pi-lab 加权 SRM、事件流留存归档与分桶时间窗查询       | `0192-pi-lab-weighted-srm-retention-and-query-api.md` |
| 0188   | 0193   | pi-model-router 日常运行态预算账本与软降级护栏        | `0193-model-router-runtime-budget-guardrail.md`       |
| 0189   | 0194   | pi-model-router 双正交在线实验与人工确认调优闭环      | `0194-model-router-online-ab-and-human-tuning.md`     |
| 0190   | 0195   | pi-model-router 运行期 TUI 文案全中文化与上游豁免收口 | `0195-model-router-runtime-tui-chinese-l10n.md`       |

已改位置：四份 ADR 的 H1 与相对链接、`docs/adr/{0011,0023,0170}` 修订注记、`docs/specs/0006-pi-model-router.md`、
`extensions/auto/pi-model-router/**`（README/CHANGELOG/UPSTREAM/源码注释与测试）、
`extensions/meta/pi-lab/{CHANGELOG.md,index.ts}`、`test/vitest/extensions/{pi-lab*,pi-model-router*}.test.ts`、
`bench/reports/2026-12-27-router-pool-judgment-tuning.md`，然后 `npm run adr:index`。

合并完成后 `0187`–`0191`（dev 侧）与 `0192`–`0195`（本次顺延号）编号无空洞，故 `RETIRED.md` 不登记墓碑。
