# bench — 插件有效性离线配对基准

移植自 pi-fabric 的 DeepSWE 风格 paired benchmark，量化「某个插件是否有用」——固定任务 + 固定模型下，对比「无插件 vs 有插件」两个配置臂的**边际价值**（解决率 / token / 成本 / 耗时 / 行为）。

与 pi-lab 互补：pi-lab 管会话内变体（同一插件不同参数，在线 A/B），bench 管环境级装/卸扩展（离线配对）。详见 `docs/adr/0026`、`0027`、`0028`，术语见 `GLOSSARY.md`「bench 评测体系」。

## 目录结构

```text
bench/
├── arms.json        # 臂注册表：baseline（公共基座）+ 各臂的 triggerTools（单一来源，见 ADR-0057）
├── preflight.sh     # 前置检查：环境 / 工具链 / 本地包 / 模型 / 臂，缺失即 fail-fast（见 ADR-0056）
├── find-extension.sh # 插件名 → 扩展入口路径（run-cell 与 preflight 共用的解析规则）
├── run-cell.sh      # 单 cell：checkout → agent → 指标提取 → verify.sh（阶段写 progress.json）
├── metrics.py       # 指标提取：session jsonl → result.json（抽成 module 以便单测，见 ADR-0057）
├── run-matrix.sh    # task × config × rep 矩阵编排 → analyze.py（强制 --model、--resume 续跑、--pilot 先导门）
├── progress.py      # progress.json 读写/查询（run-matrix 与 bench-status 的结构化契约）
├── bench-status.sh  # 进度查询：bench-status.sh [<run-id>] [--log N]
├── analyze.py       # 配对边际价值统计（含 plugin_triggered 触发率）
├── smoke-test.sh    # 冒烟测试（mock-llm 不烧钱；遍历 arms.json 全部臂 × 全部任务，跳过本机解析不到的臂）
├── test_*.py        # analyze.py / progress.py / metrics.py 的单元测试（python3 bench/test_*.py）
└── tasks/<slug>/    # 任务三件套：task.json + prompt.txt + verify.sh (+probe.mjs)
```

> `preflight.sh` / `find-extension.sh` / `run-matrix.sh --pilot` 的契约行为（fail-fast 聚合报告、入口解析顺序与优先级、先导门调用集合）由 `test/e2e/skills/bench-run/smoke.test.sh` 覆盖——纯 bash + stub 驱动，不启动 pi、不调用 LLM：
>
> ```bash
> bash test/e2e/scripts/run-e2e.sh --skill bench-run
> ```

## 快速开始

```bash
# 1. 冒烟测试（mock-llm，不烧钱、不需 --model）：验证骨架全链路 + verify.sh 能正确判 FAIL
bash bench/smoke-test.sh

# 2. 查你本机已配置的模型（选一个作为 --model）
pi --list-models

# 3. 真实评测：无插件 vs 单插件配对（必须显式 --model，bench 不再有隐式默认模型）
bash bench/run-matrix.sh \
  --tasks scc-bounded-memory-spilling \
  --configs none,plugin-truncated-tool \
  --reps 1 \
  --model deepseek/deepseek-v4-flash

# 4. 查看配对结果（<run-id> 在启动输出的 RUN_ID=... 或 manifest.json 里；用 bench-status.sh 可查）
cat bench/results/<run-id>/analysis-summary.json
```

> **`--model` 是必填项**：`run-matrix.sh` 不再有隐式默认模型（旧默认 `cli-proxy-api/deepseek-v4-flash` 已失效），启动时会 preflight 校验模型存在于 `~/.pi/agent/models-store.json`，不存在则在跑任何 cell 之前报错并列出可用模型。冒烟测试不用 `--model`——它由 `smoke-test.sh` 自动注入 `mock-llm/mock-model-1`。

## 配置臂（config）

臂清单与每个臂的**触发工具名**登记在 `bench/arms.json`（臂注册表，单一来源，见 ADR-0057）：

```json
{
	"baseline": ["bash-timeout"],
	"arms": {
		"none": { "triggerTools": [] },
		"plugin-todos": { "triggerTools": ["todo"] },
		"plugin-truncated-tool": { "triggerTools": ["rg"] },
		"plugin-@ff-labs/pi-fff": { "triggerTools": ["ffgrep", "fffind"] }
	}
}
```

