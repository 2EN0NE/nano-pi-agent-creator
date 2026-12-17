# 第一段（非劣回归）报告：pi-model-router vs 上游 pi-bifrost

> 类型：**非劣回归段**（ADR-0166 D1 第一段）。本报告只回答「内化 + 改名 + 打补丁后有没有把上游改坏」，
> **不**回答「值不值得默认开启」（那是第二段 `2026-12-14-router-seg2-utility.md`）。两段口径不混用。

## 0. 结论（三选一，只能填一个）

- [x] **非劣**（可继续走第二段）
- [ ] 证据不足
- [ ] 回归（否决）

一句话结论：

> 同题同模型（3 题 × 2 臂 × 2 rep = 12 cell，router 臂 **6/6 cell 都真的派发了**）下，
> `pi-model-router` 解出 **4/6**，上游 `pi-bifrost` 解出 **3/6**；差 +1 cell，**不超过上游臂自身重复 run
> 的波动带宽（1 cell，metrics 题 rep0=0 / rep1=1）**，判为**非劣**（点估计还略好，但 n=6 不足以称「更好」）。

**方向性代价**（不构成否决，但要写明）：成本中位数 +10%（$0.0641 → $0.0708）、耗时中位数 +12%
（63.0s → 70.9s）——router 臂每 cell 真的走了一次派发（见 §4），上游臂没有决策记录落盘。

## 1. 运行元信息

| 项                         | 值                                                                                              |
| -------------------------- | ----------------------------------------------------------------------------------------------- |
| run id                     | `run-20261214-214333`（**作废的旧 run**：`run-20261214-200928`，原因见 `bench/NOTES.md` B-001） |
| 模型（provider/id）        | `cli-proxy-api/gemini-4-hydrogen`，thinking `low`                                               |
| 任务                       | `repo-extension-resolver`、`repo-budget-gate`、`repo-metrics-side-usage`（各 2 rep）            |
| 臂                         | `plugin-pi-model-router` vs `plugin-pi-bifrost-upstream`                                        |
| 金额上限 / 累计 token 上限 | `--max-cost-usd 8` / `--max-tokens 20000000`                                                    |
| 实际用量                   | $0.9522 / 1,299,941 tokens；**未**触及预算门                                                    |

## 2. 两臂对照（第一段只有一组对照；模板的 A/B/C 三组属压缩类插件，本段不适用）

| 臂                           | 做法                                              | n   | 解出 | mean_partial | 成本中位数 | 耗时中位数 | token 中位数 | 决策记录 dispatch                  |
| ---------------------------- | ------------------------------------------------- | --- | ---- | ------------ | ---------- | ---------- | ------------ | ---------------------------------- |
| `plugin-pi-model-router`     | 内化后的 pi-model-router（arm-data/router-pool）  | 6   | 4    | 0.7619       | $0.0708    | 70.9s      | 76868        | **6/6 cell = 1 条/次**             |
| `plugin-pi-bifrost-upstream` | 上游 pi-bifrost 原样（arm-data/bifrost-upstream） | 6   | 3    | 0.7103       | $0.0641    | 63.0s      | 77246        | 0（上游包无 decisions 补丁，预期） |

逐题（rep0 / rep1 的 `reward_binary`）：

| 任务                      | router | upstream  |
| ------------------------- | ------ | --------- |
| `repo-extension-resolver` | 1 / 1  | 1 / 1     |
| `repo-metrics-side-usage` | 1 / 1  | **0** / 1 |
| `repo-budget-gate`        | 0 / 0  | 0 / 0     |

- 两臂都解不出的题（`repo-budget-gate`）→ 题目难度相同，配对公平（不是某臂被配置坑了）。
- 带宽来源：upstream 臂 `repo-metrics-side-usage` 的 rep0/rep1 不一致（0 vs 1）→ 自身波动 1 cell；
  router 臂自身 rep0/rep1 三题全一致（带宽 0）。

