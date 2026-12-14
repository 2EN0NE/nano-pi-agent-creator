# ADR-0145: List / Confirm 的归属与场景分工

- 状态：accepted
- 日期：2026-12-04
- 关系：延伸 ADR-0139（设计语言 D2 挂载、D6 帮助）；受 ADR-0084（纯横线）约束；不改 ADR-0068（无人值守确认）与 ADR-0125（裁决倒计时）
- ⚠️ **部分被修订**（2026-12-11，[ADR-0150](0150-dynamic-pricing-cost-adjustment.md) D10）：D4 的「纯选择用 `selectPanel`，需要 detail / 补充输入 / 无人值守语义用 `showSelect`」二选一只覆盖 selector 家族（两者都以「产出一个选项」为返回值）；带逐行动作的管理面板（`/pricing` 的编辑 / 删除 / 启停 / 新增）不在其内，改由 D3（零件来源）与 D5（确认框不自绘）约束。
- ⚠️ **部分被修订**（2026-12-13，[ADR-0161](0161-no-agent-confirm-single-stage.md) D9）：本文 `unattendedDefault` 已改名 `noAgentDefault`，「不得改降级路径」的契约不变。

## 背景

设计语言落地后，仓里同时存在两份「从列表里选一个」的实现：

| 实现                                                    | 位置                                             | 契约                                                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `showSelect` / `showConfirm` / `showConfirmDestructive` | `extensions/meta/selector/index.ts`              | 自绘 `Container`（`topBorder` 顶框、`Tab` 补充输入、`allowOther`、长 `detail` 折叠、无人值守 `unattendedDefault` 默认值） |
| `selectPanel`                                           | `extensions/meta/pi-tui-helpers/select-panel.ts` | 薄封装：Pi 的 `SelectList` + `TitleBar`，只做「选一个」，无 detail/补充/无人值守                                          |

`showSelect` 被 14 个文件引用（含它自己与 permission-gate 的确认树、custom-compaction、preset、questionnaire 等）。`pi-tui-helpers` 是纯库（无 `pi` 字段、不被加载），提供边框、`withPluginHelp`、`listThemeWithoutEnglishHint`、`selectPanel` 等零件；`selector` 已经 import 了它的 `topBorder`。

A 类 21 个插件的迁移刚完成，其中 11 个走 `showSelect`、18 个自绘列表走 `SelectList` + 上面那些零件。现在「谁在什么场景用哪个」只在迁移档第六章有一句话，没有可判定的契约——这会让下一个插件作者继续二选一靠猜。

## 考虑过的选项

- **选项 A（采纳）：把分工固化成判据**——`selector` 只管「必须有人回一句」的应答（确认、破坏性确认、带 detail/补充/无人值守的选择）；`pi-tui-helpers` 管「零件与浏览壳」（边框、帮助、列表主题、纯选择器）。两者不互相转调。
- **选项 B：让 `pi-tui-helpers` 的列表成唯一实现，`selector` 转调**：被否决——`selector` 的 detail 折叠、`Tab` 补充、`allowOther`、无人值守默认值在 Pi `SelectList` 上没有对应能力，转调等于重写它的契约；14 个引用点全部要回归，而收益只是删掉一份渲染代码。
- **选项 C：把 `selector` 搬进 `pi-tui-helpers`**：被否决——依赖方向会变成反向（`selector` 现在依赖 `pi-tui-helpers` 的 `topBorder`），搬迁即制造环。
- **选项 D：维持两份、不写契约**：被否决——这正是问题的成因；没有判据时「用哪个」取决于作者当天读到哪份代码。

## 决策

### D1 分工判据：应答 vs 浏览

判据按**交互性质**分，不按「长得像列表」分：

- **应答**（必须有人回一句才继续、可无人值守降级、破坏性动作）= `meta/selector` 的 `showConfirm` / `showConfirmDestructive`。
- **浏览**（列出多条、要滚动/详情/切换/搜索）= 插件自己的面板（`SelectList` / `SettingsList` / 手绘），零件来自 `pi-tui-helpers`。

违反判据的表现：给一次破坏性确认自绘 `Container` 面板（应走 `showConfirmDestructive`）；或用一个 `showSelect` 硬凑「列表 + 详情 + 滚动」的浏览界面。

