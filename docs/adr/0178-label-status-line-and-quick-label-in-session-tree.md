# ADR-0178: 标签状态行与快速打标归 pi-session-tree（合并 session-tree-label）

- 状态：proposed
- 日期：2026-12-20
- 关系：**取代** [ADR-0155](0155-whimsical-branch-session-label-status-bar.md)（全部决策 D1–D5）；**修订** [ADR-0114](0114-whimsical-event-driven-phases.md) D4（收回 whimsical 的第二展示位解禁，ADR-0114 D4 禁令恢复原文；ADR-0114 D5 不受影响，ADR-0155 D5 随该条一并失效）；**部分取代** [ADR-0017](0017-custom-compaction-layered-writes-and-lab.md) 决策 4（自动打标 UI 提醒改由常驻标签状态行承担，`pi-session-tree-tag` 删除）
- 术语：`GLOSSARY.md` 的「标签状态行（Label Status Line）」（当前仍写作「分支标签状态栏（Branch Label Status）」，采纳后按 D8 改名）、「会话标签（Session Label）」「规则标签（Rule Tag）」；「分支标签状态栏」一名随本条作废

## 背景

1. **「写标签」与「显示标签」散在三个插件，`#` 前缀成了跨插件带内约定**：
    - `pi-session-tree`（`meta`）在 `turn_end` 用 tag-engine 把规则标签以 `#<label>` 前缀**合并写入 pi 原生 label 字段**（逗号分隔的片段串），并写一个瞬时状态栏 key `pi-session-tree-tag`（`|打标:xxx`，下一轮无新标签清空）；
    - `whimsical`（`tui`）持有常驻状态栏 key `whimsical`，显示 `|label:<会话标签> +N`，**靠丢弃 `#` 开头片段**来避开规则标签（ADR-0155 D1 判据 1）；
    - `session-tree-label`（`tui`）写 GOOD/BAD 会话标签，另有自己的 hint 状态与 `/label` 命令、leader 快捷键。
      于是 `#` 成了「一个插件写、另一个插件靠字符串前缀猜来源」的**跨插件契约**。
2. **ADR-0155 自己在「权衡」里写下的前提失效条件已成立**：该条明言「若用户要『规则标签也常驻状态栏』，必须先把 `#` 前缀过滤换成更明确的区分规则（谁写、什么形状、什么时机重算）」。本轮需求正是规则标签也要解析渲染进状态行。
3. **展示位挂在 whimsical 上要开例外**：ADR-0155 D5 为 whimsical 从 ADR-0114 D4 的「不使用状态栏作为第二展示位」禁令里开了一条缝。而 whimsical 的职责契约是 working 行的当下相（ADR-0114）；标签领域（会话树、规则引擎、树面板）本就在 `pi-session-tree`。
4. **两条状态栏 key 讲同一件事**：`pi-session-tree-tag`（规则刚命中）与 `whimsical`（本分支已标注）在 ADR-0155「后果」里已记为误读来源（只靠词根 `tag`/`label` 区分）。

## 考虑过的选项

- **选项 A（采纳）**：标签状态行与快速打标全部归 `pi-session-tree`；`whimsical` 回归纯 working 行并删除标签状态栏；`session-tree-label` 整目录删除。标签的写/读/显示回到一个 owner。
- **选项 B：展示位留在 whimsical，只把计算逻辑抽成共享包**。否决——仍要让 `whimsical` 依赖 `pi-session-tree`（ADR-0155 D3 的零依赖作废），一个展示位两个 owner，`/wrangle` 里也要两条 key。
- **选项 C：保留两条状态栏 key（瞬时提醒与常驻标签各一条）**。否决——两条讲同一件事，常驻行本身就是「刚打上」的反馈，留着只会继续制造误读。
- **选项 D：不合并，只在 whimsical 里把 `#` 过滤去掉**。否决——`#` 仍是跨插件约定，且 whimsical 仍与标签领域无关；只是把两处 owner 的问题往后推。
- **选项 E：本轮顺手修 `setLabels` 合并逻辑会抹掉用户 `#` 开头标签的隐患**。否决——根治需给规则标签留来源凭据（仅靠字符串判不出是谁写的），会把本次合并滚成三个插件的改造；登记为已知风险（见 D7）。

## 决策

### D1 归属：`pi-session-tree` 独占标签状态行，跨层迁走两处

