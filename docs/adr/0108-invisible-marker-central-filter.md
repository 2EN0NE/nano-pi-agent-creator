# ADR-0108: 隐形 marker 的中央登记与过滤

- 状态：accepted
- 日期：2026-11-13
- 关系：补充 ADR-0107（事实层的载体与采集面）；取代 `custom-compaction` 自带的 `context` 过滤（该文件内的过滤函数已删除）
- 涉及路径：`extensions/meta/pi-journal/`、`extensions/context/custom-compaction/`、`extensions/auto/continue.ts`
- 勘误（2026-11-19）：插件 `pi-eventlog` 改名 `pi-journal`（[ADR-0116](0116-session-journal-naming.md)），本文正文中的旧名不改写；环境变量 `PI_EVENTLOG` 已改为 `PI_JOURNAL`，语义（只关写入、不影响过滤）不变。

## 背景

「隐形续跑」技法在仓库里已被吸收过两次，各自实现过滤：

- `custom-compaction` 压缩后自动续跑：`content: []` + `display:false` 的 marker，自带一个 `pi.on('context')` 按 `customType` 白名单过滤。
- `pi-invisible-continue`（第三方 npm 包）：同一技法，另一套 `customType` 与另一份过滤。

两者都在 `user-install` profile → 同一会话里并存两套过滤。风险对称且已经在案：**某个插件缺席时，它的 marker 不会被任何人过滤，`convertToLlm` 会把空 content 的 custom 消息变成一条空 user 消息**（`custom-compaction/continue.ts` 的历史注释已记载这条代价）。

同时，`goal-continuation` 证明「隐形」不是「凡自动发的消息」——它是 `display:false` 但 `content` 非空，**故意让模型看到延续提示**。所以登记判据必须精确，不能粗暴。

## 考虑过的选项

- **选项 A（采纳）**：中央过滤用**结构判据**（`role==='custom'` && 空 content && `display===false`），放在 `pi-eventlog` 的唯一一个 `context` handler 里；各插件不再自带过滤，也不需要跨模块登记表。
- 选项 B：中央维护一张 `customType` 白名单，各插件向扩展登记自己的 marker 类型。否决——登记要求每个 marker 插件都在运行期与中央件通信（jiti 每扩展一份模块实例，只能过 `globalThis` 桥），为一条「本来就等价于空消息」的过滤引入跨插件握手机制；且新插件忘登记时**静默失效**，与现状同类缺陷。
- 选项 C：各插件继续自带过滤（不集中）。否决——这正是现状：N 份实现、N 处「自己 namespace 自己」的白名单，漏一份就是一条空 user 消息进上下文。
- 选项 D：过滤也让测试开关关掉（`PI_EVENTLOG=off` 时不过滤）。否决——过滤是**正确性**（marker 不得进上下文），事实记录是**可观测性**；把两者捆在一个开关上，会让沙箱里跑出与生产不同的上下文。
- 选项 E：不改 `custom-compaction`，只给新插件加中央过滤。否决——「唯一实现」名存实亡，收编是这次改动的必要部分（ADR-0107 D4 的单一真相同理）。

## 决策

### D1 隐形 marker 的唯一实现是 `pi-eventlog` 的 `context` handler

全仓只允许一个过滤隐形 marker 的 `context` handler。新增隐形 marker 只需让消息结构合规（空 content + `display:false`），**不需要登记**。

判据：`grep -rn "pi.on('context'" extensions/` 里不得出现第二个做 marker 过滤的实现（其他 `context` 用法如 goal 的 UI 消息清理是另一件事，不在本约束内）。

### D2 判据是「空 content + display:false」，不是「凡是插件发的消息」

可见延续提示（`goal-continuation`：`display:false` 但 content 非空）与 UI 卡片（`display:true`）都**不在**过滤范围。判据由单测钉死：`isInvisibleMarkerMessage` 对这两类必须返回 `false`。

