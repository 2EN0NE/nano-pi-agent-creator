# Agent Notes

## 项目基本原则

### 1. 基础设施改造后，问是否同步 AGENTS.md / README

改 logger、门禁、共享包这类**基础设施**后，问用户是否要把说明写进 `AGENTS.md`/`README.md`；
只加一个展示型辅助模块（不影响其他模块）时，不要擅自往里加说明。

### 2. 完成任务 = 端到端验证过

按变更类型跑：改逻辑 `npm test`；改交互/e2e `CI=true bash test/e2e/scripts/run-e2e.sh --ext <name>`。
测试分两层（`test/vitest/` headless mock 所有 Pi API / `test/e2e/` 真实 Pi 只 mock LLM），
跑法、耗时预算与 `[REVIEW]` 用例的 AI 衡量见 [`test/README.md`](test/README.md) 与技能 `e2e-test`。

**Pi 启动参数**：调试与测试一律加 `--no-session`（不留历史会话）；只有验证会话持久化、
分析 session 树这类确实需要对话记录时才不加。

**不得用 `--no-verify` 跳过 hook**；人工维护前先本地跑通 `format:check` + `typecheck`。

### 3. 未经用户当轮明确要求，不做任何改变 git 状态的操作

用户说的「提交」= git 操作（以中文为主），且**只对最后一轮发言有效**：下一轮只是让改错，
就不要顺手提交。每次改变 git 状态前先与该轮请求对齐要 add 哪些文件（剔除不相干文件与
临时产物），再按技能 `commit` 提交。

### 临时产物与 pi-rewind 可记录性

pi-rewind 只 checkpoint **会话 cwd 内、未被排除**的文件；cwd 外（`/tmp`、`~`、其它 worktree）
既不会被记录也无法 `/rewind` 回滚（ADR-0094「范围边界」）。

1. 想留痕 / 可回滚的产物，一律放项目（cwd）内。
2. 项目内临时目录只用 `.gitignore` 已忽略的（`tmp/`、`temp/`、`.scratch/`）。
3. 跑完即弃且无需回滚的，可放 cwd 外。

## 目录地图与文档指针

常驻只保留四类：一票否决项 / 验证命令 / 本表 / skill 指针（ADR-0119 D2）；找不到的按本表去读，不要在这里堆细节。

| 你在找什么                                        | 去哪读                                                                             |
| ------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 加/改一个扩展；8 个分类怎么分                     | 本文件「扩展分类体系」；参考实现见 `docs/extensions-reference.md`                  |
| 扩展目录结构与共享库包                            | `extensions/meta/pi-config/README.md`、`extensions/meta/pi-logger/`                |
| 写单元/组件测试（headless）                       | `docs/ui/template-ui/tui-headless-testing.md`、`test/README.md`                    |
| 写 e2e（真实 Pi、只 mock LLM）                    | 技能 `e2e-test`、`test/README.md`、`docs/e2e-performance.md`                       |
| TUI 字符白名单 / 边框 / 对齐                      | `docs/ui/template-ui/tui-compliance-checklist.md`、`docs/ui/template-ui/AGENTS.md` |
| TUI 交互模式（入口 / 导航 / 表单 / 键位）         | `docs/ui/template-ui/tui-interaction-patterns.md`                                  |
| 弹框 A-B 类与远端豁免                             | `docs/adr/0068-*.md`                                                               |
| 观察分析类插件的导出四件套                        | `extensions/observability/AGENTS.md`                                               |
| 日志（禁止裸 console）                            | 技能 `pi-logger`                                                                   |
| 会话事实流水（自动推进必须埋点）                  | `docs/adr/0107-*.md`、`extensions/meta/pi-journal/`                                |
| 配置读取（用户级/项目级、锚点）                   | `extensions/meta/pi-config/README.md`                                              |
| 离线打包与离线机安装                              | `docs/offline-deployment.md`                                                       |
| 本地同步 / profile / 退役清单                     | `docs/sync-tool.md`                                                                |
| 这个决定以前做过吗                                | `docs/adr/INDEX.md`（一次 grep 拿编号+状态）                                       |
| 现在必须为真的验收标准                            | `docs/specs/`（`governed-by` 指回 ADR）                                            |
| 写 ADR（编号、模板、墓碑）                        | `docs/adr/TEMPLATE.md`、`npm run adr:new`                                          |
| worktree 隔离开发 / 合并 / 重建                   | 技能 `worktree`                                                                    |
| 发版与 changelog 基线                             | 技能 `update-changelog`                                                            |
| 提交规范                                          | 技能 `commit`                                                                      |
| Pi 源码里读不到的坑（事件时序、`getFlag` 时机等） | `docs/pi-ext-knowledge/`                                                           |

