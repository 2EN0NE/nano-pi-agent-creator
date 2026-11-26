# ADR-0104: 分析类插件的导出产物契约（observability 目录锚定）

- 状态：accepted
- 日期：2026-11-13
- 关系：延伸 ADR-0074（跨扩展共享代码一律是本地包）、ADR-0092（observability 首批迁移与 `<scope>-analytics` 命名）；相关 ADR-0068（B 类交互判据）、ADR-0076（能力视图缺少 token/cost 归因）
- ⚠️ **部分被修订**（2026-11-15，[ADR-0113](0113-time-journal-data-model-and-scope.md)）：`D7` 的「落用户级、跨 cwd 统一」改为**默认用户级、项目级导出可显式锚 `repoRoot`**；四件套产物契约与其余各条不变。
- 涉及路径：`extensions/observability/`（`session-analytics` 为第一个实现者）

## 背景

`session-analytics` 是 observability 分类的首个面板：它把 `~/.pi/agent/sessions` 扫成 7/30/90 天的聚合结果，只呈现在 TUI 里。这带来三个可核查的问题：

1. **观察结果无法带出 TUI**。面板关掉即消失；想拿数字去别处核对、贴给别人、或用脚本再算一遍，只能靠截屏。
2. **数据源是滚动的**。滚动窗口意味着「7 天」今天和下周不是同一批会话。事后想复查「当时那个 cwd 视图长什么样」，重跑得到的是另一份数据——观测过的事实永久丢失。
3. **`session-analytics` 装在 `user-install` profile**（`scripts/sync-profiles.yaml`），会在任何项目的 cwd 里被打开。任何「落到当前目录」的默认值都会散落到使用者走过的每个仓库里。

同时，这份诉求面对的是**一类插件**而不是一个文件：observability 分类后续还会有 tool/plugin/skill-analytics。如果每次各自发明一套导出约定，读者拿到的就不是「一套分析产物」，而是 N 套长得不一样的半成品。

## 考虑过的选项

- **选项 A（采纳）：目录锚定 + 显式导出 + 全量快照 + 四件套**
  判据锚 `extensions/observability/` 目录；用户按键导出；产物含 `daily.csv`、`breakdown.csv`、`run-meta.json`、`index.html`。
- **选项 B：能力判据**（凡产出派生指标的插件都适用，pi-lab / smart-context / whimsical / recap 一并覆盖）
  被否决——需要一张持续维护的豁免清单，且「派生指标」的边界要靠人判；规则会随判断漂移。代价是这 4 个插件不受约束（已记录，见「权衡」）。
- **选项 C：先不立规则**，只改 `session-analytics`
  被否决——诉求本身是「未来设计的时候」，不立规则等于只做这一次；(B)(C) 之间没有中间态。
- **选项 D：每次打开面板就落盘**
  被否决——`/session-analytics` 是常用的「看一眼」，一天十次就是十份同数据；副作用挂在只读操作上，且「同一份数据到底几份」无从回答。
- **选项 E：自动落盘 + 按数据指纹幂等去重**
  被否决——指纹会因浮点成本与会话追加持续抖动，最终退化成 D，还多了一层无法解释的规则。
- **选项 F：按需导出，且只导当前视图（所见即所得）**
  被否决——数据滚动不可逆，只留当时那一屏等于把其余维度永久丢弃；且文件内容依赖导出时的 UI 状态，日后两份文件不可比。
- **选项 G：双入口（命令 + 面板按键）**
  被否决——面板内按键已足够发现（hint 行有提示），多一个命令入口等于多一条要维护、要测、会漂移的路径。
- **选项 H：落到仓库内 `tmp/`**
  被否决——`user-install` 插件跨 cwd 生效，导出会散落各处，并污染其他仓库的 `git status`（多数项目不忽略 `tmp/`）。
- **选项 I：只有 CSV、出处写进 CSV 注释行**
  被否决——`#` 注释行会打断 `mlr`/`awk`/Excel 的默认解析，等于用可读性换可解析性；出处另立 JSON。
- **选项 J：HTML 由各插件自备渲染**（规则只写「要有 HTML」）
  被否决——每个成员各手搓一套图表，配色、口径、可访问性必然漂移；ADR-0084 已经在 TUI 侧为同一失败模式付过一次代价。
- **选项 K：现在就抽 `@zenone/pi-analytics-export` 本地包**
  被否决——当前只有一个消费者，抽包会把还没稳定的形状提前冻结；先内置，第二个成员出现时再抽。
- **选项 L：HTML 做成内联 JS 应用**（对齐 pi 的 `--export` 产物）
  被否决——pi 的会话导出确实是一个内联 JS 应用（`template.js` 87KB + `marked`/`highlight.js` vendor），但它要渲染 markdown、代码高亮、树导航；我们的数据是聚合指标，用不上那些能力。零 JS 换来的是「五年后双击就能开」和「数值可直接与 CSV 对账」。

## 决策

### D1 判据是目录，不是功能描述

规则管辖 `extensions/observability/` 下的**全部**插件（含未来新成员）。新增成员自动继承，不需要改规则文本。`meta/pi-lab`、`context/smart-context`、`tui/whimsical`、`tui/recap` 明确不受约束。

### D2 显式触发，默认零副作用

