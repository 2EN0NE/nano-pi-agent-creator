# bench 观察记录（异常 / 口径坑 / 待跟踪）

> 持久化记录「bench 跑得不合理的地方」，供后续跟踪定位。**每次发现新的口径坑就追加一条**，
> 编号 `B-00N` 不复用；已修/待修写进「状态」。
> 相关：`bench/README.md`（跑法）、`bench/report-template.md`（报告八节）、
> `bench/reports/`（入库的报告副本；`bench/results/` 被 gitignore）。

| 编号  | 发现时间   | 影响面                                 | 状态                                                                |
| ----- | ---------- | -------------------------------------- | ------------------------------------------------------------------- |
| B-001 | 2026-12-14 | seg1 + seg2 的 router 臂全作废         | 已修 arm-data，已排队重跑                                           |
| B-002 | 2026-12-14 | 预算门提前停跑                         | 已缓解（`--resume` + 放宽上限）                                     |
| B-003 | 2026-12-14 | `plugin_triggered` 对 router 恒不可判  | 已修（decisions jsonl → metrics.py）                                |
| B-004 | 2026-12-14 | `pin` 臂的口径等价表达                 | 已登记进报告，不修                                                  |
| B-005 | 2026-12-14 | 单模型池测不到「多模型分流」收益       | 已登记为口径限制                                                    |
| B-006 | 2026-12-14 | 长跑无进度可观测                       | 已加 `tmp/bench-heartbeat.sh`                                       |
| —     | 2026-12-14 | B-007 跳过（未成文，编号不复用）       | 墓碑，不复用                                                        |
| B-008 | 2026-12-14 | 矩阵运行中改 metrics → 2 cell 缺字段   | 已回填；规矩：跑矩阵不改 `bench/*`                                  |
| B-009 | 2026-12-14 | 重跑结果（B-001 修复后两段新 run）     | 两段均通过（→ ADR-0166 D5）                                         |
| B-010 | 2026-12-14 | `repo-budget-gate` 夹具缺陷 → 全臂 0/6 | 夹具已修（verify.sh 带全 `bench/*.py` + prompt 写死字段名；未重跑） |
| B-011 | 2026-12-14 | 插件装载固定上下文开销 +25% cost       | 已量化，登记为已知代价                                              |
| B-012 | 2026-12-14 | 题集区分力不足（有效区分只剩 2 题）    | 已登记；建议换题/补题                                               |

---

## B-001 router 臂其实没 opt-in（第一次两段全作废）

- **发现**：2026-12-14 21:40，seg2（`run-20261214-203541`）跑完后翻 cell 的
  `home/.pi/agent/extensions-data/pi-model-router/runtime/decisions/*.jsonl`，发现 6/6 条全是
  `{"kind":"paused-by-preset","tierSource":"preset:first-run",...}` —— **没有一条 `dispatch`**。
- **根因**：票 20 引入的 opt-in 门（`upstream/opt-in.ts`）要求用户级
  `runtime/router-opted-in.json` 存在且 `enabled:true` 才派发；`bench/arm-data/router-pool` 与
  `router-pin` 是票 20 之前写的，只有 `config.json`（`enabled:true`），**没有 opt-in 标记**。
  于是 router 臂 =「插件装了但停在未启用文案」，行为等价 `none`。
- **怎么被发现**：`paused-by-preset` 的 `tierSource` 写的是 `preset:first-run`（这是**我们 opt-in
  门的内部标记**，不是真的 preset 接管，见 `upstream/index.ts:3932` 与 `:5178`）—— 这个字符串是
  破案线索，但它被塞进了 `kind:"paused-by-preset"`，语义上不准确，见 B-001b。
