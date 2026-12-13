# 对照报告骨架（T20 / T18 用）

复制本文件为 `bench/results/<run-id>/REPORT.md` 后填写。**删任何一节都算不合规**——
这些节对应预注册里写死的判据（[`../.scratch/adaptive-context-plugin/t18-preregistration.md`]），
事后补不出、也改不得。

---

## 0. 结论（三选一，只能填一个）

- [ ] **值得默认开启**
- [ ] **证据不足**
- [ ] **关键违规（否决）** ← 命中任一条即选它，不看其它指标

一句话结论：

> …

**理由**（必须引用下面 §3 的数字，不许只说"效果好"）：

> …

## 1. 运行元信息

| 项                         | 值                                                                            |
| -------------------------- | ----------------------------------------------------------------------------- |
| run id                     | `run-…`                                                                       |
| 模型（provider/id）        |                                                                               |
| `evidence_class`           | `effect` / `implementation`（mock 一律 implementation，**不得**写进效果结论） |
| `main_stats_scope`         |                                                                               |
| `split_counts`             | pilot / holdout / unclassified 各多少                                         |
| `contains_pilot`           | true / false（true 必须在标题里写明含先导样本）                               |
| 金额上限 / 累计 token 上限 |                                                                               |
| 实际用量                   | $… / … tokens                                                                 |
| 是否触及预算               | 否 / 是（是 → 附 `budget-stop.json` 路径，并写停因）                          |

## 2. 三组对照（各自独立归因，禁止合成）

| 组         | 固定 | 变化                | n 对 | 主指标 | 成本中位数 | 耗时中位数 |
| ---------- | ---- | ------------------- | ---- | ------ | ---------- | ---------- |
| A 时机     | 方法 | 35% vs 20%          |      |        |            |            |
| B 方法     | 阈值 | preserve vs default |      |        |            |            |
| C 宿主保底 | —    | 插件 vs `none`      |      |        |            |            |

> 每一组都要写「它没有测到什么」。把 A、B 合成一句结论即属**过度归因**——两组变量不同，合并后无法解释是哪一项起了作用。

## 3. 判据核对（对着预注册逐条打勾或打叉）

| 判据                          | 实测                  | 通过？ |
| ----------------------------- | --------------------- | ------ |
| 主指标非劣（−2pp 以内）       | 差 … pp（置信区间 …） |        |
| 成本 ≥10% 下降                | 降 …%                 |        |
| 耗时 ≤10% 变慢                | 慢 …%                 |        |
| 关键违规 ① 显式事实丢失       | 出现 … 例             |        |
| 关键违规 ② 未过校验却提交摘要 |                       |        |
| 关键违规 ③ 未触发却计入已压缩 |                       |        |
| 关键违规 ④ 锁模被绕过         |                       |        |
| 关键违规 ⑤ 记录与实际不符     |                       |        |

## 4. 触发与读取口径（ADR-0155 D3）

数字直接从 `analysis-summary.json` 抄，不要手算（手算必与口径脱节）：

| 指标                     | `per_config.<arm>` 里的字段                                 | 说明                                                               |
| ------------------------ | ----------------------------------------------------------- | ------------------------------------------------------------------ |
| 压缩触发比例             | `compaction_trigger_ratio`                                  | 分母只算可判定 cell；`unknown` 单列在 `compaction_trigger_unknown` |
| 触发 / 未触发 cell 数    | `compaction_triggered` / `compaction_not_triggered`         | 与 `triggered`（插件是否生效）**不是一回事**                       |
| 发起方分布               | `compaction_initiators`                                     | `{policy, host, manual, unknown}`，宿主触发不记成插件              |
| 重复读取率均值           | `mean_reread_rate`                                          | 分子=同 run 同路径第 2 次起的 read，分母=该 run 全部 read          |
| 峰值上下文               | `max_peak_context_percent` / `cells_crossed_peak_threshold` | 跨阈判据；未跨的 cell 不算"已压缩"                                 |
| 未触发样本是否留在主分析 | 是（预注册要求）                                            | `analyze.py` 的 `n_untriggered_excluded` 只排除"未生效对"          |

## 5. 失败样例（必填，≥3 例）

| task / arm / rep | 现象 | 归因（插件？题面？环境？） | 证据路径 |
| ---------------- | ---- | -------------------------- | -------- |
|                  |      |                            |          |

> 只报通过率的报告不可用：失败样例是判断"这个方案在什么条件下不成立"的唯一材料。

## 6. 成本来源与覆盖率

- 成本三项（执行 / 判定 / 摘要）分别多少；哪一项是 `unknown`（**不填 0**）；
- 单价表版本（`priceTableVersion`）；
- 覆盖率：多少比例的任务/臂产出了可归因记录（`records / 期望记录数`），缺口为什么存在。

## 7. 默认值变更（仅当 §0 选了「值得默认开启」）

- [ ] 另开 ADR：`npm run adr:new -- compaction-default-on "<标题>"`，记录变更后的默认值、回滚条件、观察期指标；
- [ ] 不在本票里直接改默认值（预注册与 ADR-0158 都要求单独决策）。

## 8. 复跑命令

```bash
# 分析
python3 bench/analyze.py bench/results/<run-id>            # 正式口径
python3 bench/analyze.py bench/results/<run-id> --include-pilot   # 含先导（结论标 contains_pilot）

# 清理（先 dry-run）
bash bench/clean-run.sh --dry-run bench/results/<run-id>
```
