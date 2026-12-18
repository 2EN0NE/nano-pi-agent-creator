# 插件 TUI 迁移待办总表

- 状态：active（规划档，不是契约）；**本表的批次 1–4 已在四个样板整体验收前实施，属对 [SPEC-0003](../specs/0003-tui-interaction-language-pilots.md) C5 的越界，见「与 SPEC-0003 C5 的偏差」**
- 判据来源：[ADR-0139](../adr/0139-pi-extension-design-language.md) D1–D6、[ADR-0140](../adr/0140-ui-decision-model-capability-gates.md) D4、[SPEC-0003](../specs/0003-tui-interaction-language-pilots.md) C1–C8、[SPEC-0004](../specs/0004-tui-interaction-exceptions.md)、[`template-ui/AGENTS.md` §7.3.1](template-ui/AGENTS.md)
- 作用域：`extensions/` 下 **67** 个分发单元全部过一遍；不含 `pi-mono` 源码与第三方扩展

## 怎么读这张表

每个插件只归入一类。判据是「**有没有插件自绘的面板**」，不是「会不会弹东西」：

| 类别                       | 含义                                                                  | 是否进迁移清单 |
| -------------------------- | --------------------------------------------------------------------- | -------------- |
| **已迁移**                 | 已达 C1–C8 并在真实 Pi 验过                                           | 否（回归看护） |
| **A 全量迁移**             | 自绘面板且长期浏览/比对/编辑，或有多步流程                            | 是             |
| **B 有限迁移 / 专项例外**  | 自绘面板但语义特殊（一次性应答、外部 UI、共享底座），换结构得不偿失   | 部分是         |
| **C 不迁移（无自有面板）** | 只用 Pi 原生 `select`/`confirm`/`input`，或只有状态栏、通知、后台动作 | 否             |
| **D 不迁移（非产品代码）** | DEMO 演示、纯库、纯工具                                               | 否             |

**所有类别都仍受总门禁约束**（`lint:tui`、无裸 `console`、状态栏 `\|` 前缀、`matchesKey` 键位解析）。C/D 类不迁面板结构，但**文案与状态词**（加载 / 空 / 失败 / 不可用）仍要跟随统一口径。

## 证据口径

每条的判断都来自代码现状，可复核方式：

- 有无自绘面板：`rg 'ui\.custom\s*[<(]' extensions/<group>/<unit>`
- 挂载与键位：`rg 'showOverlay|ui\.custom' extensions/<group>/<unit>`
- 公开命令：`rg 'registerCommand\(' extensions/<group>/<unit>`
- 判定模型：`rg 'classifier|classify\(|getAvailableOfType' extensions/<group>/<unit>`

**账目**：已迁移 6 + A 类 21 + B 类 3 + C 类 18 + D 类 17 = 65（B 表另有两行指向已迁移插件内部「本次不动结构」的部分，不重复计数；原 B 类第 4 个单元 `auto/git-merge-and-resolve` 于 2026-12 退役、`context/demo-input-transform-streaming` 于 2026-12 退役，见下）。

`extensions/` 现况（65 个单元）：**29** 个用 `ctx.ui.custom` 自绘面板，`tui/btw` 走自己的覆盖层挂载，合计 **30 个 TUI 面**；**19** 个只用 Pi 原语；**16** 个无 UI。30 个 TUI 面中，`meta/selector` 与 `meta/pi-tui-helpers` 是纯库，已迁移 6 个，剩下 **22 个待分类**（A 类 21 + B 类里的 1 个产品单元 `auto/loop`；B 类另 2 个是纯库）。

---

## 一、已迁移（回归看护，不再列入待办）

| 插件                              | 入口                                            | 已落地内容                                                          | 证据                                                   |
| --------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------ |
| `tui/btw`                         | `/btw`、`Alt+g`                                 | 贴底整宽覆盖层、按内容收缩、`F1` 帮助、回填不提交                   | SPEC-0003 C1/C6；`btw.tui.test.ts`；btw e2e 5/5        |
| `observability/session-analytics` | `/session-analytics`                            | 编辑器区内嵌、`?` 帮助、视口键路由                                  | C2/C6；`session-analytics-tool-view.test.ts`；e2e 4/4  |
| `context/custom-compaction`       | `/custom-compaction-setting`、`/custom-compact` | 删除方法三入口同源、编号只解析、`?` 帮助、动作标记                  | C3/C6；policy-ui / write-scope 测试；e2e 20/20         |
| `meta/ui-decision`                | `/ui-decision`                                  | 能力总控、接管标签、空态、保存失败                                  | C4/C7；`ui-decision.test.ts`；e2e                      |
| `auto/org`                        | `/org`                                          | 看板三视角、命令表同源、`?` 帮助、accent 动作标记、成员路由接管标签 | C8；`org-commands` / `org-panel-marks` 测试；e2e 33/33 |
| `security/permission-gate`        | `/permission-gate`                              | 七层级面板、footer 底边框收口、`?` 帮助、模型裁决接管标签           | C8；`two-tab-panel-footer` 测试；e2e 39/39             |

> **部分迁移两个**：`context/custom-compaction` 本批只覆盖「删除方法」相关页签与设置面板，判定模型开关页仍是旧样式（见 B 表）；`security/permission-gate` 的外壳与接管标签已迁，但「确认树」内部交互按 ADR-0125 保持不变（见 B 表）。其余四个为完整迁移。

---

## 二、A 类：全量迁移（21 个）

排序即建议批次；每批做完再开下一批。

### 与 SPEC-0003 C5 的偏差（未决）