验证：逻辑 `npm test`｜交互/e2e `CI=true bash test/e2e/scripts/run-e2e.sh --ext <n>`｜文档 `lint:adr`+`lint:specs`｜TUI `lint:tui`｜配置 `lint:config:anchor`｜健康度 `node scripts/health.mjs`。

## 扩展开发

Pi 扩展放在 [extensions](extensions) 目录中；修改时请在这里更新。若需要参考内部实现，可查看 `pi-mono`，但不要改动其源码。

### 扩展分类体系

`extensions/` 按功能分为 8 个子目录，新扩展必须归入对应分类，不得放回顶层：

| 目录             | 分类                         | 说明                                                                                                                                                                                                                                                                   |
| ---------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tui/`           | 交互界面                     | 提供终端交互式 UI 的插件（命令面板、选择器、编辑器等）                                                                                                                                                                                                                 |
| `context/`       | 上下文组装                   | 修改/增强/组装 system prompt 或会话上下文的插件                                                                                                                                                                                                                        |
| `security/`      | 审计与安全                   | 提供安全保护、审计、权限控制的插件                                                                                                                                                                                                                                     |
| `auto/`          | 自动化                       | 自动执行任务的插件，无需或少量用户交互                                                                                                                                                                                                                                 |
| `accuracy/`      | 更精准强大信息获取与操作工具 | 增强或替换内置工具，提供更强大/精准的操作能力                                                                                                                                                                                                                          |
| `verification/`  | 验证与评估                   | 代码审查、质量评估、验证检查的插件                                                                                                                                                                                                                                     |
| `observability/` | 观察分析                     | 以观测/分析 pi 自身（插件、工具、skill、会话）的运行与效果为核心目的的插件（如会话用量分析面板、指标采集）                                                                                                                                                             |
| `meta/`          | 元插件                       | 管理其他插件/工具的插件、管理预设配置的插件，以及提供基础服务的插件。注意这里面的插件设计定位是最基础层的，其他插件可以依赖这里面的插件，这里面的插件应避免依赖其他类别的插件。npm install应把这里面的插件变为本地包，其他插件对其的依赖通过包引用，而不是相对路径引用 |

**分类原则：**

- 按插件**核心功能**归类，一个插件只放入一个目录
- 如果插件有多个功能维度，以其主要目的为准
- 新增扩展时，先判断属于哪个分类，创建对应的 `.ts` 文件或目录放入对应子目录
- 不允许直接在 `extensions/` 顶层添加文件（顶层仅保留分类子目录）

**开发示例：**

```bash
# 添加一个新 TUI 插件
touch extensions/tui/my-picker.ts