- **`baseline`**：两臂公共基座（非被测变量）。`bash-timeout` 是评测环境安全网（防 agent 慢命令如 `find /` 卡死），`none` 与 `plugin-*` 都加载——配对唯一差异仍是被测插件本身。
- **`triggerTools`**：该臂被测插件注册的工具名，用于 `plugin_triggered` 判定。挂在**臂**上而非 `task.json` 上，使任务与插件正交（同一个任务可测多个插件臂，不再需要并集 hack）。`none` 臂为空数组 → 该臂的 `plugin_triggered` 记为 `null`（无目标插件可判定）。
- **`triggerMarker`**：不注册工具、只在请求/系统提示里留下固定标记的插件（如 `smart-context` 的 `smart-context:pack=`）用它判定触发。标记**只认 `role: "system"` 的消息**——工具结果/用户消息里出现同名字面量（例如被测仓库的测试把标记打印出来）不算触发。
- **臂必须有可判定的触发口径**：`triggerTools` 与 `triggerMarker` 都为空的 plugin 臂，`plugin_triggered` 恒为 `null`，`analyze.py` 会把它的配对判为 `invalid-undetermined-triggered`（不可判定，**不**当作「已触发」计入 delta）并告警。`preflight.sh` 对这类臂**直接 fail-fast**（`--configs` 里点名即拒），所以它不该出现在矩阵里；要让该臂产出结论，先补一个触发口径。
- **臂封闭**：`--configs` 里出现未登记的臂即 fail-fast（`preflight.sh` 在启动时一次校完，不会跑到那个 cell 才发现 `plugin not found`）。

双臂统一在 `COMMON_FLAGS` 关闭扩展/技能自动发现（`--no-extensions --no-skills` 等），plugin 臂只经显式 `-e` 加载目标插件。这样 `none` 与 `plugin-*` 的唯一差异就是被测插件本身——若只隔离 none 臂，plugin 臂会读入 `~/.pi/agent/extensions` 全量用户扩展（配对不对称），且目标插件若同时存在于 sync 同步的全局副本，会与 `-e` 副本重复注册（同工具名冲突）导致该臂失效。

| config           | 含义                                                  | 加载方式                                 |
| ---------------- | ----------------------------------------------------- | ---------------------------------------- |
| `none`           | 纯净 Pi 对照（无被测插件）                            | `baseline` + 隔离 flags，无被测插件 `-e` |
| `plugin-<name>`  | 单插件 + 其依赖链                                     | `baseline` + 隔离 flags + `-e <路径>`    |
| `plugin-<a>+<b>` | 多插件（`+` 分隔；多插件臂同样需在 `arms.json` 登记） | `baseline` + 隔离 flags + 逐个 `-e`      |

插件名由 `bench/find-extension.sh` 按序搜索（`run-cell.sh` 与 `preflight.sh` 的臂校验共用同一份，避免两份实现漂移）：

1. 仓库内**源码包**：`extensions/<分类>/<name>/package.json` 的 `pi.extensions[0]`（如 `smart-context` → `./src/index.ts`）。**清单声明即权威**——同时存在根 `index.ts` 时以清单为准；声明了却指向不存在的文件 → `exit 1`，不回落目录
2. `extensions/<分类>/<name>/index.ts`（目录形式）
3. `extensions/<分类>/<name>.ts`（单文件）——本仓库自家插件
4. `test/e2e/helpers/<name>.ts`——测试辅助（mock-llm）
5. `~/.pi/agent/npm/node_modules/<包名>/`——**外部 npm 安装的插件**，同样读 `package.json` 的 `pi.extensions` 入口

### 外部 npm 安装的插件能跑吗 —— 能

- config 臂直接写包名：`plugin-<包名>`。scoped 包名含 `/`（如 `@ff-labs/pi-fff`），`run-matrix.sh` 会把目录段的 `/` 自动转义为 `__`（避免 cell 目录错位），config 写全名即可：

    ```bash
    bash bench/run-matrix.sh --tasks scc-bounded-memory-spilling \
      --configs none,plugin-@ff-labs/pi-fff --reps 3 \
      --model deepseek/deepseek-v4-flash
    ```

- 插件的自身 import 依赖从其所在目录向上查找 `node_modules`（`~/.pi/agent/npm/node_modules`），无需额外安装。
- **前置条件**：被测插件必须有**可判定的触发口径**——注册工具（`triggerTools`）或留下固定标记（`triggerMarker`）；两者都没有时 `plugin_triggered` 恒 `null`，边际价值测不出（`analyze.py` 判 `invalid-undetermined-triggered`）。纯 UI / 纯配置类 npm 插件（不注册工具、也无标记）不适用 bench。