[SPEC-0003](../specs/0003-tui-interaction-language-pilots.md) C5 要求「用户确认四个样板前不推广」，其「未达成项」写着「等待样板验收，不启动推广」；[`interaction-language-pilots.md`](interaction-language-pilots.md) 也仍标「样板尚未整体验收」。
本表批次 1–4 的 21 项却已全部实施并勾选，**两者不能同时为真**：

- 已发生的偏差：推广先于样板整体验收。此处如实记录，不再声称「与 C5 一致」。
- 未决事项：由用户裁决「批准确认这批推广（并更新 SPEC 的未达成项）」还是「回退到样板验收之后再继续」。
- 在裁决之前：C5 的旧门禁不退役，样板（btw / session-analytics / custom-compaction / ui-decision）仍需走各自验收。

判据：任何人读这张表都不应得出「样板已验收」的结论；`[无自动保护]` 该约束目前没有自动化检查。

**勾选语义**：批次 1–4 里的 `[x]` 只表示**已实施**，不表示**已验收**——验收以 [SPEC-0003](../specs/0003-tui-interaction-language-pilots.md) C5 与用户裁决为准。在裁决作出前，请读作「已实施・未验收」。

### 批次 1：纯列表 / 开关面板（改动小、收益直接）—— 已实施・**未验收**

- [x] **`context/resources-tree`** — 入口 `/resource-tree`；现「Resource Tree Settings」单页开关清单
    - 组件：`Panel` + `List`（开关行）+ `Empty`（无资源）
    - 关键项：行＝「名字 / 类别 / 是否常驻」，开关用 `Space`、进入用 `Enter`（§3.6 硬规矩）；状态词统一为「已启用 / 已停用 / 不可用」
    - 帮助：命令表只有 `/resource-tree`，`?` 里同时列**面板内键位**（不伪装成命令）
    - 测试：headless 80×24 与 60×20 快照；开关后重开保持（`resources-tree-settings-panel.test.ts` 11 项；面板 8 行固定、`Space` 切换、`Enter` 不切换、`?` 回填）
- [x] **`meta/_widget-wrangler`** — 入口 `/wrangle`；单文件面板，当前**没有** `handleInput`
    - 组件：`Panel` + `List`（widget 行）
    - 关键项：先补键位（`↑↓` 选择、`Space` 显隐、`Esc` 关闭），再谈迁移；空态「没有注册的 widget」
    - 风险：这是中间人层（自动补齐状态栏 `|` 前缀），改动要同步 ADR-0084 §2.1 的兜底说明（`widget-wrangler-panel.test.ts` 13 项：过滤态空格是文字、`Esc` 先清过滤再关闭、过滤态让出 `?`）
- [x] **`meta/pi-logger`** — 入口 `/log`；三处 `ui.custom` 均由 `openListPanel` 承载，是同一向导的三步
    - 组件：`Panel` + `List`（选日志器 / 选级别 / 选保存位置）
    - 关键项：三步是**同一插件的多个面板**，必须共用一套外壳与 footer 文案（同一个 `openListPanel`，不新增命令）
    - 帮助：命令表来自 `commands.ts` 的 `/log` 子命令声明（与 `/log help` 文本同源）；三步都没有文字输入，帮助走 `?`（`pi-logger-panel.test.ts` 6 项：三步共用外壳、行数恒定、`?` 回填 `/log level`、文本帮助同源）
- [x] **`meta/pi-shortcuts`** — 入口 `/shortcuts`；`global` / `shortcuts` 两页 + 编辑器 + 调色板
    - 组件：`Panel` + `List` + `Form`（改键）+ `Result`（冲突裁决）
    - 关键项：冲突提示走 `Result`（成功/失败/不可用三态），别用通知；改键表单要有「清空 / 恢复默认」
    - 专项：leader-key 的分发语义不动，只改呈现（`pi-shortcuts-panel-migration.test.ts` 10 项：`Enter 编辑` accent、结果三态 success/error/warning、列表态 `?` 开帮助、编辑态让出、快捷面板 `?` 被注册时快捷键优先）
- [x] **`tui/custom-rename`** — 入口 `/auto-rename`；现「auto-rename 设置」单页
    - 组件：`Form` + `Result`（试跑命名结果）
    - 关键项：模型参与「起名」，属**建议型**，需按 ADR-0139 的「推荐 / 代处理」区分：起名结果必须可改可弃
    - 模型接管：若接入 `ui-decision` 能力位，则标签需流动彩色；未接入时用文字说明「模型不可用」（`custom-rename-panel-migration.test.ts` 8 项：外壳收口、行数恒定、不可用文字、`?` 回填）
- [x] **`context/smart-context`** — 入口 `/smart-context`；guidance pack 选择（含 `classifier.ts`）
    - 组件：`List`（pack）+ `Detail`（包内容）+ `Empty`（无包）
    - 关键项：已有判定模型调用，需登记 `ui-decision` 能力位并实现 `takeover()`；未登记前只能显示文字状态
    - 风险：它同时是 `before_agent_start` 的装配方（ADR-0066/0129），面板改动不得影响 `pullModelGuidance` 交接（本次只改 render/footer/help，未动交接；`smart-context-panel-migration.test.ts` 6 项 + 既有 panel 17 项）
- [x] **`auto/pi-rate-limiter`** — 入口 `/rate-limit`、`/rate-limit-retry`；限额配置面板
    - 组件：`Form`（限额/窗口）+ `Result`（当前用量）+ `Empty`
    - 关键项：数值输入要有上下界与非法值提示；「重试」是命令等价动作，需 `accent` + 文字（`pi-rate-limiter-panel.test.ts` 7 项：外壳收口、动作标记、`?` 回填、取消兜底；数值上下界写进 `panel.ts` 依赖的外壳与 `index.ts` 的 `numeric` 表；列表主题改用共享 `listThemeWithoutEnglishHint()`，pi-tui 内置英文键位行让空，footer 只剩中文那一行）

