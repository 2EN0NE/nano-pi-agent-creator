# ADR-0177: 模型路由决策审计：状态转换去重、outcome 与 decisionId

- 状态：accepted
- 日期：2026-12-20
- 关系：部分修订 [ADR-0171](0171-model-router-authority-boundary.md) D5（决策记录字段与 kind：`dispatch` 新增 `decisionId`、`promptTokens` 废弃、新增 `outcome` kind；并取消「仅凭决策目录即可复算触发比例」的口径，改为需 `dispatch` + 会话记录推导）；**部分修订** [ADR-0172](0172-model-router-capability-scope.md) D6（hidden 可调用集合追加 `decisions`，可见 10 条不变）；参照 [ADR-0166](0166-model-router-evaluation-form.md) D5（开关口径：已于 2026-12-14 修订为默认开启 opt-out；本条的 `not-opted-in` 仅指配置显式 `enabled:false`）
- 涉及路径：`extensions/auto/pi-model-router/`

## 背景

ADR-0171 D5 把决策记录定为「固定字段的 jsonl，bench 只读复算」。落地后出现三类不成立：

1. **状态型 kind 逐请求写入**：`not-opted-in`、`paused-by-preset` 每个请求各写一行；`/model-router off`
   之后的真实用户态里，绝大多数记录都是 `not-opted-in`，把面板的记录窗口与 `readRecentDecisions`
   的 limit 全部占满，真实派发一条都看不到。它们表达的是「这一轮没有路由、原因是处于某状态」，
   属于状态而非决策。
2. **记录只有「选了什么」，没有「结果如何」**：`dispatch` 记了 tier、候选池、剔除理由，但没有这次
   生成成功还是失败、耗时多少、用量多少。`promptTokens` 从引入起一直为 `null`。于是「分析决策对不对」
   缺一半数据——「可归因」有，「有效」没有。
3. **读侧与数据治理缺口**：记录时间在面板里按 UTC 展示；读取窗口只覆盖今天+昨天两个分片；
   目录无任何留存治理；状态型记录在 `pinned` / `state.enabled=false` 两条路径上是零记录，
   与 `not-opted-in` 不一致。

## 考虑过的选项

- **选项 A（采纳）**：把审计拆成「可归因」（路由器自己能保证、可离线复算）与「有效」（需要真实结果）
  两层；记录按「路由决策（每次 dispatch）」与「状态转换（进入不派发状态时各一条，离开不写）」两类；
  新增 `outcome` 记录与统一 `decisionId`；不自动判定「对/错」。
- **选项 B：保留逐请求留痕，只在读侧过滤**。否决——写入侧继续膨胀，bench 复算窗口会被状态噪音
  占据，且状态型 kind 与「决策」共用同一条流，语义本来就混。
- **选项 C：让插件自动给出「本次决策对/不对」结论**（阈值或基线对比）。否决——历史教训是
  「读日志当结论会骗人」（bench B-001b），单条样本也不足以支撑结论；判定权留给人与 bench 的对照实验。
- **选项 D：把 reliability v2 的 `settledKind` 当结果数据源**。否决——它只服务 Auto 回合、
  按保留期过期、不含 usage，是做熔断的状态机不是审计库。
- **选项 E：重命名所有状态型 kind 为单一 `state-transition`**。否决——`bench/metrics.py` 按 kind
  字符串统计，SPEC-0006 C12 与 e2e 用例直接 grep `"kind":"paused-by-preset"`，改名会无谓破坏既有契约。

## 决策

### D1 审计分两层，验收分开

「可归因」（为什么选它、为什么没选别的）是路由器自己的硬承诺，必须可离线复算；「有效」（选它是否更好）
是后继能力，需要 D3 的结果数据与对照实验。两层不合成一个「对不对」，插件不自动下判定。

判据：`/model-router decisions --json` 的汇总里归因字段（`tier`/`tierSource`/`candidatePool`/`skipped`）
始终可复算；任何「对/错」字段都不存在。

### D2 记录分两类：路由决策每次写，状态转换变化才写