只在用户主动要求时落盘（当前为面板内 `e` 键）。键位判定：**字母键**沿用该面板既有惯例
`data.toLowerCase() === 'e'`（与 `q`/`t`/`s`/`h`/`j`/`k`/`l` 同口径；`lint:tui` 的
`hardcoded-key-literal` 只禁裸字节字面量）；**方向/翻页/退出键**必须走 `matchesKey`。
打开面板本身不产生文件。这是 B 类交互（ADR-0068）：判据用 `ctx.hasUI`，无 UI 时不可达是已知残余风险，不加补偿。

### D3 导出 = 全量快照，与 UI 状态无关

一次导出覆盖该运行加载到的全部窗口 × 全部视图 × 各自合法 metric + 每日序列。导出函数**不收**「当前视图/当前窗口」参数——签名本身就是这条契约的守卫。同样的 sessions 数据必须产出同样的 CSV（逐字节）。

### D4 产物四件套，CSV 保持纯数据

同目录必含 `daily.csv`、`breakdown.csv`、`run-meta.json`、`index.html`。CSV 无注释行、无千分位/货币符号/百分号；成本固定 6 位小数；含分隔符的字段按 RFC4180 引用。出处一律进 `run-meta.json`。

### D5 人可读产物自述出处

`index.html` 页面顶部必须展示导出时间、窗口范围、数据源路径、扫描/解析计数、pi 版本、插件版本、快照指纹。不允许要求读者去翻旁边那份 JSON。

### D6 HTML 不变量：单文件 / 零外部请求 / 离线双击 / 不引第三方包

图表手写 CSS/SVG。将来若要加交互，加内联 JS 不违反本不变量，但一旦内联数据必须用 base64 塞进 `<script type="application/json">`——不得字符串插值（数据里一个 `</script>` 就能炸掉整个文件；这是 pi 的会话导出用 base64 的原因）。

### D7 落用户级目录，滚动保留 20 份

`~/.pi/agent/extensions-data/<plugin>/exports/<timestamp>/`，跨 cwd 统一；目录名是 UTC 秒级时间戳，字典序即时间序。保留策略只处理符合该命名的目录，不动同级的其他条目。

### D8 契约与实现分层：渲染器先内置，第二成员出现再抽包

规则只管「必须交什么」；渲染实现住在插件目录内（`export/`），模板等私有运行时资源用 `dirname(import.meta.url)` 定位（ADR-0074 D3，离线探针的静态检查会覆盖）。

### D9 可机检是契约的一部分

每个成员的导出必须配双层断言：vitest（按键 → 快照纯函数，注入 writer 比对内容）+ e2e（真实按键 → 断言目录、每日行数、元数据字段、HTML 与 CSV/指纹一致）。只有「文件存在」的断言不算。为此 HTML 表格带 `data-window` / `data-view` / `data-key` / `data-metric` 属性，使对账不必解析屏幕文本。

## 权衡

- **放弃了 pi-lab / smart-context / whimsical / recap 的覆盖**，换来规则不需要维护豁免清单。若将来其中某个也需要留档，正确动作是把它迁进 `extensions/observability/`，而不是把判据改成功能描述。
- **放弃了「每次自动留痕」**，换来只读操作无副作用；代价是「忘了按就没了」——这条由 hint 行的 `e export` 提示承担，而不是靠自动写盘兜底。
- **放弃了交互式 HTML**，换来可机检性与寿命；代价是页面很长、不能排序——排序是 TUI 的职责，留档是报告不是应用。
- **前提失效点**：如果将来出现「必须定期无人值守产出快照」的需求（如 cron / CI 里跑分析），D2 的「显式触发」就要重新讨论——那是另一个场景（无人使用时没有面板可按键），届时需要一个新的非交互入口决策，而不是偷偷把 D2 放宽。

## 后果

- 正向：分析结论可带出 TUI、可跨时间对比（同一份滚动数据被定格）、可被脚本与人同时消费；后续 observability 成员继承同一形状。
- 代价 / 已知限制：无 UI（RPC / headless）时无法导出；`run-meta.json` 的 `sessionsParsed` 是「成功解析数」，不区分空会话与不可解析；HTML 手工维护样式，与 TUI 主题不共享（TUI 是终端色阶，HTML 是静态配色）。
- 验证方式：
    - 单测：`npx vitest run test/vitest/extensions/session-analytics-export`
    - 端到端：`CI=true bash test/e2e/scripts/run-e2e.sh --ext session-analytics`（用例「e 导出全量快照」断言 4 件套、`daily.csv` 127 行、元数据字段、HTML 携带同一指纹）
    - 人工：打开 `exports/<timestamp>/index.html` 双击可读，页面顶部能看到出处。

## 修订记录

- 2026-11-13 初版。
- 2026-11-15 `D7`「落用户级目录，跨 cwd 统一」的作用域被 [ADR-0113](0113-time-journal-data-model-and-scope.md) `D9` 扩宽：**默认仍为全局（用户级）**，但成员可额外提供**显式触发的项目级导出**，且必须锚 `repoRoot`（不是 cwd）。`D7` 的其余内容（目录命名、字典序即时间序、只裁剪符合命名的目录、保留 20 份）不变；`D4` 的「同一份快照在 CSV/HTML 里逐值相等」也不变——ADR-0113 `D10` 要求把危险起始字符在**入快照前**规范化，而不是在序列化层中和。