## 任务三件套（task.json）

```json
{
	"slug": "scc-bounded-memory-spilling",
	"repo": "https://github.com/boyter/scc.git",
	"base_ref": "bc2796e",
	"language": "go",
	"agent_timeout_s": 1500,
	"verify_timeout_s": 300
}
```

- 任务**不含**插件信息（`trigger_tools` 已下沉到 `bench/arms.json` 的臂，见 ADR-0057）。
- `repo`：git URL / 本地路径 / `"self"`。`"self"` = 本仓（`bench/` 的父目录），供 `repo-*` / `corpus-*` 这类「测本仓库自己的脚本与插件」的任务使用——写死开发者本机绝对路径会让任务在别人的 clone 里直接不可运行。
- `language`：`preflight.sh` 据此映射工具链依赖（`go → go`、`python → python3`、`typescript → node, npm`、`bash → bash`）。
- `verify.sh` 从任务验收标准推导，输出 `reward_binary` / `reward_partial` / `checks`。
- **`seed/`（可选夹具）**：任务目录下的 `seed/` 会被 `run-cell.sh` 覆盖到 workdir（两臂同享，不破坏配对对称性），并写进 `.git/info/exclude` + 从 `model.patch` 里排除——它**不是**模型对任务的改动。用途是给装配类插件准备仓库级声明（`docs/model-guidance/`）或插件配置（`.pi/extensions-data/<plugin>/config.json`）。
    - seed 里放 `.pi/extensions-data/**` 是被测插件的配置，**必须能提交**：`.gitignore` 的 `.pi` 规则会忽略任意深度的 `.pi`，仓库已在 bench 段加了反向规则 `!bench/tasks/*/seed/.pi/`。新建带 `.pi` seed 的任务后，用 `git add -n bench/tasks/<slug>` 确认那份 config 真在待加列表里——否则任务被 clone 后 seed 覆盖的是空目录，臂拿到内置默认配置且不报错（评测静默失真）。
    - 现有 seed 任务：`scc-guidance` / `superjson-guidance` / `scc-compression` / `repo-budget-gate-c` / `corpus-digest` / `corpus-digest-{15,25,35}`（后四个只差 seed 里 `custom-compaction` 的 `minPercent`）。同上游任务的 `prompt.txt` / `verify.sh` 是刻意复制的（各任务目录要能独立分发）。
    - seed 里放了某个插件的配置，就要求该插件臂**已在 `arms.json` 登记且有触发口径**；否则 preflight 会以「未注册的 config 臂」或「没有触发口径」直接拦下。`custom-compaction` 已在此分支登记（`triggerOnCompaction: true`，判定口径是 session 里出现过 `compaction` 条目），因此它可以带 `.pi/extensions-data/custom-compaction/config.json` 的 seed。

## 双阶段模型路由实验题单

2026-12-17 已完成本地账本口径的真实先导与四题扩跑，结果与限制见 `.scratch/pi-model-router/verification/42-final-summary.md`、机器报告 `.scratch/pi-model-router/verification/42-current-report.json`。

[`router-judgment-tasks.json`](router-judgment-tasks.json) 冻结了 ADR-0169 的正式题单：每题记录完整 checkout SHA、题目三件套 SHA-256、仓库规模、任务开放性和四臂顺序。`repo-extension-resolver` 只用于先导，不进入正式比较。四道正式题覆盖「小／大 × 明确／开放」：开放指需调查现象并自行确定实现路径，不是验收条件模糊；规模只用于分层，不代表难度。

题集冻结前，逐题运行 `bash bench/tasks/<slug>/verify.sh <checkout> <result.json>`：固定基线须得到 `reward_binary=0`，已知正确修复须得到 `1`。先初始化结果为 `{}`，给每次验证独立绝对路径。四臂顺序经过平衡，每个臂在第 1–4 位各出现一次；扩跑不得按观察到的结果重排或换题。

