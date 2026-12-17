# 第二段（效用段）报告：router-auto vs none vs pin

> 类型：**效用段**（ADR-0166 D1 第二段）。本报告只回答「开了路由相对不装、以及相对钉死强模型，
> 是不是不劣 / 有没有收益」，**不**复用第一段（非劣回归）的判定规则，两段口径不混用。
> 本 run 是 B-001 修复后的**重跑**（`run-20261214-220047`）；作废的旧 run（`run-20261214-203541`）
> 的 router/pin 臂没有 opt-in 标记、6/6 cell 没真的派发，见 `bench/NOTES.md` B-001。

## 0. 结论（三选一，只能填一个）

- [x] **值得默认开启**（按 ADR-0166 D4 的判据：非劣段通过 + 效用段相对 `none` 不劣）
- [ ] 证据不足
- [ ] 关键违规（否决）

一句话结论：

> `router-auto` 与 `none` **解出题数相同（4/6 vs 4/6）**、mean_partial 相同（0.7619）、成本中位数略低
> （$0.0707 vs $0.0715）、耗时中位数更短（67.4s vs 84.5s）；**router 臂 6/6 cell 都真的派发了**
> （`router_decisions.dispatches = 6`，0 条 `not-opted-in`）；钉死强模型的 `pin` 臂 **只解出 2/6**，成本
> +65%、耗时 +75%。

**理由**（引用 §3）：主指标差 **0pp**（两臂各自 rep0/rep1 三题全一致 → 带宽 0pp），落在非劣区间；
成本/耗时均不劣。按 ADR-0166 D4 可默认开启，但**默认值变更本身必须是单独提交**（本票只给裁决与报告）。
`pin` 臂（2/6、$0.1179、148.2s）是反向证据：这批题上钉强模型更贵更慢且少解两题。

**必须一起读的口径限制**：本段三臂的池都是**单模型**（`arms.json`），所以测的是「装不装 / 钉不钉」，
**不是**「多模型池按 tier 分流」的收益——后者需另设多模型臂（`bench/NOTES.md` B-005）。因此「值得默认开启」
的依据是「不劣 + 无副作用」，**不是**「已证明更好」。

## 1. 运行元信息

| 项                         | 值                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------- |
| run id                     | `run-20261214-220047`（作废旧 run：`run-20261214-203541`，见 `bench/NOTES.md` B-001） |
| 模型（provider/id）        | 基准 `cli-proxy-api/gemini-4-hydrogen`；`pin` 臂池内 `cli-proxy-api/gpt-6.2-sol`      |
| `evidence_class`           | `effect`                                                                              |
| `main_stats_scope`         | `holdout+unclassified`                                                                |
| 任务 / rep                 | `repo-extension-resolver`、`repo-budget-gate`、`repo-metrics-side-usage` × 2 rep      |
| 臂                         | `none`、`plugin-pi-model-router`、`plugin-router-pin`                                 |
| 金额上限 / 累计 token 上限 | `--max-cost-usd 10` / `--max-tokens 25000000`                                         |
| 实际用量                   | **$2.0332 / 3,340,533 tokens**；**未**触及预算门（18/18 cell 一次跑完）               |

## 2. 三组对照（本段是**三臂**，不是模板里的 A/B 三组压缩对照）

| 臂                       | 做法                                       | n   | 解出 | mean_partial | 成本中位数 | 耗时中位数 | token 中位数 | dispatch 记录 |
| ------------------------ | ------------------------------------------ | --- | ---- | ------------ | ---------- | ---------- | ------------ | ------------- |
| `none`                   | 不装插件（基准模型）                       | 6   | 4    | 0.7619       | $0.0715    | 84.5s      | 69213        | 0             |
| `plugin-pi-model-router` | 路由 auto（池=`gemini-4-hydrogen` 单模型） | 6   | 4    | 0.7619       | $0.0707    | 67.4s      | 96056        | **6/6 cell**  |
| `plugin-router-pin`      | 池里只有强模型（等价 pin）                 | 6   | 2    | 0.4048       | $0.1179    | 148.2s     | 226724       | **6/6 cell**  |

逐题 `reward_binary`（rep0 / rep1）：

| 任务                      | `none` | `router-auto` | `pin`     |
| ------------------------- | ------ | ------------- | --------- |
| `repo-extension-resolver` | 1 / 1  | 1 / 1         | 1 / 1     |
| `repo-metrics-side-usage` | 1 / 1  | 1 / 1         | **0 / 0** |
| `repo-budget-gate`        | 0 / 0  | 0 / 0         | 0 / 0     |

