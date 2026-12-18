# TUI 交互一致性问题清单与改动计划（待审核 v2）

- 状态：**已批准并已实施批次 0–4（票 01/03/04/06/10/11/15）；本文件作为问题清单与完成台账保留**
- 盘点日期：2026-12-14
- 盘点范围：`extensions/` 下 **68** 个分发单元（含共享库、演示、文本/原生命令入口）
- 关注问题：`Enter` / `Space` 的动作分工、`Esc` 逐级返回、上下框与颜色、`Tab` / `Shift+Tab` 切页、提示键位与实际行为一致、`?` 帮助只列插件命令/调用语义、长内容/短屏可操作
- 本轮新增核查：`?` 帮助内容是否符合「插件命令/调用手册」语义、未纳入安装 profile/疑似无用的插件
- 旧规范不能作为唯一依据：`docs/ui/template-ui/tui-interaction-patterns.md`、`docs/ui/template-ui/AGENTS.md`、ADR-0139、SPEC-0003 对同一场景有强制、建议、样板差异与例外；本文件把「代码事实」「规范要求」「已批准口径」「待定细节」分开记录。

## 一、本轮已补的 lint（只补机械盲区）

改了两处：

1. `scripts/check-tui-compliance.ts` 的 `hardcoded-key-literal`
    - 原规则只认单引号，且命名键只覆盖部分大小写形态；`data === "\\x1b"`、`data === 'escape'`、`data?.toLowerCase() === 'ArrowUp'` 能绕过。
    - 现在识别单/双引号、命名键大小写（逐项列举，不依赖较新 Node 的正则内联修饰符）和 `data.toLowerCase()` / `data?.toLowerCase()`。
    - 仍保留「同一行有 `matchesKey(...)` 或归一化 `key === '...'` 兜底」的放行；仍不检查逻辑语义（例如 `Escape` 是关闭还是返回、`Enter` 是否改了状态）。
2. `test/vitest/scripts/tui-compliance-gate.test.ts`
    - 增加上述三种绕过形态的夹具，以及 `parseKey` 归一化后的语义键不误报夹具。

**明确没有塞进 lint 的内容**：`Enter`/`Space` 分工、`Esc` 是否回上一级、`Tab`/`Shift+Tab` 的方向与边界、上下框/分隔线颜色、是否必须有二级详情、是否必须有底部边框。这些都是结构或任务语义，纯文本规则容易误报，也会限制交互设计。

**本轮验证**：

- 工作区 `node --import tsx scripts/check-tui-compliance.ts --error` 通过。
- 用独立夹具运行同一脚本，确认三种新形态命中、归一化 `key === 'escape'` 不命中。
- `test/vitest/scripts/tui-compliance-gate.test.ts` 的 19 项通过（含新增的引号/大小写/`toLowerCase` 命中与归一化不误报用例）。
- 测试子进程改为 `node --import tsx`（原 `tsx` CLI 在本机沙箱因 `/tmp` IPC 管道 `EPERM`；行为不变，也不依赖夹具目录下的 `node_modules`）。
- `npm run typecheck` 与 Prettier 检查通过。

**本轮复核的验证备注**：上轮报告曾记录测试因沙箱 `tsx` IPC 失败，现已按上述方式跑通。批次 0–4 的插件改动（`tui/files`、`security/sandbox`、`meta/preset`、`meta/worktree`、`auto/pi-dynamic-pricing` 等）与本文件同工作区落地；下方「改动计划」列写的是当时的计划，实际落地见各插件对应测试。

## 二、判定口径（用户已批准，2026-12-14）

| 代号   | 判定口径                                                                                | 批准后的执行含义                                                                                                                                  |
| ------ | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 口径 A | `Enter` 只进入/打开/编辑，`Space` 只改开关/勾选/状态；`[x]`/`[ ]` 行不得用 `Enter` 切换 | 坚持按规范 §3.6；纯选择器/确认菜单的 `Enter` 提交属于合法例外；共享 `SettingsList` 不再无限豁免，按本报告 P1-3/P1-4 作为待改造项/显式例外逐项处理 |
| 口径 B | `Esc` 有子页时回上一级并保留筛选、选中、滚动；最外层关闭并把按键归还 Pi                 | 按规范 §3.5/§3.7；`preset` 确认层、`pi-rewind` 子页、`doc-review` 向导都必须逐级返回                                                              |
| 口径 C | 页签导航态：`Tab` 正向、`Shift+Tab` 反向、循环边界一致；输入态/补全/搜索框不抢 `Tab`    | 定为通用规则；已有 `left/right` 可继续作为兼容快捷，但页签必须支持 `Tab` 正向/`Shift+Tab` 反向；具体例外仅在报告中列明                            |
| 口径 D | 上下边框、分隔线色彩的角色只约束语义角色，不要求所有面板同一颜色                        | 先不把颜色差异列为 bug；实现时按现有 `accent`/`borderMuted` 语义角色检查，是否需要上下同色另留为视觉细化项，不阻塞交互修复                        |

> 现有规范中已明确：`Enter`/`Space` 分工见 `docs/ui/template-ui/tui-interaction-patterns.md` §3.6；`Esc` 逐级返回见 §3.5/§3.7；上下纯横线见 `docs/ui/template-ui/AGENTS.md` §1/§7；`Tab` 一级、`←→` 二级见 §6.1；`Tab` 反向 `Shift+Tab` 只在 `pi-lab`、`session-analytics` 等局部实现/文档出现，现按口径 C 升级为通用规则。

## 三、确认问题（按优先级）

### P0：按屏幕提示操作会失败或误操作