扩跑前运行 `python3 bench/router_judgment_manifest.py --check-bases`：校验四格分层、四臂轮换、题目文件 SHA-256，以及冻结提交是否存在于当前仓库和外部仓库的本地缓存；不启动 Pi、不联网。正式运行仍须核对每臂 checkout 的 HEAD 与题单一致；预检不会代替 checkout 或费用准入。`python3 bench/router_judgment_report.py <各臂 result.json>` 使用同一份清单校验结果归属，不把先导或 mock 计入效果统计。正式付费结果必须传入 `--ledger <budget.sqlite3>`。报告只读账本，以 `[experimentId, task, rep]` 的紧凑 JSON 数组为组键逐臂核对三个阶段的结算；缺账本、未结算或金额不符时拒绝出报告。此核对不替代真实网关账单。正式结果可用 `selectedTier`（实际派发档位）、`poolOutcome`（路由决策结果）和 `stageElapsedMs`（各阶段毫秒）归因；缺失值不记作零，阶段均值同时给出有效样本数。模型变化另区分同档变化、跨档和档位未知，不能把跨档变化归因到池内选模。

先导前可用 `python3 bench/router_judgment_freeze.py --source ~/.pi/agent/extensions-data/pi-model-router --out .scratch/pi-model-router/frozen-inputs` 生成四臂配置、共用评分档案和 SHA-256 清单。快照保留生产判档文案、模型池顺序、有效权重和信号；关闭分类缓存，四臂只在池内选模开关和版本上不同。它针对当前双档 weighted 基线，遇到未识别策略就拒绝，不把授权或凭据复制到产物。先导与扩跑应使用同一份快照，不要临开跑重新生成；本命令不启动 Pi，不能证明实际加载或付费准入。

离线验证入口：`python3 bench/router_judgment_mock.py --out .scratch/pi-model-router/mock-pilot`（输出目录须不存在）。它启动真实 Pi，使用独立 agent 目录和固定 checkout，只向环回 mock 发送判定和执行请求。`summary.json` 汇总各臂的实际派发、验证器结果与模拟费用；各臂目录另存请求摘要、路由决策和 Pi 日志。模拟执行不修改代码，因此验收应判 0；它不衡量模型效果。

判定提示词低成本回放：`python3 bench/router_judgment_prompt_replay.py --out <新目录> --frozen-inputs <冻结快照>` 只启动真实 Jev 的池内判定，不启动执行模型。默认读取 `bench/router-judgment-cases.json` 的三道样例（同一导出请求在单进程/异步仓库上的成对题 + reload 竞态题），按 V1/V2/V3 分别发送一次 `classify`；`weighted` 基线由同一冻结档案本地计算，探针同时记录候选推荐、置信度、低置信度回退原因、最终派发、时延和仓库摘要。每个判定仍经本地账本在发送前预留；样例仓库由 case 内文件在临时目录初始化 Git，结束后清理。输出 `report.json` 与逐 cell `job.json`/`result.json`/`record.json`，用于先筛“提示词是否改变决策”，避免为每个版本重复启动执行模型。

预算账本用整数微美元预留完整四臂，先导与扩跑应共享账本；当前用户确认的上限是四臂合计 `$30`、V1–V3 各 `$10`，先导和对照均计入。按用户要求，预算以 Pi 模型参数文件的费率为准，不要求远端硬限额或外部账单证明；这是本地预算控制，不是远端实扣保证。`bench/router_judgment_pilot.py` 在真实 Pi 的 `classify`/`streamSimple` 调用前通过 `bench/router-judgment-budget-gate.ts` 和 SQLite 账本授权，单次请求模型输出上限 8192 token；本地预留按每次最多 1024 输出 token、输入 token 取请求字节数四分之一加余量估算（沿用 Pi 的 `chars/4` 估算口径，并按目录的缓存读费率与全价输入八分之一取较高值估算），实际用量仍以 Pi 会话 `usage` 结算，缺用量或超预留即停跑；任何实际用量缺失或超出预留都会停跑。离线 mock 已在模拟计费前验证拒绝，真实 preflight 仍需真实工具链检查。

## 模型配置

bench 只**引用** pi 的用户级模型，不新增/不修改模型配置。

