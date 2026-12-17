---
name: model-pool-scoring
description: 为 pi-model-router 当前可用模型池更新 model-profiles.json 的 7 维相对评分。当用户要求「给模型池打分」「按网上资料或 benchmark 更新模型评分」「新模型补评分」「重算加权路由分」时使用。
---

# 模型池评分维护

给 `pi-model-router` 的当前可用模型更新离线评分档案（`model-profiles.json`），让
`weighted` 策略能在池内按能力选出更合适的模型，并为分类器 criteria 生成提供依据。

**边界**：只维护评分档案；不改 `config.json` 的池/档位/策略（除非用户明确要求），不改
`tiers` 权重与 `promptSignals`，不删除旧模型条目。

## 事实源与路径

- 用户配置：`${PI_CODING_AGENT_DIR:-~/.pi/agent}/extensions-data/pi-model-router/config.json`
    - 当前可用池 = 该文件 `models` 下**所有档位**的模型去重并集（`provider/id`）。
- 评分档案：同目录的 `model-profiles.json`（用户级唯一事实源，不设项目级覆盖）。
    - 写入目标是 `models[provider/id] = { scores, note?, updatedAt }`。
    - 基线保留 `version: 1`、`dimensions`、`tiers`、`promptSignals` 和其它既有条目。
- `~/.pi/agent/models.json` 与 `models-store.json` 可补充本地已知事实：
  `contextWindow`、输入/输出/缓存价格、是否支持 reasoning、可用性。
- 公开资料只能作为证据，不是事实源：不要凭记忆写"官方分"，找不到就标注估算依据。

## 何时写 / 不写

- 用户明确说"打分/更新评分/补评分" → 允许写入 `model-profiles.json`。
- 用户只是问"分数线怎么样/为什么选它" → 给分析与建议，不写文件。
- 池为空 → 先让用户建池（`/model-router` 配置页 `b` 或 `a`），不要凭空补模型。

## 7 维口径（1–5，全部为整数）

| 字段            | 中文              | 5 分锚点                            | 1 分锚点                                   |
| --------------- | ----------------- | ----------------------------------- | ------------------------------------------ |
| `reasoning`     | 推理              | 池内综合推理/数学/科学最强          | 明显落后于池平均值                         |
| `coding`        | 编码              | 代码生成、修 bug、终端/仓库任务最强 | 编码代理任务经常落后                       |
| `longContext`   | 长上下文·大海捞针 | 长文检索/多跳推理最强               | 长上下文明显退化                           |
| `contextWindow` | 上下文窗口        | 池内实际窗口最大（≥1M 通常同给 5）  | 窗口显著小于池内其他模型                   |
| `toolUse`       | 工具调用·指令遵循 | 工具调用、并行工具、计算机操作最强  | 工具/指令遵循常出错                        |
| `cost`          | 成本              | **最便宜**                          | **最贵**（注意成本维度是反向：分越高越省） |
| `speed`         | 速度              | 输出吞吐最快（tok/s）               | 最慢（高延迟、长首字）                     |

评分是**当前池内的相对分**，不是绝对排名：池子加入/移除模型后要重标定整池。
`contextWindow` 只表达窗口容量，不要拿模型跑分代替；`cost` 用公开标准价，不要用过期促销价。

详细证据来源、指标映射与各维度陷阱见 [references/scoring-rubric.md](references/scoring-rubric.md)。

## 流程

1. **读出当前池与现状**：读 `config.json` 的 `models`（所有档位并集），读
   `model-profiles.json` 已有评分；列出缺失条目、未评分（缺维度）或明显过期的条目。
2. **按模型收集证据**（优先能联网）：
    - 先找**官方模型卡/发布页**的上下文、价格、思考等级、工具能力；
    - 再找**同一基准族**的横向数据：综合能力（AA Intelligence Index / GPQA / HLE）、
      编码/代理（Terminal-Bench、SWE-bench、CursorBench、FrontierCode、Vibe Code）、
      长上下文（GraphWalks、MRCR、RULER、LongBench）、工具/自动化（OSWorld、
      AutomationBench、BFCL）、速度（官方或 Artificial Analysis 的 output tok/s）。
    - 尽量让 Pool 内各模型都有同一类证据；缺一类就标注证据缺口，不要用不同基准硬拼成精确数值。
    - 离线或没有网页工具时：退回 `models.json` 的 `contextWindow`/`cost`/能力声明，并在
      `note` 标注"本地元数据/未联网校准"。
3. **折算相对分**：先填 7 维原始判断，再用池内最强/最便宜/最快做锚点校准 1–5 分；
   同分表示池内可互换，不要为了区分而强行拉开。参考上表锚点。
4. **写档案**：只更新目标模型的 `scores`、`note`、`updatedAt`；其它字段原样保留。
   每条 `note` 建议写：`YYYY-MM-DD 来源摘要（基准/价格/速度，含关键数字）`。
   `scores` 必须包含全部 7 个维度且为 1–5 整数，键必须是 `provider/id`，`updatedAt` 用 ISO 时间。
5. **校验与交付**：
    - 校验 JSON 合法、7 维齐全、1–5 整数、目标池每个模型都有条目；
    - 报告：改了哪些模型/哪些维度、每项证据与关键数字、哪些是估算/缺口；
    - 若是通过面板操作， reopen `/model-router` 或 `/model-router reload` 后确认配置视图显示新分数；
      路由记录 `runtime/decisions/*.jsonl` 的 `selection.scores` 会反映新评分。

## 输出模板

```text
当前池（N 个）：provider/a、provider/b、...
评分（1–5，cost/speed 分越高越好）：
| 模型 | 推理 | 编码 | 长上下文 | 上下文窗口 | 工具调用 | 成本 | 速度 | 依据（日期/来源） |
...
已写入：model-profiles.json（校验通过/未写入原因）
证据缺口：...
```

## 不要做

- 不要把评分写进 `config.json`（那里没有分数，只有池和策略）。
- 不要凭训练记忆伪造基准数字；写清来源与"估算/未测"。
- 不要用已失效的促销价格（例如模型发布半年后的半价窗口）打成本分。
- 不要因为只新增一个模型就删掉未入选的旧档案条目。
- 不要自动改 `tiers` 权重或 promptSignals；那是 `/model-router` 配置页的另一项独立操作。