- **修复**：给 `bench/arm-data/router-pool`、`router-pin` 各加
  `.pi/agent/extensions-data/pi-model-router/runtime/router-opted-in.json`
  （`{"version":1,"enabled":true,"at":"2026-12-14T00:00:00.000Z"}`）。
  验证：单 cell 试跑 `run-20261214-214238`（`repo-extension-resolver` / router 臂），决策记录为
  `{"kind":"dispatch","tier":"general","tierSource":"fallback","model":"cli-proxy-api/gemini-4-hydrogen",...}` ✅。
- **作废范围**：`run-20261214-200928`（seg1）与 `run-20261214-203541`（seg2）的 router/pin 臂结果
  **全部作废**（`none` 臂不受影响，但重跑整矩阵更干净）。两份报告已加「作废」横幅。
- **重跑**：seg1 → `run-20261214-214333`（12 cell）；seg2 排队等 seg1 结束（`tmp/bench-rerun-seg2.sh`）。
- **教训 / 以后怎么防**：
    1. arm-data 改动后，**必须**用一个最快 task 跑 1 cell 试跑并翻 `decisions/*.jsonl` 确认出现
       `kind:"dispatch"`（可入 `bench/preflight.sh` 或 `bench-smoke`）。
    2. 报告里「插件到底动没动」的判据不能只看 `plugin_triggered`（见 B-003），要看 decisions。

### B-001b `tierSource: "preset:first-run"` 混进了 `paused-by-preset` 语义

opt-in 门未通过时调的是 `recordPausedByPreset({ preset: "first-run", ... })`，落盘的
`kind` 是 `paused-by-preset`。但「用户没 opt-in」与「preset 接管模型」是两件事，混在一起会让
bench/面板把「未启用」读成「被 preset 接管」。**待办**：给 opt-in 未启用单独一个 `kind`
（如 `not-opted-in`），面板状态行已经分开了（`首次运行未启用（/model-router on 启用）`），决策记录也应分开。

## B-002 预算门按「预估」提前停跑

- 现象：seg2 第一次跑到 6/18 cell 就出 `budget-stop.json`（`budget-exhausted`），当时实花 $1.796、
  3.62M tokens，`--max-tokens 6000000`。
- 原因：run-matrix 的门是**预估式**（`spent + max_cell_tokens × remaining > cap`），不是「花光了才停」。
  正常解释是防止最后一个 cell 越界，不是 bug。
- 做法：`--resume <run-id> --max-tokens <更大的值>` 续跑（已验两次）；重跑直接给宽上限
  （seg1 `--max-tokens 20000000 --max-cost-usd 8`，seg2 `--max-tokens 25000000 --max-cost-usd 10`）。
- 注意：`budget-stop.prev.json` 保留前一次停跑证据，报告里要写清「首轮触达 + 续跑补齐」。

## B-003 `plugin_triggered` 对 router 臂恒 `not-triggered`

- 原因：`arms.json` 里 router 臂用 `triggerMarker: "| router:"`（状态栏文本），但 bench 用 print 模式
  （`pi -p`），`ctx.hasUI=false`，状态栏根本不渲染 → 标记永远找不到 → 不是「没触发」，是**测不到**。
- 现状：`trigger_status` 仍是 `not-triggered`（不是 `unknown`），因为 arms.json 声明了 marker。
  报告口径里已注明「本字段不作判据」。
- 已在 `bench/metrics.py` 加 `scan_router_decisions`：读 cell 的
  `home/.pi/agent/extensions-data/pi-model-router/runtime/decisions/*.jsonl`，落
  `result.json → router_decisions{total, dispatches, byKind, byModel, byTier}`。**这才是 router 臂
  「有没有动」的判据**。

## B-004 `pin` 臂是「池里只有强模型」的等价表达

`runtime-state.ts` 写明 `pinned` 是**会话内临时态**（`never inherit from file`），无法用文件预置。
所以 `plugin-router-pin` = config 池 `models.general=["cli-proxy-api/gpt-6.2-sol"]` + cell 初始模型设强模型。
口径限制：它测的是「钉死强模型」而不是「`/model-router pin` 命令的效果」；后者由 vitest 覆盖（`paused-by-preset` 时 pin 被拒）。