- **引用格式**：`--model <provider>/<model-id>`（或环境变量 `BENCH_MODEL`，二者等效），如 `--model deepseek/deepseek-v4-flash`。模型 id 支持 `provider/id` 形态（同 pi 的 `--model`）。
- **必填**：`--model` 无默认值，不传则报错；启动时 preflight 校验模型存在于 models-store，缺失即 fail-fast（不会跑任何 cell 才暴露）。
- **模型来源**：`~/.pi/agent/models-store.json`（pi 维护，格式 `{ provider: { models: [{ id, ... }] } }`）；可用 `pi --list-models` 查看当前已配置的模型，用 pi 的模型管理添加新 provider/model。
- **冒烟模型**：`mock-llm/mock-model-1`——由 `smoke-test.sh` 自动注入到隔离 HOME 的 models-store，**不烧钱、不依赖真实网络/API key**，只验证骨架全链路 + verify.sh 能正确判 FAIL。
- **成本口径**：真实跑直接累加 session jsonl 的 `usage.cost.total`（provider 报告值），**不 hardcode 模型费率**（区别于 pi-fabric 的 GPT-5.6 Sol 硬编码费率）。
- **选型建议**：
    - 先冒烟跑通再上真实，避免烧钱踩骨架/任务资产 bug。
    - 同一轮矩阵内固定一个模型——配对对比的差分才干净；「对比不同模型」不是 bench 的目标。
    - `--thinking` 默认 `low`（省 token + 可复现）；`high` 会显著增加成本。
    - 网络注意：跑前需能 clone 任务 repo（github）。国内网络需代理：`export https_proxy=http://127.0.0.1:7890 http_proxy=http://127.0.0.1:7890`（端口按本机代理）。go 不在 PATH 时：`export PATH="$PATH:/usr/local/go/bin"`。

## 后台运行 + 进度查询 + 断点续跑

真实评测一次要跑 task×config×rep 个 cell，单 cell 最长 `agent_timeout_s`（默认 1500s），整体可达几小时。**建议后台跑 + 查进度**：

```bash
# 后台启动（输出自动 tee 到 results/<run-id>/run.log，无需手动重定向）
nohup bash bench/run-matrix.sh \
  --tasks scc-bounded-memory-spilling \
  --configs none,plugin-truncated-tool \
  --reps 1 \
  --model deepseek/deepseek-v4-flash >/dev/null 2>&1 &

# 启动输出会打印 run-id（RUN_ID=run-YYYYMMDD-HHMMSS），记住它。
# 查进度（不传 run-id 则查最近一次）：
bash bench/bench-status.sh <run-id>            # 结构化进度 + 每个 cell 状态/阶段
bash bench/bench-status.sh <run-id> --log 20   # 追加 run.log 尾部 20 行
```

- **进度落盘**：`results/<run-id>/progress.json`（结构化，含总量/已完成/失败/每个 cell 的 `pending|running|done|failed|skipped` 与阶段 `clone|agent|metrics|verify`）；`bench-status.sh` 读它渲染人类可读进度。
- **run.log**：`run-matrix.sh` 自身 stdout+stderr 全量 tee 到 `results/<run-id>/run.log`，后台跑/日志滚走都能翻。
- **断点续跑**：中断后不想重跑已完成的 cell，用 `--resume <run-id>`。跳过「`result.json` 存在且含 `reward_binary`」的 cell（= 已完成），其余（含中断/残缺的）重跑；**续跑配置（tasks/configs/reps/model/thinking/`max_tokens`/`max_cost_usd`）必须与原 run 完全一致**，否则拒绝（对齐上游 Harbor `job resume` 的严格配置相等语义）——唯一例外是预算上限可以**提高/新增**（见下）。

```bash
bash bench/run-matrix.sh --resume run-20260906-143821 \
  --tasks scc-bounded-memory-spilling --configs none,plugin-truncated-tool \
  --reps 1 --model deepseek/deepseek-v4-flash
```

> 带预算上限的 run 续跑时必须把 `--max-tokens` / `--max-cost-usd` 一并带上（它们记在 `manifest.json` 里，也是严格相等项）；只给上面那五项会被 `exit 2` 拒绝。
>
> 撞过上限停机的 run 想继续，就**抬上限**再 `--resume`（只允许提高/新增，不允许下调或移除）：抬高后 manifest 会被改写，上一轮的停因文件改名保留为 `budget-stop.prev.json`。用原上限续跑会在同一位置立刻再触发（0 进度、`exit 3`）——那是对的，不是 bug。

### 累计预算门禁（`--max-tokens` / `--max-cost-usd`）

一次真实矩阵可能烧掉远超预期的钱，且中断后无法回答「已花多少、还差多少」。两个上限都是可选的安全阀，各自独立生效（互不代偿）：

