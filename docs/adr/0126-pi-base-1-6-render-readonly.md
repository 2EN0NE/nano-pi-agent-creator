# ADR-0126: pi 基座提升到 1.6.0：render() 只读契约、缓存数组与升级验收口径

- 状态：accepted
- 日期：2026-11-24
- 关系：延伸 [`ADR-0063`](0063-pi-version-base-and-latest-probe.md)（D1 两层同版本、D3 显式提交）；上游变更面评估口径沿用 [`ADR-0067`](0067-pi-0.85-to-1.4-change-surface-and-compat.md)
- 术语：见 [`GLOSSARY.md`](../../GLOSSARY.md)「pi 版本基座」节（**基座**、**基座提升**、**基座消费者**）
- 观测与逐条取证：`.scratch/pi-1.6-upgrade/`（`README.md` 破坏面清单、`decisions.md` D1–D9）
- 补充（2026-11-25，路径迁移）：背景所引「先复制再改」示例现见 [TUI 设计规范](../ui/template-ui/AGENTS.md) §4.3。
- 修订（2026-11-28，1.7.0 基座提升）：家族四包 devDependency 由 `1.6.0` 提到 `1.7.0`，D1 的版本号就地更新、判据改为「与当前基座一致」（不写死版本号）。1.7.0 的 Breaking Changes 只有移除安装遥测（`/api/report-install`、`enableInstallTelemetry`、`PI_TELEMETRY`），本仓零引用；`@earendil-works/pi-telemetry` **仍随 1.7.0 发布**，故 D8 类的契约实现（ADR-0113）不受影响。D2–D6 的契约与验收口径不变。
  <<<<<<< HEAD
- 修订（2026-12-05，1.8.0 基座提升）：家族四包 devDependency 由 `1.7.0` 提到 `1.8.0`（`node_modules` 此前仍停在 `1.6.0`，`npm ls` 报 invalid，已随本次 `npm install` 对齐）。1.8.0 的 Breaking Changes 三条**逐条核查后零命中**：① `getShellConfig()` 对 Git Bash 改走 `commandTransport: "env"`（`SHELL_COMMAND_ENV_VAR`）——本仓无 `getShellConfig` 引用，且只在 Windows 生效；② `SessionManager.open(path)` 不传 `sessionDir` 时新会话落到 cwd 默认目录——本仓唯一创建会话的 `worktree` 走 `SessionManager.forkFrom(src, cwd, sessionDir)` 显式传目录，其余 `SessionManager.open` 仅读 `getCwd()`；③ OpenRouter 图片 API `openrouter-images` → `openrouter-chat-images`——仓内零引用。新增能力 `pi.appendUsage()`（`UsageRecord`）为可选：`session-analytics` 已按会话条目的 `usage` 类型通用归桶（读 `kind`），补记账无需改导出层。`pi-agent-core` 的 `.d.ts` 1.7→1.8 无变化，`pi-ai` 主入口 `index.d.ts` 无变化。
  \=======

> > > > > > > wt/observability

## 背景

决策当时（2026-11-24）日常运行的 pi 是 **1.6.0**（`pi --version`、`~/.pi/agent/install/current-version`），而仓库测试基座
（`package.json` devDependencies 的家族四包）钉在 **1.5.0 / pi-telemetry 1.5.2**。按 ADR-0063 D1「类型基座与运行基座必须同版本」，
这是不成立的：任何「只在 1.6 才有」的行为差异，`tsc` 与 e2e 变绿都说明不了任何事。

> **现状（2026-11-28 起）**：两层都已对齐到 **1.7.0**（`pi --version` = 1.7.0，家族四包 devDependency = 1.7.0）。本节其余内容
> 保留为决策当时的历史陈述，用来说明为什么必须同版本；要查当前版本以 `package.json` 与 `pi --version` 为准，不要引用本段数字。

1.5.0 → 1.6.0 的上游 **Breaking Changes 只有一条**，但它打在**所有 TUI 组件**的公共契约上（`.scratch/pi-1.6-upgrade/README.md` 有原文摘录）：

> `render()` now returns `readonly string[]`, and `Container` returns the same cached array while its children are unchanged.
> Extensions that modify render output in place … must copy it first.