标签状态行（原「分支标签状态栏」）归 `pi-session-tree` 所有，状态栏 key 改用字面量 **`pi-session-tree-label`**；`whimsical` 删除全部标签相关代码（`labels.ts`、`refreshLabelStatus`、`LABEL_STATUS_KEY` 及四个事件上的调用）与对应单测，回归纯 working 行；ADR-0155 全部决策失效，ADR-0114 D4 的例外收回（ADR-0114 D4 禁令恢复原文；ADR-0114 D5 不受影响，ADR-0155 D5 随该条一并失效）。

判据：

- 仓库源码 `extensions/tui/whimsical/` 下不再出现 `LABEL_PREFIX` / `LABEL_STATUS_KEY` / `collectBranchLabels`，也不再 `setStatus` 标签文本；
- `pi-session-tree` 持有的状态栏 key 只有一个，字面量为 `pi-session-tree-label`；
- `/wrangle` 面板里出现 key `pi-session-tree-label`，旧的 `whimsical` 隐藏偏好一次性失效（须重新隐藏）。

### D2 展示形状与选样：最近 2 个带标签节点，段内 `#` 连写

状态行文本形如 `| 会话标签: 当前#BAD ←3轮前#GOOD`。

- 数据范围：只读**当前分支**（root→leaf），不读其它分支；
- 选样：取**最近 2 个带标签的节点**（leaf 优先）；第 3 个及更远节点的标签**不进显示，但计入 `+N`**（`items` = 当前分支 root→leaf 上**标签片段**的总数，按 D7 的逗号拆分口径计；节点只决定分段与选样，不参与 `items`。`+N` = `items` − `shown`，见 D3）；`N 轮前` 的 `N` = 该节点距 leaf 的 **entry 跳数**（不是 turn 数）；只有 1 个带标签节点时只输出一段，不补占位；
- 位置词：leaf 自身有标签才写「当前」，否则第一段写作 `N 轮前`（如 `3轮前#GOOD`）；
- 一个节点的多个标签（会话语义标签与规则标签）**全部显示**，`#` 作为统一前缀连写（`当前#好#不清晰`）；不再按 `#` 过滤、不再区分来源展示。

判据：

- 单测锁 0 段（写 `undefined` 删 key）/ 1 段 / 2 段 / ≥3 个带标签节点（第 3 个起不进显示，其标签计入 `+N`）四种输入；
- leaf 无标签、倒数第二个节点有标签时，唯一一段写作 `N 轮前#…`，不写「当前」；
- 节点带 2 个标签（含 `#` 规则标签）时两个都出现在同一段里；
- `N` 按 entry 跳数计算（同一 turn 内插多条消息/工具结果会增大 N）——单测用可区分的 fixture 锁这一点；
- 标签文本按 ADR-0155 2026-12-12 裁决先剥除双宽 emoji（口径同 ADR-0084 §1）；单测锁一条含双宽 emoji 的标签输入，输出不含该字符。

### D3 折叠与宽度：能显示就显示，先砍远段再砍段内靠后标签

空间不足时按「先砍远端段、再砍段内靠后标签」的顺序保留，被省略的**标签**数量用 `+N` 表达（N 恒完整）；宽度上限按**整行（含前缀）**口径并据新前缀重定为源码常量 **36 列**（前缀 `| 会话标签: ` 占 12 列 + 两段标签约 20 列 + 留白；原常量 24 列的 7 列前缀前提随 `|label:` 作废），不新开配置项；开关仍交 `/wrangle`。无标签时写 `setStatus(key, undefined)`，不写空串。

判据：

- 任意输入下输出可见宽度 ≤ 36 列；单测锁一条 `| 会话标签: 当前#BAD ←3轮前#GOOD`（32 列）的 `visibleWidth ≤ 36`；≥3 个带标签节点时出现 `+N`，且 N 与未显示标签数一致；
- 无标签时调用 `setStatus('pi-session-tree-label', undefined)`（断言实参为 `undefined`，非 `''`）。

### D4 触发点五个与日志口径

重算点：`session_start`、`turn_start`、`turn_end`、`session_tree`、`agent_end`（比 ADR-0155 D2 多一个 `turn_end`：规则打标在该事件落盘）。日志行 `pi-session-tree:label-refresh`，字段 `trigger` / `nodes`（输出几段）/ `items`（读到的标签总数）/ `shown`（实际显示标签数）。

判据：

- 五个事件之外不得出现 `label-refresh` 日志行（e2e 断言取值集合与行数）；
- `turn_end` 规则命中后，下一次刷新日志的 `trigger=turn_end`。