```bash
bash bench/run-matrix.sh --tasks a,b --configs none,plugin-x --reps 1 \
  --model deepseek/deepseek-v4-flash --max-tokens 2000000 --max-cost-usd 5
```

- **检查时机**：每开一个 cell 之前。已花用量 = 已完成 cell 的 `result.json` 求和；预估 = 已完成 cell 的**最大**单 cell 用量 × **本 pair 还没跑的 cell 数**（含当前这个）。用剩余数而不是 `--configs` 总数：pair 内已经跑完的臂不再重复估，否则总在 pair 中间停机（钱花了、配对不完整、`analyze.py` 又不跑，这一 pair 白烧）。任一上限被估破即停止新增 cell。首个 cell 之前没有任何历史用量可估（预估为 0），所以上限不约束「第一个 cell」。
- **停机产物**：`results/<run-id>/budget-stop.json`（`reason` / `spent_tokens` / `spent_cost_usd` / 两个上限 / 一行说明），未启动的 cell 在 `progress.json` 里标 `skipped`。抬上限续跑时它被改名为 `budget-stop.prev.json`（上一轮的「为什么停过」不被新一轮覆盖）。
- **退出码**：`0` 正常完成；`1` 有 cell 失败；`2` 前置检查或配置校验失败（含续跑配置不一致、上限值非法）；`3` 预算门禁触发。**`exit 3` 时不会跑 `analyze.py`**——半量数据上的 delta / 翻转结论会误导插件去留决策。
- **上限写错不静默降级**：非正整数 / `0` / `1.5` / `abc` 一律 `exit 2`（awk 会把非法数字当 0，闸门会悄悄失效）。
- **已知限制**：残缺（读不出的）`result.json` 不计入已花成本，会**低报**——门禁会在 stderr 告警一次，但上限在这种情况下不保证不被突破（这类 cell 通常会被 `--resume` 重跑）。

### 先导门（`--pilot`）

一轮全量可能烧几小时；先用 `--pilot` 花 ~25min 确认**每个臂都能跑通**，再决定要不要上全量：

```bash
bash bench/run-matrix.sh --tasks a,b --configs none,plugin-x --reps 3 \
  --model deepseek/deepseek-v4-flash --pilot
```

- 跑 **每个臂 × `--tasks` 的第一个任务 × rep0**，然后**停下**（不跑 `analyze.py`——半量数据上的 delta/翻转结论会误导插件去留决策），打印可复制的 `--resume` 命令。
- pilot 与全量**同属一个 run**（`manifest.json` 记录的是全量配置），所以先导已跑的 cell 会被后续 `--resume` 跳过，不重复烧钱。这是 ADR-0031「`--resume` 严格配置相等」逼出的设计：若 pilot 是独立的 `reps=1` run，`reps=3` 的全量无法复用它。
- 有 cell 失败即 `exit 1`（先导门的意义就是拦住明显的环境/资产问题）。

## 会话记录与命名

每个 cell 都是一次独立的 pi 进程，**会话完整保留（不传 `--no-session`）**，用于事后审计/复跑分析：

- 会话显示名 = `--name "bench-test:<task> <config> rep<N>"`（如 `bench-test:scc-bounded-memory-spilling plugin-truncated-tool rep0`），在 pi 会话列表/导出中可直接辨识。
- 会话 jsonl 存于 `cell/session-store/`（pi 写入）并复制到 `cell/session/`（供指标提取）；与 `result.json`、`artifacts/model.patch`、`logs/` 同处 cell 目录——**结果自包含可追溯**，不污染主会话历史（`~/.pi/agent/sessions/`）。
- 如需把某次 bench 会话并入主历史，可将该 cell 的 `session/*.jsonl` 拷入 `~/.pi/agent/sessions/<slug>/`（文件名需符合 pi 命名规则）。

## 度量指标

每个 cell 产出 `result.json`：`reward_binary` / `reward_partial` / `checks`、`combined_total_tokens`（+ fresh/cached/output 分解）、`combined_cost_usd`、`agent_wall_s`、`turns`、`tool_calls`、`patch_bytes`、`plugin_triggered`。

`analyze.py` 输出：每 config 聚合 + 配对边际价值（`paired_none_vs_plugin-*`：解决翻转 McNemar、token/cost delta），并单列 `triggered`/`untriggered` 计数——**未触发的 plugin cell 不混入 delta**（见 ADR-0089）。