这条有两个性质，决定了它不能靠"看一眼类型报错"收工：

1. **类型层只暴露"把 readonly 赋给可变类型"这一类错**；`Container` 返回**同一个数组实例**是运行期事实，类型上看不见。
2. 一旦有人（包括**测试基础设施**）就地改动那个数组，缓存的不是"报错"，而是**被污染的行**——下次「无变化」时把改过的旧行当新内容返回。

本仓对这条契约并非毫无准备：`docs/tui-design-principles.md` §4.3 已写明"先复制再改"的正反例，`npm run lint:tui` 有
render-mutation 检查。缺口在**快照助手与测试断言**这类"不在插件目录里"的消费者。

## 考虑过的选项

- **选项 A（采纳）**：基座钉到 1.6.0；按「类型面 / 运行期契约 / 测试口径」三层清查，逐条留决策记录；
  只对**被 1.6 打破**的地方动代码，其余（既有稳定行为、预先就正确的写法）不动。
- **选项 B**：保持 1.5.x 基座，等下次大改一起升。被否决——基座落后等于测试与用户跑的是两个东西（ADR-0063 D1 的原始理由）；
  且 1.6 的破坏面是一条**运行期契约**，拖越久越多新代码按错误假设写。
- **选项 C**：把全仓 30+ 个 `render(): string[]` 实现统一改成 `readonly string[]` 以示"遵守新契约"。被否决——
  返回新建数组的实现本来就合法（`string[]` 可赋给 `readonly string[]`），统一改是零行为收益的巨量 diff，违反"精准修改"。
- **选项 D**：为快照助手保留 `CURSOR_MARKER`（在 `applyLineResets` 之前自行截获），让旧断言继续成立。被否决——
  上游把光标标记定义为「内部渲染元数据，绝不能进终端输出」，产品代码全仓零处依赖它；为一条 POC 断言保留旁路
  会让助手与上游管线永久分叉。

## 决策

### D1 基座钉到目标版本（现 1.7.0），且提升是一次显式提交

`@earendil-works/{pi-ai,pi-coding-agent,pi-tui,pi-telemetry}` 的 devDependency 精确钉到目标版本（2026-11-28 修订：`1.6.0` → `1.7.0`），`peerDependencies` 的 `*` 不动。
判据：`node_modules` 里家族包版本与运行层 `pi --version` 一致；`npm run typecheck` 零错误；e2e 结果的 `pi_version` **等于当前基座**（不写死版本号）。

### D2 `render()` 的只读性按「描述现状」处理，不做批量改写

凡是**把别人的 render 输出直接返回**的组件，签名放宽为 `readonly string[]`；**自己新建数组**的实现保持 `string[]`。
判据：`Container` 后代的返回类型若能编译通过、且 `npm run lint:tui` 的 render-mutation 规则不报，则契约成立。

### D3 「先复制再改」的边界包含测试基础设施

任何组件之外的就地改写（快照助手、overlay 合成前的后处理、给子组件输出补缩进）必须先复制。
判据：同一 TUI 实例连续两次快照必须逐字节一致；若某处直接改缓存数组，第二次快照会出现重复的 SGR reset 或内容漂移。

### D4 依赖 `CURSOR_MARKER` 的断言按上游新契约重写

上游 1.6 起 `applyLineResets` 会剥掉光标标记（pi 主屏改为在 reset 之前用 `extractCursorPosition()` 取位置）。
本仓不得在产品代码里保留标记以维持旧断言；断言改为「标记不外泄 + 内容仍可见」。
判据：快照输出中不含光标标记；overlay 的可见内容仍出现。

### D5 基座提升的验收 = 类型 + 单测 + 全量 e2e + 环境隔离，缺一不算

四类证据必须同时成立，且**每条 e2e 失败都要被判因**：

1. 类型面零错误——包括测试配置在内（只编生产代码不算）。
2. 全量单测通过。
3. 全量 e2e 通过，且记录里能看出运行层就是目标基座版本、指向真实安装（不能是旧基座跑的绿）。
4. 宣布"通过"的那次运行，**环境隔离哨兵必须为通过**。若哨兵失败而用例零失败，只能记为"用例零失败、隔离未验证"，
   不得以用例数代替哨兵结论——两者失败语义不同：前者是"测的东西不对"，后者是"隔离没生效"。