### 批次 2：浏览 + 详情（列表 / 详情 / 结果三态）—— 已实施・**未验收**

- [x] **`accuracy/todos`** — 入口 `/todos`；四作用域（`session`/`project`/`global`/`settings`）+ 详情覆盖层 + 搜索 + 编辑
    - 组件：`Panel` + `List` + `Detail` + `Form`（新建/编辑）+ `Empty` + `Confirm`（删除）
    - 关键项：**详情目前是独立 overlay**，按 ADR-0139 D2 应改为编辑器区内嵌二级页（同一面板内 `Esc` 逐级返回）；搜索输入态必须让出 `?`
    - 帮助：命令表 `/todos`；面板内 `Enter`/`Space`/`d` 等键位在帮助里另列
    - 测试：四作用域切换 + 搜索 + 删除确认的快照与动作断言（`todos-panel-migration.test.ts` 8 项：详情改内嵌且行数恒定、显式搜索态让出 `?`、空态保留 footer；旧 overlay 组件与其测试随迁移删除）
- [x] **`tui/files`** — 入口 `/files`、`/diff`、`/changes`；浏览器 + 动作菜单 + diff 视图
    - 组件：`List`（文件）+ `Detail`（diff）+ `Confirm`（打开/编辑前确认）+ `Empty`
    - 关键项：`reveal`/`quicklook`/`open`/`edit` 属于**外部副作用**，需在动作行用文字写清去向；`Esc` 逐级返回不要直接关面板
    - 风险：`toggleTuiOffline` 目前是占位（`set` 空实现），打开外部编辑器时用它暂停渲染；迁移不得把它变成真副作用（本次未触碰；`files-ui-migration.test.ts` 5 项：选择器 `?` 是文字/`F1` 帮助、动作菜单写清外部去向、`Enter 执行所选动作` accent、空态中文）
- [x] **`meta/pi-session-tree`** — 入口 `/custom-session-tree`、`/tree-stats`；`panel.ts` 单面板
    - 组件：`Panel` + `List`（树）+ `Empty`；**`Detail` 二级页尚未实现**（见下方「待定」）
    - 关键项：与 Pi 原生 `/tree` 的边界要在面板首行写清（看结构 vs 切分支）；只读面板，动作分节用 `accent`（首屏已加「只读结构视图；切分支用 /tree」；`?` 帮助在搜索/跳转/范围/标签编辑态让位；`pi-session-tree-panel-migration.test.ts` 4 项 + 既有 245 项）
    - 2026-12 补：边框按规范 §7.1 补齐（`TitleBar('Session Tree · 会话树')` + 纯横线底框 + `footerAboveBottomBorder`；树形 `│` gutter 属 §7.1 保留项）；新增 `j` 定位（块级，见 `ui/transcript-locate.ts`）
    - 待定：§3.2「导航选择【强制 master-detail】」是否适用于本只读结构视图——要么补 `Enter` 二级详情（节点正文 / 元数据 / 可执行动作），要么在此登记为豁免并说明理由（原生 `/tree` 亦无二级页）
- [x] **`observability/pi-time-journal`** — 入口 `/time`；`project` / `projects` / `timeline` 三页
    - 组件：`Panel` + `List` + `Detail`（时间片归因）+ `Empty`
    - 关键项：时间窗口切换沿用统计插件的 `↑↓/←→` 口径，不新造键位；导出类动作本批不做（已接 `?` 帮助；footer 的 `e 导出` 作为 `/time export` 等价动作改 accent；`pi-time-journal-panel-migration.test.ts` 4 项）
- [x] **`verification/ci-watch`** — 入口 `/ci-watch`；运行列表 + 失败日志查看
    - 组件：`List`（运行）+ `Detail`（失败日志，长内容要滚动）+ `Result`
    - 关键项：长日志必须给滚动键并在 footer 声明；跳转 PR / 打开日志属外部副作用，动作行要写清去向（该插件目前**没有**重跑能力，迁移不要顺手新增）——本批只做 help/footer 标记与非交互文本帮助；`ci-watch-panel-migration.test.ts` 3 项（含「帮助里不提重跑」）
- [x] **`tui/plannotator-tui`** — 入口 `/plannotator-tui`；文件选择器 + 外部 Herdr 面板
    - 组件：`List`（候选文件）+ `Empty`
    - 关键项：选择器迁到共享 `List`；**打开后的外部评审面板不在本仓**，不得声称迁移完成；`Esc` 行为要与「已打开外部面板」一致
    - 专项：若要统一外观，需要 ADR 说明「外部 UI 只保证入口一致」（本次只做入口/选择器：顶框带插件名、footer 动作标记、空态中文、`F1` 帮助；Herdr 评审界面不在本仓，未声称迁移；`plannotator-tui-picker-migration.test.ts` 3 项 + 既有 52 项）

### 批次 3：多步流程 / 表单 —— 已实施・**未验收**

- [x] **`auto/cloud-sessions`** — 入口 `/cloud-sessions`；同步路径、镜像、iCloud 对账（3 处 `ui.custom`）
    - 组件：`Panel` + `List`（设备/会话）+ `Form`（配置）+ `Confirm`（覆盖写入）+ `Result` + `Empty`
    - 关键项：三处面板要共用 footer 与状态词；覆盖/删除类必须 `Confirm`，并显示目标路径与设备名
    - 风险：涉外部存储（iCloud/远端），迁移只改呈现，不改同步判定