报告就是 `results/<run-id>/analysis-summary.json`（同时打印到 stdout 尾部）。示例（1 task × none/plugin × 1 rep）：

```json
{
	"run_dir": "bench/results/run-20260906-143821",
	"per_config": {
		"none": {
			"n": 1,
			"solves": 0,
			"median_tokens": 5200,
			"median_cost": 0.014,
			"triggered": 0,
			"untriggered": 0
		},
		"plugin-truncated-tool": {
			"n": 1,
			"solves": 0,
			"median_tokens": 4100,
			"median_cost": 0.011,
			"triggered": 1,
			"untriggered": 0
		}
	},
	"per_task": {
		"scc-bounded-memory-spilling": {
			"none": { "n": 1, "solves": 0, "median_tokens": 5200 },
			"plugin-truncated-tool": { "n": 1, "solves": 0, "median_tokens": 4100 }
		}
	},
	"paired_none_vs_plugin-truncated-tool": {
		"n_pairs": 1,
		"n_untriggered_excluded": 0,
		"solve_flips_left_only": 0,
		"solve_flips_right_only": 0,
		"mcnemar_p": 1.0,
		"median_token_delta": -1100,
		"median_cost_delta": -0.003
	}
}
```

> 解读：`median_token_delta` / `median_cost_delta` 为负 = 插件省 token/省钱（边际价值为正）；`solve_flips_*` + `mcnemar_p` 看解决率翻转是否显著（小样本多为不显著）；`triggered` 计数判断插件是否真的被 agent 调用（未触发的 plugin cell 不混入 delta，单列 `n_untriggered_excluded`）。

## 跑哪些插件：选型三问 + 适配度

bench 只能量化「装/卸扩展」在**真实 repo 编码任务**上的边际价值（solve / token / cost delta）。新插件是否值得入库评测，先过三问：

| 问                                                                  | 不满足的后果                                                              |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| ① 它注册工具吗（agent 能主动调用）？                                | `plugin_triggered` 恒 `null`，无法区分「插件没用」vs「装了但 agent 不用」 |
| ② 它的价值能在真实编码任务上体现吗？                                | delta ≈ 0，纯烧钱无结论                                                   |
| ③ 能单插件隔离吗（依赖走 node_modules 本地包，或同臂用 `+` 组合）？ | 隔离不干净会污染归因                                                      |

适配度参考（nano 自家插件）：

| 分类                                                                        | 适配度       | 说明                                                                                                                     |
| --------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `accuracy/` 工具增强（truncated-tool `rg`、edit、todos、structured-output） | ★★★ 第一波   | 直接参与编码，solve/token 边际价值最可量化                                                                               |
| `auto/`（loop、git-checkpoint、continue 等）                                | ★★ 视任务    | 长任务编排/自动化在特定形态任务上有可观测 delta                                                                          |
| `context/` `meta/`（smart-context、custom-compaction、preset）              | ★ 谨慎       | 纯上下文/配置类：仅当任务压到该能力（如大上下文压缩）才体现；preset 是用户主动选择、agent 不会「触发」其工具，**不适用** |
| `security/` `tui/`                                                          | ☆ 一般不适用 | 保护类不改变 solve；交互类在 `--print` 非交互模式下无价值                                                                |

第一波建议（accuracy 工具增强，已确认注册工具、可单插件隔离）：

| 插件           | config 臂               | 工具   | 预期信号                         |
| -------------- | ----------------------- | ------ | -------------------------------- |
| truncated-tool | `plugin-truncated-tool` | `rg`   | 有界搜索 → token 节省            |
| edit           | `plugin-edit`           | `edit` | 精准编辑 → 编辑成功率 / 少走弯路 |
| todos          | `plugin-todos`          | `todo` | 长任务规划 → solve 稳定性        |

> 换测插件时：在 `bench/arms.json` 加一个臂（`plugin-<name>` → 该插件注册的工具名）。工具名挂在**臂**上而非任务上，所以同一个任务可以同时测多个插件臂、互不影响（见 ADR-0057）。

## 案例库自动补充（后续阶段）

Pi 会话按 template 生成 `tasks/<slug>/` 三件套 → 冒烟（无/有两臂任一维度出现可观测 delta 才入库）→ 入库。冒烟门槛见 GLOSSARY.md「冒烟门槛」。

