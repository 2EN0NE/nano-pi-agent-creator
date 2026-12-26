# ADR-0161: Agent 免确认模式：单段生效 + 询问收口

- 状态：accepted
- 日期：2026-12-13
- 关系：修改 [ADR-0068](0068-remote-mode-confirm-exemption-cwd-scoped.md) 的 D4（静态许可 + 动态生效）、
  D6「不纳入」第 2 条（否决 patch `ctx.ui`）、D7（按调用点枚举 11 处）；部分修订
  [ADR-0143](0143-unattended-rescue-entry-transition.md) D1（占用者清单核对失去对象）、
  [ADR-0139](0139-pi-extension-design-language.md) D2（救援面板过渡约定作废）、
  [ADR-0097](0097-permission-gate-model-endorsement.md) D6、
  [ADR-0100](0100-model-adjudication-two-sided.md) D8、
  [ADR-0098](0098-permission-gate-endorsement-modes-and-history.md)「后果」第 4 条，以及
  [ADR-0145](0145-list-confirm-ownership.md) 中的标识符引用。覆盖面变化只来自 `isArmed()` → `isEnabled()`
  （`licensed-idle` 并入 `on`：带 flag 即视为无人值守，permission-gate 的模型裁决与倒计时在生效期
  整段不跑，见行为事实 3，需另立决策），`unattendedDefault` 是纯改名；
  延伸 [ADR-0090](0090-multi-channel-external-confirmation.md)（通道无关外部确认）
- 术语：**Agent 免确认模式**、**UI 收口**、**免确认默认值**、**免确认运维面**（见 `GLOSSARY.md`）
- 更正（2026-12-13，评审返工；只追加，不改写正文）：① D5 的阻塞门禁 `npm run lint:dialog` **尚未落地**（`package.json`
  的 `scripts`、`check` 链、`scripts/health.mjs` 与 CI 均无此脚本）——落地前「权衡」里「D5 门禁」这一对价不成立，
  不得据此宣称已有编写期兜底；落地判据为 `npm run lint:dialog` 对故意违规的夹具退出码非 0、对干净树退出码 0，
  并接入 `check` 链。② D9 的改名表不涉及审计取值：`decision: 'unattended'` / `denyCause: 'unattended'`
  **保留不改**（ADR-0101 的四桶口径与外部通道依赖它），改名只覆盖日志器名、flag、状态槽、全局桥与状态栏 key。
- 更正（2026-12-13，实施收尾；只追加）：D5 的 `npm run lint:dialog` **已落地**并为阻塞模式——`scripts/check-dialog-coverage.ts` 已进 `package.json` 的 `check` 链，`test/vitest/scripts/dialog-coverage.test.ts` 用干净/违规两个夹具锁住「干净 exit 0、违规 exit≠0」。当前全仓 435 个文件、0 处未声明。D7 的契约收缩同批完成：`__confirmGateApi` 与 `/unattended` 命令已删除，桥只剩只读 `__noAgentConfirmApi.isEnabled()`（wechatbot 侧同步迁移）。
- 更正（2026-12-13，评审返工 ②；只追加）：① D5 门禁此前整类漏判**显式类型实参**（`ctx.ui.custom<T>(` / `showSelect<T>(`——全仓 65 处不可见，`permission-gate/confirm-tree.ts` 的 A 类确认树即在其中），现按 `(?:<[^()\n]{0,200}>\s*)?\(` 匹配，并新增「泛型调用同样被拦」夹具；② 注解判据收紧为必须带理由（`// dialog-source: human|agent <理由>`，裸标记不算声明），并把 `// dialog-source: agent` 补进 D5（跨函数/文件的在场判定交接，原三条判据仍有效）；③ D5 原文「进 CI 与 `health`」的 `health` 部分收窄：`scripts/health.mjs` 是观测工具、不跑任何 lint 门禁（`lint:tui` 同），该门禁的实际拦截点是 `package.json` 的 `check` 链与 CI；④ 验证方式里的**对抗 e2e** 已落地（`test/e2e/extensions/no-agent/` + `test/e2e/helpers/no-agent-rogue-dialog.ts`）：`on` 下绕过 selector 直调 `ctx.ui.confirm` 的扩展立即返回、`off` 下同一扩展真的弹框；收口失效的 `ui_prompt_start` 报警与状态栏 `\| no-agent!` 由 `test/vitest/extensions/no-agent-gate.test.ts` 的真实断言锁住（原断言 `toBeDefined()` 为空）；⑤ 与 SPEC-0004 C3（「专用面板不得撤除」）及 SPEC-0003 非目标的冲突已按 D8 双向对齐：两个 SPEC 均追加修订记录并指向本 ADR。