| #    | 插件 / 入口                                           | 证据                                                                                           | 问题                                                                                                                                                                                                      | 改动计划                                                                                                                                                                                              |
| ---- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0-1 | `tui/files` 内置 diff                                 | `extensions/tui/files/ui.ts:388-437`                                                           | 页面写「按 q 或 esc 关闭」，处理器只认 `data === 'q' \|\| data === 'Escape'`；常见终端 Esc 到达是 `\x1b`，标准 Esc 不生效；同时整段 diff 逐行 `addChild(new Text(...))`，没有滚动视口，长 diff 会超出视口 | 改 `matchesKey(data, Key.escape)`；把完整 diff 改成带 `scrollOffset` 的视口组件；补「普通 Esc / Kitty Esc / q」「80×24 与 60×20 长 diff 能滚动、能退出」headless 用例；保留关闭后返回文件选择器的路径 |
| P0-2 | `verification/ci-watch` 面板                          | `extensions/verification/ci-watch/src/index.ts:436-454`、`src/commands.ts:16`                  | 页脚与帮助写 `Ctrl+O 展开/折叠配置`，处理器实际匹配 `Ctrl+Shift('o')`；用户按提示键打不开                                                                                                                 | 统一为实际生效的键位；建议按规范 §6.2 用 `Ctrl+Shift+O`，同步页脚、帮助、README，并补按键测试（不是只改文案）                                                                                         |
| P0-3 | `auto/cloud-sessions` 自定义面板                      | `extensions/auto/cloud-sessions/src/index.ts:602-676`                                          | 旧文件在 lint 豁免清单中，内部用 `data === '\r'`/`data === '\x1b'` 判确认/退出；Kitty 键盘协议下这些字节不匹配，Enter/Esc 失效                                                                            | 改用 `matchesKey`/`keybindings`；补普通字节、Kitty CSI-u 两种输入的确认/取消测试；随后删除该文件的豁免条目                                                                                            |
| P0-4 | `accuracy/todos` 设置页、`tui/custom-rename` 设置面板 | `extensions/accuracy/todos/ui/settings.ts:95-96`、`extensions/tui/custom-rename/src/ui.ts:322` | 用 `data === '\x1b' \|\| data === 'Escape'` 兜底；普通终端 Esc 可用，Kitty 协议下失效；两文件在 lint 豁免清单中                                                                                           | 统一改用规范化键位；补 Esc/Kitty Esc 测试；把文件从旧豁免清单移除或收窄为仅剩的合法例外                                                                                                               |
| P0-5 | `security/sandbox` 状态页                             | `extensions/security/sandbox/ui/panel.ts:56`、`208-212`、`228-233`                             | 状态页第一行的 `row.action === 'toggle'` 由 `Enter` 直接执行切换，但页脚写「`Enter 展开`」；同一个键在看详情与改状态之间冲突，且 `Space` 没有承担开关                                                     | 按 §3.6 拆成：`Enter` 展开详情/打开子页，`Space` 切换开关；状态行按 `[x]/[ ]` 或明确状态词显示；补状态行 Enter 不改状态、Space 改状态的断言                                                           |

### P1：与规范强制条文冲突，或同一交互在面板间不一致

| #    | 插件 / 入口                             | 证据                                                                                              | 问题                                                                                                                                                                                                | 改动计划                                                                                                                                                                                                                                    |
| ---- | --------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1-1 | `meta/preset` `/commands`               | `extensions/meta/preset/commands.ts:68-105`                                                       | 页脚写「`Enter 查看来源`」，实际按 Enter 先关闭列表，再用英文确认框问 `View source path?`；取消后不会保留原筛选结果；非 TUI 返回的是帮助文本而不是命令查询结果                                      | 改为列表内详情页（或保留列表的确认层）：`Enter` 进来源详情，`Esc` 才逐级退回；取消确认保留筛选和选中；确认框中文化；非 TUI 明确区分「帮助」和「查询结果」                                                                                   |
| P1-2 | `auto/pi-dynamic-pricing` 规则面板      | `extensions/auto/pi-dynamic-pricing/panel.ts:173-177`、`183-214`                                  | `t 启停` 改变规则状态，`Space` 没有绑定；§3.6 规定状态类动作归 `Space`，且不鼓励状态类字母别名；同时页脚把 `Enter 编辑` 与 `t 启停` 分开，但用户预期 `Space`                                        | 保留 `Enter 编辑`，把启停改到 `Space`（是否保留 `t` 作为兼容别名由用户定；建议先做兼容别名并补文档，后续再决定去留）；补 Enter 不改状态、Space 才改状态回归                                                                                 |
| P1-3 | `auto/pi-rate-limiter` 面板             | `extensions/auto/pi-rate-limiter/index.ts:560-620`、`panel.ts:38-44`                              | 面板用 `SettingsList` 渲染布尔配置行，`SettingsList` 的 `Enter` 与 `Space` 都 `activateItem()`，所以 Enter 会切换 `自动继续/全局共享/自适应`；页脚写「`Enter 编辑/切换`」，把编辑与状态切换混在一起 | 方案二选一：① 换成不依赖 `SettingsList` 的开关行，按 `Enter` 进编辑、`Space` 切换；② 若暂不想改共享组件，保留实际行为并在页脚明确写 `Enter/Space 切换`，登记为共享组件例外，不能只写「Enter 编辑/切换」。建议先做 ② 的透明化，再排 ① 的改造 |
| P1-4 | `meta/preset` `/tools`、`/skills`       | `extensions/meta/preset/tools.ts:299-305`、`skills.ts:397-402`                                    | 同上：`SettingsList` 让 `Enter` 切换启停；现有 footer 已如实写 `Enter/Space 启用/停用`，属于**已登记已知例外**，不是静默 bug                                                                        | 不擅自改锁定/复位/审计语义；先决定是否接受「共享 `SettingsList` 例外」；若改造，改工具行组件而非 preset 状态机，并把例外关闭                                                                                                                |
| P1-5 | `context/custom-compaction` 策略面板    | `extensions/context/custom-compaction/policy-ui.ts:269-275`                                       | `Tab`/`Left` 走 `switchTab(-1)`（上一个），`Shift+Tab`/`Right` 走 `switchTab(+1)`（下一个）；与其他面板 `Tab` 正向、`Shift+Tab` 反向相反                                                            | 改成 `Tab`/`Right` 正向、`Shift+Tab`/`Left` 反向；保留二级页 `Esc` 返回；补四方向与循环边界测试                                                                                                                                             |
| P1-6 | `observability/pi-time-journal` `/time` | `extensions/observability/pi-time-journal/ui/panel.ts:250-375`、`index.ts:715-725`                | 项目视图页脚写 `q 退出`，时间线视图写 `e 导出 ... q 退出`；实际 `Esc` 也可退出；没有底框，窄屏长 footer 可能把退出提示截掉；现有测试明确锁定「无底框」                                              | 退出提示与窄屏丢失按已批准口径修复；补底边框为推荐实现（保留无底框须登记「内嵌主视图」例外）；把退出提示统一成 `Esc 返回/关闭` 并把真正退出键放行；短宽测试断言最后一行仍有退出键；保留项目/时间线折叠与导出语义                            |
| P1-7 | `security/permission-gate` 两级面板     | `extensions/security/permission-gate/two-tab-panel.ts:1494-1497`                                  | `Tab` 只做 `cycleLayer(1)`，没有 `Shift+Tab` 反向；`←→` 切二级 tab；`confirm-tree.ts` 还有独立 `tab` 处理                                                                                           | 口径 C 已批准：加 `Shift+Tab` 反向一级循环，保留 `←→` 二级；确认树不改变倒计时/确认契约，只核对页签导航                                                                                                                                     |
| P1-8 | `auto/pi-model-router` 六页签面板       | `extensions/auto/pi-model-router/upstream/modules/pi/panel-input.ts:885-889`（另有顶部 tab 逻辑） | 六视图 `Tab`/`←`/`→` 循环，只有正向，没有 `Shift+Tab`；该目录整体在 lint `EXEMPT_FILES` 内，机械检查也看不到它                                                                                      | 口径 C 已批准：补 `Shift+Tab` 反向，保留 `left/right`；补各 tab 状态保持与 `Esc` 从子模式退回；把 lint 豁免从整个 `upstream` 收窄到真正不可改的上游渲染文件，或给新规则明确例外说明                                                         |
| P1-9 | `security/sandbox` 分类页签             | `extensions/security/sandbox/ui/panel.ts:180-188`                                                 | `left/right/Tab` 都能正向切分类，没有反向 `Shift+Tab`                                                                                                                                               | 口径 C 已批准：补反向；不要让编辑弹框吞掉 `Tab`；补「Tab 正/Shift+Tab 负/边界循环」测试                                                                                                                                                     |