## 运行协议（T17）：预算、证据等级、分区、清理

四件事在**开跑前**确定，跑完不再改：

1. **双预算**：`--max-cost-usd` 与 `--max-tokens` 同时给。触及任一即停，`budget-stop.json`
   记录停因；续跑提高上限时旧停因保留为 `budget-stop.prev.json`。
2. **证据等级**：`analyze.py` 从 `manifest.json` 的 `model` 机械判定 `evidence_class`——
   含 `mock` 或缺失 = `implementation`（只能证明链路通），否则 `effect`。mock 结果不得写进效果结论。
3. **题单分区**：`tasks/<task>/task.json` 可写 `"split": "pilot" | "holdout"`。
   `analyze.py` 默认排除 `pilot`（`--include-pilot` 可放开，结论会标 `contains_pilot: true`）；
   未声明 `split` 的按 `unclassified` **计入但告警**——没登记不等于在留出集里。
4. **清理**：`bash bench/clean-run.sh --dry-run --all` 先看清单，再 `--apply`。
   只删 `workdir/`、`session-store/`（可再生成）与 `bench/.cache`；
   `result.json` / `session/*.jsonl` / `logs/` / `artifacts/model.patch` / `manifest.json`
   一律保留，并做证据自检（缺文件会 WARN）。脚本拒绝 `bench/results/` 以外的路径。

## 授权后怎么跑（一次授权 → 一条命令 → 一份可核账的报告）

**先导（T17，约 6 cell，均值 $0.65 / 上界 $5.43）**

```bash
bash bench/run-matrix.sh --configs none,plugin-custom-compaction \
  --tasks scc-guidance --reps 1 \
  --model <强模型 provider/id> \
  --max-cost-usd 6 --max-tokens 20000000
```

**正式对照（T18，28 cell，均值 $3.02 / p95 $6.68 / 绝对上界 $25.31；预注册上界 $30）**

```bash
# A 组：固定方法比时机（两臂都跑 preserve，仅阈值不同 → 用两个 task 目录承载 35%/20% 行）
bash bench/run-matrix.sh --configs plugin-custom-compaction-35,plugin-custom-compaction-20 ...
# B 组：固定阈值比方法（preserve vs default）
# C 组：插件整体 vs 宿主保底（plugin-custom-compaction vs none）
```

跑前必须先做三件事（否则报告不合规）：

1. `tasks/<task>/task.json` 写 `"split": "holdout"`（先导题写 `pilot`）——`analyze.py` 按它机械排除；
2. 把上界写进 `--max-cost-usd` / `--max-tokens`，触及即停并留 `budget-stop.json`；
3. 报告用 [`report-template.md`](report-template.md) 起稿，**八节都不能删**。

跑完先看三个字段再决定结论能不能用：

```bash
python3 bench/analyze.py bench/results/<run-id> | head -6   # evidence_class / split_counts / main_stats_scope
```

## 对比本仓库之外的插件（外部路径）

`bench/find-extension.sh` 的第 0 级支持**绝对路径**，因此可以把外部仓库里的插件直接拉进对照，
不必先安装到 `~/.pi/agent`：

```jsonc
// bench/arms.json
"plugin-bifrost": {
  "plugins": ["/abs/path/to/pi-bifrost"],   // 绝对路径 → 解析其 package.json 的 pi.extensions[0]
  "triggerTools": [],
  "triggerMarker": "bifrost",
  "extensionsData": "arm-data/bifrost"      // 夹具：.pi/bifrost.json → 拷进 workdir 项目层
}
```

两个配套能力：

- **臂级模型覆盖**：臂里写 `"model": "provider/id"` 会覆盖 `--model`（虚拟模型如 `bifrost/auto` 只有
  作为 active model 时插件才会接管）。
- **`plugins: []`**：键存在即权威，表示"这个臂不加载插件"（只做模型覆盖），不再回退到按臂名解析。
- 夹具目录里的 `.pi/<name>.json` 会被拷到 workdir 的项目层（外部插件通常读 `cwd/.pi/<name>.json`），
  `.pi/agent/extensions-data/**` 仍按用户层形状映射到项目层 `extensions-data/**`。

已知坑（实测）：`--model bifrost/auto` 能被 pi 接受，但隔离 HOME 里要先保证池里的物理模型
能解析到（否则 bifrost 会直接以 `no healthy physical model ... resolved 0 available models` 拒绝派发）。
