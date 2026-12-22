# preset 扩展

**一句话**：tools / skills / instructions / model / thinking 的唯一策略声明者。
**解决什么**：想按场景（plan / implement）限制工具与技能时只能靠临时 `--tools` 参数，切来切去还会污染长期状态。
**别用它**：不是权限系统：只对**声明过的维度**生效，未声明即不约束；也不能并行施加两套预设。

定义具名预设（preset），统一切换模型、思考级别、工具集、技能集与 system prompt 指令。

## 来源与优先级

同名 shadow，优先级 `session > project > user`：

| 来源    | 位置                                             | 持久化                          |
| ------- | ------------------------------------------------ | ------------------------------- |
| session | 会话内存（TUI 面板新建）                         | 不持久化，session_shutdown 清空 |
| project | `<cwd>/.pi/extensions-data/preset/config.json`   | 文件                            |
| user    | `~/.pi/agent/extensions-data/preset/config.json` | 文件                            |

没有 config.json 时 preset 列表为空——**但内置默认 preset 例外**：`plan` / `implement` / `raw`
三个默认项由代码内置（`DEFAULT_PRESETS`），文件缺失时**只在内存里兜底**，**不落盘**。

> **契约变更（2026-10-28）**：此前首次启动会在 `session_start` 里把默认项写成用户级
> `config.json`（「读取即写入」副作用）。后果是任何跑 pi 的进程（含 e2e）都会在真实
> `$HOME/.pi/agent/extensions-data/preset/` 留下文件，CI 的严格环境哨兵因此每次判红
> （`+ ~/.pi/agent/extensions-data/preset/config.json`）——`pi-home-guard` 只重定向 pi 内核
> 目录，`extensions-data` 走 `os.homedir()` 不在覆盖范围（ADR-0045 D6 已知盲区）。
> 现在：读取不产生写入；首次**保存**某个 preset 时才落盘，且以 `DEFAULT_PRESETS` 为基底，
> 不会丢掉其它内置项。改动这段请连带跑 `test/vitest/extensions/preset-usage.test.ts`。

内置默认值**刻意不写 `provider`/`model`**：模型是本机环境事实，钉进默认值会让没配该
provider 的机器每次激活都触发陈旧引用告警。要固定模型请在自己的 `config.json` 里覆盖。

## 目录级策略链（ADR-0072）

项目里放一份 `<dir>/.agents/preset.jsonc`，该目录及其子目录启动 pi 时**默认**施加这份策略：

```
仓库/.agents/preset.jsonc         { "tools": ["-write"] }
仓库/pkg/.agents/preset.jsonc     { "tools": ["-bash"] }
仓库/pkg/sub/.agents/preset.jsonc { "tools": ["+grep"], "thinkingLevel": "high" }
cwd = 仓库/pkg/sub
净效果：read,edit,grep（write 与 bash 被上层删掉，grep 由最近层补回）+ thinking=high
```

规则：

- **扫描范围**：cwd 向上**一直到文件系统根**（与 pi 的 AGENTS.md 一致）；每目录至多一个文件。
- **层序**：远 → 近逐层作用在当前结果上（近者优先）。结果只取决于「文件内容 + cwd + 默认工具选择」，
  与目录遍历顺序无关——同样输入永远得到同样结果。
- **启动优先级**：`--preset`（一次性覆盖）> 策略链 > 会话记忆。链存在时**压过会话记忆**，
  所以 `pi -c` 续会话也仍按项目策略；链不写回文件，会话内 `/preset` 切换照旧可用。
- **格式**：JSONC（`//`、`/* */`、尾随逗号）。字段缺失 / `null` = 本层不表态；
  未知顶层字段、非法取值、语法错误一律**不影响启动**，但在启动横幅与日志里点名。
- **不可用项**：本机未注册的工具/技能、解析不到的 provider/model 只告警（模型那一对不生效），
  不阻塞启动、不弹交互式修复框。
- **`skills` 修饰项**：`+/-` 只在「当前结果已知」时施加。技能清单要到首次 `before_agent_start`
  才收集，启动时若某层只写修饰项（没有纯名列表）且尚无基线，该层在**启动时**不做判定，并在横幅/日志
  点名「推迟到本会话首个回合补算」；清单就绪后的 `before_agent_start` 会用基线补算并施加，同时补报
  拼错的技能名（封闭集下拼错 = 全部技能失效，必须可见）。纯名列表与 `[]` 不依赖基线，启动即生效。