### P2：需要先定风格或行为规范，暂不列为确定违规

| #    | 插件 / 入口                        | 证据                                                                                                                                                                                   | 观察                                                                                                                                                                      | 待定问题                                                                                                                                                                       |
| ---- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P2-1 | `meta/worktree` 自定义选择/确认 UI | `extensions/meta/worktree/lib/ui.ts:141`、`434`、`1305`、`1487`、`1567`、`1743`                                                                                                        | 多个确认/菜单同时接受 `Enter` 和 `Space`；这些多数是确认提交而不是 `[x]` 开关，不能直接按 §3.6 判错                                                                       | 统一为「菜单确认只 Enter，开关只 Space」还是保留双键兼容？若保留，需登记为确认菜单例外                                                                                         |
| P2-2 | `observability/session-analytics`  | `extensions/observability/session-analytics/index.ts:2784-2810`、`3095-3103`                                                                                                           | `Tab`/`Shift+Tab` 切的是当前视图的指标口径，不是页签；`Space` 展开/收起版本子行（详情而不是开关）；宽屏 footer 还有英文 `q to close`，短屏才有中文                        | 口径 C 是否只约束「页签」；`Space` 用于展开详情是否改为 `Enter`；英文 footer 是否清掉（属文案一致性，不是本次 lint）                                                           |
| P2-3 | `accuracy/todos` 页签              | `extensions/accuracy/todos/ui/panel.ts:470-480`、`tab-bar.ts:17-79`                                                                                                                    | 页签切换使用 `←/→`，没有 `Tab`/`Shift+Tab`；口径 C 已批准为通用页签规则，因此这是需补的兼容缺口                                                                           | 保留左右作为快捷，同时补 `Tab` 正向/`Shift+Tab` 反向；不改 `TabBar` 的焦点/搜索语义                                                                                            |
| P2-4 | `context/custom-compaction` 页签   | 同上 P1-5                                                                                                                                                                              | 存在 `Tab`/`Shift+Tab`，但方向与多数面板相反                                                                                                                              | 归入 P1-5 一次性修                                                                                                                                                             |
| P2-5 | `meta/selector`                    | `extensions/meta/selector/index.ts:321-384`；ADR-0145 D2/D4                                                                                                                            | `Enter` 是选择确认，`Tab` 是补充输入，不是页签切换；符合 ADR-0145 的专用应答契约                                                                                          | 不把它按面板页签规范改造；作为「应答原语例外」保留，只核对 footer 与 `Esc` 降级                                                                                                |
| P2-6 | 上下框颜色                         | 各面板 `TitleBar`/`bottomBorder` 调用点，例：`review/index.ts`、`preset/command-help.ts`、`pi-model-router/upstream/modules/pi/panel-render.ts`、`tui/btw/index.ts`、`answer/index.ts` | 顶框多为 `accent`/`bold`，底框有 `accent`、`dim`、`borderMuted` 多种；规范明确允许 `accent` 或 `borderMuted`，没有同色强制条文；`btw`、`pi-model-router` 走 `borderMuted` | 需要用户选一种视觉规则：A 上下同 `accent`（改动少、接近多数）；B 顶 `accent`、底 `borderMuted`（更克制，接近 `pi-model-router`）；C 按视图类型区分；选定前不将颜色差异列为 bug |
| P2-7 | `meta/preset` 字段编辑浮层         | `meta/preset/index.ts` 的 `showSelect/showMultiSelect/pickModel`；ADR-0144 D6 例外②                                                                                                    | 面板内字段编辑仍用面板挂载期间的叠加选择器，不是零浏览浮层；已有明确例外记录                                                                                              | 不在本轮顺手改；等用户决定是否把「编辑浮层」也纳入同一返回栈规则，涉及 `editField` 返回契约                                                                                    |
| P2-8 | `tui/btw` 特殊输入面板             | `extensions/tui/btw/index.ts:929-985`                                                                                                                                                  | 自定义贴底 overlay，持续输入；`?` 要留给文字输入，帮助走 F1；不属于列表/Form 的常规 Enter/Space 场景                                                                      | 只做专项回归（输入不丢、Esc 归还、关闭后草稿不覆盖），不要套普通面板的高度/tab 规则                                                                                            |

## 四、`?` 帮助面板审计（新增）

### 四.1 判定口径

用户要求 `?` 打开的内容应当是**本插件的公开命令/调用语义**（类似软件的快捷键/命令清单），不是杂七杂八的操作解释或面板私键教程。按这个口径：

- 帮助主体的一行必须是一个可回填/可调用的命令条目，`usage` 以 `/` 开头（或解析后确实是 `/命令` 模板）。
- 面板私键（`↑↓`、`Space`、`Esc`、`?`、`Ctrl+Shift+O`、`Tab` 等）属于当前面板的 footer/chrome 说明，不应伪装成帮助里的“命令条目”。
- 命令的 `description` 只解释这条命令的能力/目标/参数，不放“Tab 切标签、Enter 编辑”这类当前面板操作教程。
- `withPluginHelp` 的帮助主体本来就只渲染 `commands` 数组；`renderHelpText` 的第三个参数（键位说明）目前只进入文本帮助，不进入 `?` 面板。帮助层自身的 `Esc 返回 · Enter 回填 · ↑↓ 选择` 是帮助面板的导航 chrome，不计入插件的帮助条目。

### 四.2 核查结果

共检查 40 处 `withPluginHelp` 接线和对应的命令声明表；除下列问题外，大多数命令表的 `usage` 都是 `/...`，且与面板 `?` 共用同一表。

