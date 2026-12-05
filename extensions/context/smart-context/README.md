# @zenone/pi-smart-context — 上下文装配器

**一句话**：上下文装配器：按模型与场景选择提示包（guidance pack）并送达。
**解决什么**：不同模型对指令的敏感度不同，同一份系统提示对有的模型是噪音。
**别用它**：它不是压缩：不改写历史消息，只决定“装哪些指导材料”。

**按当前模型（可选叠加任务类型）决定这一次请求该带哪些指导文件，并把它装到位。**

旧身份（模型路由 + 提示压缩）已按 [ADR-0127](../../../docs/adr/0127-context-assembler-identity.md) 降级：
路由本期不做，压缩是默认关闭的独立子能力。

## 它做什么

```text
session_start / model_select / 命令
        │
        ▼
   resolve(ctx.model)          ← 纯函数：不缓存 model_select，不拿旧结果兜底
        │
        ▼
   决策器链：classifier:… → rule      ← 链尾必是 rule（永不失败）
        │
        ▼
   mapping.json → docs/model-guidance/{models,tasks}/*.md
        │  拼接：模型层 + 任务层(实验臂) + default；超预算不截断
        ▼
   送达：prompt-editor 在场 → 组件槽「模型指导」（editable=false）
         不在场 → systemPromptOptions.sections['model_guidance']
        │
        └─ 可选：会话语义预热（静态文件、每 (session,model,pack) 一次）
```

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-journal`、`@zenone/pi-logger`、`@zenone/pi-session-tree`
- 软桥接：`@zenone/pi-lab`、`@zenone/pi-preset`（缺失即降级）
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/smart-context`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称              | 说明                                                              |
| ---- | ----------------- | ----------------------------------------------------------------- |
| 工具 | `recover_context` | 取回被压缩消息的完整原文                                          |
| 命令 | `/smart-context`  | 装配面板（`pin`/`auto`/`on`/`off`/`compression`/`status`/`help`） |
| 帮助 | `?`               | 面板内列出全部子命令；`Enter` 只回填，不执行                      |

## 配置

| 文件                                                       | 作用                                                     |
| ---------------------------------------------------------- | -------------------------------------------------------- |
| `<repoRoot>/.pi/extensions-data/smart-context/config.json` | 装配开关、决策器链、置信度门槛、预热开关、pin、压缩开关  |
| `docs/model-guidance/mapping.json`                         | **唯一真相**：模型/任务/pin 的绑定、预算、`default` 兜底 |
| `docs/model-guidance/*.md`                                 | 指导正文（纯 markdown，无 frontmatter）                  |

预算（[ADR-0129 D2](../../../docs/adr/0129-model-guidance-pack-declaration-and-carrier.md)）：
模型层 ≤4KB、任务层 ≤2KB、拼接 ≤6KB、预热 ≤2KB。**超预算不截断**，按「内容坏了」处理。

## 失败语义

| 类别                                         | 处置                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------- |
| `no-mapping` / `decider-unavailable`         | 「判不出来」→ 回落 `default` 包；未声明 `default` 则不装（计一次并通知）  |
| `validation-timeout`                         | 已选定但校验未在截止时间内完成 → **本请求不装**、不写预热（不换包等结果） |
| `dangling-ref` / `over-budget` / `stale-ref` | 「内容坏了」→ **不装** + 通知（装了半个包比不装更危险）                   |

通知每会话每类一次；状态栏在「非默认包 / 已 pin / 有失败」时显示 `| ctx:…`。

## 命令

```bash
/smart-context              # 打开面板（主视图，master-detail：判定历史 + 配置/开关）
/smart-context status       # 文本状态（非 TUI 环境的回退）
/smart-context pin model/claude
/smart-context auto         # 解除 pin
/smart-context on|off       # 装配总开关（不影响压缩）
/smart-context compression on|off  # 消息与工具结果压缩（独立子能力）
```

## 可插拔决策器

内置三类（[ADR-0128](../../../docs/adr/0128-pluggable-decider-and-fallback-chain.md)）：

| 决策器                       | 依赖                           | 说明                                                                                         |
| ---------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------- |
| `rule`                       | 无                             | 模型家族 → 包；未命中 `default`。降级链收尾环                                                |
| `classifier:<provider>/<id>` | pi 的 `type:'classifier'` 模型 | jev / clef / 本地 GGUF / 自建端点同一路径                                                    |
| `adapter:<id>`               | 外部扩展                       | 经 `globalThis.__contextAssemblerApi.registerDecider()` 注册，必须自报 `cost`/`latency` 画像 |

自训练模型接入**不需要改装配器**：在 `models.json` 声明 `type: "classifier"` 的条目即可
（GGUF 用 `llama-cpp-classify`，自建服务用 `openai-decisions`，或自定义 api 实现 `classify`）。

## 观测

- `pi-lab` 实验 `smart-context/assembly-decider`：**轮次**样本，臂 = 决策器 id；一期只展示
  轮次诊断与护栏，不展示胜出概率（[ADR-0130 D3](../../../docs/adr/0130-assembly-metrics-and-experiments.md)）。
- 主指标分量「全有或全无」：缺任一（如回退信号不可用）→ 只报 `assembly_degraded`。
- 埋点：包变化时一条 `inject` 事实（`pi-journal`）。

## 压缩（子能力，默认关）

压缩流水线与 `recover_context` 工具仍在，但默认关闭；打开方式：
`config.json` 的 `compression.enabled: true`（或 `SMART_CONTEXT_COMPRESSION=1` 临时）。
是否退役由实测 `saved=` 数据决定（见 `.scratch/context-assembler/spec.md` §8）。

## 可观测性

| 想确认什么 | 看哪里                                             |
| ---------- | -------------------------------------------------- |
| 关键动作   | `~/.pi/logs/smart-context_assembly_<YYYYMMDD>.log` |

## 已知边界

- 决策器可插拔，判定错时表现为“该有的指导没出现”。
- 与 preset 的 instructions 维度可能叠加，注意别写重复指令。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