- [x] **`auto/pi-rewind`** — 入口 `/checkpoint`、`/rewind`；checkpoint 选择器（3 处）
    - 组件：`List`（checkpoint）+ `Detail`（改动清单）+ `Confirm`（回滚）+ `Result`
    - 关键项：回滚是**破坏性**动作，`Confirm` 必须写明范围（会话 cwd 内、未被排除）与不可撤销；`restore-mode` 选择用 `List` 不新造交互
    - 专项：ADR-0094 的范围边界文案要在面板内可见（本次落到选择器头部说明与中文提示行）
    - 证据：`pi-rewind-panel-migration.test.ts` 6 项 + 既有 `pi-rewind-tui.test.ts` 同步中文化；两个回退选择器合并为一个构造器（原先逐字重复），顶框 `── pi-rewind · 回退检查点`、footer `Enter 选择` accent、`?` 帮助同源；存储选择器页脚位置由 `footerIndex` 暴露，避免提示注到边框
- [x] **`verification/review`** — 入口 `/review`、`/end-review`；profile → target → 执行（5 处 `ui.custom`）
    - 组件：`List`（profile）+ `Form`（目标）+ `Result`（结论）+ `Empty`
    - 关键项：五处面板现在各写各的，迁移后要共用 `Panel`/`Result`；「结束评审」是命令等价动作
    - 证据：`review-panel-migration.test.ts` 5 项；五处面板统一 `withReviewHelp` 接线（`?`；基准分支/提交选择器搜索常驻 → `F1`）、顶框统一 `review · <上下文>`、footer 统一 `Enter 确认 · ↑↓ 选择 · Esc 返回`；提交选择器「回车选中」等旧文案改 `Enter 选中`；执行中 loader 文案中文化
- [x] **`verification/doc-review`** — 入口 `/doc-review`、`/end-doc-review`；12 个模块（配置、抽取、评分、报告）
    - 组件：`List`（待评审文档）+ `Detail`（问题项）+ `Result`（通过/不通过）
    - 关键项：评分结果必须给「可操作原因」（哪条规则、哪一行），不能只给分数；分页沿用统计口径
    - 证据：`doc-review-panel-migration.test.ts` 3 项 + 既有 240 项；两处面板（向导选择器、分块设置）统一 `?` 帮助、顶框 `doc-review · <上下文>`、footer 动作 accent；非 TUI 回落文本帮助
- [x] **`tui/questionnaire`** — 模型驱动的问卷工具（无公开命令），单选 + 多标签
    - 组件：`Form`（多标签）+ `List`（选项）+ `Confirm`（提交）
    - 关键项：它是**必须应答**流程，`Esc` 语义按请求契约回退（取消 ≠ 同意）；已用共享选择器，迁移需先决定与 `List` 的关系（见第六章）
    - 证据：`questionnaire-panel-migration.test.ts` 2 项 + 既有 6 项；顶框 `── questionnaire`、键位说明全中文、footer 的 `Enter 提交/添加补充` 改 accent；**无公开命令 → 不挂 `?` 帮助**（否则 `Enter` 会把伪命令回填进编辑器），理由记入 README
- [x] **`tui/answer`** — 入口 `/answer`；抽取 + 逐项回答
    - 组件：`Panel` + `Form` + `Result`
    - 关键项：抽取失败要有 `Result` 而不是通知；逐项回答的进度行要固定位置（行数恒定铁律）
    - 证据：`answer-panel-migration.test.ts` 3 项 + 既有 3 项；footer 的 `Enter 下一个` 改强调色、其余键位收进一行；编辑器常驻 → 帮助走 `F1`（`?` 是输入字符），非交互回落文本帮助。**抽取出错仍是 `notify`**（未改成 `Result` 面板）：那需要新的结果面板组件，与本轮「迁移不扩功能」冲突，留待 ADR-0139 的 `Result` 组件落地后统一
- [x] **`meta/pi-lab`** — 入口 `/lab`；`bucket` / `global` 两页 + 实验臂选择 + 反馈
    - 组件：`List` + `Detail`（实验定义 diff）+ `Result`（贝叶斯读数）
    - 关键项：实验涉及随机分配，面板改动不得影响 allocation；读数格式化统一千分位/百分比口径
    - 证据：`pi-lab-panel-migration.test.ts` 4 项 + 既有 181 项（含 `pi-lab-panel.tui.test.ts` 快照）；帮助栏改 `Enter 进入实验/确认` accent + 中文键位（原 `⏎`/`⇧Tab`/`esc`）；`?` 帮助同源；帮助提示注入「帮助栏」而非补白/底框（`footerIndex` 在追加补白前记录）

### 批次 4：策略型大面板（先补 ADR，再动手）—— 已实施・**未验收**