- 更正（2026-12-13，评审返工 ③；只追加）：① D6.3 的状态文本计数**改名**：`兜底命中` → `收口失效`（`no-agent.ts` 的 `statusDetailLines`）。理由是「兜底」在 ADR-0068/D4 语境里指 fail-closed（未声明默认值 → 按取消），与「生效期仍有对话框真的弹出」是两件事，同名会让值班把「收口失效 M 次」读成「拒绝了 M 次」；口径本身不变（仍 = `ui_prompt_start` 在生效期的触发次数）。② D5 门禁的**作用域归属**收紧：原实现把外层作用域（含其内部全部嵌套函数体）整段拼起来匹配标记，于是「同一入口函数里另一个 command handler 写了 `isEnabled()`」会给未声明调用点背书（实测假阴性：工厂级未声明 `ctx.ui.confirm` 报 exit 0）；现在外层只取「到下一层起点为止的守卫文本」并抹掉并列的嵌套作用域，`test/vitest/scripts/dialog-coverage.test.ts` 用「同函数内另一 handler 的标记不得背书」夹具锁住。同批还修了词法器：模板字面量里的嵌套模板（`` `${a ? `x` : `y`}` ``）曾让跳字符串提前收尾、花括号配对错位，`extensions/meta/preset/tools.ts` 因此丢掉外层作用域、已声明调用点被误报成「顶层作用域」；现按 `${…}` 递归跳过，并把**未闭合作用域**按「延伸到文件末尾」记账（不再退化成顶层）。收紧后仍为 435 个文件 0 处未声明；新暴露的 11 处（cloud-sessions 面板 ×2、preset 组件 ×2、permission-gate 面板内二级询问 ×7）已按 B 类补注解。

## 背景

### 目标不变量

「带 `--no-agent-confirm` 启动的 pi，在没有人工按键的前提下，不得因为**任何**扩展弹出的询问类 UI
而停下。」这是运行期性质，不是文档约定——它的反例是「进程还在、日志无错、对话永远不动」，
这种故障没有任何退出码或异常可捕获。

### 三条已不成立的事实

1. **按调用点枚举的路线已经漂移。** ADR-0068 D6 给了一张 11 处落点表、D7 要求「逐处改「在场判定」」。
   今天代码里 `isAttended` 实际只落在 8 个文件 9 处（`questionnaire`、`todos`、`loop`、`goal`、
   `cloud-sessions` 两处、`permission-gate`、`custom-compaction`、`pi-rewind`），其中 `custom-compaction` 与 `pi-rewind`
   是 ADR-0068 之后新增的——即 D6 那张表已与代码不符。**枚举路线每加一个插件就多一次遗忘机会，
   而遗忘的表现是挂起，不是报错。**

2. **两段式生效与实际诉求不符。** ADR-0068 D4 把「许可」（启动 flag）与「生效」（通道 `arm()` 占用）
   分开。于是「我明明带了 flag，对话框还是弹」变成新的困惑源：`licensed-idle` 状态下一切照旧，
   而人往往并不知道还要有人来 `arm()`。

3. **permission-gate 的自动模式在生效期被整段关掉**（本次不改，仅记录为已知冲突）：生效期间
   `isArmed()` 分支直接走保守的「可证明才豁免」处置，模型裁决与倒计时段被跳过。
   这是「无人应答」语义的直接后果，与「自动模式照跑」的诉求相反，需另立决策。

### 行为事实（pi 1.10.0，升级后须重测）

> 2026-12-26 于 pi 1.12.0 重测通过：`runner.js` 仍为单 `uiContext` + `wrapUIPromptContext`；e2e `--ext no-agent` 5/5 通过（收口与对抗用例均绿）。

1. **`ctx.ui` 是所有扩展共享的同一个对象**：pi 1.10.0 的扩展上下文以 getter 返回
   `runner.uiContext`（`dist/core/extensions/runner.js` 的 `createContext`）。因此**就地改写该对象的
   方法，对所有扩展（含 npm 第三方）同时生效**，这是本地唯一的收口点。
2. **该对象每次绑定都重建，且重建后才有 `session_start`**：
   `bindCurrentSessionExtensions()` → `createExtensionUIContext()` → `bindExtensions()` →
   `_applyExtensionBindings()` → `runner.setUIContext()`（内部再 `wrapUIPromptContext` 包一层新对象）
   → `emit(session_start)`。推论：**在 `session_start` 里打补丁，必然早于任何对话框**，且
   启动 / `/reload` / 会话切换（`new` / `resume`）都会重放。旧对象随 runner `invalidate()` 一起失效，
   补丁不会残留到下一个会话之外。