- **路由决策**：`dispatch`（每次派发一行）。
- **状态转换**：`paused-by-preset` / `not-opted-in` / `pinned` / `disabled`（`state.enabled=false`）各在
  「进入不派发状态」的时刻记一行；同一状态持续期间不再重复写，离开该状态后再次进入才再写（`pinned` /
  `disabled` 与 `not-opted-in` 同粒度）。kind 名沿用现状，不引入 `state-transition` 通用 kind。
  去重标记**持久化**在运行态（`state-transitions.json`），因此重启 Pi / 换会话不会把同一状态再记一遍。
- `cooldown-reset`、`pool-judgment`、`tier-judgment` 保留各自语义不变。

判据：router 关闭状态下连续 N 轮请求只产生一条 `not-opted-in`（跨进程重启仍只有一条）；面板「决策记录」
列表在关闭状态下仍能看到最近真实派发。

### D3 outcome 记录：只记事实，最小采集

- 每条 `dispatch` 带一个 `decisionId`（uuid）。`tier-judgment` / `pool-judgment` / `outcome` 用同一
  `decisionId` 引用（读侧兼容旧 `judgmentId`）。
- 生成结束时写一条 `kind:"outcome"` 记录：`decisionId`、`model`、`outcome`（`success` / `failure` /
  `cancelled`）、`durationMs`、`stopReason`、`usage`（`input` / `output` / `cacheRead` / `cacheWrite` /
  `costUsd`，provider 未上报的一律 `null`）。
- 判定口径：`turn_end` 的 assistant 消息 `stopReason` 为 `stop`/`length` → `success`；
  `error` → `failure`；`aborted` → `cancelled`；`toolUse` / 未结束 → 不落，继续等。
- **归因标记**：`provider/model` 与派发 `model` 一致的 outcome 记 `attribution` 缺省（`matched`）；
  不一致（pin、preset、手动换模型）仍落一条 outcome，记实际回应模型并标 `attribution:"model-mismatch"`，
  该条**不计入** `byStatus` / `byModel` 与池健康「成功/尝试」，只在 `outcomes.mismatched` 单独计数——
  保留「换模型半轮」可观测，同时不把结果归到路由器头上。
- `dispatch` 的 `promptTokens` 字段保留但**废弃**（恒 `null`）；用量归入 `outcome.usage`。
- **`unknown` 不是 `outcome` 的取值**：只用于读侧折叠展示；`summary.json` 另出三项计数（口径各异，不互相排斥）：
  `usageUnknown`（`usage.costUsd` 为 `null` 的 outcome 条数）、`unmatched`（找不到对应 `dispatch` 的
  outcome 条数）、`noOutcome`（没有任何对应 outcome 的 `dispatch` 条数，含旧记录无 `decisionId`）、
  `mismatched`（`attribution:"model-mismatch"` 的 outcome 条数）。

判据：正常关联的 `outcome` 的 `decisionId` 等于某条 `dispatch` 的 `decisionId`；找不到对应派发的计入
`unmatched`，无对应结果的派发计入 `noOutcome`，两者都不参与成功统计；未采集到结果的派发不得计入 `success`。

### D4 池健康分「熔断」「结果」两区，不用派生数冒充健康

池健康每行读的是「熔断」（`冷却 Nm`、`最近失败 N`）与「结果」（来自 `outcome` 记录的真实
`成功/尝试`）；没有 `outcome` 数据时显式标「尚未采集」，不再用 `dispatch` 计数 − `recentFailures`
充当成功/尝试。可靠性快照不可读时页脚点名提示。损坏的 sidecar（非法 JSON / schema 不符）在**安全的重建
时机**（建 store、打开面板前）自动改名隔离为 `<file>.corrupt-<YYYY-MM-DD>`（重名加序号），之后按空状态
重建；路由进行中才发现损坏仍按上游契约 `corrupt_state` fail-closed，不静默继续派发。

判据：无任何 outcome 记录的模型行不出现任何 `成功/尝试` 数字；snapshot 读不出时页面有「可靠性数据不可用」。

### D5 读取窗口、时区、留存

- 决策记录存 UTC ISO、按 UTC 日分片；面板与命令按**本机时区**显示并带日期（`MM-DD HH:MM`）。
- 读取窗口可参数化，默认回溯 7 天（原为今天+昨天两片）；面板仍只显示最近 N 条。
- 留存：`decisions/` 保留不删；写入侧惰性把超过 90 天的分片移入 `decisions/archive/<年>/`，
  附日级标记避免重复扫描。读取时当日分片缺失会回退读 `archive/<年>/`，放大的 `--days` 窗口跨归档可用。