- [x] **`meta/preset`** — 出口 6 个命令（`/commands`、`/mode`、`/preset`、`/prompt`、`/skills`、`/tools`）+ 8 处 `ui.custom`
    - 组件：`Panel` + `List` + `Detail`（来源树）+ `Form`（编辑）+ `Confirm`（删除/锁定）
    - 关键项：① preset 是**唯一策略声明者**（ADR-0049/0065/0071/0072），迁移不得改变锁定语义；② 「编辑即搜索」的输入态必须让出 `?`；③ 会话级新建/编辑/删除才命令化（SPEC-0004 例外）；④ ADR-0065 明确禁止从 `getActiveTools()` 反推
    - 前置：先写 ADR 明确「preset 面板的呈现改造」与「三层策略链展示」的边界，再实施 → 已落 [ADR-0144](../adr/0144-preset-panel-presentation-boundary.md)（D1 只改呈现层 / D2 来源只读 / D3 输入态让位 / D4 会话级例外保留 / D5 帮助同源 / D6 不新造组件）
    - 证据：`preset-panel-migration.test.ts` 12 项 + 既有 185 项；三个子工具面板共用 `presetListPanel()`（`extensions/meta/preset/command-help.ts`：顶框 → 列表 → `panelFooter()` 的「中文键位行 + 底框」，列表主题用 `listThemeWithoutEnglishHint()`，该主题函数住在 `extensions/meta/pi-tui-helpers/helpers.ts`，`/rate-limit` 面板同用），用例**驱动这个生产壳**而不是在测试里复刻接线，断言覆盖「底框上一行必须是中文 footer、帮助提示注在该行、pi-tui 内置英文键位行让空、过滤无命中给中文」；`/tools` `/skills` `/commands` 顶框统一 `preset · …`，帮助键按 ADR-0144 D3 分开：`/skills` 无搜索框 → `?`，`/tools` `/commands` 开了 `enableSearch` → `F1`（用例分别验「`?` 进过滤框 / `?` 开帮助」）、`/preset` 面板 `?`（编辑态让位）与 `Enter 详情` accent、`/prompt` 顶框与页脚、`/mode` 走共享选择器、`model.ts` 用 Pi 原生 `ModelSelectorComponent`（不重造）；状态词 `(active)` → `（已应用）`；锁定语义零改动；`/preset`、`/prompt`、`/mode` 在非 TUI 下回落到同一命令表的文本帮助（`preset.integration.test.ts` 2 项，堵住「声明了命令表却从无文本帮助出口」的死导出）；footer 的启停键按**实际**写 `Enter/Space 启用/停用`（`SettingsList` 的 `tui.select.confirm` 也 `activateItem()`，见固定动作 8 的已知例外），`showMultiSelect` 的多选提示同口径；F1 可达性由 `test/e2e/extensions/tools/tui-expect.smoke.test.sh` 的真实 PTY 用例锁定（见「二·验」末段）
    - **未落地（不计入上面的勾选）**：见下一条独立未勾选项。ADR-0144 D2 落地前面板不能回答「为什么这个工具被锁」，也不得在 README / 本档里声称已可查。
    - **已知欠账（不计入上面的勾选）**：字段编辑（`e`）仍用面板挂载期间的叠加选择器（`showSelect` / `showMultiSelect` / `pickModel`），属 [ADR-0144](../adr/0144-preset-panel-presentation-boundary.md) D6 的例外②，不是「零浏览浮层」。收敛到面板内二级页需另开工单（会动 `editField` 返回契约）。
- [x] **`meta/preset` — ADR-0144 D2（只读「来源」行）** — 已实施
    - 内容：每个维度的面板顶部显示一行**只读**策略来源：`--preset <名>` / `目录链 <路径>` / `会话记忆 · <名>` / `无策略`
    - 边界（ADR-0144 D1/D2 判据）：只读文本；面板内不出现写 `preset.jsonc` / `.agents/preset.jsonc` 的代码路径；不得改 `setActiveTools` / 锁判定 / `preset-state` 写入语义
    - 验收：`preset-panel-migration` 用例断言四种来源文案；`npm run lint:tui` + 既有 preset 语义 e2e（工具/技能/复位探针）
    - 证据：`formatPresetSource()`（`command-help.ts`，纯函数，四种文案含「目录链」无路径时的退化）＋ `presetListPanel` 顶框下恒渲染 `来源：…`（行数不随状态变化）＋ `/preset` 列表页同一行（`currentPresetSource()`）＋ `/prompt`（instructions 维度）顶框下 `策略来源：…`（用「策略来源」是为了不与下方逐组件的 `来源：<文件>` 混淆）；来源经 `setPresetSourceProvider()` 由 `index.ts` 注入，读 `activeSource` / `activeLabel` / `pickChainLayerPath()`（链报告里**真正施加策略的最近一层**——解析失败层与零贡献层会跳过，否则会把用户引到错的文件）；只读判据 = 渲染里不出现编辑/写入入口（断言 `/编辑|写入|保存/` 无命中），链路径**必须**出现（`来源：目录链 ~/.agents/preset.jsonc`）；`preset-panel-migration.test.ts` 18 项（「策略来源行」5 项）＋ `preset.integration.test.ts` 2 项驱动真实工厂，锁住 `setPresetSourceProvider()` 的生产接线（否则壳用例全绿而面板静默显示「无策略」）

---

## 二·验：A 类 21 项的端到端验证记录

每条迁移都以「headless 迁移测试 + 既有回归 + 真实 Pi e2e」三档验证；下表是 2026-12-04 那一轮的 e2e 结果（`CI=true bash test/e2e/scripts/run-e2e.sh --ext <name>`）。

| 单元            | e2e 结果                   | 说明                                                                               |
| --------------- | -------------------------- | ---------------------------------------------------------------------------------- |
| resources-tree  | 3/3 PASS                   |                                                                                    |
| widget-wrangler | 1/1 PASS                   |                                                                                    |
| pi-logger       | 3/3 PASS                   |                                                                                    |
| pi-shortcuts    | 6/6 PASS                   |                                                                                    |
| custom-rename   | 5/5 PASS                   |                                                                                    |
| smart-context   | 7/7 PASS                   |                                                                                    |
| pi-rate-limiter | 3/3 PASS                   |                                                                                    |
| todos           | 9/9 PASS                   | 修了「面板开着却断言 exit 0」的假红：改为 `Todos` 就绪门 + 允许 124                |
| files           | 16/16 PASS                 |                                                                                    |
| pi-session-tree | 5/5 PASS                   |                                                                                    |
| pi-time-journal | 6/6 PASS                   |                                                                                    |
| ci-watch        | 13/13 PASS                 | 修了沙箱只拷 `dist` 而 manifest 指向 `src` 的装载断链                              |
| plannotator-tui | 10/10 PASS                 | 修了我引入的回归：`hasUI===false` 提前返回会跳过 Herdr 面板                        |
| cloud-sessions  | 0 PASS / 3 REVIEW / 1 SKIP | 该套用例是**人工复核**型（需要已配置后端）；面板 chrome 与帮助由 headless 测试覆盖 |
| pi-rewind       | 4/4 PASS                   | 断言从 `Rewind Checkpoints` 改为 `回退检查点`                                      |
| review          | 7/7 PASS                   |                                                                                    |
| doc-review      | 6/6 PASS                   |                                                                                    |
| questionnaire   | 4/4 PASS                   |                                                                                    |
| answer          | 3/3 PASS                   |                                                                                    |
| pi-lab          | 8 PASS / 5 REVIEW          | REVIEW 项是「读数是否符合预期」的人工判断，不是失败                                |
| preset          | 25/25 PASS                 | 断言同步 `preset · 详情` / `已启用工具：` / `状态：不可用（预设封闭集）`           |