3. **pi 已有只读观测口，但没有拦截口**：`ui_prompt_start` / `ui_prompt_end` 是扩展事件，
   载荷只有 `kind` 与 `title`，**不带可中止句柄**；而询问 UI 本身支持 `opts.signal` 与 `opts.timeout`
   （`ExtensionUIDialogOptions`），只有调用点才有机会传。因此「统一超时兜底」无法在中央实现。
4. **`registerFlag` 没有别名**，且 pi 遇到未注册的 `--flag` 直接退出（ADR-0051 实测）。
   推论：**改 flag 名必须与所有启动点同批**，不存在「旧参数静默忽略」的宽限。
5. **本机外部启动点只有一个**：`~/.pi/org/wechat-team/org.json` 的 `launchArgs`
   （shell rc 与 tmux 配置里都没有）。这让「一次性改名」的爆炸半径可控。

## 考虑过的选项

- **选项 A（采纳）：单段生效 + 一处收口 + 编写期门禁 + 运行期报警。** 收口保证「不挂起」这个不变量，
  门禁保证「本仓库不再新增未声明调用点」，报警保证「收口本身失效时能被发现」。
- **选项 B：只做 lint，不做收口。** 否决——lint 只能降低「忘写」的概率，挂起仍然会发生，
  且覆盖不到 npm 第三方扩展。
- **选项 C：推动 pi 上游在 `wrapUIPromptContext` 开前置拦截钩子。** 这是终局形态（能一次覆盖所有
  调用方且无需篡改对象），但不在本仓库控制范围内；本 ADR 的收口在它落地后可整体退役，届时只剩观测。
- **选项 D：需要无人交互时以 RPC / print 模式跑 pi。** 否决——会连带丢掉需要人看的 TUI，
  与「开了 TUI 的 pi，但像没 TUI 一样」直接矛盾。
- **选项 E：保留两段（flag + `arm()` 占用）作为「生效可回退」的手段。** 否决——回退能力可以用
  「单段 + 人工临时关闭」取得，而两段让「带了 flag 却不生效」成为高频困惑。
- **选项 F：保留 `arm()` 但降级为「标注占用者」（不影响生效）。** 否决——桥侧仍要读一个对本特性
  不再有控制力的接口，等于把耦合留在最不划算的位置：既不能开，也不再能关。
- **选项 G：保留专用运维面板，改造为「单段 + 关闭开关」。** 否决——面板的主体（占用者清单、
  引用计数、解除全部）在单段模型下失去对象，剩下的只是「状态 + 一个 off」，而 ADR-0143 的方向
  正是用状态区与命令入口替代面板。为了与既有方向一致，本 ADR 直接退役面板。

## 决策

### D1 不变量

带了 `--no-agent-confirm` 且未处于 `suspended` 时，**任何扩展**发起的询问类 UI
（`select` / `confirm` / `input` / `editor` / `custom`）必须**立即返回**，不得等待按键。

违反的判据：进程存在、无异常、日志无错，而对话停在某个对话框上不前进；或 `ui_prompt_start`
在生效期出现且 10 秒内没有 `ui_prompt_end`。

### D2 生效条件改为单段，状态只有三态

状态由 `off`（未带 flag）/ `on`（带 flag 且未 suspended）/ `suspended`（人工临时关闭）构成。
删除通道占用、引用计数与 `arm()`：**没有任何通道 / 消费方插件能开启或关闭该模式**，开启只由启动
flag 决定；人工临时关闭与恢复只经 D8 的 `/no-agent off|on`。

`suspended` 挂在 `globalThis`（与既有闸门状态同址），`session_start` **不得**重置它——
`/reload`、`/new`、分支恢复都不得让已关闭的模式复活（同 ADR-0049 的复位教训）。

### D3 收口点：就地在 `ctx.ui` 上拦截五个方法

在 `session_start` 里取到 `ctx.ui`（共享对象），就地改写 `select`/`confirm`/`input`/`editor`/`custom`：
生效期直接返回下表的降级值，不再进入原实现。原实现保留引用，`off` 时原样透传。

| 方法      | 生效期返回  | 语义                 |
| --------- | ----------- | -------------------- |
| `select`  | `undefined` | 取消                 |
| `confirm` | `false`     | 否认（fail-closed）  |
| `input`   | `undefined` | 取消                 |
| `editor`  | `undefined` | 取消                 |
| `custom`  | `undefined` | 组件不渲染，视同取消 |

约束（每条都能被违反）：

1. **幂等重挂**：补丁必须可重复施加（`session_start` 每次都跑），且不得在同一个对象上叠加两层包装
   （叠加会让「透传」变成多次绕行，且 `off` 后无法完全复原）。