- **`name` 只是展示名**：只影响状态栏 `| 预设:<展示名>` 与告警文案（缺省时用最近一层目录名）。
  链在会话状态里的身份固定为 `cwd-chain`（保留名，勿用它命名具名 preset）——会话恢复、
  面板比对都不看 `name`，所以链文件删掉后不会被同名 preset 顶替。
- **可见性**：TUI 启动横幅列出「每个生效文件 + 本层贡献 + 净效果」（受 `quietStartup` 控制），
  状态栏常驻来源标记（`| 预设:<展示名>(项目文件)`）；`tools: []` 时状态栏追加 `(工具:空集)`
  （ADR-0071 D4：否则现场表现像「坏了」）。非 TUI 模式只写日志（pi-logger 的 `preset` 级）。
- **只含修饰项的层在启动时物化**：`{"tools":["-write"]}` 的净效果在 `session_start` 就算成一份
  具体名单并作为封闭集 overlay；之后运行时新注册的工具（org/MCP）**不会**自动被纳入，要启用须写进
  策略文件（ADR-0049 R3 的封闭集语义优先）。

**不做**：引用具名 preset（`{"preset":"plan"}`）——具名定义在 `.pi/extensions-data/…`，而 `.pi`
通常被 gitignore，引用会退化成「只在我这台机器有效」，解析失败时还是**静默放宽权限**。
要复用就把那 5 个字段复制过去。

## 字段三态（ADR-0071，`tools` / `skills` 统一）

| 值              | 语义                                                   |
| --------------- | ------------------------------------------------------ |
| 未配置 / `null` | **无规则**：不约束该维度（`tools` 回到默认工具选择）   |
| `[]`（空数组）  | **空集**：没有任何工具 / 技能可用（`skills` 因此全禁） |
| 非空数组        | 白名单（**封闭集**）：运行时新注册的工具一律视为不可用 |

> ⚠️ 与 pi 的 `defaultTools: []` **不同**：pi 的空数组只关掉**内置**工具（扩展工具仍启用），
> preset 的 `[]` 是封闭集，连扩展工具一起禁用。
>
> 历史：`tools: []` 曾表示「不限制」，与 `skills: []` 的「全禁」相反。该语义已作废
> （ADR-0071）——两轴现在只有一种读法。想撤回约束请清除预设，或用 `+name` / 纯名列表。

`tools` 在策略链里还支持 `+name` / `-name` 修饰项（在当前结果上增删），语义与 pi 的
`defaultTools` 逐字一致：纯名列表 = 整体替换，仅修饰项 = 叠加。

## 子工具锁定：按维度

preset 激活期间，**只有它声明过的维度**才锁死（ADR-0049 头部「部分修订（2026-11-01）」注记）：声明了 `tools` → `/tools` 写操作
被拒绝；未声明 → 用户可以自由改（「不约束就不锁定」）。`skills`、`instructions` 同理。

被锁定时 `/tools`、`/skills` 不再只拒绝：给出并列选项「切换到满足要求的预设 / 在当前预设中临时突破 / 取消」，
并说明锁定来源（ADR-0181 D1）。临时突破只作用于本次激活（切换预设 / 清除 / `/reload` / 恢复会话后消失，不落盘），
同一偏好跨 3 个独立会话人工确认后进入治理面板的建议列表，逐项预览确认后才写入项目级 / 用户级配置（D2–D5）。
`/prompt`（instructions 维度）仍是拒绝并告警，不在该机制内。

例外：`model` / `thinking` 维度一旦声明，仍由 `model_select` / `thinking_level_select` 事件**硬回滚**
（内置命令没有前置拦截点）。

## 已知限制（pi 机制，ADR-0049 例外）

- **skills 控制与 `/skill:xxx` 不保证一致**：preset 的 skills overlay 控制技能的可见/可调用状态，
  但 pi 的技能命令展开路径不完全受扩展 enabled 状态约束。**不要求** `/skills` 的控制内容与用户经
  `/skill:xxx` 实际可达的内容一致。
- **动态工具遮罩对当轮 system prompt 可能滞后一轮**：`tools.ts` 在 `before_agent_start` 内遮蔽运行时
  新注册的工具，但该事件在各扩展间共享事件开始时的快照；同轮由其它扩展重建 system prompt 时，被遮蔽
  工具的描述可能残留一次，下一轮收敛。工具**调用**层面不滞后（`tool_call` 始终拦截）。

## tool-range 实验报名