# 添加一个新的自动化插件（目录形式，带 index.ts）
mkdir -p extensions/auto/my-watcher
touch extensions/auto/my-watcher/index.ts
```

> ⚠️ **注意**：`pi-logger/` 虽然本质是基础设施，但它是作为 Pi 扩展机制实现的，因此归入 `meta/`（元插件）。`pi-rate-limiter/`（限流）和 `control/`（会话控制）属于自动化/特殊场景插件，归入 `auto/`。

**`extensions/observability/` 下每个插件都必须能导出四件套**（`daily.csv` / `breakdown.csv` / `run-meta.json` / `index.html`）：
显式触发、默认零副作用、双层断言。契约见 [`extensions/observability/AGENTS.md`](extensions/observability/AGENTS.md) 与 [ADR-0104](docs/adr/0104-analytics-export-artifacts.md)。

### 扩展的配置文件设计

所有扩展的配置文件采用**标准化双层路径**，由 `@zenone/pi-config` 提供统一访问 API：

```
用户级：~/.pi/agent/extensions-data/<plugin-name>/config.json
项目级：<cwd>/.pi/extensions-data/<plugin-name>/config.json
```

**合并规则**：项目级覆盖用户级，用户级覆盖内置默认值。

所有扩展必须用 `@zenone/pi-config` 的 `createConfigStore<T>()`（双层合并 + 缓存 + 原子写），禁止手写路径拼接与自造 deepMerge。
完整 API 表见 [`extensions/meta/pi-config/README.md`](extensions/meta/pi-config/README.md)。

扩展自带技能放 `skills/<name>/SKILL.md` 并在 `package.json` 的 `pi.skills` 声明（安装式）；运行期贡献（`resources_discover`）是例外。
见 [`docs/extension-authoring.md`](docs/extension-authoring.md)。

快捷键用 `alt` + 插件英文首字母/关联字母；功能多时用二级组合键，一个插件不占太多键。

### preset 策略源与子工具锁定（ADR-0049 / ADR-0071 / ADR-0072）【强制】

`preset` 是 tools / skills / instructions 三个维度的**唯一策略声明者**；`/tools`、`/skills`、`/prompt` 是它的**子工具**（执行臂），三者均由 preset 插件注册（`extensions/meta/preset/`）。硬约束：

- **preset 激活 = 硬约束 + 按维度锁死**（ADR-0049 头部「部分修订（2026-11-01）」注记）。**只有 preset 声明过的维度**才锁定：声明了 `tools` → `/tools` 的写操作**拒绝并告警**；未声明 → 用户可以自由改（**不约束就不锁定**）；`skills` / `instructions` 同理。`model` / `thinking` 维度一旦声明，仍由 `model_select` / `thinking_level_select` 硬回滚。读视图始终可用；要改被锁维度只能通过 `/preset` 编辑/切换，或先清除预设。ADR-0035 的「默认不锁定、偏离仅提示」语义被取代（**激活即锁定**）。
- **无 preset（none）= 不施加任何限制**。三轴回到「无策略」默认：**工具回到默认工具选择**（pi 的 `defaultTools` 解析 ∪ 非内置工具，ADR-0065）、技能不限制、无 preset instructions。清除预设与任何恢复路径（`/reload`、`session_tree`、分支恢复）**不得复活**上一次的约束。
- **tools 白名单是封闭集**。preset 激活且声明了 `tools` 时，运行时新注册的工具（org / MCP 等）一律视为禁用，`/tools` 视图同样显示为**不可用**；要启用须写进该 preset 的 `tools`。
- **preset 不得污染长期工具状态**（ADR-0065）。preset 不持有任何"基础层"快照；`/tools` 手改直接写 pi 的活动集（由 pi 记录），清除/切换 preset 一律复位到**默认工具选择**。任何扩展**不得**从 `pi.getActiveTools()` 反推禁用集（pi 1.4 的装载清单会在扩展 `session_start` 之前恢复，反推必然把上一次 preset 的限制固化）。
- **启动优先级：`--preset` > 目录级策略链 > 会话记忆**（ADR-0072 D4）。cwd 及其祖先目录的 `.agents/preset.jsonc` 组成**策略链**（远 → 近逐层合并，扫到 `/`），存在时**压过会话记忆**（`pi -c` 续会话仍按链），`--preset` 一次性覆盖。链文件与 preset 同义：`tools: []` = 空集（ADR-0071），未注册项忽略但必须可见（横幅 + `log.warn`）。
- **会话恢复只认 preset 状态**。`preset-state` entry 的 `name: null` = 已清除 → 复位到默认工具选择；有 name = 仍激活 → 重放白名单；**无记录 = 不干预** pi（保护 `--no-builtin-tools` / `--tools -name` 等启动修饰）。
- **测试隔离开关 `PI_PRESET_CHAIN`**（ADR-0072「修订」）：`off|0|false|no` 时目录级策略链整条不生效，语义等于
  「该 cwd 没有链文件」（照旧走会话记忆）。**只允许测试 harness 设置**（e2e 的 `pi-home-guard.sh` 与
  vitest 的 `sandbox.ts` / `tui-runner.ts` 已兜默认 `off`）；生产环境设置它等于让已声明的项目策略静默失效
  （**确有链文件被丢弃 → `log.warn` 点名路径**，无链文件才 `log.info`，见 `extensions/meta/preset/index.ts`
  的 `chainDisabledByEnv` 分支）。需要真链的用例显式 `PI_PRESET_CHAIN=on` 且沙箱放在仓库外。
- **限制权只有两个来源：preset 与三个子工具**。其它扩展 / 实验**不得**用 `pi.setActiveTools()` 或写 `disabledTools` 去缩减活动工具集，只能观测/记录；`registerTool` 的动态注册不算限制（属 pi 的基础启用行为，在封闭集 preset 下由 overlay 遮罩）。`tool-range` 实验按 B2：默认只记录，用户显式报名后才按其臂收紧活动集（不落长期状态），preset 激活时退避（ADR-0050 / ADR-0065）。**唯一已登记的例外：org 的自门控**——`/org off` 用 `setActiveTools()` 移出**自己注册的** org 工具（pi 无 `unregisterTool`，这是撤回自有工具的唯一手段；与"限制他人工具"不同型），见 ADR-0065「已知限制」与 ADR-0070 `D11`；该例外与封闭集 preset 叠加时是否真冲突**尚未实测**，降级前必须先补实测。
- **必须有语义级 e2e 保护**（仅"无报错 / 退出码"不算）：① 激活带 `tools` 的 preset 后 `/tools` 视图 == preset 白名单；② 清除 preset 后工具/技能恢复无限制（`bash` 可调用）；③ `/reload` 后不复活已清除的 preset；④ 动态注册工具在激活的封闭集 preset 下不可用；⑤ **resume 复位**：已清除 → 工具回到默认工具选择；仍激活 → 保持白名单（探针 `test/e2e/helpers/tools-probe.ts`）。

> 术语见 `GLOSSARY.md`「preset 预设」节；决策与实现契约见 `docs/adr/0049-preset-hard-policy-source-and-subtool-lock.md`、`docs/adr/0071-preset-tools-empty-array-means-empty-set.md`、`docs/adr/0072-cwd-preset-policy-chain.md`、`docs/adr/0050-active-toolset-ownership-and-restriction-authority.md`；**工具权威与复位语义以 `docs/adr/0065-tool-authority-and-default-tool-selection.md` 为准**（它修正了 0049 的"两层"假设与 0050 的"两个来源"）。

### 测试辅助扩展（跨扩展交互测试）

当测试的扩展需要与其它扩展交互（如 tools.ts 拦截动态注册工具），可编写专用测试辅助扩展。

**约定：** 测试辅助扩展放在 `test/e2e/extensions/<target>/helpers/` 目录下。

e2e 里的 LLM 替身与 `MOCK_LLM_*` 环境变量见 [`test/README.md`](test/README.md)「Mock LLM」。

TUI 用例的写法（`tui_expect_test` / 就绪门 / 收尾两段式）见 [`test/README.md`](test/README.md)「TUI 模式测试」。

### TUI 设计稿归档

带 TUI 的插件在讨论新界面或交互改版时，把低保真设计稿存到 [`docs/ui/`](docs/ui/README.md)，一插件一份主稿。设计稿必须包含**纯文本字符线框**（页面、关键状态、焦点与键位）和**决策原因**（为什么这么设计、舍弃了什么）；明确区分已确认、待定与已实现。按 [`TEMPLATE.md`](docs/ui/template-ui/TEMPLATE.md) 起稿，设计与验收规则查 [`docs/ui/template-ui/AGENTS.md`](docs/ui/template-ui/AGENTS.md) 及其索引。设计稿不替代 ADR 或实现验收。

### TUI 设计约定

**禁双宽 emoji / Unicode 图标**（宽度不确定会撑爆行宽），单宽箭头 `↑↓←→` 例外。
完整清单与替代写法见 [`docs/ui/template-ui/tui-compliance-checklist.md`](docs/ui/template-ui/tui-compliance-checklist.md)；机检 `npm run lint:tui`。

`render()` 返回的每一行都必须 `truncateToWidth(line, width)` 兜底；对齐/截断只用 `visibleWidth`。
细则见 [`docs/ui/template-ui/AGENTS.md`](docs/ui/template-ui/AGENTS.md) §7。

#### 纯横线边框与内容行写法

纯横线范式（ADR-0084）：**顶边框 `── 插件名` + 横线填满、内容行缩进 + `truncateToWidth` 兜底、内部分隔线左右各缩进 1 格、底边框纯横线**。标杆实现见 `extensions/tui/answer.ts`、`quit.ts`、`btw.ts`、`todos/ui/actions.ts` 等（均已迁移）。

- **内容行**：统一 `row = (content) => indent + truncateToWidth(content, W)`，无竖线无 rightPad 对齐计算。
- **特殊场景**：左右分栏两端对齐、多列表格、滚动视口、固定宽居中卡片需各自处理列宽/视口。
- **需加固**：内容含 tab / emoji / 嵌套第三方组件输出时，必须额外 `truncateToWidth` 兜底。
- **口径统一**：对齐/截断只用 `visibleWidth`，禁止混用 `.length`。

完整清单见 [`docs/ui/template-ui/AGENTS.md` 第 7 节](docs/ui/template-ui/AGENTS.md#7-边框与布局) 与 [ADR-0084](docs/adr/0084-tui-visual-spec-completion.md)。

#### 状态栏文本 `|` 前缀约定

`ctx.ui.setStatus(key, text)` 的文本必须以半角 `|` 开头（`| prefix:text`，见 `docs/ui/template-ui/AGENTS.md` §2.1）。widget-wrangler 会在中间人层自动补齐缺失的 `|` 前缀并 `log.warn` 留痕——插件侧仍应主动遵守，不要依赖兜底。

#### 完整 TUI 设计规范

TUI 按三轴正交分类（入口 → 交互模式 → 导航），硬规矩：`Enter` 只进入/编辑、`Space` 才切换、`Esc` 逐级返回。
完整规范见 [`docs/ui/template-ui/AGENTS.md`](docs/ui/template-ui/AGENTS.md)（开发 TUI 前先读），九条交互细则见 [`docs/ui/template-ui/tui-interaction-patterns.md`](docs/ui/template-ui/tui-interaction-patterns.md)；机检 `npm run lint:tui`。

### TUI 测试强制要求 【强制】

**所有涉及 TUI 渲染的开发（新增组件、修改 render()、新增 overlay、修改交互逻辑），必须使用 headless snapshot 测试框架验证，禁止仅依赖人工肉眼检查。**

#### 最低要求

| 场景          | 必须验证                             | 使用工具                                        |
| ------------- | ------------------------------------ | ----------------------------------------------- |
| 新增 TUI 组件 | 渲染输出在 2+ 种宽度下不超宽、不崩溃 | `renderToSnapshot()` + `assertWithinWidth()`    |
| 修改 render() | 变更前后 snapshot diff 符合预期      | `renderToSnapshot()` + `diffSnapshots()`        |
| 新增 overlay  | overlay 可见/hidden 状态均正确合成   | `renderToSnapshot()` + overlay 相关断言         |
| 键盘交互      | 按键后 UI 状态切换正确               | `dispatchInput()` → `renderToSnapshot()` → diff |
| 颜色/主题     | ANSI 颜色代码存在于预期行            | 含 ANSI 的 snapshot 断言                        |

TUI 组件必须过 headless snapshot（`renderToSnapshot` / `assertWithinWidth` / `dispatchInput`），模板见
[`docs/ui/template-ui/tui-headless-testing.md`](docs/ui/template-ui/tui-headless-testing.md)。

#### 例外

以下场景可豁免 headless snapshot 测试，但需在 PR 中说明理由：

- 组件渲染依赖 `pi` 扩展生命周期（如 `ctx.ui.custom()` 内部状态），无法在纯 TUI 环境中复现 → 使用 TuiRunner (node-pty) 替代
- 组件渲染依赖 `@earendil-works/pi-coding-agent` 专有类型，无法在 vitest 中导入 → 使用 TuiRunner 替代

详细用法和 API 参考见 [`docs/ui/template-ui/tui-headless-testing.md`](docs/ui/template-ui/tui-headless-testing.md)。框架源码位于 [`src/tui-testing/`](src/tui-testing/)。

### 确认对话框与远端豁免（ADR-0068）【强制】

**新增弹框先分 A/B 类**：A 类（无人也会自动出现）用 `isAttended(ctx)` 或 selector 的 `unattendedDefault`；B 类（命令/面板主动打开）仍用 `ctx.hasUI`，要开 `ctx.ui.custom` 终端组件时判据是 `ctx.mode === 'tui'`（ADR-0068 D8）。
硬拦截（protected-paths / secret-firewall）不受影响，不要往里加豁免；豁免判定的 cwd 边界与责任分工见 [ADR-0068](docs/adr/0068-remote-mode-confirm-exemption-cwd-scoped.md)。

## 开发Pi插件一些补充信息

> **动态维护策略**：本节 ≤200 行。每次新增知识前先检查已有条目，进行合并与综合。若超限，将最早或最长的条目移入 `docs/pi-ext-knowledge/` 下独立文件并引用。
> 本节内容由 `.pi/skills/extract-pi-knowledge/SKILL.md` 技能从 `~/.pi/agent/sessions/` 会话历史中自动提取分析得到。

以下信息在 Pi 官方文档（`docs/extensions.md`, `docs/compaction.md`）中**没有提及**，需要阅读 agent-session.js 源码才能理解。记录在此以便后续扩展开发一次改对。条目编号沿用历史编号：缺号 = 已下沉到 `docs/pi-ext-knowledge/`（见本节末），或早前已并入相邻条目（4 号并入 3 号）。

### 1. `compact()` 内部事件时序

11 步时序（`abort` → … → `_clearManualCompactionState` → `compaction_end` → `onComplete`）与三条关键结论：
① `compact()` **不断开 agent**；② `session_compact` 里 `sendUserMessage()` 仍**确定性失败**（控制器要到第 9 步才清除，
只能放 `onComplete`）；③ 失败是**静默的**（`emitError` 上报，调用方拿不到返回值）。完整时序、`compaction_end`
不是扩展事件、闭包捕获触发态等细节见 [`docs/pi-ext-knowledge/compact-event-timing.md`](docs/pi-ext-knowledge/compact-event-timing.md)。

`isIdle()` 只在 `agent_settled` 时保证为真（`agent_end` 可能仍为 false）；不要在 `turn_end` 拿它判时机。
时序与三个坑见 `docs/pi-ext-knowledge/pitfalls-and-timing.md`。

### 3. `complete()` 调用全流程注意事项

两处 `@earendil-works/pi-ai` 文档未提的细节：① Auth **只查环境变量**（`getEnvApiKey`），不读 `models.json`/auth storage——必须先用 `ctx.modelRegistry.getApiKeyAndHeaders()` 解析并把 `apiKey`/`headers` 传进 options；② `stopReason: "error"` 时 `Response.errorMessage` 有值，必须读它才拿得到失败原因。

> 代码示例见 [`docs/pi-ext-knowledge/complete-call-flow.md`](docs/pi-ext-knowledge/complete-call-flow.md)。

### 5. `npx pi` vs 全局 `pi` 的 CLI 参数差异

| 二进制                   | `-a`       | `--no-session` | `-e`/`--extension` |
| ------------------------ | ---------- | -------------- | ------------------ |
| `$(which pi)` (全局安装) | ✓          | ✓              | ✓                  |
| `npx pi`                 | 可能不支持 | ✓              | 可能不支持         |

**e2e 测试必须用 `$(which pi)`**，不能用 `npx pi`。

### 8. `/reload` 后状态丢失 — 三种纠正策略

`/reload` 让 jiti 重新加载模块、实例 in-memory 状态全丢。三种纠正：配置存 `extensions-data/<name>/<sessionId>.json`；文件路径用 `os.homedir()` 而非 `import.meta.url`；树状状态用 `pi.appendEntry()` 在 `session_start` 重建。

> 策略对照表、示例代码与事件时序（`session_shutdown` 先、`session_start` 后，旧闭包/定时器全失效）见
> [`docs/pi-ext-knowledge/reload-state-loss.md`](docs/pi-ext-knowledge/reload-state-loss.md)。

### 10. 累加式指标追踪器的 checkpoint 设计模式

累积指标（计数 / Set / 比率）的扩展只靠 `session_shutdown` 保存不够——`/reload` 后 tracker 从 0 开始。要点：导出/导入**原始计数**（非比率）、三个 checkpoint 时机（指标变化 / `turn_end` / 销毁）、`session_start` 恢复。

> 代码骨架、触发条件与反模式见
> [`docs/pi-ext-knowledge/accumulating-metrics-checkpoint.md`](docs/pi-ext-knowledge/accumulating-metrics-checkpoint.md)。

### 14. 内置 bash 工具 timeout 无默认值 + 两条干预路径

`timeout` 参数 **无默认值**；`bash-timeout` 在 `tool_call` 钩子里补默认 300s 兜底。干预内置 bash 只有两条路径、
单个扩展须二选一：**tool_call 钩子注入**（uv、bash-timeout）或 **operations 替换**（sandbox 接管）。
超时语义（进程组 kill、`a | b` 共享超时等）见 [`docs/pi-ext-knowledge/bash-timeout-intervention.md`](docs/pi-ext-knowledge/bash-timeout-intervention.md)。

### 15. 判定模型（classifier）：存在性与准入

Pi 除 chat 外还有两类非对话模型：`classifier`（`bool` / `choice` / `score`，返回概率）与 `image`（生图）；两者**不出现在 `/model`**，只能经 `codemode` 或扩展 API 调用。
**有条目 ≠ 能用**（内置 catalog 多数 classifier 无凭证）：准入先查 `getAvailableOfType('classifier', provider)`，没配就 `return` 走原逻辑（fail-open）；`classify()` 永不 reject，失败只落 `stopReason: "error"`。

> 校验代码、`registerProvider` 接自建判定服务、`models.json` 覆盖 `baseUrl`、坑清单与实测记录见
> [`skills/tooling/pi-classifier-doctor/references/classifier-models.md`](skills/tooling/pi-classifier-doctor/references/classifier-models.md)（原 `docs/pi-ext-knowledge/classifier-models-jev.md`，随技能走以便离线包分发）。
> 「决策模型坏了」的排障入口 = 技能 `pi-classifier-doctor`：`node scripts/probe.mjs` 起真实 pi 进程试打所有 classifier。
> 两个隐形陷阱：① `getAvailableOfType` 只判「凭证能否解析」，**不校验 key 是否还有效**；② 消费方（背书/advisor）都是 fail-open
> → key 被轮换后全程静默，只有真打一次才暴露（详见该技能 §0/§3）。

### 16. `before_agent_start`：`systemPromptOptions` 可变、`systemPrompt` 是懒渲染

`event.systemPrompt` 是 **getter**（每次读取都拿同一个 `systemPromptOptions` 重建），`systemPromptOptions` 是**可变**对象（后注册的 handler 能看到前面的修改）。所以运行时裁剪技能/工具说明只需就地写 `event.systemPromptOptions.skills`，pi 自己渲染并以 **section diff** 增量下发；`return { systemPrompt }` 等价 `forceSystemPrompt`（整段钉死、失去 diff、不利缓存），只留给整段重写场景。两个已知坑：① **就地裁剪 = 改变共享字段语义**——之后读 `options.skills` 的扩展（如 resources-tree 的分母）看到的是「可见集」而非「全量」，要用 `pi.getCommands()`（`source === "skill"`）拿全量；② **force 会整段覆盖 sections**，早于裁剪方的 force 会把未过滤快照钉死，而扩展加载顺序由 `readdirSync` 决定、pi 不排序 → 裁剪方必须自带兜底（见 `skills.ts` 的 `path: options|force|snapshot`）。细节见 [`ADR-0066`](docs/adr/0066-skills-runtime-filtering-via-system-prompt-options.md)。

### 18. 跨包「内容注入」必须走拉取式交接，别赌 handler 顺序

handler 是**按扩展加载顺序串行 await** 的（`dist/core/extensions/runner.js`），顺序由 `readdirSync`
决定：项目 `.pi/extensions/` → 全局 `agentDir/extensions/` → 显式路径，各自目录内按字母序。
离线包把全部扩展装进同一个 `extensions/`（`preset` 排在 `smart-context` 之前），所以

- **不要**「我先写好、等对方来读」：先跑者写、后跑者读只在一种顺序成立，反序时内容**静默丢失**
  （无报错、无日志，只有对方的一行「取不到」）。
- **正确姿势 = 拉取式交接**：载体方在 handler 里 `await api.getX(request)`；被拉取方在**首次被拉取时**
  就地完成本次请求的计算，并记住「本请求已算过」，自己的 handler 随后认领（`claimPulled()`），
  这样同一请求只算一次、两条决策记录不会重复。
- 实例：`smart-context` ↔ `preset/prompt-editor` 的 `__contextAssemblerApi.getGuidance()` /
  `pullModelGuidance()`（[`ADR-0129`](docs/adr/0129-model-guidance-pack-declaration-and-carrier.md) D4）。

### 已下沉条目（编号沿用原编号，正文见 `docs/pi-ext-knowledge/pitfalls-and-timing.md`）

- **2** `isIdle()` 只在 `agent_settled` 时保证为真（`agent_end` 可能仍为 false）；不要在 `turn_end` 拿它判时机。
- **6** 压缩进行中或 streaming 时 `sendUserMessage()` 会抛错：先确认 `ctx.isIdle()`，或带 `deliverAs: 'followUp'` 排队。
- **7** 加载失败三大类（文件未同步 / 依赖未装 / jiti 缓存陈旧）与排查顺序。
- **9** e2e 最常踩的坑：日志看文件不看 stdout、`$(which pi)` 而非 `npx pi`、`CI=true` 注入 mock、`expect` 块必须多行。
- **11** Pi 卡住先比对 `pi -ne`；排查顺序：同步一致性 → `complete()` 错误处理 → jiti 缓存 → 逐扩展排除。
- **12** pi-lab 接入铁律：注册只在 `session_start`，消费方自处理降级。
- **13** fullscreen 默认 + 自定义面板三铁律：行数恒定、`matchesKey`、主视图入口。
- **17** `pi.getFlag()` 工厂期只有默认值（argv 解析晚于扩展加载）：使用点回读，或挪到 `session_start` 之后。

## 分支管理规范

本仓库采用三层分支模型，worktree 按 extensions 子类划分：

```
worktree(特性分支)  --squash-->  dev(集成主干)  --merge-->  main(发布分支)
```

> **agent 并行开发：先读 `worktree` 技能**（源 `extensions/meta/worktree/skills/worktree/`，安装于
> `~/.pi/agent/skills/worktree/`）。三条最容易踩的：① `/worktree` 是 slash command **不是 tool**，agent 只能用
> 等价 git 操作；② 动手前先判是否已在 linked worktree，**不要套娃建 worktree**；③ 禁用 `reset --hard` /
> `clean -fd` / 自动 stash / 擅自 `npm install`，删除前用 `status --ignored` 列出会静默丢失的 `.pi`、`.env*`。
> 另：每个 worktree 的 `.pi` 是独立真目录，dev 变动后需在该 worktree 内 `sync --profile project`。

**不可协商的两条**：`worktree → dev` 用 `git merge --squash`（1 特性 1 提交）；`dev → main` 用 `git merge --no-ff`，**禁止 squash dev → main**（会丢历史导致分叉）。
其余（复用铁律、组操作）见技能 `worktree`。

### ADR：编号与写作

ADR 编号是**全仓共享的自增序号**，各 worktree 看不到彼此的新号——合并前必查撞号：

```bash
ls docs/adr | sed -E 's/^([0-9]{4}).*/\1/' | sort | uniq -d   # 有输出 = 撞号，合并前必须解决
```

新建：`npm run adr:new -- <kebab-slug> "<标题>"`（编号 + 骨架由模板渲染）。
门禁：`npm run lint:adr`（阻塞；含索引一致性）。完整约定（抢号规则、墓碑、写作 7 条、
何时该写 ADR）见 [`docs/adr/README.md`](docs/adr/README.md)。

重建 worktree（销毁并重拉，未提交改动会丢）见技能 `worktree`。

### 发版流程

```bash
# ① 特性开发在 worktree 完成 → 合入 dev（squash，1 特性 1 提交）
git checkout dev && git merge --squash wt/xxx && git commit -m "feat(xxx): 完整特性"