判据（能区分违反长什么样）：

- 类型面缺失 → 有代码只在旧基座下编过，或根配置根本不覆盖某个子包（见 D6）。
- 判因缺失 → 记录里出现 FAIL，但没有任何"换运行层版本对照"的结论（"既有缺陷 / 并发争用"没有对照证据时同样是未判因）。
- 隔离未过 → 汇总里哨兵计数非零，而记录文字仍写"全绿"。

### D6 类型面验收必须覆盖「自带 tsconfig 的嵌套包」

根配置可以排除子包（npm 风格、自带独立编译配置）。因此"根项目类型检查通过"只能声明根覆盖范围内的代码适配了基座。
判据：这些被排除的包必须**用根 `node_modules` 里的基座类型**单独编译一遍，零错误才算类型面通过；
只因各自的旧 devDependency 版本编过、或干脆没有构建产物，都**不算**证据（后者还会连带掩盖"它到底跑不跑"）。

## 权衡

- **放弃**：把 1.6 新能力（`registerMarkdownTransformer` 的 `messageTypes`、overlay 的 `blocked` 状态上报、
  `captureViewportInput`/鼠标事件）一次性接入。本轮目标是"不冲突"，不是"用满新 API"；这些登记为候选，按需再做。
- **放弃**：为每条 render 调用点加防御性复制。复制是有代价的（每帧多一个数组），只在**真的会就地改**的地方复制。
- **前提失效条件**：如果上游把「`Container` 返回缓存数组」改成返回拷贝，D3 仍然正确但收益消失（多一次无谓复制）；
  如果上游改回"光标标记必须出现在输出里"（例如改为由组件自行定位光标），D4 的判据要跟着反转。
- **前提失效条件**：D5 第 4 条要求"每条 FAIL 换版本对照"，在 FAIL 数量很大时会不划算——届时改为按**失败簇**抽样对照，
  并把抽样口径写进本轮观测文档。

## 后果

- 正向：测试基座与用户运行的 pi 同版本（ADR-0063 D1 重新成立）；`Container` 缓存带来的重复渲染浪费可以白拿，
  且我们不再有"改坏缓存"的隐性炸弹；快照助手与上游主屏走同一条管线（取位置在 reset 之前、标记不进输出）。
- 代价 / 已知限制：升级过程暴露的**既有缺陷**（非 1.6 引起）也必须当场修掉才能让 D5 全绿，否则无法区分"基座问题"与
  "老问题"；本轮因此动了三处与 1.6 无关的地方（sync 工具的 profile 缺键崩溃、两条 e2e 断言的行窗口启发式、
  AGENTS.md 的过时路径断言），它们与本 ADR 的决策无耦合，逐条理由见 `.scratch/pi-1.6-upgrade/decisions.md` D8/D9。
- 代价 / 已知限制：D6 要求的嵌套包单独编译是**手工动作**，没有进 `npm run check`；漏做时会得到"看起来全绿"的
  虚假安全感（本轮实测：6 个包全部编译通过，但此前从未被根 typecheck 覆盖）。
- 代价 / 已知限制：并发执行（`E2E_POOL_SIZE=4`）下个别 TUI 模块会因资源争用假红（本轮实测：worktree 的
  merge 用例、plannotator-tui 的开面板用例，单独跑均全绿）。**判定口径：单跑复现才算红**，这与 `E2E_BUDGET_STRICT`
  的"独占机才严格计时"同源。
- 验证方式：`npm run typecheck` + `npm test` + 全量 e2e（`summary.json` 的 `pi_version` 必须等于当前基座版本）；
  快照缓存污染用"同一实例连续两次快照逐字节相同"验证；光标标记用快照不含标记 + overlay 内容仍在验证。
- 人判项：换一个执行者时，判断"某处是否违反 D2/D3"的依据是——该处是否**改写了别人的返回数组**（含 `super.render()`
  与嵌入组件输出）。只读它、只 spread 它、只 `map` 它，都合法。