| 编号                                | 插件 / 位置                                                                                   | 证据                                                                                                                                                                                            | 问题                                                                                                                                                                                                                                                      | 改动计划（仅规划，本轮不改）                                                                                                                                                                                       |
| ----------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| H-1（P0，报告新增）                 | `auto/pi-dynamic-pricing`                                                                     | `extensions/auto/pi-dynamic-pricing/index.ts:44-49`、`312-323`                                                                                                                                  | `PANEL_COMMANDS` 把 `Enter`、`t`、`n`、`d` 作为帮助条目 `usage`；`withPluginHelp` 会把它们显示成“命令”。但它们不是斜杠命令；按 Enter 时 `bind` 把回填内容统一改成 `/pricing`，不能执行对应动作。ADR-0150 D10 之外的历史例外现在与「`?` 只列命令」直接冲突 | 帮助表先只保留 `/pricing`；面板编辑/启停/新增/删除的键位只留在面板 footer（不伪装成命令）。若要保留这些动作的“软件快捷”帮助，另立 ADR 修改 ADR-0150 D10，提供真正的带参命令与注册表，而不是靠 `bind` 假回填        |
| H-2（P1）                           | `auto/org`                                                                                    | `extensions/auto/org/commands.ts:19`、`23`                                                                                                                                                      | 帮助行描述含「看板当面按 w 不受门禁」「看板按 x 同款」，把面板私键/替代路径塞进命令说明；`?` 面板会直接显示                                                                                                                                               | `description` 改为命令能力本身（叫醒/中断）；面板 `w`/`x` 只在 footer/操作页说明；`/org help` 与面板 `?` 仍共用同一表但只含命令语义                                                                                |
| H-3（P1）                           | `meta/pi-shortcuts`                                                                           | `extensions/meta/pi-shortcuts/commands.ts:8-10`                                                                                                                                                 | `/shortcuts` 的描述含「(Tab 切标签，Enter 编辑)」，帮助面板的命令行变成操作教程                                                                                                                                                                           | 去掉括号里的面板键说明，描述只保留「编辑扩展快捷键：前缀键与各插件子键」；键位留给当前面板 footer                                                                                                                  |
| H-4（P1）                           | `security/permission-gate`                                                                    | `extensions/security/permission-gate/two-tab-panel.ts:3623-3627`                                                                                                                                | 内联帮助条目描述含「面板内按键见 footer」，是 URL/导航式元说明，不是命令语义                                                                                                                                                                              | 改为「打开权限门面板（规则 / 分析 / 设置）」；footer 自己说明按键                                                                                                                                                  |
| H-5（覆盖缺口，待登记）             | `tui/files` 的 diff/changes 视图、`meta/worktree` 自定义面板、`auto/pi-model-router` 上游面板 | `tui/files/ui.ts` 仅在文件选择器/动作选择器调用 `withPluginHelp`；`meta/worktree` 只有 `/worktree help` 文本帮助（`lib/handlers.ts:200`）；`pi-model-router` 上游面板没有 `withPluginHelp` 接线 | 这些面板若按新口径应有 `?` 帮助，当前缺少统一帮助层；也可能是刻意没有 `?`，需要逐项登记，而不是默默漏掉                                                                                                                                                   | 逐项决定：有公开命令且需要帮助的面板接 `withPluginHelp` + 共享命令表；输入型（`btw`/`questionnaire`）或无公开命令的共享原语登记例外；若 `/worktree help` 已经足够，明确它是文本帮助例外，不能让用户猜 `?` 是否可用 |
| H-6（文本帮助边界，不列为面板违规） | `observability/pi-time-journal`、`verification/ci-watch`、`meta/pi-lab` 等                    | 各 `commands.ts` 的第 3 参数提供面板键位说明；`withPluginHelp` 不把该参数渲染进 `?` 面板                                                                                                        | 面板 `?` 仍只显示命令表；但文本帮助与面板帮助的“键位说明”目前由同一文件提供，修改若不小心可能把键位重新带进命令描述                                                                                                                                       | 保留「文本帮助可以附键位、`?` 面板只列命令」的边界；在 `withPluginHelp` 层面加“面板只取命令行”的契约测试，避免未来改成把第三个参数拼进面板                                                                         |

### 四.3 `?` 帮助的自动保障怎么分层

| 保障                                               | 能检查什么                                                                                                                                         | 不能检查什么 / 放哪一层                                                                              |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 静态 lint（建议新增） `help-command-usage`         | `HelpCommand` 声明表的字面 `usage` 必须以 `/` 开头；`/custom-compaction-setting` 这类模板必须能解析为斜杠命令。直接拦住 H-1 的 `Enter`/`t`/`n`/`d` | 不知道命令是否真的 `registerCommand`，也看不到运行时动态拼接的完整命令；模板与跨文件需解析或允许清单 |
| 静态 lint（建议新增） `help-description-key-hints` | 仅针对 `HelpCommand` 的 `description`，禁止 `Enter`/`Space`/`Esc`/`Tab`/`↑↓`/`看板按`/`面板内按键` 等面板操作提示，拦住 H-2 至 H-4                 | 不禁止所有 `description`（命令参数和目标仍需解释）；不把普通 UI 的 `settings` 描述当帮助，避免误报   |
| 契约测试（非 lint） `help-commands-registered`     | 启动真实扩展工厂并捕获 `pi.registerCommand` 的名称；断言帮助表每个叶命令都有注册（支持父命令+子命令/动态模板）                                     | 需要处理插件加载、mock API、别名；比正则更可靠，适合 `test/vitest/`                                  |
| Headless 行为测试                                  | 打开 `?`，解析渲染行，断言每个帮助条目以 `/` 开头、无面板键教程、按 Enter 只回填命令且不执行；按 Esc 回原面板                                      | 不依赖渲染像素外观；F1 可达、焦点归还再用真实 Pi PTY e2e                                             |

**结论**：`?` 这条可以 lint，但要拆成「命令形状/描述」静态 lint + 「是否真注册」契约测试 + 「Enter 回填/不执行」行为测试；一个正则包打天下会误报动态命令和合法参数说明。

## 五、没有塞进 lint 的问题，准备怎么检查（回答上轮问题）

不是「不检查」，而是不能靠纯文本 lint 可靠判断业务意图，改由生产组件的行为测试和真实 Pi 验收。统一采用 **headless 行为测试优先、真实 PTY 只验终端/焦点边界**；每条测试都要断言结果状态，不只断言退出码或出现某段文字。

