# 评分证据与口径参考

## 证据优先级

1. **厂商官方**：模型卡、发布博客、API 价格页、上下文/输出上限、工具与思考能力说明。
2. **独立横向基准**：Artificial Analysis（Intelligence Index、output tok/s、TTFT）、
   LMArena（Text / WebDev）、Epoch AI（GPQA Diamond、FrontierMath）、Vals AI（Terminal-Bench / SWE-bench）、
   Context Arena / GraphWalks / MRCR / RULER（长上下文）、OSWorld / AutomationBench（工具/代理）。
3. **聚合目录**（只作补充，需点回日期）：OpenRouter、BenchLM、llmbenchmark.ai、The Aggregate 等。
4. **本地事实**：`~/.pi/agent/models.json` 的 `cost`/`contextWindow`/`maxTokens`/`reasoning`/
   `thinkingLevelMap`，以及 `models-store.json` 的可用性。本地元数据只能证明配置事实，不能证明模型能力。

同一模型可能有多个 effort 档（`low/medium/high/xhigh`）或多条 provider 路线；记录证据时注明
**测试 effort / 日期 / 是否带工具 / 是否截断上下文**，否则分数会漂。

## 维度映射建议

- `reasoning`：综合指数 > 单项数学；可参考 AA Intelligence Index、GPQA Diamond、HLE、
  FrontierMath。推理分数与"是否开启高 effort"强相关，取常见默认或注明档位。
- `coding`：优先看**代理编码**（Terminal-Bench、CursorBench、FrontierCode、SWE-bench Verified、
  DeepSWE）；LiveBench coding、Vibe Code Bench 作补充。不同基准分数量级不可直接等权拼接。
- `longContext`：优先看 256k–1M 的检索/多跳任务（GraphWalks、MRCR 8-needle、RULER、
  LongBench v2、SuperCLUE-LongContext），不要只看"支持 1M"。
- `contextWindow`：看模型真实窗口（输入上限；注意输出上限与"有效可用窗口"）：
  1M 级同池通常全 5；明显更小的按比例向下。
- `toolUse`：看工具调用/结构化输出/计算机操作/代理任务（OSWorld、AutomationBench、
  BFCL、Terminal-Bench、长时间任务完成率）；纯聊天强不等于工具强。
- `cost`：用官方标准输入/输出价，建议按典型 3:1 或任务权重算混合价；注明币种与
  缓存价。**成本是反向维度**：5 = 最便宜，1 = 最贵。促销到期、长上下文档、分批价要按当前价重算。
- `speed`：优先真实 output tokens/sec（AA 或 provider 测量）；没有时用 TTFT/任务时长做相对
  排序，并注明测量环境。不同 provider 差异大，优先本地网关/官方同路径数据。

## 当前池示例锚点（2026-12-16，仅作校准方法演示）

- 推理：Gemini 4 Neon/Carbon 约 AA 60–61；GPT-6.2 Sol 约 57；Hydrogen 约 51–54；
  Qwen4 Max 约 43（另有强推理单项榜）；DeepSeek V4.1 Flash 1214 约 40.6。
- 编码/工具：Neon CursorBench 65.4%、TB 4.1 65.2%；DeepSeek TB 4.1 61.1%、OSWorld 83.3%；
  GPT-6.2 Sol TB 4.1 约 61.5%；Qwen4 Max Coding Index 70.2、TB 4.0 48.5%。
- 长上下文：Gemini GraphWalks 256k–1M 约 95–96%；GPT-6.2 Sol 80.1%；Qwen4 Max 1M 且
  长上下文单项靠前。
- 成本（标准价，USD/1M in/out）：DeepSeek 最低、Qwen4 Max 居中偏省、Hydrogen 1.5/7.5、
  GPT-6.2 Sol 2/10、Neon 3/15、Carbon 4/20（注意促销结束后会翻倍）。
- 速度：DeepSeek 约 192–241 tok/s；Hydrogen 164–170；Neon 101–110；Qwen4 Max 约 92；
  GPT-6.2 Sol 约 67–68；Carbon 约 34–56。

**锚点仅用于说明"如何从证据折算相对分"**；下次更新必须重新查最新公开数据与本地价格配置，不能直接抄写。

## 写入前检查清单

- [ ] `config.json` 的 `models` 所有档位并集都有条目
- [ ] 每个 `scores` 7 维齐全、均为 1–5 整数
- [ ] `cost` 5 = 最便宜、1 = 最贵；未使用过期促销价
- [ ] 保留 `tiers`、`promptSignals`、旧模型条目和其它未知字段
- [ ] 每条更新有 `updatedAt` 与带日期的 `note` 来源
- [ ] JSON 可解析，写后重读/重开面板确认显示