`tool-range`（tool-range 实验由 `tools.ts` 自持，见 ADR-0050）**默认只观测、不限制**工具集。
要参与实验分流，在**项目级**配置文件 `<cwd>/.pi/extensions-data/tools/config.json` 显式报名：

```json
{ "enableToolRange": true }
```

报名后 `tools.ts` 才会按 `core` / `full` 臂收紧活动集（**不落长期状态**；preset 激活期间实验一律退避）。

## 字段

| 字段            | 说明                                         |
| --------------- | -------------------------------------------- |
| `provider`      | 模型服务商名                                 |
| `model`         | 模型 ID                                      |
| `thinkingLevel` | off/minimal/low/medium/high/xhigh/max        |
| `tools`         | 工具白名单（三态见上；链内支持 `+/-` 修饰）  |
| `skills`        | 技能白名单（三态见上）                       |
| `instructions`  | 追加到 system prompt 的指令（链内远→近拼接） |

## 用法

- `pi --preset plan` — 以 plan 预设启动（一次性覆盖策略链）
- `/preset` — 打开选择面板
- `/preset implement` — 直接切换到 implement 预设
- `/preset governance` — 打开治理面板（偏好建议 / 漂移报告 / 可撤销写入；同名 preset 存在时按 preset 处理）
- `alt+. p` — 打开面板快捷键（降级键 Ctrl+Shift+P）
- `?` — 面板内帮助（列出当前子工具的命令）；`Enter` 只回填命令、不执行。
  `/skills` 列表**没有搜索框**，帮助走 `?`；`/tools`、`/commands` 的列表开了
  `enableSearch`（输入即搜索），`?` 是过滤文字，帮助改走 `F1`（F1 被占用时 footer
  显示静态替代路径）；`/preset` 的编辑态（新建名字 / 编辑字段）让出 `?`（ADR-0144 D3）
- `/tools`、`/skills` 两个列表项**用 `Enter` 或 `Space` 都会切换**（`SettingsList` 内置行为，
  迁移档「固定动作 8」的已知例外，footer 已按实际写 `Enter/Space 启用/停用`）；
  `/commands` 的 `Enter` 是「查看来源」，`/preset` 列表的 `Enter` 是「进详情」（`Space` 才选用）

CLI flag 始终覆盖 preset 值。

## 目录结构

本扩展是「文件夹插件」，聚合 5 个基础子模块（均作为 preset 的基础能力统一注册）：

| 文件               | 职责                                                      |
| ------------------ | --------------------------------------------------------- |
| `index.ts`         | 主入口：preset 面板 + 三级配置 + 策略链接线 + 聚合子模块  |
| `chain.ts`         | 目录级策略链：扫描 + JSONC 解析 + 逐层合并（**纯函数**）  |
| `tools.ts`         | `/tools` 工具管理（`__toolsApi` 供 preset 控制工具）      |
| `skills.ts`        | `/skills` 技能管理（`__skillsApi` 供 preset 控制技能）    |
| `model.ts`         | 模型选择（`__modelApi`，复用内置 ModelSelectorComponent） |
| `commands.ts`      | `/commands` 命令列表（SettingsList 带搜索）               |
| `prompt-editor.ts` | `/prompt` prompt 组装检查与控制                           |

### `model_guidance` 槽位与 `__contextAssemblerApi`（ADR-0129 D4）

`prompt-editor` 额外承载「模型指导」这一外来内容：条目由 **smart-context 装配器**注入，
prompt-editor 只负责送达，因此本文件是**基础设施**，改动前先读 ADR-0129 D4。

- **判据是「装配器是否在场」**（`globalThis.__contextAssemblerApi`），不是「会不会 force」。
- **拉取式交接，与 handler 注册顺序无关**：`pullModelGuidance()` 调用
  `api.getGuidance({provider,id})`——装配器先跑则取它挂好的载荷，prompt-editor 先跑则这次调用
  就地触发该请求的解析（同一请求只解析一次）。**不要**改成同步读一个全局变量。
- **两个载体由 prompt-editor 内部二选一**：会 force（`hasChanges || hasPresetInstructions`）时把
  `{type:'model_guidance', editable:false}` 组件**物理插在** `preset_instructions` 之后、`footer`
  之前（`rebuildPrompt` 不排序，`order` 只用于展示）；不 force 时写
  `options.sections.model_guidance`（保持 section diff，不整段重放）。