同时修了 e2e harness 的两处共用缺陷：`test/e2e/helpers/tui-functions.sh` 现在能解析 `src/index.ts` 布局（cloud-sessions 之前根本没被装载，用例静默 REVIEW）。

**F1 可达性（SPEC-0003 C6）**：`f1HelpAvailable()` 只能证明「没有动作占用 `f1`」，证明不了终端真的把 F1 送到 pi；此前全仓只有 btw 的 e2e 真按过 F1。现在
`test/e2e/extensions/tools/tui-expect.smoke.test.sh` 增加一条用例，用真实 PTY 按 xterm F1（`\033OP`）在 `/tools`（输入态 / `F1` 帮助的代表面）上走完
「打开帮助 → 看到 `Enter 回填` → `Esc` 回面板 → `Esc` 关面板 → 再开 `/preset` 仍可用」。其余 8 处 `input: true` 面板与该面板共用同一段
`withPluginHelp` 接线，故以此为代表面；footer 里的 `F1 帮助` 字样不在 e2e 断言（启动横幅会把面板底部挤出 24 行视口，属渲染裁剪，文案断言归 headless）。

---

## 三、B 类：有限迁移 / 专项例外（3 个单元 + 3 条范围说明）

| 插件                                       | 为什么不是全量迁移                                                                                                                                                                                                                                                             | 允许做的改动                                                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| **`meta/selector`**                        | 它是**共享原语底座**（`showSelect`/`showConfirm`/`showConfirmDestructive`），11 个插件依赖它；ADR-0139 要求「复用 Pi 原语，选择列表走共享 List」，方向是插件向它收敛，不是把它改造成别的东西                                                                                   | 只在第六条那个「List 归属」决定落地后调整对外形态；本期不改交互语义                                     |
| **`meta/pi-tui-helpers`**                  | 纯库（无 `pi` 字段、不被加载），是 `Panel`/边框/帮助的零件提供方                                                                                                                                                                                                               | 按迁移需求补零件；不列入插件清单                                                                        |
| **`auto/loop`**                            | 一次性「条件输入 + 起停确认」，用 `Container` + 共享选择器即可，做成七组件属过度设计                                                                                                                                                                                           | 统一 `Esc` 语义与文案；如接入 `?` 帮助，命令表列 `/loop` 及其三种形态（`tests`/`self`/`custom <条件>`） |
| ~~**`auto/git-merge-and-resolve`**~~       | **2026-12 退役**（不在 66 个单元内）：独有能力只有「`agent_end` 自动 fetch+rebase」，被 `/worktree rebase\|rebase-ff`（ADR-0018）与 `git pull --rebase` 完整覆盖；39 份日志 339 行全是 `enabled=false`；无确认改写历史。墓碑见 `scripts/sync-profiles.yaml` 的 `retiredAssets` | —（已删）                                                                                               |
| **`security/permission-gate` 的确认树**    | 已有 ADR-0125 的倒计时与「到期不继续」语义，且是硬拦截的一部分，不能为统一外观重造                                                                                                                                                                                             | 已在 C8 中完成外壳与接管标签；确认树内部交互**保持不变**                                                |
| **`context/custom-compaction` 的模型开关** | 本批只迁删除方法；开启判定模型属该插件后续批次                                                                                                                                                                                                                                 | 已在 C8/C3 范围外，单独立项                                                                             |
| **`tui/demo-*`、`context/demo-*`**         | 演示用，随时可删                                                                                                                                                                                                                                                               | 不为它们写迁移项                                                                                        |

> 表内标粗的前 3 行是单元，**不进全量迁移**；其余 3 行是范围内但不动结构的说明，不单独计单元。划掉的 `auto/git-merge-and-resolve` 是退役记录，不计入账目。

### B 类收尾进展（2026-12-04）