| 检查对象                         | headless 做法（vitest）                                                                                                                                                         | 真实 Pi / 手工补充                                                                         | 失败判据                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| `Enter` vs `Space`（口径 A）     | 挂载生产面板，注入 `\r` / ` `（用 `dispatchInput`），前后比较状态、回调调用次数、写盘文件/handler spy；状态行断言 Enter 不改、Space 改；确认菜单断言 Enter 提交、Space 不误提交 | 代表面 PTY 验焦点与视觉 `[x]/[ ]`                                                          | Enter 触发 toggle/保存；Space 进入详情；按键提示与状态变化不一致     |
| `Esc` 逐级返回（口径 B）         | 给列表→详情→第二级/向导做状态路径测试：每层按 `Key.escape` 与标准字节/Kitty 序列，断言层级、筛选、选中、滚动、未提交草稿；只有根层关闭                                          | 对 `files` diff、`preset /commands`、`doc-review` 或 `pi-rewind` 做真实 PTY Esc + 焦点归还 | 一层 Esc 直接关整个面板；返回跳层；筛选/光标丢；关闭后主输入草稿被改 |
| `Tab` / `Shift+Tab`（口径 C）    | 驱动页签面板，分别发送 `\t` 与 `\x1b[Z`（或项目键位表的等价序列），断言正向/反向/首尾回环；输入/搜索/补全态断言不切页；切换后选中记忆按口径检查                                 | `pi-lab`/`org`/`permission-gate`/`model-router` 各一个 PTY 用例；F1 与 Tab 不冲突          | Tab 反向或无效；输入态被吞/误切；切换重置焦点或筛选                  |
| 边框、分隔线、颜色角色（口径 D） | 用确定性主题 stub 渲染，断言首行 `── 标题 `、尾行纯横线、内部线缩进、每行 `visibleWidth <= width`、颜色通过 `theme.fg` token 而不是硬编码 ANSI；多宽度 80/60/48                 | `permission-gate`/`preset`/`btw` 等代表面人工看色；不把具体色相当行为正确性                | 缺上/下框、超宽、方角/硬编码色、分隔线跟 footer 顺序错               |
| 长内容与短窄屏                   | 用超过视口的 fixture，测滚动前后最后一行仍是退出提示；80×24、60×20、48×12；`renderToSnapshot` + `assertWithinWidth`                                                             | 真实 PTY 只复核裁剪/焦点，避免把 `[REVIEW]` 当自动通过                                     | 末行无退出键；滚动越界；内容撑爆；底框消失                           |
| `?` 帮助语义                     | 打开帮助，解析所有正文行/命令行只含 `HelpCommand`；断言无面板键教程、Enter 只回填、Esc 返回、帮助不执行动作；对 H-1 类非斜杠条目做负例                                          | 真实 PTY 验 F1（输入态）和 `?`（普通态）可达、返回原焦点                                   | 帮助出现 `Enter`/`t` 伪命令；按 Enter 执行了动作；帮助返回后状态丢失 |
| `SettingsList` 例外              | 单测捕获 `SettingsList` 的 `activateItem` 路径，明确断言 Enter 与 Space 实际触发的副作用；若登记例外，断言 footer 同时写出两键；若改造，断言 Enter 只进入编辑                   | 真实 Pi 检查 `/tools`、`/skills`、`/rate-limit` 的实际键位                                 | footer 少写实际键；Enter 静默改状态；例外无登记                      |

**静态 lint 的边界**：lint 只负责可证明的技术写法（原始键字面量、硬编码色、方角、render 返回值变异、help 表形状等）；「语义是否正确」必须由上述行为测试给出证据。真实 Pi e2e 只 mock 外部 LLM，调试/测试加 `--no-session`，按 `test/README.md` 的预算执行。

## 六、未使用、未安装与疑似退役插件盘点（新增）

### 六.1 盘点方法

用 `scripts/sync-profiles.yaml` 对照全部 68 个目录：`user-install` 显式 51 项、`project` 使用 `*` 减 `exclude`（57 项）；再查源码/测试/文档引用。**未进入安装 profile 不等于代码无用**（可能是手动安装、可选实验、纯库），本报告只列候选，不执行删除。

### 六.2 结果

| 分类                                      | 单元                                                                                                                                                                                                                                                        | 证据                                                                                                                                  | 结论/计划                                                                                                                                          |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 两个 profile 都未安装（非纯库）           | `auto/file-trigger`                                                                                                                                                                                                                                         | 不在 user-install；project 显式 exclude；只有本地 smoke/测试和 README，硬编码 `/tmp/agent-trigger.txt`，无命令/工具注册               | **候选退役或明确标注手动可选**；先问是否仍有人用外部文件触发；不用就移出维护清单/测试预算，不能默默留在源码里                                      |
| 两个 profile 都未安装（非纯库）           | `auto/pi-rate-limiter`                                                                                                                                                                                                                                      | 不在 user-install；project 显式 exclude（注释「不常用/需特殊 setup」）；仍有多份 vitest/e2e/helper 和面板                             | **不是死代码**，是默认不启用；保留则作为按需安装的可选扩展，若要删须先决定是否放弃 429 节流/重试能力；P1-3 仍按本报告处理                          |
| 两个 profile 未安装                       | `tui/split-fork`                                                                                                                                                                                                                                            | 不在 user-install；project 显式 exclude；只在 macOS+Ghostty 注册 `/split-fork`；有单向 e2e                                            | **可选/平台专属候选**，不建议直接删；若要保留应在 README/配置中明确「手动安装」；若团队无 Ghostty 使用记录再退役                                   |
| 两个 profile 未安装（演示）               | `context/demo-prompt-customizer`、`tui/demo-catch-the-fox`                                                                                                                                                                                                  | 两者均被 project exclude，且不在 user-install；文档已称演示                                                                           | **演示资产候选归档/移除**；保留则维持明确排除，不占默认安装面                                                                                      |
| ~~Project profile 泄漏~~（已退役，票 15） | `context/demo-input-transform-streaming`                                                                                                                                                                                                                    | 不在 user-install、**不在 project exclude**，而 project `extensions: '*'`；目录有 `pi.extensions: ["./index.ts"]` 且注册 `input` hook | 若它是演示，按 profile 约定应像另两个 demo 一样显式排除；这是配置卫生问题，不是“无用插件”问题。修复需单独改 `sync-profiles.yaml`，本轮不改         |
| 纯库，不是插件                            | `meta/pi-analytics-export`                                                                                                                                                                                                                                  | 不在 profile 的扩展安装列表（显式 exclude），但被 `session-analytics`、`pi-time-journal` 多处 import                                  | **不能删除**；是依赖库。`meta/pi-state` 同样被 `pi-config`/`preset`/`permission-gate`/`pi-time-journal` 使用；`meta/pi-tui-helpers` 被面板广泛使用 |
| 已退役（墓碑）                            | `retiredAssets.extensions` 列出的 `tools`、`skills`、`commands`、`prompt-editor`、`mode-switcher`、`test-analysis`、`session-breakdown`、`git-checkpoint`、`pi-eventlog`、`qna`、`deepseek-peak-pricing`、`git-merge-and-resolve`、`go-to-bed` 及旧 demo 名 | 当前 68 个源目录中没有这些名字；`retiredAssets` 是同步清理垫片                                                                        | **不重复实现、不重新加入安装 profile**；只需保持墓碑与目标目录剪枝一致                                                                             |
| 易误判但保留                              | `auto/control`、`auto/org`、`observability/pi-time-journal`、`observability/session-analytics`                                                                                                                                                              | control 被 org 依赖；time-journal 与 session-analytics 指标/用途不同（精力/时间 vs token/cost/tool）；均在有效 profile 或项目工作流中 | 互补/依赖，不列退役候选                                                                                                                            |
| 易误判但保留                              | `tui/quit`                                                                                                                                                                                                                                                  | 源码没有 `registerCommand('quit')`，但挂 `session_shutdown` 打印总结卡并有 e2e（`test/e2e/extensions/quit/`）                         | 它是事件钩子型插件，不是死插件；README/注释若声称注册 `/quit` 应以实际为准（后续文档修正）                                                         |

