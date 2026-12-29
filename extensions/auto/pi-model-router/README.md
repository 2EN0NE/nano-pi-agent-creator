# @zenone/pi-model-router — 模型路由器

**一句话**：每一轮按「任务该用哪一档模型」解析 tier，再从该档的模型池里按配置策略（含离线加权评分 `weighted`）选一个，交给 pi 真正生成。

**解决什么**：手工切模型既慢又不可解释。它把「任务合适度」与「池内选谁」拆成两个独立决策，并为每次派发留下归因记录（命中的 tier 与来源、每个被剔除候选的理由与证据级别）。

**别用它**：它不是网关/代理，不碰请求体、不重放 prompt；也不做模型强弱排名——它只在**你配置的池**内选择，池外模型即使可用也不会被选中。

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-logger`；`@zenone/pi-journal` 可选（缺失即降级）。
- 软桥接：`preset`（缺失时无法判断是否被接管，面板会明示「接管判断不可用」）。
- 落点：用户级（`user-install`）或项目级（`project`）二选一，同一台机器不要两处同时装载。

## 接口

| 类型 | 名称            | 说明                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 命令 | `/model-router` | 无参 + TUI 打开**六 tab 可交互面板**（状态/池健康/决策记录/成本/配置/分类器；`Space` 切换/选中、`Enter` 编辑/确认；`o` 开关路由、`p` 钉住/取消、池视图 `c` 恢复冷却；配置视图 `Space` 设默认、`e` 评分 / `w` 权重 / `g` 信号；分类器视图 `Space` 开关 / `g` 重生成 criteria）；带参数走子命令：`on`/`off`/`pin`/`unpin`/`preview`/`probe`/`validate`/`inspect`/`reliability`/`cost`/`decisions`/`classifier`/`cache`/`reload` 等（候选补全最多 10 条，完整名仍可直接执行）。子命令描述/工具描述/skill 描述均为中文 |

另注册两个工具：`bifrost_config`（配置助手读写校验路由配置，写操作需确认）与 `bifrost_diagnostics`（配置来源、池可用性、
可靠性状态、分类器状态诊断）。两者名字由源码常量导出，静态提取器看不到，故不列入上表——这是提取器的已知边界，
不是接口不存在。

内嵌技能 `model-pool-scoring`（`skills/model-pool-scoring/`）：指导 agent 读取当前可用池、联网检索官方/benchmark 证据
（或退回本地 `models.json` 元数据），把 7 维相对评分、来源备注写入用户级 `model-profiles.json`，并做写入前后校验。

## 配置

- **双层**（ADR-0172 D4，`@zenone/pi-config` 产出路径）：用户级 `~/.pi/agent/extensions-data/pi-model-router/config.json`
    - 项目级 `<cwd>/.pi/extensions-data/pi-model-router/config.json`，项目覆盖用户。旧三层（随包模板 → 全局 → 项目
      `.pi/bifrost.json`）仍可读，存在时 `log.warn` 一次并给出新路径（不静默吞配置）；**写入只落双层**（含上游 `init`/`config reconcile`/`classifier` 命令，ADR-0168 D11）。
- **离线模型评分档案**（ADR-0168 D2/D3）：用户级 `~/.pi/agent/extensions-data/pi-model-router/model-profiles.json`（不设项目级覆盖）：
  7 维 1–5 评分（推理/编码/长上下文·大海捞针/上下文窗口/工具调用·指令遵循/成本/速度，按 `provider/id` 全局一份）、
  每档 0–5 权重、3 条内置 promptSignals（代码/调试、长文/大海捞针、简短问答，可开关可调 boost）；写前严格校验、原子写回，损坏/缺字段按中性 3 容错。
  分类器 criteria 可由该档案按档位权重+模型备注自动生成中文模板，可在面板逐档编辑或 `g` 重生成（手改覆盖不回写 profiles）。
- **池与偏好分开**：`models`（各 tier 的模型池）是「本机环境事实」，**只写用户级**（项目级改 `models` 会被 `config-agent`
  拦下并指引 `source:"user"`）；项目级只放偏好：`default`、`strategy`、`enabled`、`rules`、`classifier`、`cache`、`reliability`。
- **默认开启（opt-out）**：装上即派发（无标记文件 = 开启）；`/model-router off` 写
  `runtime/router-opted-in.json` 的 `enabled:false` 关闭派发（进入关闭状态时写一条 `kind:"disabled"` 状态转换记录、状态行显示 `| router:off`），`/model-router on` 写回 `enabled:true`。
  `not-opted-in` 是另一条分支的 kind：`state.enabled` 仍为真、但 opt-in 标记为 `false` 时（例如另一个会话把路由关掉），
  该轮不派发并记一条 `not-opted-in`。两者都只在「进入」该状态时写一条。
  该默认值变更按 ADR-0166 D5 在两段 bench 证据通过后落地（`bench/reports/2026-12-14-router-seg1-noninferior.md` + `…-seg2-utility.md`）。
- **preset 权威**：`preset` 声明了 `model` 维度时 router 退避——不派发、状态行显示接管方、`/model-router pin` 被拒，
  并在进入退避时写一条 `kind:"paused-by-preset"` 状态转换记录（同一状态不逐轮重复写）。
- 主要字段：`default`（默认 tier）、`strategy` 与 `categoryStrategies`（各档的选择策略，含内建 `weighted`：总分=Σ(评分×权重)/Σ(权重)，同分按池序，未评分按 3，上下文窗口硬过滤 10%+1024 预留，全部超窗回退原池并记 `context_window`）、`models`（各 tier 的模型池）、`classifier`、`cache`、`reliability`、`debug`。
- **分类器离线默认**（ADR-0168 D9）：新生成的完整配置默认 `classifier.enabled:false`；面板分类器页检测到可用后端（Pi 管理 TypeSafe 或选定本地 prompt/pi-native 模型）时显示「可用，Space 开启」，旧 `runtime/state.json` 的 `classifierEnabled` 冲突可见并可按 Enter 修复（清理旧字段、保留未知字段）。
- 运行态（可靠性 store、分类缓存、状态、probe 报告、决策记录、opt-in 标记）落在用户级
  `extensions-data/pi-model-router/runtime/`，与 `cwd` 无关（ADR-0172 D5）；旧 `cwd/.pi/bifrost-*` 只 warn 一次、不再读写。

## 可观测性

- `/model-router` 面板（`Tab` / `←→` 轮转六视图，`Esc` 关闭；行数恒定 15 行，全中文文案，页脚固定三行「说明 / 选中上下文 / 键位」；顶部常驻 tab 条 `状态 池健康 决策记录 成本 配置 分类器`，当前页 `[名]` 高亮；每个 tab 独立记住选中位置；`Space` 切换状态、`Enter` 进入编辑/确认）：
    - **状态**：接管方 / 模型 / 档位（当前默认档位）/ 最近判定（独立一行，旧决策不冒充当前配置）/ 策略 / 分类 / 钉住 / 开关。**可交互**：`o` 开关路由（走 `handleModeOn/Off`，落 opt-in 标记与模式状态）、`p` 钉住/取消钉住（走 `handleModePin/Unpin`，preset 接管时被拒并提示）
    - **池健康**：分两区——**熔断**每 tier 一行 `<model>  冷却 Nm · 最近失败 N`（未冷却 `—`），**结果**来自真实 `outcome` 记录的 `成功 成功/尝试`，尚无 outcome 时显示「结果 尚未采集」（不再用 dispatch 计数派生成功/尝试）；选中只覆盖模型行（默认高亮第一个模型），`c` 恢复选中行冷却并写 `kind:"cooldown-reset"`；provider 级冷却另行追加 `provider冷却 Nm`；可靠性快照不可读时页脚明确提示「可靠性数据不可用」
    - **决策记录**：一行一条路由决策或状态转换（`MM-DD HH:MM` 为本机时区；`dispatch` 行 `tier（来源） → 模型`，按 `decisionId` 合入 outcome 标记「· 成功/失败/取消」；状态转换 `未开启 / 预设接管 / 钉住 / 已关闭` 单独成文，不冒充派发行），`Enter` 或 `Ctrl+Shift+O` 就地展开候选全表（换行自动折叠）；读取窗口从今天起逐日回溯最多 7 天（`outcome` / `tier-judgment` / `pool-judgment` 不单列）；数据只来自决策 jsonl，不解析日志文案
    - **成本**：执行 / 判定 / 合计 三列；`unknown` 不显示成 `$0.00`
    - **配置**（模型池 CRUD + 评分/权重/信号）：档位行用 `[x]/[ ]` 标是否默认；`↑↓` 选行、`Space` 把选中档位（或模型所在档位）设为默认、`Enter` 在默认档位/策略行打开选择器、在档位行进入权重编辑、在模型行进入评分编辑；`a` 加模型（Pi 可用模型多选：`Space` 勾选 / `Enter` 提交）、`n` 新建档位（单行输入）、`d` 删除模型/空档位（非空档位需连按两次 `d` 确认）、`b` 从 Pi 可用模型一键生成池（默认 `strategy:"weighted"`、各档 weighted、`classifier.enabled:false`、生成 criteria；已有模型需连按两次 `b` 确认覆盖）；`e` 给选中模型评分（7 维 1–5、`t` 备注、Enter 保存，新增模型后未评分自动进入，Esc 可跳过），`w` 编辑选中档位 7 维权重（0–5，全 0 拒绝），`g` 编辑内置 promptSignals（`Space` 开关、←→ 调 boost）；配置写用户级 `config.json` / `model-profiles.json`（写前快照→校验→重载，失败恢复原值并在页脚报错）；池空时池健康页也可直接按 `a`/`b` 进入同一流程
    - **分类器**（第六 tab）：`Space` 只切换开关（`[x]/[ ]`；`Enter` 不改状态）、`Enter` 在后端行选 auto/pi-native/typesafe/prompt、在判定模型行选 prompt 本地 chat 模型 / pi-native 的 Pi classifier 目录模型（如 `typesafe/jev-latest`，与 permission-gate 同口径；光标从当前模型开始）、在 criteria 行编辑或 `g` 从评分档案重生成、旧状态冲突行 Enter 修复；显示实际状态（配置关闭/旧冲突/运行态不可读/配置不完整/后端不可用/模型接管）与「总控由 /ui-decision 管理」；只有「模型接管」用流动彩标
- **决策记录**：`runtime/decisions/<YYYY-MM-DD>.jsonl`，每行一条，字段固定
  `ts / kind / decisionId / tier / tierSource / model / candidatePool / skipped[] / classifierCostUsd / promptTokens`（`promptTokens` 已废弃恒 `null`；weighted 时追加可选 `selection: { strategy, tier, weights, boosts, scores, contextWindowFallback?, estimatedPromptTokens? }`，未选候选 `reason:"weighted_score"`/窗口 `reason:"context_window"` 带可复算 evidence；旧记录无 selection 兼容、旧 `judgmentId` 读侧兼容）；
  `kind` ∈ `dispatch` | `outcome` | `paused-by-preset` | `not-opted-in` | `pinned` | `disabled` | `cooldown-reset` | `pool-judgment` | `tier-judgment`。`dispatch` 每次派发一行；状态转换类（`paused-by-preset`/`not-opted-in`/`pinned`/`disabled`）进入状态时只写一条（去重标记持久化在 `runtime/state-transitions.json`，跨重启/换会话不重复）；`outcome` 由 `turn_end` 写入（`decisionId / model / outcome(success|failure|cancelled) / durationMs / stopReason / usage`，消息模型与派发不一致则记实际模型并标 `attribution:"model-mismatch"`，不计入成功统计）；90 天后分片惰性移入 `decisions/archive/<年>/`（ADR-0177）。
- **`/model-router decisions [--days N] [--json] [--export <dir>]`**（隐藏子命令，不占 dashboard 10 行）：窗口内汇总（kind 计数 / 派发 by model·tier / outcome 分布与 unknown·未匹配·改模型未归因计数 / 剔除原因 top / 分类器成本），`--days` 覆盖到归档日期时会读 `archive/<年>/`；`--json` 输出 `[bifrost-json]` 行（`outcomes` 含 `usageUnknown/unmatched/noOutcome/mismatched`）；`--export` 写 `decisions.csv` + `summary.json`。
- **池内选模**（ADR-0169）：在「分类器」页选中「池内选模」按 `Space` 开启（默认关闭，与档位判定分别控制；`/ui-decision` 的 `pi-model-router:pool-selection` 可独立撤权）。**开箱即用**：开启即生效——判定模型缺省继承档位判定的 classifier 模型（`classifier.piNative.model`，其次单字符串 `classifier.model`，如 `typesafe/jev-latest`）；显式配置 `poolSelection.model`（`provider/id` 形式）优先覆盖。继承/配置的模型在 registry 中解析不到（或 provider 未配置凭证）时面板显示「判定模型不可用（配置 poolSelection.model）」，路由时池判定记 `not-called / model-unavailable` 并退回本地选择。只有生效档里有多个合规候选才询问；不采纳时沿用本地选择。决策 JSONL 中用 `decisionId` 关联 `tier-judgment`、`pool-judgment` 与 `dispatch`（旧记录的 `judgmentId` 读侧兼容），由此区分选中却未派发的情况。`poolSelection.version` 默认 `v2`（原生增加开放性指令），也可显式设 `v1`（基础能力匹配）或 `v3`（再增加 Git `HEAD` 的聚合摘要）。V3 使用 Git 2.43 及以上的提交级属性查询；代码行数按非空白物理行统计，语言分布按文件数，包/模块按可识别清单所在目录计数。超出 Git 查询限制或无法读取时标「未知」，不上传源码、文件名或档案备注。
- **`/ui-decision` 接入**（ADR-0140 / ADR-0168 D10）：注册能力位 `pi-model-router:classifier`（label「模型路由器 · 档位判定」）；总控禁用/不可读时分类器零模型请求且在途结果不采纳，回退规则/默认档位；面板与总控共用同一接管判定纯函数（本地确定性加权不注册总控）。
- `/model-router preview <prompt>`：干跑一次分类与选择，不派发。
- `/model-router inspect`、`/model-router validate`、`/model-router reliability`、`/model-router cost`：分别看模型池与本地健康、配置有效性、provider 冷却、本会话用量与成本。
- 日志：走 `pi-logger`（文件落 `~/.pi/agent/logs/`），按 `pi-model-router` 前缀可过滤；面板交互打点（`[panel] open` / `view` / `action` / `mutation start|ok|rejected` / `close`，以及 debug 级 `[panel] key`）用于定位 TUI e2e 卡点。
- 状态栏：key 为 `router`，文本 `| router:<状态>`（如 `| router:on`、`| router:off`、`| router:preset:<名>`）。

## 已知边界

- 本插件是上游 `iamaamir/pi-bifrost` 的快照内化（见 `UPSTREAM.md`）；对外命令与 provider 已改名 `router`，
  **工具名 `bifrost_config` / `bifrost_diagnostics` 保留上游名**（上游测试直接断言这两处，改名要连带改上游套件）；
  随包 skill 目录已去上游名：`upstream/skills/configure-router`（原 `configure-bifrost`，见 `UPSTREAM.md` 补丁 #57，上游清单/链接/断言已同步）。
  运行期 TUI 可见文案（`ctx.ui.notify`、working message、状态栏文本）经装配层中文边界（`zh-copy.ts` + `zh-wiring.ts`，ADR-0195）
  全量中文化、对齐 GLOSSARY「模型路由」术语表并去除 `Bifrost`；上游用户可见文案与上游套件断言随本地补丁同步维护，
  中文边界（`zh-copy`/`zh-wiring`）只兜底未覆盖的 `notify`/working message/状态栏文本（见 `UPSTREAM.md` 补丁 #58、#63）。
  JSONL 审计枚举与 `bifrost_config` / `bifrost_diagnostics` 工具名保留原样。
- **可靠性只有 v2 一套**（ADR-0167）：v1 存储与写入路径已删除；可靠性/熔断只服务 `router/auto`（Auto）回合，
  直连（direct）与 physical 回合、以及 classifier 不再有模型级熔断。v2 sidecar 缺失时按空状态工作（首次写入自动落盘），
  不再要求先跑 `/model-router reliability migrate`；该命令只用于一次性导入旧 `.pi/bifrost-reliability.json`（票 09）。
  配置里的 `reliability.stateVersion` 仍被接受（兼容旧配置）但**不再有行为差异**。
- 池健康的「熔断」数字来自可靠性状态（`recentFailures` / `openUntil`），「结果」数字来自 `outcome` 记录（真实成功/尝试），不是 provider 上报的原始计数，也不再是 `dispatch` 计数 − `recentFailures` 的派生值；
  没有 outcome 记录时显示「结果 尚未采集」；可靠性快照损坏时在建 store / 打开面板前自动隔离为 `.corrupt-<日期>`（路由进行中才发现损坏仍 fail-closed），仍不可读时页脚提示「可靠性数据不可用」。
- 面板只显示 provider 级冷却，恢复动作仍走 `/model-router reliability reset --provider`。
- 上游套件 `npm run test:model-router`（本机 macOS 2098 用例；v1 专属用例随 ADR-0167 删除）**按名排除 4 个用例**（`--test-skip-pattern` 是把它们整条移出运行集，不是标 skipped）：
  3 个探测类用例只在 **darwin** 排除（`spawnSync` 子进程预算 500ms，macOS 上稳定超时），ubuntu CI **照常跑**；
  1 个 fault-control 用例需要隔离源副本旁边有 `node_modules`，全平台排除。名单与理由逐条写在 `scripts/run-model-router-tests.mjs`，改动它会同时改变 CI 的信号面。
- 三个测试专用环境变量（只有 `test:model-router` 脚本设，生产不设）：`PI_MODEL_ROUTER_OPT_IN=1`、
  `PI_MODEL_ROUTER_RUNTIME_IN_CWD=1`、`PI_MODEL_ROUTER_LEGACY_CONFIG_WRITES=1`，分别恢复上游套件的
  「默认派发」「运行态在 cwd」「写入落旧三层」契约。

## 依赖与版本

- pi 基线：跟随本仓根 `package.json`（当前 `@earendil-works/*` 1.12.0）。本包不声明 `minPiVersion`（无读取者，见 ADR-0173 D3）。
- 运行时依赖：`ajv`、`typebox`；无原生依赖。
- 上游测试套件：`node --test`（独立于本仓 vitest，见 ADR-0170 D5）。

## 相关 ADR

- [ADR-0170](../../../docs/adr/0170-pi-bifrost-vendor-internalization.md)：内化方式、上游快照与同步通道、质量门分期。
- [ADR-0171](../../../docs/adr/0171-model-router-authority-boundary.md)：与 `preset` 的权威边界、三插件分工、决策记录契约。
- [ADR-0177](../../../docs/adr/0177-router-decision-audit-record.md)：决策审计两层、状态转换去重、`outcome`/`decisionId`、池健康分区与 90 天归档。
- [ADR-0172](../../../docs/adr/0172-model-router-capability-scope.md)：能力边界、v1/v2 收敛、配置与运行态归属。
- [ADR-0173](../../../docs/adr/0173-pi-baseline-bump-1-10.md)：pi 基线抬到 1.10.0。
- [ADR-0166](../../../docs/adr/0166-model-router-evaluation-form.md)：两段式评测形态。
- [ADR-0168](../../../docs/adr/0168-offline-model-profiles-and-weighted-routing.md)：离线模型评分档案、加权选模型、分类器 TUI 闭环与 /ui-decision 接入。