### D5 合并快速打标（`session-tree-label` 并入）

`/label` 命令、leader 快捷键（默认 `alt+.`）与配置 `{ leaderKey, labels: [{key, label, aliases, description}], timeout }` 并进 `pi-session-tree` 的配置（与 `tagRules` 并列），标签条数不设限（不再只是 GOOD/BAD）。

旧配置 `extensions-data/session-tree-label/config.json` 首次启动**兜底读一次**并 `log.warn` 提示迁移；`extensions/tui/session-tree-label/` 整目录删除，同步清掉引用（`scripts/sync-profiles.yaml`、根 `package.json`、`README.md`、`docs/extensions-reference.md`、`docs/ui/tui-migration-backlog.md`、e2e 用例）。

判据：

- `/label g`、`/label b`、`/label`（查当前）在合并后的插件里仍可用；
- 配置里加第三条自定义标签后，快捷键可打出该标签（单测 + e2e 各一例）；
- 旧路径存在配置文件时，首启日志出现迁移提示且自定义标签仍被读到；
- 仓库内全局 grep `session-tree-label`（源码/配置/文档）无残留指向已删目录的活引用（历史 ADR 与 CHANGELOG 除外）。

### D6 只留一个状态栏 key：删除 `pi-session-tree-tag`

本条取代 ADR-0017 决策 4 的瞬时提醒。瞬时提醒 `|打标:xxx` 删除；规则命中后的可见反馈由常驻标签状态行承担（标签出现在当前段/新段即反馈）。

判据：源码内不再有 `setStatus('pi-session-tree-tag', …)`；`turn_end` 打标后 `label-refresh` 日志出现且 `shown ≥ 1`；全仓 `pi-session-tree-tag` 无活引用（仅本条、ADR-0017 与 ADR-0155 的**历史正文**除外；`GLOSSARY.md` 的那句由 D8 改写，不进例外）。

### D7 `#` 语义收归自身，落盘形状不变

节点标签的落盘形状保持现状（逗号分隔片段串；规则标签片段带 `#` 前缀），历史会话零迁移；来源判定不再依赖跨插件约定——写者与读者都是 `pi-session-tree`。

**已知风险（本轮不修）**：用户手写以 `#` 开头的会话标签，会被 `setLabels` 合并逻辑里的 `nonTagParts` 过滤在下一次规则扫描时清除（判据只看前缀，分不出是谁写的）。根治需给规则标签留来源凭据（例如在会话 entry 里另记一份规则标签集合），须另开一条 ADR。

判据：

- 落盘格式的读写单测保持既有期望（`好,#规则` 形态不变）；
- 本条「后果 · 已知限制」节含这一条风险（可检索 `#` 开头用户标签）。

### D8 术语与文档

- `GLOSSARY.md`：「分支标签状态栏（Branch Label Status）」改名为 **「标签状态行（Label Status Line）」**，定义改为「`pi-session-tree` 的状态栏展示位（key `pi-session-tree-label`），显示当前分支最近 2 个带标签的节点」；「会话标签」条目去掉「whimsical 标签状态栏的唯一数据源」；「规则标签」条目去掉「被 whimsical 过滤」与「它命中的瞬时提醒由状态栏 key `pi-session-tree-tag` 表达」并补「与语义标签同在状态行显示」；「标签状态行」条目另写明前缀 `| 会话标签: ` 只是历史称呼、同时承载规则标签（`#` 前缀），不是「会话标签」一词的定义所在（防止把规则标签误读成会话标签的一种写法）。
- ADR-0155 头部加指回本条的注记（已加，正文按「论证层不改写」保留）、ADR-0017 头部加指回本条的注记（已加）；**本条的采纳者**把 ADR-0155 的状态行改为 `superseded by ADR-0178`；ADR-0114 D4 加注记（例外收回）。

判据：`npm run lint:adr` 通过；`GLOSSARY.md` 三条定义按上列改动，且 `分支标签状态栏` 只作为作废名出现。

## 权衡