2. **不改 `hasUI`**：生效期 `ctx.hasUI` 仍为 `true`，仅方法行为降级。因此**各插件自己的
   `isAttended` 判空必须保留**——`await ctx.ui.custom()` 返回 `undefined` 后不得被解引用。
3. **透传期零差异**：`off` / `suspended` 时五个方法的行为与未打补丁完全一致（含 `signal`、`timeout`
   与 `allowOther` 语义）。

### D4 放行仍由调用点声明，改名为「免确认默认值」

收口只能取消，不能放行（收口处只有 `kind` 与 `title`，`custom` 连 `title` 都没有）。要「跳过但真的执行」，
必须由调用点声明默认答案：`SelectOptions.noAgentDefault`（原 `unattendedDefault`）与
`showConfirm` 的 `opts.noAgentDefault`。

两条硬约束：

1. **未声明 = 取消**（fail-closed），不得按 `kind` 猜默认值。
2. **每一处声明都必须在注解里写理由**，且过 D5 门禁；「新增一处放行默认」等同于扩大免确认范围，
   必须能在一次 grep 里列全。

### D5 编写期门禁：`lint:dialog`

新增阻塞式门禁（`npm run lint:dialog`，进 CI 与 `health`），扫描 `extensions/**` 的询问 UI 调用点
（`ctx.ui.*` 五方法与 selector 的 `showSelect`/`showConfirm`）：

- 每条命中必须在其**所在函数体**内出现 `isAttended(` / `isEnabled(` 之一；或同一函数体内出现了
  `noAgentDefault`（含经 `showSelect` / `showConfirm` 的 `opts` 直接传入）；或
- 带注解 `// dialog-source: human  <理由>` 声明「这是人类专属对话框，不需要在场判定」。

门禁不看 `ctx.hasUI`：它既非充分也非必要条件（生效期 `ctx.hasUI` 恒为 `true`，见 D3 约束 2），
放行的安全性只有 `noAgentDefault` 能证明——声明清单少了它就是漏网处。

判定用括号配对而非文本窗口（`ctx.ui.custom((tui, …) => …)` 的回调内可能再嵌询问 UI，纯窗口会误判归属）。

已知边界（写入门禁的文档，避免被当成完备保证）：只判「有没有声明」不判「声明写得对不对」；
看不到跨文件的间接调用（在其定义处判）；覆盖不到本仓库之外的扩展。

### D6 运行期报警：让「安静」可区分

1. 生效期订阅 `ui_prompt_start`：只要有询问 UI 真的开了，记 `warn`（含 `kind` 与 `title`）并把状态栏
   降级为 `| no-agent!`。这是**收口失效或漏挂的唯一可信传感器**。
2. 状态栏：`on` → `| no-agent`；`suspended` → `| no-agent:off`；`off` → 无。
3. 每次降级留一条 `warn`（`skip-with-default` / `skip-no-default` 沿用），并按会话累计计数，
   `/no-agent` 文本状态里给出「本会话已跳过 N 次 / 兜底命中 M 次」。
4. 日志器与日志文件改名（`no-agent`），旧 `unattended_*` 不迁移但也不续写。

### D7 弱桥接收窄为只读

`globalThis.__confirmGateApi` → `__noAgentConfirmApi`，只保留 `isEnabled(): boolean`。
删除 `hasLicense` / `isArmed` / `owners` / `arm` / `status`——**控制权整体收回 pi 侧**，
通道不再能开关该模式，只能查询「本机会不会把我的操作挂住」以便给出正确回执。

理由：耦合该切的是控制，不是可观测性。删干净会把最初的故障体验退回去（用户发 `/new` 无反应
也无解释），而一个只读查询就能回一句话。

### D8 救援入口：命令，不是面板

`/no-agent` 三个子命令：`off`（= `suspended`，立即恢复弹框）、`on`（撤销 suspended）、
`status`（文本，TUI 与非 TUI 同形）；无参等价 `status` 并提示可用的子命令。

退役 `unattended-panel.ts` 专用面板：单段后它只剩「状态 + 一个 off」，而 ADR-0143 的方向正是
以状态区与命令入口取代面板。救援路径不再依赖 `ctx.ui.custom`，因此也不再有「闸门把救援入口自己也吞掉」
这类自指风险。

### D9 标识符与术语

