# project-subpath-context

**一句话**：按路径方向注入上下文——后代段进工具结果，祖先段进 system prompt（ADR-0152）。
**解决什么**：monorepo 里不同子包有不同约定，一份根 `AGENTS.md` 说不清；`README.md`、`docs/` 这类非默认文件名也需要能配。
**别用它**：它只做追加，不会抑制 pi 原生加载；两段都按「目录内相对路径」匹配，跨目录的关联要自己用规则表达。

按文件访问提取**项目子路径上下文**：当工具访问 cwd 之下的某个文件时，把它所在目录链上的后代
`AGENTS.md`（以及该目录的 `.agents/skills`）取进模型上下文，追加到**那一次的工具结果**里。

> **来源**：fork 自 [`mkusaka/pi-lazy-agents`](https://github.com/mkusaka/pi-lazy-agents) v0.0.3
> （2026-10-29，MIT，原作者 mkusaka；许可证见同目录 `LICENSE`）。改造点见[与原版的差异](#与原版的差异)，
> 决策与权衡见 [ADR-0115](../../../docs/adr/0115-project-subpath-context-and-preset-boundary.md)。
> 本插件不跟随上游：它是一个独立的 vendored fork。

## 为什么需要它

pi 原生只加载 **cwd 及其祖先**的 `AGENTS.md` 与 `.agents/skills`。在分层目录 / monorepo 里，
「`packages/api/` 的规范只对 `packages/api/` 生效」就无法表达——要么把所有分层规范堆进根文件
（每个回合都付全文 token），要么让模型改到某个子包时**不知道该子包的规矩**。

```text
project/
  AGENTS.md                  # pi 加载（本插件刻意跳过，不重复）
  src/AGENTS.md              # 本插件在访问 src/ 下文件时加载
  src/components/AGENTS.md   # 以及这个（父 → 子排序）
  src/components/button.ts
```

## 注入形态

读到 `src/components/button.ts` 时，`src/` 与 `src/components/` 的 `AGENTS.md` 会被追加到**那条工具结果**
的末尾，形如：

```text
<system-reminder type="directory-instructions">
The following project instructions were loaded from directories accessed during this session.
…
<instruction path="src/components/AGENTS.md" scope="src/components/**">
…正文…
</instruction>
</system-reminder>
```

选**工具结果**而不是 system prompt 是为了前缀缓存：每条指令一生只发一次，不会因为新增一个后代文件就
重发整段提示（含根 `AGENTS.md` 的 60KB 量级正文）。

### 祖先段（`ancestorFiles`）

方向相反的第二种载体：沿 **git 仓库根 → cwd**（另加 `~/.pi/agent` 一级，**不外扩到 `/`**）逐级匹配规则，
命中的文件**写进 system prompt 的 `project_context`**。适合「对整棵树恒真、且不常变」的规范
（`README.md`、`docs/**/*.md`）。代价是集合一旦变化，`project_context` 是 section 级 diff，
会连带重发根 `AGENTS.md`；因此实现上做两件事：只 stat 未变文件、集合变化时才通知。

```jsonc
// <cwd>/.pi/extensions-data/project-subpath-context/config.json
{
	"descendantFiles": ["AGENTS.md", "README.md"],
	"ancestorFiles": ["docs/**/*.md"],
}
```

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-logger`
- 软桥接：`@zenone/pi-preset`（缺失即降级）
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/project-subpath-context`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称       | 说明                      |
| ---- | ---------- | ------------------------- |
| 命令 | `/subpath` | 查看/切换项目子路径上下文 |

## 配置

两层，项目级覆盖用户级：

```text
用户级：~/.pi/agent/extensions-data/project-subpath-context/config.json
项目级：<cwd>/.pi/extensions-data/project-subpath-context/config.json
```

| 键                 | 默认            | 说明                                                                        |
| ------------------ | --------------- | --------------------------------------------------------------------------- |
| `enabled`          | `true`          | 整体开关。`false` = 不发现、不注入、不写状态栏                              |
| `tools`            | `["read"]`      | 触发发现的工具。可选 `read` / `edit` / `write`；未知名字被忽略并告警        |
| `maxFileSizeBytes` | `65536`         | 单文件上限；超限跳过（原因码 `too-large`）                                  |
| `descendantFiles`  | `["AGENTS.md"]` | **后代段**有序规则：目录内相对路径，顺序即优先级，支持 `*` / `**`，`!` 被拒 |
| `ancestorFiles`    | `[]`            | **祖先段**有序规则：相对每个祖先目录，语义同上；默认空 = 不重复 pi 的活     |

规则一旦命中就按 **目录深度 → 规则序号 → 路径** 排序拼接；同一文件被多条规则命中时按 realpath 去重，
先命中者胜。

**不可配**的是边界与载体：作用域固定为 cwd 之下、后代段固定进工具结果（祖先段固定进 system prompt 的
`project_context`）、读到改动必定重读。它们是安全/正确性约束而非口味。

改了配置后 `/reload` 生效（`session_start` 时重读，之后走缓存）。

## 命令与状态

- `/subpath` —— TUI 下打开面板（四分区：状态 / 规则 / 已加载 / 跳过·落空），非 TUI 回退文本
- `/subpath on` / `/subpath off` —— 写**用户级**配置的 `enabled`（跨项目偏好）
- `/subpath reload` —— 清空祖先段的通配符列举缓存，下一次请求按磁盘现状重扫
- 状态栏 `| subctx:P↑/D`（ADR-0152「修订」）：`P` = 本轮 system prompt 里父级上下文的份数（pi 原生全局 +
  各级祖先 + 本插件祖先段），`D` = 后代段已加载份数。`↑`/`↓` 表示相对上一轮读数的增减，**持续到下一轮请求
  开始时回落**（不靠定时器）；两者皆 0 或 `/subpath off` 时不显示。首轮读数只是基线，不带箭头；
  `/subpath on` 之后 `P` 要等下一轮请求才有真值（命令面拿不到 system prompt），其间显示 `0`

面板键位：`↑↓` 选择 · `enter` 进入/编辑 · `esc` 返回 · `l` 切 `project`/`user` 层 ·
`←→` 切子页（祖先/后代、文件/技能）· `a`/`d` 增删规则 · `p` 预览正文 · `r` 重扫 · `q` 关闭。
规则页常驻一行来源标注：`本层 N 条 · <另一层> N 条 · 生效自 <层>`（ADR-0152 D6）——列表在本层未声明该键时
展示的是生效值，所以只看列表无法判断「改动有没有落地」。保存后回读三件事并**明确反馈**：全部落地 →
`notify` 成功；规则被净化拒绝（`!`、绝对路径、越界）→ 列出未写入的条目（它们不会进文件）；写入成功但被
另一层同名键覆盖 → 告知「改动当前不生效」。写操作落在**当前层**；`on|off` 例外，恒写用户层。

写操作的边界（避免把另一层的声明固化进本层）：改（`enter`）与删（`d`）只作用于**本层已声明**的列表，
本层未声明该键时拒绝并提示原因（列表显示的是另一层的生效值，改它不是本层的权限）；新增（`a`）在本层未
声明时**只写这一条**（不把另一层的列表一起搬进本层），并提示「本层新建列表、原有生效值不再适用」。
数组是整段替换，把另一层的列表复制进 `user` 层会让它变成所有项目的基线。

## 与原版的差异

| 方面     | 上游 v0.0.3                             | 本插件                                                                                  |
| -------- | --------------------------------------- | --------------------------------------------------------------------------------------- |
| 触发面   | `read` + `edit` + `write` 全开          | 默认只 `read`；`edit`/`write` 可配开                                                    |
| 失败处置 | `edit`/`write` **不论成败**都并入注册表 | 一律**成功才并入**（失败不该让模型以为规范已看过）                                      |
| 后代技能 | 总是注入                                | 服从 preset 的 skills 策略：preset 声明过白名单时**整体不注入**；策略未就绪 fail-closed |
| 配置     | 代码内常量                              | `@zenone/pi-config` 三层合并，三个键可配                                                |
| 日志     | `console.warn`                          | `@zenone/pi-logger`（`log.warn` 只带固定原因码）                                        |
| 可观测   | 无                                      | `/subpath` 清单 + 状态栏 + `log.debug('inject …')`                                      |
| 测试     | bun + `node:test`（585 行）             | vitest（单元）+ 真实 pi e2e（仅 mock LLM）                                              |

## 限制

- **影响下一次推理，不是当前决策**：注入发生在工具结果里，因此作用于模型**看到结果之后**的推理。
  说明「模型为什么这样调用工具」时不适用。
- 后代技能**不注册为 `/skill:name` 命令**，也不与 pi 原生技能清单去重——清单里出现的后代技能只能靠
  `read` 其 `SKILL.md` 来用（沿用上游限制）。
- 后代 `AGENTS.md` **不判 project trust**（与 pi 原生上下文文件同口径，见 pi `docs/security.md`）；
  只有后代技能判 trust。
- 元数据缓存按 `mtime + size`：**同大小且 mtime 未变的改写不会被发现**。
- 压缩（`session_compact`）与会话树导航（`session_tree`）都会清空「已发集合」重发——二者都会改写历史，原先那条工具结果可能已不在当前分支上；进程重启 / 会话替换 / `/reload` 后从空开始。
- 作用域只是**给模型的引导**，不是隔离或沙箱；正文发给了模型服务商。
- 无总 token 预算。非默认文件名可以配（`descendantFiles` / `ancestorFiles`），但**故意不认** pi 的其余候选名
  （`AGENTS.override.md` / `CLAUDE.md`）：它们归 pi 原生加载，插件重复一遍只是白烧 token。
- 读不出的文件保留旧正文并标 `stale`，因此「注册表里有一条但正文是旧的」是合法状态；面板与 `/subpath`
  都会显示原因码。

## 测试

```bash
# 单元（发现 / 边界 / 注册表 / 渲染 / 钩子 / 配置 / 策略）
npx vitest run test/vitest/extensions/project-subpath-context/

# 端到端（真实 pi，只 mock LLM；六个用例 ~15s）
CI=true bash test/e2e/scripts/run-e2e.sh --ext project-subpath-context
```

e2e 的判据是 **mock-llm 实际收到的请求**（`MOCK_LLM_DUMP_PAYLOAD`），不是本插件自己的日志：

| 用例                    | 断言                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| read 后代文件           | 第二次请求里出现 `<instruction path="sub/AGENTS.md"`，且整个会话**恰好一次**                     |
| 读 cwd 之外             | 零注入，日志不含该路径                                                                           |
| 无 preset 策略          | 后代技能名与其 `.agents/skills` 相对路径出现                                                     |
| preset 有 skills 白名单 | 后代技能不出现，上下文文件照常注入                                                               |
| `/subpath`（TUI）       | 列出 `sub/AGENTS.md` 且标记「已发」；空注册表时如实报告                                          |
| 祖先段（ADR-0152 D1）   | `ancestorFiles: ["README.md"]` 时正文出现在 `project_context`，且不出现 `directory-instructions` |
| 祖先段去重（D4）        | `ancestorFiles: ["AGENTS.md"]` 时该正文全请求只出现一次                                          |
| 后代段多份（D2/D3）     | `["AGENTS.md","README.md"]` 两份都进入工具结果，且 AGENTS 的块在 README 之前                     |

`edit`/`write` 触发面**没有** e2e：`MOCK_LLM_TOOL_SCRIPT` 能发 `write`，但要同时断言文件系统副作用与
注册表状态，收益低于成本；该路径由 `test/vitest/extensions/project-subpath-context/hooks.test.ts`
的单元用例覆盖（成功并入 / 失败不并入 / 父目录不存在 / 悬空软链拒绝）。

## 手工验收（UAT）

1. `npx tsx scripts/sync-to-local-pi.ts --profile project`（`project.extensions: '*'`，本插件自动纳入）
2. 在仓库内任意 gitignored 目录（如 `.scratch/<feature>/uat/`，正好在 cwd 之内）放一个
   `AGENTS.md`，内容写一句可识别的口令，例如 `CANARY-UAT-RULE`
3. 启动 `pi`，让它 `read .scratch/<feature>/uat/xxx.ts`
4. 验收 A：`/subpath` 里出现 `…/uat/AGENTS.md` 且标记「已发」
5. 验收 B：让模型复述「你刚看到的这个目录的规范」——它应能说出 `CANARY-UAT-RULE`
6. 验收 C：会话 JSONL 里 `grep -c 'directory-instructions'` 应为注入次数，同文件不会重复
7. 清理：删掉 UAT 目录，`/subpath off` 可临时关闭本插件

## 可观测性

| 想确认什么 | 看哪里                                              |
| ---------- | --------------------------------------------------- |
| 关键动作   | `~/.pi/logs/project-subpath-context_<YYYYMMDD>.log` |

## 已知边界

- 依赖 cwd 与相对路径；用 `cd` 切目录后需要重新装配。
- 与 preset 的 skills 白名单叠加时以交集为准。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 已做边界（pi 原生已承担，本插件不重复）

面板首屏常驻这三条，避免「为什么 `AGENTS.md` 不归你管」的困惑：

| 资源             | pi 原生行为                                               | 本插件                                                             |
| ---------------- | --------------------------------------------------------- | ------------------------------------------------------------------ |
| 上下文文件祖先链 | `/` → cwd，五个固定候选名                                 | 只补**非候选名**（`README.md` 等），按 realpath 去重、只追加不删除 |
| skills 祖先链    | `.agents/skills` 上溯至 git 仓库根，加 `~/.agents/skills` | 只做**后代** `.agents/skills`，且服从 preset 的 skills 策略        |
| prompts / themes | 只有 `~/.pi/agent/<type>` 与 `<cwd>/.pi/<type>` 两级      | **不做**：注册类资源不归本插件                                     |

## 相关 ADR

- [ADR-0152 双段规则与载体分工](../../../docs/adr/0152-subpath-two-scope-context-rules.md)（现行）
- [ADR-0115 后代段与 preset 边界](../../../docs/adr/0115-project-subpath-context-and-preset-boundary.md)（部分被 0152 取代）
- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
