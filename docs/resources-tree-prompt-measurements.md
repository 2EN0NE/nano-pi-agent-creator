# resources-tree：prompt 组成观测记录

[ADR-0124](adr/0124-resources-tree-prompt-composition-split.md) 的论证材料。ADR 只保留**量级**与口径；
具体字符数、token 数、占比、逐 section 分解**住在这里**——它们会随插件增删、配置和 pi 升级变化，不属于决策。

> **状态：一次性观测，尚未复跑。** 下表来自 2026-11-14 会话的一次手工取数，取数过程当时没有留档，
> 也还没有可复跑的探针（复跑方法见下）。引用这些数字前先看「测量环境」——它描述的是那台机器那一刻的
> 插件集，不是你今天的。

## 测量环境

| 项       | 值                                                                                                               |
| -------- | ---------------------------------------------------------------------------------------------------------------- |
| 会话     | 本机一条真实工作会话（`2026-11-14T08-47-56…`），非合成夹具                                                       |
| pi       | 1.5.x（ADR-0124 的字段名/行号以 1.5.0 为准）                                                                     |
| 工作目录 | 本仓库（`AGENTS.md` 链 + profile 插件集齐全的 cwd）                                                              |
| 取数点   | `context_with_system` 事件的 `messages` 首条 `role:"system"` 消息：`sections` 各键长度 + `toolsAdded` 序列化长度 |

## 分解（2026-11-14）

| 静态项                                            | 字符    | ≈token（chars/4） |
| ------------------------------------------------- | ------- | ----------------- |
| `sections` 合计                                   | 103,392 | ~25.8k            |
| ├ `project_context`（当时面板唯一检测到的）       | 82,827  | ~20.7k            |
| ├ `skills`                                        | 14,017  | ~3.5k             |
| ├ `rules` / `tools` / `docs` / `preamble` / `cwd` | 6,548   | ~1.6k             |
| `toolsAdded`（49 个完整工具声明）                 | 55,890  | ~14k              |

派生量（同一份数据算出，非独立测量）：

- 静态成本 = `sections` + `toolsAdded` = **159,282 字符**；
- `project_context` 占静态成本 **52%**，即当时面板显示的只是约一半；
- 工具声明占静态成本 **35%**，当时的检测覆盖率 **0%**。

## 会话中途的变化（用于否决「冻结首轮快照」）

同一会话中途出现过一条只含 `skills` 一条 delta 的 system 消息，说明静态 section 在会话进行中确实会变。
把它冻结成首轮快照会让「改了 AGENTS.md 却显示旧值」变成新的检测不实——ADR-0124 选项 D 因此被否决。

## 复跑方法

pi 没有内置的请求 payload dump 开关（`PI_*DUMP*` / `PI_DEBUG*` 在 `dist/core/*.js` 下 0 命中），
但**会话 jsonl 里就有结构**：每条 `{"type":"message","message":{"role":"system"}}` 条目带
`sections` 与 `toolsAdded` / `toolsRemoved`。两处关键语义（`diffSystemPromptSections` 与
`getCurrentTools`，pi 1.5.0）决定了**不能照条目逐字累加**：

- `sections` 是**按名覆盖**的补丁（last-wins），值为 `null` 表示该 section **被移除**——不是拼接，也不是跳过；
- 工具是 `toolsAdded` / `toolsRemoved` 两个 delta 列表，当前声明 = 按出现顺序先删后加得出的集合。

因此复跑不需要临时扩展，直接读会话文件、按下列规则重放即可（`~/.pi/agent/sessions/--<encoded-cwd>--/*.jsonl`）：

```python
import json, glob, os
p = max(glob.glob(os.path.expanduser("~/.pi/agent/sessions/--*tool--/*.jsonl")),
        key=os.path.getmtime)
sections, tools = {}, {}
for line in open(p):
    e = json.loads(line)
    m = e.get("message") or {}
    if not isinstance(m, dict) or m.get("role") != "system":
        continue
    for name, value in (m.get("sections") or {}).items():
        if value is None:            # null = 该 section 被移除
            sections.pop(name, None)
        else:
            sections[name] = value  # 覆盖（last-wins），不是拼接
    for tool in m.get("toolsRemoved") or []:
        tools.pop(tool.get("name"), None)
    for tool in m.get("toolsAdded") or []:
        tools[tool.get("name")] = tool
print({k: len(v) for k, v in sections.items()})
print(len(json.dumps(list(tools.values()), ensure_ascii=False)))
```

注意：首轮 `content` 为空串、结构全在 `sections`；后续 delta 条目只含变化的键，**按上面的覆盖/增删规则重放**才是
当前结构（要"请求侧最终值"，用 `getCurrentSystemMessage` / `getCurrentTools` 在运行期取，而不是自己拼 jsonl）。
重放到最后一个 system 条目后的结果才是可对比的值；只打印单条 delta 的长度会把"本轮变了几个字"当成总量。

**旁证（同一次观测）**：会话文件确实普遍带 `"role":"system"` 条目——当时的机器上 `grep -l '"role":"system"' ~/.pi/agent/sessions/*/*.jsonl | wc -l` 得 131，本仓 worktree 5 个。这是随会话历史增长的计数，不是结构尺寸，仅供判断"这条路走不走得通"。

**注意**：若确需运行期探针（例如要拿"请求侧最终值"而不是自己重放 jsonl），它是临时观测工具，不要提交为插件代码；它一旦长期存在就变成第二份「pi 结构解读」，与 ADR-0124 D2 的单一口径冲突。复跑后请更新本文件的「状态」与「测量环境」两段，不要改历史表。
