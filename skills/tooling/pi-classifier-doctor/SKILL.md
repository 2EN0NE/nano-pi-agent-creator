---
name: pi-classifier-doctor
description: '诊断并修复 pi 的判定模型（classifier，俗称「决策模型」，如 typesafe/jev-latest）问题：模型背书不生效、危险命令确认从不 PASS、advisor 静默不工作、classifier 报 401/model_not_found，或需要知道当前决策模型怎么配、怎么用、怎么验。含可执行探针与判据表。'
version: 0.1.0
---

# Pi 判定模型（决策模型）诊断

判定模型 = `type: classifier` 的模型（如 `typesafe/jev-latest`）：输入 `state` + `questions`，
输出带**概率**的结构化 `answers`（`bool` / `choice` / `score`）。它不做生成，也**不在 `/model` 里**。

## 何时用

- 用户说「决策模型 / 判定模型坏了」「模型背书不生效」「怎么配 classifier」「jev 怎么接」
- permission-gate 的危险命令确认**从来只弹确认树、从不 PASS**（背书疑似 fail-open 到默认路径）
- custom-compaction 的 advisor 开着却没效果
- 只想确认「我这台机器的 classifier 到底通不通」

## 0. 三个反直觉前提（先认清，否则必误诊）

1. **看不到 ≠ 没配**：classifier 不出现在 `/model`，选择器里找不到它是正常的。
2. **失败不抛异常**：`classify()` 永不 reject，失败只落在 `stopReason: "error"` + `errorMessage`；
   消费方一律 **fail-open**（退回确认树 / 返回原计划），只留一条 `log.warn`。
   → 用户侧的观感就是「好像不生效」，**没有任何报错弹窗**。
3. **可用性判据会骗人**：`getAvailableOfType('classifier', p)` 只判「凭证能否解析出来」，
   **不验证 key 还有没有效**。key 已被网关判死时，它照样把模型列为可用 —— 只有真打一次才暴露。

## 1. 三步定位（先别怀疑网络）

```bash
node scripts/probe.mjs          # 真实 pi 进程 + 真实 models.json，逐个 classifier 试打
node scripts/probe.mjs --json   # 机读
```

探针用 `pi -ne -e <临时扩展> -a --no-session -p`：关掉全部扩展、只载入探针，
在 `session_start` 里走 **真实 modelRegistry**（因此 `models.json` 的 `$ENV` 插值、凭证解析、
传输层、网关全都在链路里），拿到结果即退出、**不发 LLM 请求、不落会话**。要求 `pi` 在 PATH
（或 `PI_BIN=/path/to/pi`）；不依赖任何仓库路径。

## 2. 判据表（探针输出 → 结论 → 动作）

| 探针输出                           | 结论                                    | 动作                                                       |
| ---------------------------------- | --------------------------------------- | ---------------------------------------------------------- |
| `[OK] ... answers={...}`           | 判定模型通                              | 若业务仍不生效，问题在消费方配置（§4），不在模型           |
| `401` / `Invalid token`            | **凭据无效**（不是网络！）              | 换 key，注意 §3 的双源陷阱                                 |
| 401 但 `$ENV` 明明有值             | key 被网关**吊销/轮换**了               | 与「网关侧另一把已知可用的 key」对比验证                   |
| `model_not_found`                  | 网关没有该模型 id 的渠道                | 换 id 或找网关管理员                                       |
| `bad_response_status_code`         | 网关到上游渠道挂了（凭据是好的）        | 网关侧问题，本地改不了                                     |
| `[CRED] ...` 未试打                | `apiKey` 的 `$ENV` 在 pi 进程里取不到   | GUI/Dock 启动不继承 shell 环境；改 `/login` 或写进配置文件 |
| 0ms `does not support image input` | 该 catalog 条目只声明 `input: ["text"]` | 别发图；要图像判定先单独验证服务端                         |

**区分「网络」与「鉴权」的最短实验**：同一个 host 换一条路径（如 `/v1/models`）+ 换一把已知可用的 key。
两者都 401 → 是 key；连不上/超时才可能是网络。DNS/TLS 正常时 `curl -w` 会立刻给你 connect/TLS 用时。

## 3. 配置三层 + 双源 key 陷阱

| 层                             | 位置                                             | 作用                                                                                                                                                                         |
| ------------------------------ | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ① catalog（内置）              | pi-ai 的 `dist/providers/data/typesafe.json`     | 定义条目 `jev-latest`、api `typesafe-system-one`（请求打到 `${baseUrl}/systemone`）、`contextWindow`                                                                         |
| ② 传输覆盖（**全局唯一入口**） | `~/.pi/agent/models.json` → `providers.typesafe` | 只覆盖 `baseUrl` 与 `apiKey`（`"$ENV_NAME"` 由 pi 展开）；不写 `models` 就保留内置 catalog                                                                                   |
| ②' 原生声明 / 覆盖（pi 1.11+） | `~/.pi/agent/models.json` → `providers.<p>`      | 任意 provider 下可直接声明 `"type": "classifier"` 的模型条目（配自己的 `api`），内置判定条目用 `classifierModelOverrides` 调整；详见 `references/classifier-models.md` §15.4 |
| ③ 消费方                       | `extensions-data/<plugin>/config.json`           | 各自声明用哪个 classifier 及阈值（见 §4）                                                                                                                                    |

**双源 key 陷阱（真实事故）**：同一台机器上可能有**两处**持有同一家网关的 key —— 比如
`~/.zshrc` 的 `$LEIHUO_API_KEY` 与某个本地代理（`~/.cli-proxy-api/config.yaml`）里硬编码的 key。
代理正常（chat 没问题、`/model` 里模型都能用）**完全不代表** `$ENV` 里那把还有效：
两把 key 独立轮换，其中一把死了，只有**直连**读 `$ENV` 的那条路会坏。
→ 判定模型（`models.json` 的 `apiKey`）与任何直连网关的扩展受影响；经本地代理的 chat 不受影响。

## 4. 消费方在哪配（本仓插件）

| 插件                | 配置字段                                                                                                       | 语义                                         |
| ------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `permission-gate`   | `modelEndorsement`（`enabled` / `mode: countdown` / `countdownSeconds` / `threshold` / `model.provider`+`id`） | 危险命令确认前做「模型背书」，通过则免去人工 |
| `custom-compaction` | `policy.advisor.{enabled, provider, id, minConfidence}`                                                        | 压缩前给策略建议                             |

两者都是 fail-open：模型不可用时退回人工确认 / 原计划，**不阻断**。

## 5. 修完怎么验（缺一不可）

1. `node scripts/probe.mjs` → 期望 `[OK] ... answers={"ok":{"type":"bool","probability":...}}`
2. 走一次真实链路：触发一次需要确认的危险命令（permission-gate），确认**不再每次都弹确认树**
3. 看日志留痕：`~/.pi/logs/permission-gate_model_<YYYYMMDD>.log`
   出现 `classifier failed` = 仍在失败；出现 PASS/FALLBACK 记录 = 已真实调用（该 log 只在真正调用时产生，
   **没有这个文件不代表坏了**，可能只是最近没触发）

## 6. 观测点速查

- 探针：`scripts/probe.mjs`（本技能内，离线机可用）
- 配置：`~/.pi/agent/models.json`、`~/.pi/agent/extensions-data/{permission-gate,custom-compaction}/config.json`
- 日志：`~/.pi/logs/permission-gate_model_*.log`、`~/.pi/logs/custom-compaction_*.log`
- 参考全文（catalog 事实、验证记录、版本差异、坑表）：[`references/classifier-models.md`](references/classifier-models.md)
