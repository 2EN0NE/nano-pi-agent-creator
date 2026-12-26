# ADR-0165: 会话内版本快照与工具/技能版本维度

- 状态：accepted
- 日期：2026-12-17
- 关系：延伸 [ADR-0076](0076-session-analytics-tool-skill-scope-and-signals.md)（只统计 tool/skill 与能力口径的边界）、
  [ADR-0137](0137-self-contained-plugin-packages.md) D5（双模式版本模型）、
  [ADR-0104](0104-analytics-export-artifacts.md) D4（导出四件套的纯数据 CSV 契约）
- 术语：**版本归属**、**版本快照**、**未知版本**（见 `GLOSSARY.md`）

## 背景

能力视图（tool / skill）当前只按能力名聚合用量，看不出「同一能力在不同版本下的使用情况」。
插件已有独立版本号（ADR-0137 D5：扩展取 `package.json.version`，技能取 `SKILL.md` frontmatter），
但会话记录里**没有任何版本信息**：

- 工具调用条目只记 `toolCall.name`（`bash`、`read`、`lens_diagnostics`…），不记注册它的扩展与版本；
- 会话头只有**会话格式版本**（`"version": 3`），不是 pi 版本也不是插件版本；
- 会话里的技能目录清单（`skills-cache`）只有技能名、路径与来源，没有版本；
- `catalog.json` 有每个分发单元的 `version` / `sha256`，但它是**当前安装态**的全量重写产物，
  不保存历史，也不含「工具 → 插件」清单。

因此「按版本看用量」不是查询方式的问题，是**数据里根本没有这个字段**，必须先新增采集机制。

### 行为事实（pi 1.10.0，升级后须重测）

> 2026-12-26 于 pi 1.12.0 重测通过：e2e `--ext session-analytics` 6/6 通过（`pi.getAllTools()` / `pi.getCommands()` 的 `sourceInfo.path` 语义未变，版本快照照常写出）。

1. `pi.getAllTools()` 返回的每个工具带 `sourceInfo.path`；扩展工具指向其入口文件路径，内置工具以
   `builtin:` 为前缀。从入口路径向上可找到该扩展的 `package.json`（`name` / `version`）。
2. `pi.getCommands()` 的技能条目（`source === 'skill'`）带 `sourceInfo.path`（`SKILL.md` 路径），
   可在运行期读取技能 frontmatter 的 `version`。
3. `session_start` 在扩展加载完成后触发；启动、`/reload`、会话切换/恢复（`new` / `resume`）都会重放。

## 考虑过的选项

- **选项 A：集中版本账本（物化/sync 时追加「时间 + 各单元版本」快照，看板按调用时间戳 join）**。
  被否决——版本账本是**安装态**记录，被分析插件消费，对 sync / 物化器本身没有意义，把两者耦合在
  一起（同步模块要关心分析格式，分析插件要依赖同步产物）；且历史 join 依赖本机同步日志这类不可靠的
  旁证。见 D7。
- **选项 B（采纳）：会话内版本快照**。由 `session-analytics` 在 `session_start` 把当前
  「工具/技能 → 版本」写进会话文件的一条 custom entry，分析时按「调用之前最近的快照」归属。
  自包含、离线可读、跟随会话文件走，sync 与物化器零改动。
- **选项 C：只在分析时读当前磁盘/`catalog.json`**。被否决——只能给所有历史调用贴「今天的版本」，
  无法区分版本，回答不了「不同版本的使用情况」。
- **选项 D：构建期从源码 AST 提取工具清单写进 `catalog`**。被否决——只为账本方案（A）服务，
  选 B 后运行期 `sourceInfo` 已足够；额外改 catalog 契约（ADR-0137 D7）不划算。

## 决策

### D1 版本归属

一次工具/技能使用归属到**它之前最近一条版本快照**记录的版本；`builtin:` 来源的内置工具标 `builtin`，
不参与版本拆分。版本号显示完整 semver。判据：同一次调用不能同时出现在两个已知版本桶里；内置工具
任何情况下都不产生版本子行。

### D2 版本快照（会话内 custom entry）

`session-analytics` 在 `session_start`（含 `/reload`、`pi -c` 恢复）写入一条 custom entry：

```text
customType: 'session-analytics:versions'
data: {
  v: 1,
  tools:    { "<toolName>":  { "plugin": "<package.json name>", "version": "<semver>" | "unknown" } },
  skills:   { "<skillName>": { "version": "<semver>" | "unknown" } },
  builtins: ["<builtin tool name>"]
}
```

- 工具版本取自 `pi.getAllTools()` 的 `sourceInfo.path` 向上找到的 `package.json`；技能版本取自
  `pi.getCommands()`（`source==='skill'`）路径对应的 `SKILL.md` frontmatter；解析不到写 `unknown`。