- **`editable: false` 是硬约束**：`overrides.components` 会持久化进会话分支，一旦被编辑
  （`ov?.content ?? comp.content`）文本就被永久冻结，切模型后指导不再更新。
- **尊重 `/prompt` 开关**：`model_guidance` 只接受 `enabled` override（`enabled === false` → 不送达）；
  忽略恢复或导入的 `content`，也不得因该无效字段触发 force。

### `__skillsApi` 只读访问器

preset 的 skills 子模块通过 `globalThis.__skillsApi` 对其他扩展暴露只读面（挂 `globalThis`
而非 `pi` 对象，与 `__toolsApi` 对齐，避免 Proxy/freeze）：

| 方法                 | 语义                                                                    |
| -------------------- | ----------------------------------------------------------------------- |
| `isLoaded()`         | 本会话的技能清单是否已收集；`false` 时下面的名单与判据不可信            |
| `getSkillNames()`    | pi 收集到的**全部**技能名                                               |
| `getEnabledSkills()` | 当前**有效**技能名（基础层 ∩ overlay），preset 偏离检测用               |
| `hasSkillsPolicy()`  | preset 是否**声明过** skills 策略（overlay 存在，含尚未应用的 pending） |

`hasSkillsPolicy()` 的判据是「preset 说了话」，**不是**「有效集 ≠ 全量」：用户用 `/skills`
手工关掉几个技能属偏好，不构成策略。消费方据此把运行期才发现的技能（如
`extensions/context/project-subpath-context` 的后代技能）纳入封闭集语义——见
[ADR-0115](../../../docs/adr/0115-project-subpath-context-and-preset-boundary.md) `D4`。

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-journal`、`@zenone/pi-logger`、`@zenone/pi-selector`、`@zenone/pi-state`、`@zenone/pi-tui-helpers`
- 软桥接：`@zenone/pi-lab`、`@zenone/pi-shortcuts`（缺失即降级）

## 接口

| 类型   | 名称                                   | 说明                                |
| ------ | -------------------------------------- | ----------------------------------- |
| 命令   | `/preset`                              | 选择 / 编辑 / 清除预设              |
| 命令   | `/tools`                               | 查看/修改预设的工具维度             |
| 命令   | `/skills`                              | 查看/修改预设的技能维度             |
| 命令   | `/prompt`                              | 查看/修改预设的 instructions 维度   |
| 命令   | `/mode`                                | 临时切换 model + thinking（会话级） |
| 命令   | `/commands`                            | 命令列表（带搜索）                  |
| 快捷键 | leader `p`、`ctrl+shift+p`、leader `e` | leader-key 下编辑 / 切换            |
| flag   | `--preset`                             | 启动时指定预设                      |

## 配置

- 文件：`~/.pi/agent/extensions-data/preset/*.json`（预设库）
- 目录级策略链：`<cwd 及祖先>/.agents/preset.jsonc`
- 键：`tools` / `skills` / `instructions` / `model` / `thinking`（三态：省略=不约束、`[]`=空集、`±name`=增减）

## 可观测性

| 想确认什么                        | 看哪里                                                                                                                                   |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 本次启动施加了什么                | 启动横幅的「净效果」行 + `~/.pi/logs/preset_<YYYYMMDD>.log`                                                                              |
| 谁确认过哪些偏好                  | `~/.pi/agent/extensions-data/preset/preference-evidence.json`（按会话去重、有界）                                                        |
| 自动纠偏过哪些偏离                | 同目录 `drift-events.jsonl`（90 天滚动、容量有界）                                                                                       |
| 临时突破 / 提升 / 撤销 / 停用扩展 | 日志 `preset temporary override` / `preset preference promoted` / `preset governance undo` / `extension disable planned via pi settings` |

## 已知边界

- 激活即锁定声明维度；要改走 `/preset`、先清除，或在 `/tools` `/skills` 里确认「临时突破」（仅本次激活）。
- 偏好提升只由人类在 TUI 逐项确认后写入；漂移归因把「工具提供者」当来源证据而非写者，归因不明时只报告、不给停用按钮（ADR-0181 D6）。
- 与 `tool-range` 实验叠加时退避（ADR-0050）。
- 目录级策略链在测试环境由 `PI_PRESET_CHAIN=off` 关闭。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0049 preset 硬策略](../../../docs/adr/0049-preset-hard-policy-source-and-subtool-lock.md)
- [ADR-0072 目录级策略链](../../../docs/adr/0072-cwd-preset-policy-chain.md)