# ② 发版：dev → main（merge --no-ff，dev 不 reset），tag 打在 main 的 merge 提交上并推送
git checkout main && git merge --no-ff dev -m "release: vX.Y.Z" \
  && git tag -a "vX.Y.Z" -m "release: vX.Y.Z" \
  && git push --follow-tags origin main
```

发版提交规范：`release: vX.Y.Z`，CHANGELOG 同步 `## Unreleased` → `## vX.Y.Z (日期)`。

发版 tag（只打 main、只用 annotated、必须推送）与 changelog 基线口径见技能 `update-changelog`。

## 本地同步

本仓库的 extension、skill、theme、prompt 开发使用 `scripts/sync-to-local-pi.ts` 管理同步。

### Profile 架构：全局 vs 项目隔离

本仓库使用两个互斥 Profile 避免 flag/tool 注册冲突：

| Profile        | 目标           | 范围                    | 说明                                               |
| -------------- | -------------- | ----------------------- | -------------------------------------------------- |
| `user-install` | `~/.pi/agent/` | 高成熟度日常插件        | 所有项目共用（selector、pi-logger、安全插件等）    |
| `project`      | `.pi/`         | 项目特定 / 低成熟度插件 | 本项目独有（custom-compaction、resources-tree 等） |

**核心原则**：user-install级别的插件安装应该与其他项目级的 Profile 插件互斥，避免项目里pi启动时重复注册报错。