## 七、逐插件盘点（68 个分发单元）

标记：**P0/P1/P2** = 上文问题编号；**REF** = 现有实现可作为正向参照但不是规范来源；**N/A** = 无自绘面板或无该交互；**行为待测** = 静态扫描未见代码级反例，但本轮未对每个视图做完整 headless/e2e 行为重放。

### A. 有直接交互面或特殊 UI 的 34 个单元

| 单元                              | 当前 UI / 入口                                                  | 盘点结论与计划                                                                                                                                                                                                       |
| --------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accuracy/todos`                  | `/todos`，搜索、四作用域、详情页                                | 搜索态让出 `?`、详情 `Esc` 回列表、Enter 只操作/详情都有既有迁移测试；设置页有 P0-4 原始 Esc 兜底；页签只用左右（P2-3）；行为待测：删除后保留选中、搜索退出保留关键词、长详情滚动                                    |
| `auto/cloud-sessions`             | 同步/设备/配置/覆盖确认多面板                                   | P0-3 原始 `\r`/`\x1b`；其余样式与外框已有；修后补「确认/取消/输入数字」的普通与 Kitty 键测试；不改同步判定                                                                                                           |
| `auto/loop`                       | 循环预设确认                                                    | 一次性确认菜单，Enter 确认符合菜单/确认语义；`Esc` 取消已有；不扩成查询面板；行为待测只补短屏底框不丢                                                                                                                |
| `auto/org`                        | `/org` 看板/命令/任务                                           | `Tab`/`Shift+Tab` 已做正反向（`board.ts:3915`）；H-2：帮助描述含看板私键，需改为纯命令语义；保留多视角与命令表同源；补短屏和返回位置的回归即可                                                                       |
| `auto/pi-dynamic-pricing`         | `/pricing` 规则列表                                             | P1-2 `t` 启停没有 Space；H-1：`?` 把 `Enter`/`t`/`n`/`d` 当命令显示，修后帮助只保留 `/pricing` 并把面板键留在 footer；Enter 编辑已正确；核对编辑/删除/新增取消不落盘                                                 |
| `auto/pi-model-router`            | `/model-router` 六视图                                          | P1-8 无 Shift+Tab；H-5：未接共用 `withPluginHelp`，需确认自有帮助或补接；有中文 tab 条和状态保持的设计记录；修复后补 Tab/Shift+Tab、子模式 Esc、view 选中记忆；不要动上游供应商适配                                  |
| `auto/pi-rate-limiter`            | `/rate-limit` 设置面板                                          | P1-3 `SettingsList` Enter/Space 混用；保留配置/重试命令语义，先选透明化还是改控件                                                                                                                                    |
| `auto/pi-rewind`                  | `/checkpoint`、`/rewind` 选择器                                 | 迁移测试覆盖返回检查点、Ctrl+S/N/D、帮助；`Tab` 是存储范围切换不是页签；补 Esc 逐级（保存位置→检查点→列表）、长列表滚动；不改破坏性确认和范围边界                                                                    |
| `context/custom-compaction`       | 策略/方法/设置多页                                              | P1-5 Tab 方向反；已有 Enter/Space 分工、重入 view 测试；修方向时保留二级页 Esc 和设置模型开关例外                                                                                                                    |
| `context/project-subpath-context` | `/subpath` 分区面板                                             | `Esc` 按 preview→detail→close 逐级，`Enter` 编辑/进入，左右切段；`Tab` 注释明确不占一级；行为待测：过滤态 Esc、层切换保留位置；不改配置层语义                                                                        |
| `context/resources-tree`          | `/resource-tree` 设置                                           | `Space` 开关、`Enter` 进入/编辑；无 Tab 页签；修后补开关重开持久和空态；不改资源发现                                                                                                                                 |
| `context/smart-context`           | `/smart-context` pack 列表/详情                                 | `Space` 只切开关、`Enter` 进 record/config，`Esc` 模式逐级；静态未见 P0/P1；补模型 guidance 交接不受面板关闭影响                                                                                                     |
| `meta/_widget-wrangler`           | `/wrangle` widget 列表                                          | `Space` 切换显隐、Enter 不切换；无页签；补过滤态 `?` 让位、Esc 先清过滤再关闭的既有断言（已有相关测试，纳入回归）                                                                                                    |
| `meta/pi-lab`                     | `/lab` 分桶/汇总、实验操作                                      | `Tab`/`Shift+Tab` 正反向、一级/二级页签分离；`Esc` 从二级回一级；作为正向参照 REF；仍需行为待测「二级设置/重置 Esc 是否回正确父视图、Metrics 不丢」                                                                  |
| `meta/pi-logger`                  | `/log` 三步向导                                                 | 三步共用 `openListPanel`，帮助/底框统一；无页签；行为待测仅补「第三步 Esc 回第二步、取消不写入」                                                                                                                     |
| `meta/pi-session-tree`            | `/custom-session-tree`、`/tree-stats`                           | 树有搜索/跳转/视口；`Esc` 在搜索/跳转/范围/标签编辑态逐级；仍是「是否强制二级详情」待决策项，不新增详情页除非用户批准；`/tree-stats` 是文本通知，不强制面板化                                                        |
| `meta/pi-shortcuts`               | `/shortcuts` 列表、编辑、palette                                | H-3：`/shortcuts` 帮助描述含 Tab/Enter 教程词，需移除；palette `Tab`/`Shift+Tab` 已正反向；编辑态 Esc 取消；补冲突裁决后焦点/未保存值不变；不改 leader-key 分发                                                      |
| `meta/preset`                     | `/preset`、`/prompt`、`/tools`、`/skills`、`/mode`、`/commands` | P1-1 `/commands` 关闭后再英文确认；P1-4 工具/技能 Enter/Space 例外；其余列表 Enter 详情/Space 选用、来源行已测；计划优先修 `/commands`，共享组件例外另议                                                             |
| `meta/selector`                   | 共享选择/确认原语                                               | P2-5；Enter 确认、Tab 补充是 ADR-0145 专用契约，不当普通页签修；清点 footer、Esc 降级和无人值守语义后只做回归                                                                                                        |
| `meta/ui-decision`                | `/ui-decision` 能力列表/详情                                    | `Enter` 进详情、`Space` 切能力、`Esc` 从详情回列表；静态未见 P0/P1；保留总控禁用原因/保存失败文案                                                                                                                    |
| `meta/worktree`                   | worktree 选择/操作/确认                                         | P2-1 Enter/Space 双确认候选；H-5：自定义面板未接共用 `?` 帮助，只有 `/worktree help` 文本；先把按键契约定为确认例外或收窄，再补取消/返回和销毁确认不丢目标                                                           |
| `observability/pi-time-journal`   | `/time` 项目/时间线                                             | P1-6 退出提示、无底框、窄屏；列表视口和位置提示已有；保留 `t/←→` 周期语义与 `e` 导出；先定底框/提示规则                                                                                                              |
| `observability/session-analytics` | `/session-analytics` 统计视图                                   | P2-2 Tab/Shift 切指标、Space 展开版本、宽屏英文 footer；已有「只有需翻页视图捕获 PgUp/PgDn」的专门测试；保留四视图图表，不强行二级详情                                                                               |
| `security/permission-gate`        | `/permission-gate` 策略/历史/分析、确认树                       | P1-7 无 Shift+Tab；H-4：帮助描述含「面板内按键见 footer」元说明，需精简；确认树有倒计时、无人值守与硬拦截约定，不重写确认交互；只核对页签反向、Esc 返回层级与过滤态                                                  |
| `security/sandbox`                | `/sandbox` 状态/网络/文件/来源/帮助                             | P0-5 状态页 Enter 改开关；P1-9 无 Shift+Tab；保留状态页快捷切换但先将键位分开；补危险操作确认不因焦点返回绕过                                                                                                        |
| `tui/answer`                      | `/answer` 逐项回答                                              | `Tab`/`Shift+Tab` 上/下一题，Enter 下一题/提交，`Shift+Enter` 换行；输入态保留草稿；行为待测：取消问卷、回到上一题答案不丢，抽取出错结果是 notify（历史欠账不本轮顺手改）                                            |
| `tui/btw`                         | `/btw` 贴底对话框                                               | P2-8 特殊持续输入；`?` 留给输入、F1 帮助；只做输入/退出/草稿回归，不套常规面板页签和高度规则                                                                                                                         |
| `tui/custom-rename`               | `/auto-rename` 设置/试跑                                        | P0-4 原始 Esc 兜底；已有 Enter/Space 表单迁移；修 Esc 后补「编辑文本时 Esc 只取消当前输入、不退出面板」                                                                                                              |
| `tui/files`                       | `/files`、`/diff`、`/changes`                                   | P0-1 内置 diff Esc 与滚动；H-5：diff/changes 未接 `?` 帮助；选择器已有 F1 搜索帮助和动作去向；`/changes` Enter 会关列表后 notify 路径，没有详情返回（P1 候选：改成面板内查看路径/时间并可 Esc 回列表，不改变更采集） |
| `tui/plannotator-tui`             | `/plannotator-tui` 文件选择/外部 Herdr                          | 选择器有顶框/footer/中文空态；外部评审界面不在本仓，不能声称迁移完成；只核对选择器 Esc 取消、打开外部面板后焦点归还                                                                                                  |
| `tui/questionnaire`               | 模型驱动问卷                                                    | `Space` 多选、`Enter` 提交/补答、`Tab`/`Shift+Tab` 切题；无公开命令所以不挂 `?` 帮助是已登记例外；补取消不等于同意、多选/其他互斥和 Esc 回退                                                                         |
| `verification/ci-watch`           | `/ci-watch` 监控菜单/配置                                       | P0-2 Ctrl+O 提示错误；已有 `?` 帮助和无「重跑」文案断言；不扩建失败日志浏览器，只修提示/实际键与滚动预算                                                                                                             |
| `verification/doc-review`         | `/doc-review` 向导与分块设置面板                                | 向导多屏 Esc 规则由 `wizard.ts` 与 `doc-review-key-contract.test.ts` 锁定，命令层不抢 Esc；分块设置面板已有帮助和底框；补面板内 Esc 返回上一屏而不退到主输入、取消不写回；不改评分/模块顺序                          |
| `verification/review`             | `/review` profile/target/执行面板                               | 五种选择/结果面板共享 `withReviewHelp` 与中文 footer；静态扫描未见 P0/P1；补多屏 Esc 返回保留已选 profile/target、搜索输入态 F1 可达、取消不启动评审                                                                 |

> 说明：表中 A 类按「有自绘交互面」归并；`meta/pi-tui-helpers` 是共享零件库，不单独作为产品入口列入上表，下面按纯库列出。

### B. 无自绘交互面的 34 个单元（本轮不纳入面板改造）

| 单元                                     | 当前形态                                | 本轮结论                                                                                                     |
| ---------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `accuracy/bash-timeout`                  | 工具参数/钩子                           | N/A，无面板                                                                                                  |
| `accuracy/edit`                          | 工具                                    | N/A                                                                                                          |
| `accuracy/structured-output`             | 工具                                    | N/A                                                                                                          |
| `accuracy/truncated-tool`                | 工具                                    | N/A                                                                                                          |
| `accuracy/uv`                            | 工具/参数                               | N/A                                                                                                          |
| `auto/auto-stage-on-exit`                | notify                                  | 一次性提示，不强制面板                                                                                       |
| `auto/continue`                          | notify                                  | 一次性提示，不强制面板                                                                                       |
| `auto/control`                           | notify/status；`/control-sessions` 文本 | 文本查询，不在面板整改首批；后续只检查输出可读、非交互可回显                                                 |
| `auto/file-trigger`                      | notify                                  | 无交互；两个 profile 都未安装，候选退役或明确手动可选（见第六节）                                            |
| `auto/no-sleep`                          | notify/命令                             | 无面板                                                                                                       |
| `auto/notify`                            | 通知                                    | 无面板                                                                                                       |
| `auto/pi-tmux-status`                    | tmux 状态栏                             | N/A（且为合规豁免）                                                                                          |
| `auto/spin-guard`                        | 命令/通知                               | 无面板                                                                                                       |
| `context/claude-rules`                   | notify                                  | 无面板                                                                                                       |
| `context/demo-input-transform-streaming` | demo                                    | 已按票 15 退役并登记墓碑；project profile 不再安装                                                           |
| `context/demo-prompt-customizer`         | demo                                    | 非产品                                                                                                       |
| `context/goal`                           | confirm/select/status                   | Pi 原生确认与状态，不强制重造；仅核对取消与原生选择一致                                                      |
| `meta/pi-analytics-export`               | 纯库                                    | N/A                                                                                                          |
| `meta/pi-config`                         | `/config` 文本                          | 文本查询，暂不加面板；检查空/无匹配/失败文案                                                                 |
| `meta/pi-journal`                        | `/journal` 文本/notify                  | 文本结果，暂不加面板；不改变事实流水                                                                         |
| `meta/pi-state`                          | 纯库                                    | N/A                                                                                                          |
| `meta/pi-tui-helpers`                    | 共享 UI 零件库                          | 承载边框/帮助/视口零件；`withPluginHelp` 只渲染命令表，后续为帮助命令形状/描述补契约测试，不单独要求面板行为 |
| `security/confirm-destructive`           | 共享确认原语                            | 确认语义本体，不改造为查询面板；仅回归                                                                       |
| `security/dirty-repo-guard`              | 共享确认                                | 同上                                                                                                         |
| `security/protected-paths`               | notify/硬拦截                           | 硬拦截结果提示，不做面板                                                                                     |
| `security/secret-firewall`               | notify/命令                             | 无面板                                                                                                       |
| `security/trust-github-repos`            | 命令/工具                               | 无面板                                                                                                       |
| `tui/demo-catch-the-fox`                 | widget                                  | 演示，不改造                                                                                                 |
| `tui/message-time`                       | 小工具                                  | 无面板                                                                                                       |
| `tui/quit`                               | 退出时段输出                            | 不是交互覆盖层面板，不按面板规则硬套                                                                         |
| `tui/recap`                              | notify                                  | 一次性摘要，暂不面板化；若加长结果滚动另立需求                                                               |
| `tui/session-tree-label`                 | notify/status                           | 无面板                                                                                                       |
| `tui/split-fork`                         | notify/命令                             | 无面板                                                                                                       |
| `tui/whimsical`                          | status 标签                             | 状态栏文本，无面板；不改变已有字符白名单/豁免裁决                                                            |

## 八、建议的改动批次（口径已批准；本轮不执行）

### 批次 0：先补 `?` 帮助语义与检查能力

1. 新增静态 lint（建议 `help-command-usage`）：帮助表的 `usage` 必须以 `/` 开头；动态命令要解析为斜杠模板或有显式白名单。先默认只覆盖 `HelpCommand` 声明表，避免误伤普通字符串。
2. 新增静态 lint（建议 `help-description-key-hints`）：帮助描述禁止面板操作键/「看板按」「面板内按键」类教程；用命令表夹具验证误报边界。
3. 增加契约测试（非 lint）：捕获 `pi.registerCommand`，验证帮助表每个命令都有真实注册；增加 `withPluginHelp` 只渲染命令表的 headless 断言。
4. 修 H-1 至 H-4；H-5 先逐项登记例外或补接，不要静默漏掉。

### 批次 1：先修「按提示按了没反应」（低语义风险）

1. `tui/files` 内置 diff：Esc 识别 + 滚动视口 + 短屏/长内容测试（P0-1）。
2. `verification/ci-watch`：`Ctrl+O` 与 `Ctrl+Shift+O` 统一，页脚/帮助/README 同步（P0-2）。
3. `auto/cloud-sessions`、`accuracy/todos` 设置页、`tui/custom-rename`：原始 Enter/Esc 改规范化键位，补 Kitty 键测试（P0-3/P0-4）。
4. 上述文件逐个收窄 `LEGACY_KEY_LITERAL_FILES`，不要一次性删除所有历史豁免。

**验收**：`npm test` + 相关 headless 用例；真实 Pi 仅对需要 PTY 的 Esc/F1 焦点路径跑 e2e（`CI=true bash test/e2e/scripts/run-e2e.sh --ext <unit>`），不把退出码当验收。

### 批次 2：统一明确的状态键与可见行为（口径 A 已批准）

1. `security/sandbox` 状态页：Enter 展开/详情、Space 开关，修错误 footer（P0-5）。
2. `auto/pi-dynamic-pricing`：启停绑定 Space，按口径 A 收窄 `t` 兼容别名并保留 `?` 帮助只有命令条目（P1-2/H-1）。
3. `auto/pi-rate-limiter`：优先透明化 `SettingsList` 的 Enter/Space 行为并登记共享组件例外，再排控件改造；不动数字配置校验（P1-3）。
4. `meta/preset` `/commands`：原位详情/确认返回栈、中文确认、保留筛选（P1-1）。
5. `meta/preset` `/tools`、`/skills`：共享 `SettingsList` 例外按已批准口径 A 逐项处理，不改锁定/复位/审计语义（P1-4）。
6. `auto/org`、`meta/pi-shortcuts`、`security/permission-gate`：把 H-2/H-3/H-4 的帮助描述改为纯命令语义。

**验收**：对每个条目断言「Enter 分支没有写入状态」「Space 改变状态」「确认取消后原焦点/筛选仍在」；用状态文件或回调计数验证，不只看 footer 文本。

### 批次 3：Tab 导航与 Esc 返回栈（口径 B/C 已批准）

1. `context/custom-compaction`：Tab 正向、Shift+Tab 反向，核对二级页返回（P1-5）。
2. `security/permission-gate`、`security/sandbox`、`auto/pi-model-router`：补 Shift+Tab 反向；确认树/子模式不误抢 Esc（P1-7/P1-8/P1-9）。
3. 补统一任务矩阵：每个有页签面板测 Tab、Shift+Tab、首尾边界、搜索/输入态让位；每个有二级详情/Wizard 面板测 Esc 逐级、取消不改状态、返回保留选中与筛选。
4. `accuracy/todos` 补 Tab/Shift+Tab 兼容；`project-subpath-context` 等用左右/自身键位切页的面板按口径 C 核对，不破坏原有快捷键。

### 批次 4：边框、色彩与文案一致性（口径 D 已批准）

1. `pi-time-journal` 底框/退出提示/窄屏（P1-6）；`session-analytics` 宽屏英文 footer、Space 展开语义（P2-2）。
2. 统一边框角色的实现可收敛到 `pi-tui-helpers`，但只收「具体选定的颜色 token」，不强制所有组件的行数和布局相同。
3. `files /changes` 结果留在面板内并可 Esc 返回，还是维持 notify 结果；这是交互变更，单列审核（不要和 Esc 修复捆在一起）。
4. 对 `meta/preset` 编辑浮层、`tui/files` 多选搜索重建、`session-analytics` 特殊视图等保留专项 ADR/例外，不用一个 lint 一概而论。

## 九、批准状态与实施票

- 已批准：口径 A（状态只认 Space，纯选择器/确认菜单例外）、B（Esc 逐级返回）、C（页签 Tab 正向 / Shift+Tab 反向）、D（按语义角色检查颜色，不把颜色差异先判为 bug）。
- 已批准：按批次顺序实施，先修「按提示操作失败」的批次 1。
- 已确认的小项：
    1. `pi-dynamic-pricing` 新增真实带参命令，修订 ADR-0150 D10；见票 03。
    2. 只要求有公开命令的面板提供 `?` 帮助；增加公开命令面板覆盖检查与显式例外清单；见票 04。
    3. `split-fork` 是 macOS + Ghostty 的会话分叉插件（复制分支为新 session 并在右侧分屏启动新 pi），保留为手动/平台可选；`demo-input-transform-streaming` 正式退役并从 project profile 清除；见票 15。
    4. 接受测试夹具改用 `node --import tsx`（移除受限沙箱的 IPC 管道依赖，不改插件行为）；见票 01。
- 本地 ticket tracker：`.scratch/tui-interaction-audit/issues/`，共 15 票，按依赖编号 01 → 15。
- 实施边界：票 05 不捆绑 `/changes` 面板化决策；票 09 先做共享 `SettingsList` 例外的显式化，不把范围扩成控件重写；`file-trigger`、其他 demo、`pi-rate-limiter`、`split-fork` 本轮保持现状。