判据：`/model-router decisions --days 30` 能读到 7 天前的记录；90 天前的分片出现在 `archive/<年>/`。

### D6 审计形态：面板 + 隐藏子命令 + 导出

- 面板「决策记录」只列路由决策与状态转换（不含 `outcome` / `tier-judgment` / `pool-judgment` 行），
  `dispatch` 行按 `decisionId` 合并显示 outcome 标记。
- 新增**隐藏**子命令 `/model-router decisions [--days N] [--json] [--export <dir>]`：
  文本汇总、`--json` 机器可读、`--export` 写 `decisions.csv` + `summary.json`（不在可见集里，不挤
  dashboard 的 10 行上限）。
- 导出字段扁平、`summary.json` 写明窗口与关联/未知计数（`usageUnknown` / `unmatched` / `noOutcome` / `mismatched`）；不引入四件套 HTML。

判据：`/model-router decisions --json` 可解析且含 `window` / `dispatches` / `outcomes` 三节；
`--export <dir>` 产出两文件。

## 权衡

- 选择「状态转换只在变化时写」放弃了逐请求的「这一轮没路由」计数。bench 若将来要按请求数算
  触发比例，需从 `dispatch` + 会话记录推导，或另设显式计数器。
- 选择「模型不匹配的 outcome 不计入成功统计」：保留那半轮的可观测（`mismatched` 计数），但换来不把换模型
  的结果归到路由器头上。
- 选择「不自动判对错」把结论成本推给人与 bench；换来不制造伪结论。
- 前提失效条件：若 `turn_end` 不再携带 `stopReason`/`usage`（Pi 事件契约变更），D3 的采集口径需重定。

## 后果

- 正向：面板与命令能看到真实派发与结果分布；状态噪音不再淹没记录；时区与窗口不再骗人。
- 代价 / 已知限制：多一种 record kind 与 `decisionId` 关联面；90 天归档后 `readRecentDecisions`
  仍只扫近期分片，跨年分析需读 `archive/`。
- 验证方式：`npm run test:model-router`；`vitest` 的
  `pi-model-router-decisions/-panel/-audit/-reliability-quarantine/-preset-pause/-panel-actions` 用例；
  真实用户态跑 `/model-router decisions --days 180 --json` 与 `--export <dir>` 看 `window` / `dispatches` /
  `outcomes`（含 `usageUnknown` / `unmatched` / `noOutcome` / `mismatched`）与两份导出文件。
- 人判项：outcome 与派发的「模型匹配」是否真按 `provider/model` 严格比对，靠读侧测试与人工抽查记录。

## 修订记录

- 2026-12-20 ticket 01–04 落地：D2 去重标记持久化（跨进程/跨会话）并补齐 `pinned`/`disabled` 写入点；
  D3 增加 `attribution:"model-mismatch"` 与 `outcomes.mismatched`；D4 增加损坏 sidecar 在安全重建时机自动隔离
  （路由期损坏仍 fail-closed）；D5 读取回退到 `archive/<年>/`、`--days` 跨归档。

- 2026-12-20 措辞对齐实现：选项 A 的「进入/退出各一条」与 D2 的「进入时一条、离开不写」统一；
  D3 判据原先写成「`decisionId` 必等于某条 `dispatch`」与 `unmatched` 计数自相矛盾，改为正常关联即相等、
  孤立 outcome / 无结果 dispatch 分别计入 `unmatched` / `noOutcome`；三项计数口径改为「各异、不互斥」（前两项按
  outcome 计、后一项按 dispatch 计）；D3/D6 写入 `noOutcome` 后代码（`decision-audit.ts`）与断言同步。

- 2026-12-20 孤立 outcome 对齐判据：`unmatched` 的 outcome 不再计入 `byStatus`/`byModel`（原实现只排除
  `attribution:"model-mismatch"`），池健康「结果」区同样按 `decisionId` 与 `dispatch` 对齐；补上虚拟模型 /
  池判定派发路径的 outcome 登记。