- 只把非 `builtin:` 工具记入 `tools`；`builtin:` 来源的工具名单独列在 `builtins`（不参与版本拆分，
  但导出需要显式标 `builtin`）；`plugin` 用包名（不落盘目录 id —— 跨 profile / 跨安装路径稳定）。
- 与当前分支上一条快照深比较，**内容相同不追加**（`/reload` 后版本未变不产生冗余 entry）。
- 判据：有快照的会话里，任何非内置工具调用都能定位到一条快照；无版本变化的重载不增加 entry 条数。

### D3 无快照兼容

无快照的调用进该能力的 `unknown` 桶（展开子行显示 `skill/tool@unknown`）。**折叠态行不带 `+`**，
除非非内置能力存在 ≥2 个版本桶（含 `unknown`）；只有 1 个桶的行与既有看板展示**完全一致**。
判据：旧会话（无快照）在看板上与引入本维度前逐行相同。

### D4 版本桶的统计口径

子行的 `calls` 按桶统计；`sess` 按**桶内会话去重**（同一会话跨两个版本可同时计入两个桶），
`share` 的分母仍是 `sessionsWithToolCalls` / `totalCalls` 不变；首见列按各桶自己的最早出现日。
判据：折叠父行各列等于展开后各桶之和（`first` 除外），与未引入版本维度时一致。

### D5 TUI 折叠交互

- **空格键**全局切换展开/收起（tool 与 skill 视图共用同一开关）；
- 折叠行前缀 `+`，展开行前缀 `-`（父行保留合计），子行缩进显示 `@<version>` / `@unknown`；
- footer 同时给 full 与 short 提示 `space 展开` / `space 收起`；
- 不新增行光标（表格仍只有 PgUp/PgDn 翻页）。

判据：`+` 只出现在存在 ≥2 个版本桶的非内置能力行；空格可往返切换；宽度截断不得丢掉版本号。

> 2026-12-18 修订：展开/收起键改为 `Enter`（`Enter` 只进入/展开详情，`Space` 归状态开关类动作），
> footer 提示改为 `Enter 展开` / `Enter 收起`；`expanded` 仍为 tool/skill 共用开关。上文「空格键」「space
> 展开/收起」「空格可往返切换」按本条修订读作 `Enter`；其余判据不变。

### D6 导出契约扩展

- `breakdown.csv` 长表增加 `version` 列：`window,view,key,version,metric,value`；tool/skill 行填版本
  （`unknown` / `builtin` 显式写出），其他视图留空（延伸 ADR-0104 D4 的纯数据约束，不引入格式糖）；
- `index.html` 表格静态展开全部版本行（单文件零 JS，不做折叠）；
- `run-meta.json` 不变。

判据：导出后 `breakdown.csv` 表头为六列；任一能力行都带版本值或显式空值；HTML 无 JS 即可见全部版本行。

### D7 不引入集中版本账本，sync / 物化器不参与版本归属

`scripts/sync-to-local-pi.ts`、`scripts/lib/materialize.mjs` 与 `catalog.json` 契约为回答本问题**不改**。
版本归属的唯一来源是会话内快照。判据：本特性的改动不触及 sync / 物化器代码；catalog schema 不变。

## 权衡

选择了会话内自包含（零耦合、随会话文件离线可读），放弃了集中账本带来的「跨会话一处可查」：
版本归属信息分散在每条会话里，且只覆盖「装了 `session-analytics` 的会话」+「引入之后」的时间段。
前提失效条件：若未来要求跨机器/跨用户合并分析、或要求为未加载 `session-analytics` 的会话归属版本，
会话内快照就不够，需要回到账本方案（那时也应重新评估 sync 耦合的代价）；若单条快照体积在工具数量
暴涨后不可接受，需要压缩或改增量记录。

## 后果

- 正向：能按版本看能力用量；会话文件自包含版本依据，离线可复查；sync / catalog 零改动；
  旧会话零变化（`unknown` 折叠为普通行）。
- 代价 / 已知限制：引入前的历史会话版本一律 `unknown`；未加载 `session-analytics` 的会话无快照；
  中途升级未 `/reload` 的会话仍归属旧版本（pi 本就要 reload 才换版本）；每条会话多 1 条（以上）
  custom entry。
- 验证方式：vitest 单测（版本解析、快照去重、`unknown` 兼容、`+`/展开渲染快照、CSV 六列、HTML 静态
  展开）；e2e `CI=true bash test/e2e/scripts/run-e2e.sh --ext session-analytics` 验证真实 Pi 下
  `session_start` 写出快照 entry；会话 jsonl 里可 grep `session-analytics:versions`；
  解析失败/记 `unknown` 的原因进 `~/.pi/logs/session-analytics_<YYYYMMDD>.log`。
- 人判项：折叠交互（`+` / 展开键 / footer 提示）是否清晰易用，由人看 TUI 判定，无法机检替代（展开键见 D5 修订：2026-12-18 起为 `Enter`）。