- [x] **`auto/loop`** — 顶框 `loop · 选择循环预设`、footer `Enter 确认` accent（自截断组件，窄屏折行会把底框挤走）、`?` 帮助（命令表 `loopCommands`）、非交互回落文本帮助；自定义条件的 `ctx.ui.editor` 文案中文化；`Loop compaction failed` → 中文。面板抽成 `loop/panel.ts`（`createLoopPresetPanel` + `withLoopPanelHelp`）以便 headless 断言；中断确认 `Break active loop?` → `中断当前循环？`、状态栏摘要回落 `tests pass/done/custom condition` → `测试全部通过/任务已完成/自定义条件`；证据 `loop-panel-migration.test.ts` 6 项（含 20/24/30/40 窄屏不折行）+ e2e 1/1 PASS
- [x] ~~**`auto/git-merge-and-resolve`**~~ — **已退役删除**（2026-12-04，用户决策）。迁移到新设计语言的改动（顶框/accent/`?` 帮助/状态词）随删除一并作废：判定「保留但收窄」等于再养一份 `/worktree rebase` 的非 worktree 版本，属负资产。删除范围：插件目录、单测 12+3 项、e2e 1 例、`sync-profiles.yaml` 的 exclude 行、`pi-journal` 测试的 writer 名单；墓碑入 `retiredAssets.extensions`。
- [x] **`meta/selector` 的归属** — [ADR-0145](../adr/0145-list-confirm-ownership.md)（状态 `accepted`）：D1 应答 vs 浏览的分工判据、D2 只允许表现层对齐、D3 `pi-tui-helpers` 是 chrome 唯一来源且禁止反向依赖、D4 `selectPanel` 只服务纯选择、D5 新增确认不得自绘。**ADR 通过前不动 `selector` 代码**
- [x] **`meta/selector` 的表现层对齐** — 页脚改 `accent('Enter 确认') + dim(' · 导航键…')`，选择态与 `Tab` 补充输入态同口径；按键语义/降级/确认文案零改动。证据 `selector-footer-accent.test.ts` 3 项 + 5 个依赖方测试 51 项

---

## 四、C 类：不迁移（无自有面板，18 个）

都不是「自绘面板」，只是借 Pi 原生交互或状态区说话；按 ADR-0139「不为统一外观重造 Pi 基础组件」不进入面板迁移。**唯一例外路径**：如果将来改共享选择器（见 B 类），下表中走 `showSelect`/`showConfirm` 的单元会跟着变。

| 单元                              | 现有 UI 面                                      | 为什么不迁                                                   |
| --------------------------------- | ----------------------------------------------- | ------------------------------------------------------------ |
| `auto/auto-stage-on-exit`         | `notify`                                        | 只在退出时提示暂存结果，没有可浏览的内容                     |
| `auto/continue`                   | `notify`                                        | 一次性提示，无选择与输入                                     |
| `auto/control`                    | `notify` + `setStatus`                          | 状态栏是本体的表达；面板会与 `control` 的对等会话语义重复    |
| `auto/file-trigger`               | `notify`                                        | 文件事件触发的提示，无交互                                   |
| `auto/no-sleep`                   | `notify`                                        | 开关型副作用，只需一句话结果                                 |
| `context/claude-rules`            | `notify`                                        | 规则注入结果提示，配置在文件里                               |
| `context/goal`                    | `confirm` + `notify` + `setStatus` + 共享选择器 | 「必须应答」的确认走原语即可；目标是长期线程，不适合面板浏览 |
| `context/project-subpath-context` | `notify` + `setStatus`                          | 命中子路径时改状态栏文案                                     |
| `meta/pi-journal`                 | `notify`                                        | 只是事实流水的旁路提示                                       |
| `meta/worktree`                   | `confirm` + 共享选择器                          | 销毁/重建是一次性破坏性应答，已在共享选择器里有豁免与降级    |
| `security/confirm-destructive`    | 共享选择器                                      | 它就是确认语义本身，改它等于改所有插件的确认                 |
| `security/dirty-repo-guard`       | 共享选择器                                      | 同上，脏仓库拦截是一次性应答                                 |
| `security/protected-paths`        | `notify`                                        | 硬拦截，提示即结果；硬拦截不受外观迁移影响                   |
| `security/sandbox`                | `notify` + `setStatus`                          | 接管 operations 后只剩状态与拒绝原因                         |
| `security/secret-firewall`        | `notify`                                        | 纯替换占位符，无交互                                         |
| `tui/recap`                       | `notify`                                        | 摘要文本输出，无浏览需求                                     |
| `tui/session-tree-label`          | `notify` + `setStatus`                          | 给会话打标签的副作用，结果在 `/tree` 里看                    |
| `tui/split-fork`                  | `notify`                                        | 分叉动作由 Pi 会话树承担，插件只报告结果                     |

## 五、D 类：不迁移（非产品代码，16 个）

| 单元                                                                                                             | 理由                                                       |
| ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `accuracy/bash-timeout`、`accuracy/edit`、`accuracy/structured-output`、`accuracy/truncated-tool`、`accuracy/uv` | 工具层/参数层，无自有交互                                  |
| `auto/notify`、`auto/pi-tmux-status`                                                                             | 定时/通知/状态栏，无面板                                   |
| `meta/pi-analytics-export`、`meta/pi-state`                                                                      | 纯库（无 `pi` 字段，被其它插件 import）                    |
| `meta/pi-config`                                                                                                 | 基础设施扩展：只提供 `/config` 文本检视，无面板            |
| `security/trust-github-repos`、`tui/message-time`、`tui/quit`、`tui/whimsical`                                   | 极小工具或无面板扩展                                       |
| `context/demo-prompt-customizer`、`tui/demo-catch-the-fox`                                                       | 演示（`demo-input-transform-streaming` 已于 2026-12 退役） |

---

## 六、两个必须先定的架构问题

迁移进入批次 1 之前，这两条不定就会返工：

- [x] **先定 `List` / `Confirm` 的归属** → 本轮**不改**：两者分属 B 类（`meta/selector` 管应答，`pi-tui-helpers` 的 `List` 管浏览），A 类 21 项迁移不依赖统一实现；把 selector 转调会波及 11 个依赖方，属 B 类专项，需独立 ADR。决定记在 [interaction-language-pilots.md](interaction-language-pilots.md)「挂载判定」之外的分工说明里。
- [x] **先定挂载的唯一化** → 已定（批次 2 实施）：**详情走同一面板内的二级视图**，不新开第二层 overlay；只有「必须在面板上叠一行文本」的输入才用 `overlay: true`（ADR-0144 D6）。判据与 `todos` 的实现证据写进 [interaction-language-pilots.md](interaction-language-pilots.md)「挂载判定」。