## B-005 单模型池：测不到「多模型按 tier 分流」的收益

三臂的池都只有 1 个模型。所以两段只能回答「装不装」「钉不钉」，不能回答「多模型池 + 分类器
能省多少」。要回答后者需要另设一个**多模型池臂**（快/慢模型各一档 + classifier on），单独立项。
`mean_reread_rate` 等压缩类指标对本插件无意义（不压缩），只为与模板对齐而留。

## B-006 长跑过程不可观测 → 心跳脚本

`tmp/bench-heartbeat.sh <run-id> [间隔秒]`（gitignored）：每 30s 一行到 `tmp/bench-heartbeat.log`：
`时间 done/running/pending/skip 已花金额 当前 cell@phase elapsed`。
配合 `bash bench/bench-status.sh <run-id> --log 3`（结构化进度 + run.log 尾）。
判「卡死 vs 在跑」：看 `elapsed` 涨但 `done` 不变时，查当前 cell 目录文件 mtime（uv/npm/pip 仍在写 = 在跑）。

## B-008 矩阵运行中改了 `bench/metrics.py` → 前 2 个 cell 缺新字段

- **发现**：seg1 重跑 `run-20261214-214333` 跑完做分析时，2 个 cell（两臂的 `repo-extension-resolver/rep0`）
  的 `result.json` 里**没有** `router_decisions` 字段（其余 10 个有）。
- **原因**：矩阵在跑的过程中我改了 `bench/metrics.py`（加 `scan_router_decisions`），先跑完的 cell 用的是旧脚本。
- **修**：用新脚本对那 2 个 cell 回填了 `router_decisions`；**以后跑矩阵期间不要改 `bench/*`**，
  或改为「analyze 阶段统一从磁盘二次读」而不是在 cell 结算时写死。
- **教训**：`result.json` 是「当时的脚本写的」，跨 cell 对比前先看字段齐不齐（`n=12` 但 `router_decisions` 只有 10 个）。

### B-001 的防复发（已落地）

- `bench/preflight.sh` 现在会检查：臂的 `extensionsData` 里有
  `.pi/agent/extensions-data/pi-model-router/config.json` 且 `runtime/router-opted-in.json` **写成
  `enabled:false`** → 直接 fail-fast（默认开启下**无标记 = 派发**，见 ADR-0166 D5，所以缺标记不算问题），
  提示文案点名 `bench/NOTES.md B-001`；标记文件解析不了同样报错，不静默放行。
- 以后**改 arm-data 后先跑一次 preflight**（run-matrix 启动时也会自动跑它）。

## B-009 重跑结果（B-001 修复后，两段都是新 run）

| 段          | run                   | 结果                                                                                                  | 可否 |
| ----------- | --------------------- | ----------------------------------------------------------------------------------------------------- | ---- |
| 第一段 非劣 | `run-20261214-214333` | router 4/6 vs 上游 3/6（带宽 1 cell）→ 非劣；router 6/6 cell 有 dispatch                              | ✅   |
| 第二段 效用 | `run-20261214-220047` | none 4/6、router-auto 4/6（−1.1% 成本、−20% 耗时）、pin 2/6（+65% 成本、+75% 耗时）→ 不劣，可默认开启 | ✅   |

两次重跑合计 36 cell、约 $2.99（$0.9522 + $2.0332），都未触及预算门。
作废的旧 run（`run-20261214-200928` seg1、`run-20261214-203541` seg2，合计约 $3.23）保留留档但结论已作废。

## B-010 `repo-budget-gate` 任务夹具缺陷 → 全臂 0/6，白烧钱

**现象**：三臂（none / router / pin）× 2 rep 在 `repo-budget-gate` 全部 `reward_binary=0`
（partial 0.214–0.286），却每 cell 烧 120–315s、$0.13–$0.35（seg2 该题合计约 **$1.45 / 3.3M tokens 里的大头**）。