### D3 `PI_EVENTLOG=off` 只关事实写入，不关过滤

开关只允许测试 harness 设置（照抄 `PI_PRESET_CHAIN` 的纪律：`test/e2e/helpers/pi-home-guard.sh`、`test/vitest/helpers/sandbox.ts`、`test/vitest/helpers/tui-runner.ts` 默认注入 `off`）。生产环境设置它等于让分析数据出现洞，但**不会**让 marker 泄漏。

「事实写入」包含**两种载体**，开关必须同时关掉两者，否则「零事实」名不副实：

| 载体                                 | 入口                              | `off` 时                                       |
| ------------------------------------ | --------------------------------- | ---------------------------------------------- |
| 独立条目（非触发型）                 | `appendFact()` → `pi.appendEntry` | 不写                                           |
| 挂在插件消息上的 `details`（触发型） | `factDetails()`                   | 返回空对象（否则事实随那条消息一起进 journal） |

要验证埋点的用例显式 `PI_EVENTLOG=on`。

### D4 中央件缺席的降级方向是「噪声」而不是「崩溃」

`pi-eventlog` 不在时，marker 不过滤 → 空 user 消息进入上下文（噪声）。这是**明知接受**的降级：`pi-eventlog` 与 `continue` / `custom-compaction` 同在 `user-install` profile，co-install 是同步工具保证的。该降级行为在单测里钉住，避免将来被"顺手修成静默丢弃"。

### D5 旧 marker 不做 legacy 映射表

`pi-invisible-continue:resume`、`custom-compaction:invisible-continue` 之所以仍被正确摘除，是 D2 结构判据的**顺带结果**，不是因为维护了映射表。历史会话的成因不做推断（ADR-0107 D6）。

## 权衡

- 选择：结构判据 + 唯一实现。
- 放弃：按 `customType` 精确点名过滤的「显式性」——代价是理论上会吃掉未来某个「空 content + display:false 但真的想让模型看到空消息」的消息；这种消息在模型侧等价于空 user 消息，没有可丢失的信息。
- 失效前提：如果将来 pi 给 custom 消息引入「不参与上下文」的原生语义（如 `appendEntry` 那样的纯 bookkeeping 通道可触发 turn），隐形 marker 与过滤都不再需要。

## 后果

- 正向：一处实现、一处判据；新隐形 marker 零登记成本；`custom-compaction` 的过滤代码与其单测一并删除（不重复维护两套）。
- 代价 / 已知限制：
    - `custom-compaction` / `continue` 的行为正确性现在**依赖 `pi-eventlog` 在场**；e2e 沙箱必须把它列进 `--extensions`（已在 `test/e2e/extensions/custom-compaction/tui-expect.smoke.test.sh` 落实）。
    - **同名命令不覆盖而是编号**：pi 1.5.2 实测把两个 `continue` 注册成 `continue:1` / `continue:2`，**先注册者占用裸名**。因此替换 `pi-invisible-continue` 期间两者可共存，裸 `/continue` 属于先加载的一方；插件在 `session_start` 检测到同名他源时 `log.warn` + `notify` 点名让对方卸载（否则表现为「命令在但行为不是这套」）。
    - 该依赖只在「过滤」这一环是硬的，事实写入可以缺席（D3）。
- 验证方式：
    - `npx vitest run test/vitest/extensions/pi-eventlog.test.ts`（判据：不误伤 `goal-continuation` / `display:true` / 人类消息；覆盖旧 marker）
    - `bash test/e2e/scripts/run-e2e.sh --ext custom-compaction --tui`（`invisible continue full chain`：LLM 侧无 `empty-user=true`）
    - `bash test/e2e/scripts/run-e2e.sh --ext continue --tui`（`/continue` 无泄漏且事实可见）

## 修订记录

- 2026-11-13 初版。
- 2026-11-13 补充「同名命令编号」事实（见上方代价），并据此在 `continue` 里加了撞名告警。