## 七、每个插件迁移时的固定动作（防漏项）

1. **挂载**：按 D2 判定，写进该插件的设计稿；换挂载必须引用 ADR。
2. **组件**：只用 `Panel`/`List`/`Detail`/`Form`/`Confirm`/`Result`/`Empty`，不新增第八种形态。
3. **状态词**：加载 / 空 / 失败 / 不可用四态在同一插件的所有视图里用同一措辞。
4. **帮助**：`?`（输入态用 `F1`，且必须传 `inputHelpAvailable: f1HelpAvailable()`——未表态时 helper 视为不可用并给静态替代路径）→ 本插件**公开命令声明表**（单一来源）+ 面板内键位另列；`Enter` 只回填，不执行。
5. **动作标记**：命令等价动作必须有 `accent` + 明确文字；普通焦点色不算标记。
6. **模型**：接入 `ui-decision` 的能力位并提供 `takeover()`，四层条件同真才显示流动彩色。
7. **窄屏与 footer 位置**：至少 80×24 与 60×20 两档快照，行数恒定、不超宽、footer 与底边框贴底；footer 必须是**紧贴底框的上一行**并有用例断言（`?`/`F1` 的帮助提示按该行注入，单挂 `DynamicBorder` 时提示会落到 `SettingsList` 自带的英文提示行上）。footer 本身太长、放不下提示时**提示让位**（整条不显示）而不是截断——截断会吃掉行尾的 `Esc 返回`，届时用两条用例分别锁住「宽屏有提示」「窄屏键位行完整」。
8. **键位**：全部走 `matchesKey`；`Enter` 只进入/编辑、`Space` 才切换、`Esc` 逐级返回。
   **已知例外**：`preset` 的 `/tools`、`/skills` 走 `SettingsList`，其 `tui.select.confirm`（Enter）与空格同样触发 `activateItem()` 切换；不改共享组件的前提下，footer 与 README 按实际写 `Enter/Space 启用/停用`（不宣称「Enter 无动作」）。`/commands` 的 Enter 是「查看来源」，`/preset` 列表的 Enter 是「进详情」，都不属于例外。
9. **门禁**：`npm test`（含该插件的 headless 用例）、`CI=true bash test/e2e/scripts/run-e2e.sh --ext <unit>`、`lint:tui`。
10. **收尾**：更新该插件 README 的「帮助」行与命令表；在本文勾选并把证据路径写到 SPEC-0003 的验收证据段。

## 八、与既有工单的关系

本表是「盘点 + 排期」，具体实现仍走工单；已发布的小批不与本表重复排期：

| 工单 | 范围                         | 与本表的关系                                                                                  |
| ---- | ---------------------------- | --------------------------------------------------------------------------------------------- |
| 07   | 发布设计语言与七组件画廊     | 本表批次开工的前置文档                                                                        |
| 08   | preset 会话级操作命令化      | 本表批次 4 的先行项（只做命令化，不改面板）                                                   |
| 09   | session-analytics 导出命令化 | 已迁移插件的补强，不计入 21 项                                                                |
| 10   | org 看板专属入口             | 已迁移插件的例外守护                                                                          |
| 11   | unattended 替代救援入口      | **已收口**：专用面板随 ADR-0161 D8 退役，入口改为 `/no-agent` 命令 + 状态栏（见下方修订记录） |
| 12   | 盘点剩余插件并发布迁移批次   | 本表即该工单的产出                                                                            |

## 修订记录

- 2026-12-04：建立全量迁移待办总表，覆盖 67 个分发单元；给出 A/B/C/D 分类、四批顺序、两个前置架构问题与固定动作清单。
- 2026-12-04（审查后修）：`/tools` `/skills` `/commands` 三个列表本就没有搜索框，帮助从 `F1` 改回 `?`（原文声称的 `enableSearch` 不成立）；补记「与 SPEC-0003 C5 的偏差」；同步 `test/e2e/extensions/{tools,skills}` 的断言与沙箱扩展名（旧断言/片段拷贝已失效）。
- 2026-12-13：工单 11 关闭——`/unattended` 专用面板由 [ADR-0161](../adr/0161-no-agent-confirm-single-stage.md) D8 退役，替代入口是 `/no-agent` 命令 + 状态栏徽标，不再作为独立专项排期。
- 2026-12-04（三轮审查后修）：上一条的结论**错误**——`/tools`、`/commands` 的 `SettingsList` 自 v0.2.0 起就传了 `enableSearch: true`（`/skills` 没有）。二者按 ADR-0144 D3 改走 `F1` 帮助（`input: true` + `inputHelpAvailable: f1HelpAvailable(keybindings)`），`/skills` 保持 `?`；`preset-panel-migration.test.ts` 的壳拆成 `search: true/false` 两种形态并分别断言，`meta/pi-logger` 条目改为实际迁移范围（向导三步共用 `openListPanel`，无「配置项 / 重置」面板）。
- 2026-12-04（二审后修）：把 ADR-0144 D2（只读「来源」行）从批次 4 的 `[x]` 里拆成独立 `[ ]` 项 —— 勾选状态不得覆盖未落地内容；preset 的 SPEC 非目标冲突已在 SPEC-0003 侧修订。
- 2026-12-04（三轮审查后修）：批次 4 补「已知欠账」——字段编辑仍用面板挂载期间的叠加选择器（ADR-0144 D6 例外②），不属「零浏览浮层」；同步 ADR-0144 D6 与 `interaction-language-pilots.md`「挂载判定」的例外口径。