| 面         | 旧                                     | 新                                                                           |
| ---------- | -------------------------------------- | ---------------------------------------------------------------------------- |
| 启动 flag  | `--unattended-confirm`                 | `--no-agent-confirm`（不留别名）                                             |
| 状态栏 key | `unattended`                           | `no-agent`（`\| no-agent` 前缀）                                             |
| 日志器     | `unattended`                           | `no-agent`                                                                   |
| 全局桥     | `__confirmGateApi`                     | `__noAgentConfirmApi`（只读，D7）                                            |
| 状态槽     | `__piUnattendedState`                  | `__piNoAgentConfirmState`                                                    |
| 三态       | off / licensed-idle / armed            | off / on / suspended                                                         |
| 默认值     | `unattendedDefault`                    | `noAgentDefault`                                                             |
| 中文术语   | 远端豁免模式 / 声明式默认 / 豁免运维面 | **Agent 免确认模式** / **免确认默认值** / **免确认运维面**；新增 **UI 收口** |

三态那一行不是纯改名：`licensed-idle`（带 flag 但无 `arm()`）与 `armed` 合并为 `on`，于是「带 flag
即视为无人值守」——凡消费 `isArmed()` 判据的地方（ADR-0097 D6、ADR-0068 D7）覆盖面随之扩大，
行为影响见行为事实 3。

命名取「来源」而非「现象」：`no-agent-confirm` 对应「agent 自己引起的询问不弹」，因此将来补上
「人主动敲的命令保留 TUI」时名字不必再改一次。

## 权衡

选择了「篡改共享 `ctx.ui`」——这正是 ADR-0068 D6 否决过的方案，当年理由是「模式生效会变成
全进程隐式行为」。本 ADR 推翻它，代价与对价必须同时成立才有效：

- 代价：收口是隐式的，读者看某个插件源码不会知道它的对话框在生效期被跳过。
- 对价：D5 门禁（编写期可见，**尚未落地**，见头部「更正」①）+ D6 状态栏与计数（随时可见）+ 每次降级一条 `warn`（事后可查）+
  e2e 对抗用例（故意违规的测试扩展）。**去掉任一条，这个选择就退回到「隐式全局行为」。**

另一处明示取舍：**单段 + 不改 flag 名的兼容方案被放弃**，换取「一个名字说清一件事」。
前提失效条件：若将来 pi 支持「多个启动点由配置模板统一下发」，或本机启动点从一个变多，
一次性改名的成本评估需要重做（行为事实 5 是本决策的成本前提）。

## 后果

- 正向：不变量从「11 处都改对」变成「一处收口 + 不会漏」，新插件（含 npm 第三方）自动被覆盖；
  「带了 flag 却不生效」的困惑消失；`arm()` 引用计数、owner 标签、面板三类概念一起退役，
  术语与实现同时变短。
- 代价 / 已知限制：
    - `hasUI` 仍为真而方法返回 `undefined`，插件若解引用返回值得自行负责（D3 约束 2）。
    - 收口只取消不放行；「跳过但真的执行」仍依赖调用点声明（D4）。**未被声明的放行点会表现为
      「跳过了，但什么也没发生」**——这是本设计唯一的新失败形态，靠 D5 的注解清单管理。
    - 覆盖不到「本仓库之外直接读 `__noAgentConfirmApi` 之外私有状态的扩展」（当前无此类消费者）。
    - 改名是破坏性变更：flag 未注册会让 pi 直接退出（行为事实 4），两仓库必须同批发布，
      不允许中间态停留（wechatbot 的鸭子类型校验会把「接口残缺」静默折叠成「未开启」，
      比崩溃更难排查）。
    - permission-gate 的模型裁决与倒计时在生效期仍被关闭（行为事实 3），本 ADR 不解决。
- 验证方式（不接受「无报错」作为证据）：
    - 单元：收口五方法在 `on` 下返回降级值、`off` 下行为不变（含 `signal`/`timeout` 透传）；
      `suspended` 跨 `session_start` 不复活；`noAgentDefault` 越界值按取消。
    - e2e（真实 pi，仅 mock LLM）：**对抗用例**——一个故意绕过 selector、直接 `ctx.ui.confirm` 的
      测试扩展，需要在 `on` 下立即返回（证明收口兜底），且日志出现 `ui_prompt_start` 报警；
      **反向用例**——`/no-agent off` 后同一扩展必须真的弹框挂住（`tui_expect_test` 断言），
      证明收口是可关的而不是焊死的。
    - 运维：`/no-agent status` 给出三态 + 跳过计数；状态栏 `| no-agent` / `| no-agent!` 可见。
- 人判项：换一个执行者后，「新增一处 `noAgentDefault: true` 是否需要审查」由 D5 的注解强制回答；
  「收口是否仍然生效」由 `| no-agent` 与 `ui_prompt_start` 报警回答，不依赖任何人的记忆。