### 工作要求

- **所有扩展/技能/主题的开发和测试**必须通过该工具管理，禁止手动复制文件到目标目录
- **开发流程**：在源目录编码 → 内联模式同步到测试目录 → 在 Pi 中测试 → 通过后同步到用户目录
- **最终交付**：开发完成后，必须同步到 `~/.pi/agent/`，完成 UAT 测试确认无误
- **Profile 配置**：修改 `scripts/sync-profiles.yaml` 时需保证两个 Profile 的 `extensions` 互斥。新增扩展时：
    - 判断它是否达到全局通用成熟度 → 加入 `user-install` 的 extensions 列表
    - 如果否（项目特定/低成熟度）→ 确保 `user-install` 的 exclude 或列表不包括它
    - 同时在 `project` 的 exclude 中同步更新

同步命令速查（全量 / 单 profile / 内联 / 三种删语义）见 [`docs/sync-tool.md`](docs/sync-tool.md)。

### 离线部署（`scripts/offline.sh` + `scripts/offline/`）

把 pi 运行时 + 本仓库插件体系 + 第三方插件带到**无网、无 sudo 的老 Linux**。
完整手册与「改脚本前必读的 21 条」见 [`docs/offline-deployment.md`](docs/offline-deployment.md)；
决策见 [ADR-0069](docs/adr/0069-offline-bundle-source-install-and-degradation.md)。

```bash
bash scripts/offline.sh pack --arch x64        # 源机打包（需联网），产物在 tmp/offline/
bash install.sh pi-offline-<版本>-x64.tar.gz   # 目标机安装（离线）
bash scripts/offline/e2e.sh                    # 源机预演全流程（改 scripts/offline* 后必跑）
```

## Agent skills

### Issue tracker

本仓的 issue 与 spec 以本地 markdown 形式存放在 `.scratch/<feature>/`（已被 .gitignore，仅存在于本地）。
注意与既有约定区分：`.scratch/<feature>/` 是**持久区**（issue/spec 长期保留），`.scratch/` 下其他路径
仍是"跑完即弃"的临时区。详见 `docs/agents/issue-tracker.md`。

### Triage labels

沿用默认的五个规范角色，标签字符串 = 角色名。详见 `docs/agents/triage-labels.md`。

### Domain docs

单上下文仓库：根目录 `GLOSSARY.md` + `docs/adr/`。详见 `docs/agents/domain.md`。
