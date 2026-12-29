# pi-model-router 池内选模调优与预算受控复验报告（2026-12-27）

> 范围：工单 09（池内选模低置信度根因分析、输入/阈值调优、预算受控复验）。
> 说明：本报告中的运行期数据来自 2026-12-21 至 12-26 的实测决策记录（见 `.scratch/router-effectiveness-and-l10n/spec.md` 背景节）；离线预算账本核验来自 `bench/` 单测（26 项全绿）；真实付费多臂复验需在联网环境由用户执行（命令见 §4），本环境沙箱禁止绑定本地端口，mock E2E 用例以沙箱限制失败（非代码缺陷）。

## 0. 结论

- [x] **证据不足 / 建议保持关闭**（在当前配置下池内选模为负收益，已关闭；重新开启前需完成 §4 的真实预算受控复验）
- [ ] 值得默认开启
- [ ] 关键违规（否决）

一句话结论：

> 池内选模在 2026-12-26 的 43 次调用中 100% 因低置信度（`rejected/low-confidence`，均值 0.41，阈值 0.8）空转，既未改变派发又每轮白付约 405ms 与分类器费用；根因是候选 criteria 以不可读 JSON（`scores`/`contextWindow`，未评分模型为「未知」）喂给判定模型且阈值口径与真实置信度分布脱节。已完成阈值可配置化（`poolSelection.minConfidence`）与候选能力中文可读摘要调优，但**尚无证据表明调优后池内选模相对本地加权有净收益**，因此保持 `poolSelection.enabled=false`，等待真实预算受控复验。

## 1. 根因分析

| 症状（12-26 实测）                                                                  | 根因                                                                                                                                                         |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 43/43 `pool-judgment` 记录为 `rejected/low-confidence`，置信度 0.08–0.71，均值 0.41 | 阈值硬编码 0.8；且候选 criteria 为 `JSON.stringify({scores, contextWindow})`，键名为英文字段、未评分模型为「未知」，候选间区分度低，判定模型难以给出高置信度 |
| 每轮无谓延迟约 405ms + 分类器费用                                                   | 低置信度结果被丢弃后仍回退本地加权，池选纯空转                                                                                                               |
| 校准阈值需要改代码                                                                  | `askPoolJudgment` 中阈值硬编码 `0.8`，配置无字段可调                                                                                                         |

## 2. 已落地调优

- **阈值可配置**：`poolSelection.minConfidence`（默认 0.8），经 `askPoolJudgment({ minConfidence })` 生效，支持按需调整口径而无需改源码；非法/越界值回退默认。
- **候选能力可读化**：`poolCandidateCriteria` 改为中文维度摘要（推理/编码/长上下文/窗口/工具/成本(5=省)/速度），未评分模型标「未知」，提高候选区分度与判定模型可判读性。
- **审计修复（工单 02 联动）**：池选采纳后同步 `primary`/`attemptedTiers` 的 `selected` 与 `skipped`，不再出现「派发模型同时被记为 weighted_score 剔除」；分类器费用未知时记 `null`，不伪报 0。

## 3. 预算门禁验证（离线，本环境可复算）

- `bench/router_judgment_budget.py` 的发送前预留/结算与分臂上限、总上限门禁由 `bench/test_router_judgment_budget.py`、`test_router_judgment_freeze.py`、`test_router_judgment_manifest.py`、`test_router_judgment_mock.py`、`test_router_judgment_report.py` 覆盖，**共 26 项通过**（`/usr/bin/python3 -m unittest ...`）。
- 固定题集：`bench/router-judgment-cases.json`（3 道低置信度回放样例）与 `bench/router-judgment-tasks.json`（4 道先导题）；冻结输入由 `bench/router_judgment_freeze.py` 产出（四臂 `control/v1/v2/v3` + `model-profiles.json` + `manifest.json` SHA-256）。
- `bench/test_router_judgment_prompt_replay.py::PromptProbeE2ETest` 需绑定本地 HTTP 端口，本沙箱返回 `PermissionError: Operation not permitted`（环境限制，非代码失败）。

## 4. 真实预算受控复验步骤（联网环境由用户执行）

```bash
# 1) 以当前生产配置生成冻结输入（只读，不启动 Pi）
/usr/bin/python3 bench/router_judgment_freeze.py \
  --source ~/.pi/agent/extensions-data/pi-model-router \
  --out .scratch/router-effectiveness-and-l10n/frozen-inputs

# 2) 低成本判定提示词回放（只调 Jev，不启动执行模型；发送前经 SQLite 账本预留）
/usr/bin/python3 bench/router_judgment_prompt_replay.py \
  --out tmp/router-replay-$(date +%Y%m%d-%H%M%S) \
  --frozen-inputs .scratch/router-effectiveness-and-l10n/frozen-inputs

# 3) 预算受控四臂对照（先导；四臂合计上限 $30，单臂 $10）
/usr/bin/python3 bench/router_judgment_pilot.py --ledger tmp/router-budget.sqlite3
```

判据：若回放置信度仍集中在低区间（仍全量 `low-confidence`）或采纳后与本地加权的派发差异未带来通过率净提升，维持 `poolSelection.enabled=false` 并在本报告补记数据。

## 5. 未完成 / 限制

- 真实付费多臂对照因沙箱网络/端口限制未在本机执行；需用户按 §4 在联网环境跑通后回填具体通过率、差异率、耗时与费用数据。
- 池内选模的收益结论依赖上述复验；当前证据只支持「保持关闭」。