## 3. 判据核对（ADR-0166 D1）

| 判据                                               | 实测                                                | 通过？ |
| -------------------------------------------------- | --------------------------------------------------- | ------ |
| 主指标非劣（相对上游，差值不超出上游自身波动带宽） | 4 vs 3 = +1 cell，带宽 1 cell                       | ✅     |
| 同题同模型配对                                     | 3 题 × 2 rep 相同，模型相同                         | ✅     |
| 关键违规（否决项）                                 | 未出现（无压缩摘要口径；改名/锁模/状态由 e2e 覆盖） | ✅     |
| router 臂确实在跑（不是「装了没动」）              | 6/6 cell 有 1 条 `kind:"dispatch"` 决策记录         | ✅     |

## 4. 触发与读取口径（ADR-0155 D3）

- `plugin_triggered` 对 router 臂在 print 模式下**恒为 `not-triggered`**（状态栏不渲染，测不到），
  口径坑见 `bench/NOTES.md` B-003；**本段判据不看它**。
- 「到底动没动」改看 `result.json → router_decisions`（`bench/metrics.py` 的 `scan_router_decisions`，
  读 `home/.pi/agent/extensions-data/pi-model-router/runtime/decisions/*.jsonl`）：
  router 臂 6/6 cell 各 1 条 `dispatch`（`byTier: {general: 1}`、`byModel: {gemini-4-hydrogen: 1}`），
  0 条 `not-opted-in` / `paused-by-preset`。
- `mean_reread_rate`、`compaction_decisions` 是压缩类指标，本插件不压缩 → 不参与判定。

## 5. 失败样例（必填，≥3 例）

| 任务 / 臂 / rep                             | 现象                              | 归因                               | 证据路径                                                                       |
| ------------------------------------------- | --------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------ |
| `repo-budget-gate` / router / rep0          | reward 0（partial 0.286），114.4s | 题目难度（两臂都 0/2）             | `run-20261214-214333/plugin-pi-model-router/repo-budget-gate/rep0/`            |
| `repo-budget-gate` / upstream / rep0        | reward 0（partial 0.500），114.0s | 两臂都失败，上游 partial 略高      | `run-20261214-214333/plugin-pi-bifrost-upstream/repo-budget-gate/rep0/`        |
| `repo-metrics-side-usage` / upstream / rep0 | reward 0（partial 0.333）         | **上游臂自身波动**（其 rep1 通过） | `run-20261214-214333/plugin-pi-bifrost-upstream/repo-metrics-side-usage/rep0/` |

## 6. 成本来源与覆盖率

- 成本取会话 jsonl 的 `usage.cost`；12/12 cell 有金额（无 `unknown` 桶）。
- 覆盖率：12/12 cell 产出 `result.json`；`router_decisions` 12/12（前 2 个 cell 因 `bench/metrics.py`
  在矩阵运行中被修改而缺字段，已回填，见 `bench/NOTES.md` B-008）。

## 7. 与旧（作废）run 的差异

`run-20261214-200928` 的 router 臂没 opt-in 标记 → 6/6 cell 落 `kind:"paused-by-preset"`（实为「未启用」），
等于测了「装了没动」；本次 `run-20261214-214333` 给 arm-data 补了 `runtime/router-opted-in.json` 后重跑。
详见 `bench/NOTES.md` B-001。

## 8. 复跑命令

```bash
bash bench/run-matrix.sh \
  --tasks repo-extension-resolver,repo-budget-gate,repo-metrics-side-usage \
  --configs plugin-pi-model-router,plugin-pi-bifrost-upstream --reps 2 \
  --model cli-proxy-api/gemini-4-hydrogen --max-cost-usd 8 --max-tokens 20000000

python3 bench/analyze.py bench/results/<run-id>
bash bench/clean-run.sh --dry-run bench/results/<run-id>
```