**口径说明**：bench 的 `pinned` 是会话内临时态（`runtime-state.ts`：「pinned is ephemeral — session-local,
never inherit from file」），无法用文件预置，所以 pin 臂用「池里只有强模型」表达「钉死强模型」。

## 3. 判据核对（ADR-0166 D1/D4）

| 判据                                      | 实测                                                    | 通过？ |
| ----------------------------------------- | ------------------------------------------------------- | ------ |
| 主指标非劣（相对 `none`，差值不超出带宽） | 差 0pp；`none` 臂 rep0/rep1 三题判定完全一致 → 带宽 0pp | ✅     |
| 成本不劣（相对 `none`）                   | 中位数 −1.1%（$0.0715 → $0.0707）                       | ✅     |
| 耗时不变慢（相对 `none`）                 | 中位数 −20%（84.5s → 67.4s）                            | ✅     |
| 关键违规（否决项）                        | 未出现                                                  | ✅     |
| router 臂确实在跑                         | 6/6 cell `kind:"dispatch"`，0 条 `not-opted-in`         | ✅     |
| 相对 `pin` 的效用                         | 解出 4 vs 2、成本 −40%、耗时 −55%                       | ✅     |

## 4. 触发与读取口径（ADR-0155 D3）

「有没有动」不看 `plugin_triggered`（print 模式状态栏不渲染 → 恒 `not-triggered`，见 B-003），
改看 `result.json → router_decisions`（`bench/metrics.py` 的 `scan_router_decisions`）：

| 指标                          | `none` | `plugin-pi-model-router` | `plugin-router-pin` |
| ----------------------------- | ------ | ------------------------ | ------------------- |
| `router_decisions.dispatches` | 0      | 6                        | 6                   |
| `byKind`                      | `{}`   | `{dispatch: 6}`          | `{dispatch: 6}`     |
| `byModel`（合计）             | —      | `gemini-4-hydrogen: 6`   | `gpt-6.2-sol: 6`    |

`compaction_*` / `mean_reread_rate` 等压缩类口径对本插件无意义（不压缩），不参与判定。

## 5. 失败样例（必填，≥3 例）

| task / arm / rep                                            | 现象                                         | 归因                                                      | 证据路径                                            |
| ----------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------- |
| `repo-budget-gate` / `none` / rep0                          | reward 0（partial 0.286），121.0s            | 题目难度（三臂全挂）                                      | `run-20261214-220047/none/repo-budget-gate/rep0/`   |
| `repo-budget-gate` / `plugin-pi-model-router` / rep0        | reward 0（partial 0.286），146.9s            | 同上，与 `none` 同档                                      | `.../plugin-pi-model-router/repo-budget-gate/rep0/` |
| `repo-budget-gate` / `plugin-router-pin` / rep1             | reward 0（partial 0.214），294.2s、$0.339    | 强模型更慢更贵且 partial 更低                             | `.../plugin-router-pin/repo-budget-gate/rep1/`      |
| `repo-metrics-side-usage` / `plugin-router-pin` / rep0+rep1 | reward 0（partial 0.0）两 rep 全挂，123–173s | **臂间最大差异**：`none`/`router` 都 2/2 通过，强模型 0/2 | `.../plugin-router-pin/repo-metrics-side-usage/`    |

## 6. 成本来源与覆盖率

- 成本取会话 jsonl 的 `usage.cost`；18/18 cell 有金额（无 `unknown` 桶）。
- 覆盖率：18/18 cell 产出 `result.json`；`router_decisions` 18/18 字段齐全（本次矩阵运行期间未改 bench 脚本 ——
  教训见 B-008）；`router` / `pin` 臂各 6/6 有 `dispatch` 记录。

## 7. 默认值变更（本段结论为「值得默认开启」）

- [ ] **另开一次单独提交**把默认值改为开启，提交正文指回两段报告：
      `bench/reports/2026-12-14-router-seg1-noninferior.md`（第一段，run `run-20261214-214333`）与
      `bench/reports/2026-12-14-router-seg2-utility.md`（本段，run `run-20261214-220047`）。
- [x] 不在本票里直接改默认值（ADR-0166 D4 要求单独提交；且本会话未获 git 提交授权）。

## 8. 复跑命令

```bash
bash bench/run-matrix.sh \
  --tasks repo-extension-resolver,repo-budget-gate,repo-metrics-side-usage \
  --configs none,plugin-pi-model-router,plugin-router-pin --reps 2 \
  --model cli-proxy-api/gemini-4-hydrogen --max-cost-usd 10 --max-tokens 25000000

python3 bench/analyze.py bench/results/<run-id>
bash bench/clean-run.sh --dry-run bench/results/<run-id>
```