- **选择 `meta` 层插件持有 UI 展示位**：换来标签领域单一 owner 与 `#` 语义收回；放弃「`meta` 不含 UI」的纯粹性。前提失效条件：`pi-session-tree` 被裁剪为纯数据层，则展示位须另迁回 `tui`。
- **选择「最近 2 个节点 + 保近保远 + `+N`」**：远端节点的标签不显示、只计入 `+N`；宽度不够时另外挤掉段内靠后标签；前提失效条件：状态栏宽度预算变化，或 `/wrangle` 出现按 key 的宽度设置需求。
- **选择「多标签都显示、不区分来源」**：规则标签可能挤占会话标签的位置；前提失效条件：规则标签常态挤掉会话标签，则须重新引入优先级/分组（并写回 `GLOSSARY`）。
- **选择「`/label` 与 `alt+.` 原样保留」**：用户肌肉记忆不变，但「命令属于新插件、快捷键名字不改」需要 README 说清；前提失效条件：`/label` 命名冲突或快捷键重复注册。

## 后果

- 正向：标签的写、读、显示归一个插件；规则标签（`#` 开头）也会解析渲染进状态行；`session-tree-label` 的自定义打标配置与 `pi-session-tree` 收拢；两条旧 key 的误读来源消失。
- 代价 / 已知限制：
    - `/wrangle` 旧 key（`whimsical`、`pi-session-tree-tag`）偏好失效一次；
    - `meta` 层插件持有状态栏展示位；
    - **已知限制 · `#` 开头用户标签**：用户手写以 `#` 开头的会话标签会在下一轮规则扫描时被 `setLabels` 清除（D7 判据要求本条可检索）。
- 验证方式：
    - 单测：`npx vitest run test/vitest/extensions/pi-session-tree`（覆盖 D2/D3 的段数、位置词、多标签、`+N`、宽度，D5 的自定义标签与旧 config 兜底）；
    - e2e：`CI=true bash test/e2e/scripts/run-e2e.sh --ext pi-session-tree`，断言 `pi-session-tree:label-refresh` 的 `trigger` 取值集合与 `nodes`/`items`；
    - 门禁：`npm run lint:tui`、`npm run lint:plugin`、`npm run lint:changelog`、`npm run lint:adr`；
    - 人工：真 TUI 下肉眼确认状态行渲染（`-p` 下 `hasUI` 为假，状态栏不落屏）。
- 人判项：D5 的「自定义第三条标签可打出」与 D1 的「`/wrangle` 出现新 key」各靠一个动作即可复核，不依赖记忆。

## 修订记录

- 2026-12-20 首版（proposed）：由设计问答收敛后成稿，取代 ADR-0155；待评审。
- 2026-12-20 评审收敛（首版后的五轮返工合并为一条，各项均已在正文对应小节落地）：① 决策锚点统一为 ADR-0114 **D4**（D5 是「状态不落盘」，与展示位无关），并把「D5 不受影响」补明归属——ADR-0114 D5 不受影响，ADR-0155 D5 随 0155 一并失效；② `items` / `+N` 口径定为「`items` = 当前分支 root→leaf 的标签片段总数（按 D7 的逗号拆分口径计），节点只决定分段与选样；`+N` = `items` − `shown`」，D2、D3 判据、D4 日志字段与「权衡」同词，消除「items 数节点 → `+N` 算成负数」的读法；③ 宽度口径定为整行（含前缀）**36 列**（前缀 `| 会话标签: ` 12 列 + 两段标签约 20 列 + 留白；源码常量 24 → 36），D2 示例（32 列）进 D3 判据作单测锁；④ 证据与判据补齐：D2 判据承接 ADR-0155 2026-12-12 裁决（标签文本先剥双宽 emoji，口径同 ADR-0084 §1），D6 判据的例外清单含 ADR-0155 历史正文（`GLOSSARY.md` 那句由 D8 改掉、不进例外），D8 的「规则标签」条目补删 `pi-session-tree-tag` 一句、并给「标签状态行」条目加前缀消歧（`| 会话标签: ` 是历史称呼、同时承载规则标签）；⑤ 关系与注记：关系行 / D1 / D6 指认「部分取代 ADR-0017 决策 4（`pi-session-tree-tag` 瞬时提醒）」，术语行括注 GLOSSARY 现行名与改名时序，D7 判据里「新 ADR」改为「本条」；ADR-0114 与 ADR-0155 头部加指回本条的注记（本条仍 proposed；0155 标「待取代」，status 转 `superseded by ADR-0178` 由采纳者执行），ADR-0017 头部加指回注记并把状态区改成 `- 状态：accepted` / `- 日期：2026-08`（派生索引此前读成「未标注」，值未变，另附格式注记）；⑥ 后果区去掉与「已知限制 · `#` 开头用户标签」重复的一条。