### D2 `selector` 只允许表现层对齐，不改交互语义

`selector` 可以做的是：主动作（`Enter 确认`）用 accent、footer 与设计语言同色、状态词统一中文。**不得**改：`unattendedDefault` 的降级路径、`allowOther` / `Tab` 补充的按键语义、`showConfirmDestructive` 的确认文案契约。

判据：任何涉及「按键多一个 / 少一个」「降级默认值变化」的 diff 即越界，需另开 ADR。

### D3 `pi-tui-helpers` 是边框/帮助/列表主题的唯一来源

`topBorder` / `bottomBorder` / `withPluginHelp` / `listThemeWithoutEnglishHint` / `selectPanel` 只从这里取；允许 `selector` 依赖它，禁止反向依赖（`pi-tui-helpers` 不 import `@zenone/pi-selector`）。

判据：`pi-tui-helpers` 里出现对 `meta/selector` 的 import 即违反。

### D4 `selectPanel` 只服务「纯选择」，但「纯选择 + `?` 帮助」允许用零件自绘

`selectPanel` 适用于：无 detail、无补充输入、无无人值守语义、无需滚动出详情的单选。需要上述任一项时用 `showSelect`。

**例外（`auto/loop` 的 `panel.ts` 是参照实现）**：纯选择但如果还要 `?` 帮助（命令表同源，ADR-0139 D6）或自定义的中文 footer 动作行，允许用 `TitleBar + SelectList + panelFooter` 之类的零件自绘。`selectPanel` 不带帮助接线与 footer 定制，按 D4 无条件套用它只会把帮助丢掉；这条例外是为了让「短操作也要能被 `?` 解释」不被判据逼成违规。

判据：给 `selectPanel` 增加 detail / 无人值守参数即越界——那是把两份实现合并成一份的入口，属于选项 B。反过来，自绘的纯选择如果既不要 `?` 帮助也不要定制 footer，就应该直接用 `selectPanel`（否则就是没人需要的第四份实现）。

### D5 新增确认类交互不得自绘

新插件需要「是/否」「继续/取消」时，一律 `showConfirm` / `showConfirmDestructive`；只有带浏览内容（要读 diff、要看冲突块）的确认才允许自绘，并必须引用本 ADR。

判据：新增的 `ctx.ui.custom` 里出现 `label: '确认'` 之类的一次性选择、且没有浏览内容，即违反。

## 权衡

- **放弃了「一份实现」的整洁**：两份渲染代码会各自演化。换来的是 `selector` 的无人值守与破坏性确认语义不被重写——这两条被 ADR-0068 / 0125 看护，改错的代价远高于几行重复的渲染代码。
- **D2 的表现层对齐会让 checklist 式审查变慢**：改 `selector` 时必须分清「改颜色」和「改按键」，靠 code review 而非门禁兜底。若将来出现一次混合改动引发回归，再考虑把它拆成两个文件（presentation / behavior）。
- **前提失效条件**：若 Pi 的 `SelectList` 将来支持 detail 折叠与补充输入，选项 B 的否决理由消失，本 ADR 应重审；若 `selector` 的引用点降到 3 个以下，转调成本低于维护成本，也应重审。

## 后果

- **已落地（D2，2026-12-04）**：`extensions/meta/selector/index.ts` 的页脚改为 `accent('Enter 确认') + dim(' · 导航键…')`，选择态与 `Tab` 补充输入态同口径；按键语义、`unattendedDefault` 降级、`allowOther` 与破坏性确认文案**逐字未动**。证据：`test/vitest/extensions/selector-footer-accent.test.ts` 3 项。

- 下一个插件作者不必猜，按三档选：**应答** → `selector` 的 `showConfirm*`；**纯选择** → `selectPanel`；**纯选择但要 `?` 帮助 / 定制 footer**、**带 detail 或滚动浏览** → 用 `pi-tui-helpers` 的零件自绘（D4 例外与 D1）。
- `selector` 的表现层改动（accent 主动作、footer 同色）可以立即做，不阻塞任何插件。
- 本 ADR 不覆盖 `meta/selector` 的无人值守策略本身（见 ADR-0068）与 `permission-gate` 的确认树内部交互（见 ADR-0125）。