**根因（两条，均已用 verify.sh 复现验证）**：

1. **夹具只抄两个文件**：`tasks/repo-budget-gate/verify.sh` 的 `setup_root` 只把
   `bench/run-matrix.sh` 与 `bench/progress.py` 拷进 stub root。任何把预算逻辑拆到新文件（如
   `bench/budget.py`，也是本仓参考实现的分法）的方案，进 stub 后立刻
   `line 210: .../bench/budget.py: No such file or directory` → 全部检查失败。
2. **契约没写全但校验精确**：prompt 只说「写一份结构化文件记录停因/已用/上限/说明」，校验却要求
   `budget-stop.json` 的字段名 `spent_tokens` / `spent_cost_usd` / `max_tokens` / `max_cost_usd`、
   `reason == "budget-exhausted"`，还要求 CLI 旗标叫 `--max-cost-usd`（模型实现的 `--max-cost` 直接被 `unknown arg` 拒）。
   字段/旗标名在 prompt 里都没给。

**复现**：拷贝 cell 的 `workdir` 到 `/tmp`，把 `setup_root` 补上一行 `cp budget.py`（其余不动）后重跑 verify：
`exit_code_3`、`single_cell_started`、`stop_file`、`stop_cap`、`remaining_marked_skipped` 转 true，
但仍因字段名/`reason`/旗标不一致 `stop_tokens`、`stop_reason`、`cost_gate_*` 为 false → 总分仍 0。

**待修**（属 bench 任务本身，不在插件票范围）：

- `setup_root` 抄整个 `bench/`（或至少 `bench/*.py`）而不是白名单两文件；
- prompt 里显式写出 `budget-stop.json` 的字段名、`reason` 字面量与两个 CLI 旗标名（或让 verify 接受等价键）。

**对结论的影响**：这题对三臂都没有区分力，只贡献成本与 `partial` 噪声（三臂 partial 0.214–0.286 的差异来自无关检查）。
算「相对 none 的成本变化」时应把该题单列或在修好前从矩阵剔除。

## B-011 插件装载的固定上下文开销：短任务 +25% cost / +38% tokens（可量化）

同一题同模型、`turns`/`tool_calls` 相同的 cell（`repo-extension-resolver`，4 轮 3 工具、无 cache）：

| 臂     | fresh input tokens | cost              |
| ------ | ------------------ | ----------------- |
| none   | 9,855 / 9,911      | $0.0227 / $0.0234 |
| router | 13,620 / 14,202    | $0.0287 / $0.0297 |

→ 每轮多 ~~1.27k prompt tokens，来源是插件注册的 2 个工具 schema（`bifrost_config`、`bifrost_diagnostics`）与
`configure-bifrost` skill 描述进系统提示。短任务上表现为 cost **+26~~27%**、tokens **+38%**；
长任务（`metrics-side-usage`，12–13 轮）被缓存命中与轨迹差异摊平（cost −0.3~−1.7%）。
**口径提示**：报告里「router-auto 与 none 成本持平」是长短任务平均后的结果，**短任务上插件是净成本**；
要看插件本身的成本，应单独看 `tokens_fresh_input` 的增量。

## B-012 题集区分力不足：3 题里 1 题全臂 0 分，有效区分只有 2 题

seg2（`run-20261214-220047`）逐题：`extension-resolver` 三臂 2/2 全过；`metrics-side-usage` 只有 pin 臂挂（none/router 2/2）；
`budget-gate` 全臂 0/2（见 B-010）。也就是 6 个 cell/臂里，只有 1 个 cell 真正产生臂间差异（pin 的 metrics 失败），
其余全是地板/天花板。结论「none 与 router 持平、pin 更差」基本由这 1 个 cell 支撑，n=6 的置信度很低。
**建议**：换掉 budget-gate（或修好 B-010 后重测），并补 1–2 个难度落在 50% 左右的题，否则 `reward_binary` 分不出臂差异。
