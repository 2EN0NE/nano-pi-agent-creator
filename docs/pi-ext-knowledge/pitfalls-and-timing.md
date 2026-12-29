# Pi 扩展陷阱与时序

pi 官方文档没写、只有读 `agent-session.js` 源码才知道的行为。每条一个坑，按需查。

## 条目

### 2. `isIdle()` 的时机限制

`ctx.isIdle()` 的口径是“没有活动 run、且不在压缩中”：

```typescript
get isIdle() {
    return !this._isAgentRunActive && !this.isCompacting;
}
```

（旧版本文档记的 `!this.isStreaming` 已作废——它既没涵盖 run 的启动/收尾窗口，也没涵盖压缩。）

关于 `isIdle()` 有几个坑：

| 事件            | isIdle() 状态                    | 说明                                   |
| --------------- | -------------------------------- | -------------------------------------- |
| `turn_end`      | `false`                          | agent 仍在事件循环中                   |
| `agent_end`     | **可能仍为 false**               | run 的收尾 **滞后于** `agent_end` 事件 |
| `agent_settled` | `true`（除非其他扩展启动新 run） | 这是唯一保证 idle 的事件               |

**正确用法：**

- 不要用 `isIdle()` 来判断压缩时机——用 **独立 flag**（如 `compactingInProgress`）做重入保护
- 要监听 idle 状态用 `agent_settled`，不是 `agent_end`
- **在 `agent_settled` 处理器里发 prompt 是安全的**：`prompt()` 检测到正在派发 settled 时会把调用塞进 deferred 队列，settled 结束后自动执行（不是丢弃）。

### 6. `sendUserMessage()` 的时机限制

`pi.sendUserMessage()` 是 **fire-and-forget**（返回 `void`），内部调用 `this.prompt()`。`prompt()` 有两个**直接 throw** 的前置守卫：

| 守卫           | 触发条件                                             | 报错文本                                                                                               |
| -------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 压缩进行中     | 压缩控制器仍存在（含整个 `session_compact` 派发）    | `Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.`     |
| 正在 streaming | `isStreaming` 且未给 `streamingBehavior`/`deliverAs` | `Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.` |

失败**不是静默消失**：异常经 `runner.emitError({ event: "send_user_message" })` 派发到宿主 `onError` → `showExtensionError()`，用户会看到错误框，日志里也有记录。（旧版本文档“错误被 `.catch()` 吞掉、没有失败信号”已作废——被吞的只是异常的向外传播，信号仍到 UI/日志。）

**两种合法姿势（二选一，别混用）：**

- **(A) 先确认不在 streaming**：如 `if (!ctx.isIdle()) return;`，或在一个 `fork` 出来的新会话里发。适合“只在空闲时才该发生”的动作（典型：`continue` 类插件）。
- **(B) 带 `deliverAs` 排队**：`{ deliverAs: "followUp" }`（当前轮结束后执行）或 `"steer"`（插话）。适合“必须送达、可以等”的动作。

无论哪种，`session_compact` 事件内都不合法（见 `compact-event-timing.md`）。

### 7. `Failed to load extension` 调试路径

从会话历史分析，这是最高频的启动失败模式。通常原因有 3 类：

| 原因               | 典型报错                                                   | 检查方法                                                        |
| ------------------ | ---------------------------------------------------------- | --------------------------------------------------------------- |
| **文件未同步**     | `Failed to load extension ".../extensions/foo.ts"`         | `ls -la .pi/extensions/foo/` 文件是否存在                       |
| **npm 依赖未安装** | `Cannot find module "xxx"` 或 `TS2307: cannot find module` | `ls .pi/extensions/foo/node_modules/` 或 `npm ls`（从扩展目录） |
| **jiti 缓存陈旧**  | 修改后加载旧版本                                           | `rm -rf node_modules/.cache/jiti` + 重启 pi                     |

**调试流程**：

1. 检查目标文件是否存在（尤其是刚用 sync 工具的）
2. 检查依赖安装（有 `package.json` 的扩展需要 `npm install`）
3. 清除 jiti 缓存后重试
4. `pi -e ./extensions/foo/index.ts` 直接加载看错误详情（绕过 auto-discovery）

### 9. E2E 测试扩展的常见陷阱

从多个扩展的 e2e 测试中总结：

| 陷阱                                                                            | 原因                                                                                                                                                                                                                                                                                                                                                                                                                                    | 修复                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **日志检查用 stdout**                                                           | pi-logger 写文件，非 stdout                                                                                                                                                                                                                                                                                                                                                                                                             | 检查 `.pi/logs/<name>_*.log`                                                                                                                                                                                                                                                                                                                                                  |
| **`npx pi` vs `$(which pi)`**                                                   | `npx pi` 的参数集可能不同                                                                                                                                                                                                                                                                                                                                                                                                               | 测试脚本用 `$(which pi)`                                                                                                                                                                                                                                                                                                                                                      |
| **print 模式下扩展不加载**                                                      | `pi -p` 不触发全部 life cycle                                                                                                                                                                                                                                                                                                                                                                                                           | 用 `pi -a --no-session`                                                                                                                                                                                                                                                                                                                                                       |
| **测试数据残留**                                                                | 会话文件持久化                                                                                                                                                                                                                                                                                                                                                                                                                          | 启动 pi 一律加 `--no-session`（见下行）；未自行隔离 HOME 的调用由 guard 注入隔离配置根，不再写真实 `~/.pi/agent/sessions`；⚠ guard 只重定向 **pi 内核目录**（sessions/models/auth/settings），扩展经 `os.homedir()` 解析的 `extensions-data/**` 与 `~/.pi/logs/**` **不在覆盖内**，涉及它们的用例须自行隔离 HOME                                                              |
| **无意义会话残留**                                                              | 忘记加 `--no-session`                                                                                                                                                                                                                                                                                                                                                                                                                   | 启动 pi 默认加 `--no-session`（见"Pi 启动参数约定"）                                                                                                                                                                                                                                                                                                                          |
| **assert stdout 文本**                                                          | TUI/ANSI escape 序列干扰                                                                                                                                                                                                                                                                                                                                                                                                                | grep 模式匹配而非全文比对                                                                                                                                                                                                                                                                                                                                                     |
| **TUI/集成 e2e 假失败**                                                         | 漏 `CI=true` → 不注入 mock-llm → `No API key found`，却表现为业务断言失败（本仓实测：6 个用例假红，加 `CI=true` 后 8 PASS/0 FAIL）                                                                                                                                                                                                                                                                                                      | 跑 e2e 一律 `CI=true bash test/e2e/scripts/run-e2e.sh ...`；**失败先排除环境再查代码**                                                                                                                                                                                                                                                                                        |
| **TUI 按键错位**（阻断框/选择器/卡片）                                          | 沙箱里「prompt → 阻断框出现」实测 ~~10-40s 波动（早先记的“30s~~7min”是把收尾白等误算进来了，见下一行），固定 `sleep` 会错位                                                                                                                                                                                                                                                                                                             | 用**重复 Enter 容错**（落在主输入框=空提交无副作用；落在阻断框=放行 / 选择器=选中 / 卡片=采纳），或 `expect -re` 等图案（别靠加长 budget 兜底）                                                                                                                                                                                                                               |
| **单用例调试太慢**                                                              | 整模块跑一次 ~10 分钟                                                                                                                                                                                                                                                                                                                                                                                                                   | `--case <子串>` 只跑名字匹配的用例（需配 `--ext`/`--skill`）；TUI 加 `--tui`                                                                                                                                                                                                                                                                                                  |
| **「本地绿、CI 红」的 GNU/BSD 工具差异**                                        | ① `grep -E '[⠀-⣿]'` 这类**非 ASCII 字符类范围**在 GNU grep 下报 `Invalid collation character`（BSD grep 按字节比较能过）；② `grep … \| head -1` 这类提取式管道在 GNU grep 下被 SIGPIPE 打断会退 2，而用例体继承 runner 的 `set -euo pipefail` → 整例判死（BSD grep 不报此错）                                                                                                                                                           | ① 用固定字符串（`grep -F '[ zeta '`）定位，不写字符类范围；② 用例体子 shell 里 `set +o pipefail`（保留 `-eu`，断言仍走显式 `grep -q … \|\| FAIL`）。全仓 27 处此类管道、22 个文件，故在 `run-e2e.sh` 的 `eval "$body"` 前统一处理                                                                                                                                             |
| **CI 上 TUI 用例「静默即就绪但 pi 不再出帧」两态红**                            | 就绪判据只看「输出静默 1s」：pi 初始化稍慢时，静默发生在 TUI 进 alt screen **之前** → 误判就绪 → 用例的 `/命令` 在 `[?1049h` 之前发出、被 pi 丢掉 → 坐满超时（表现为 0/8 与 8/8 两态，失败用例耗时清一色等于超时上限）。并发现象（**非结论**）：pi-tui 启动会问 `]10;?` `]11;?` `]4;n;?` 与 DA1 `ESC[c`；`queryTerminalColors` 收到 DA1 应答即收尾，否则等自带 100ms 超时——不回应答是否真会导致「不再出帧」**未被证实**，别当根因引用。 | 就绪判据加**必要条件**：静默 **且**已见 `\x1b[?1049h`（deadline 30s；门放弃时打 `[tui-warn] 就绪门超时` 留痕，避免与真就绪混淆）；读循环内替真实终端回一条 **DA1** 应答（`ESC[?1;2c`）。OSC 颜色查询**不必**应答：DA1 已足够收尾，多回的 OSC 字节若被分块合并会漏进 `handleInput` 被当按键。修后在 org 上 CI 稳定全过（`test/e2e/helpers/tui-functions.sh`，run 40824475171） |
| **`expect { … }` 的 body 写成一行 = 空断言 + 空超时（最容易骗过 review 的坑）** | `expect { ... }` 的 body 若**整段在一行**，expect 会把它当成**单个 glob 模式**（`expect -d` 可见 `match glob pattern " -re {X} { } timeout { exit 1 } "? no`）：模式永不匹配 → 断言恒真；`timeout { ... }` 动作也永不执行 → 超时不再判失败。唯一症状是该用例白等到当前 `timeout` 才继续（实测把 org 三态用例从 3s 拖到 273s）                                                                                                           | 一律**多行**写：`expect {` / `  -re {X} { … }` / `  timeout { send_error …; exit N }` / `}`。已有门禁 `test/vitest/scripts/e2e-expect-bodies.test.ts` 扫 `test/e2e/**`（`.sh`/`.exp`）挡回归；`expect -d` 可即时自查。有界排空同理要拆行：`-timeout N` + `-re {.+} { exp_continue }` + `timeout { }`                                                                          |
| **TUI 用例莫名多等**（实测：timeout 参数 15→用例 35s、45→用例 95s）             | **两处白等**：① 就绪检测用状态栏正则 `(auto)\|\(0\.0%/0`，在 `expect <脚本文件>` 路径下不匹配 → 每用例白等到 `timeout_seconds`（`PI_TIMING=1` 证明 pi init+扩展仅 ~0.4s）；② 覆盖层没关 → 收尾 `/quit` 被吞 → 再白等收尾超时。两者都**不报错**（`exit=124` 被接受）                                                                                                                                                                     | 已修：就绪改「读到输出静默」（历史用裸 `sleep` 不读走启动输出 → 后续按键与输出交错、首条命令 `Enter` 丢失，实测 `/preset plan`+`/tools` 合并成 `plan/tools`）；收尾两段式（先 `/quit`，未退再 `ESC`×3（间隔 0.6s）后重试，**ESC 紧贴 `/` 会被吞掉**）。用例仍应自觉关覆盖层。定位看 `[tui-stage]`（见 `docs/e2e-performance.md`）                                             |

> **TUI 沙箱免改基建即可构造任意场景**（`tui_expect_test` 已支持）：
>
> - 第 6 参数 `preset_home_dir`：镜像 `$HOME` 结构的预置目录，pi 启动前拷入 → 可确定性预置 `$HOME/.pi/agent/extensions-data/<plugin>/config.json`（隔离 HOME 内落盘、不污染宿主）。
> - `MOCK_LLM_DANGEROUS_COMMAND="rm -rf ..."` + `MOCK_LLM_DANGEROUS_REPEAT=N`：让 mock-llm 前 N 轮各发一条指定危险命令 → 触发任意次数的人工批准。
> - 需要「一串不同命令」（如先 `mkdir` 后 `rm`）时，写专用 mock 扩展（参考 `test/e2e/extensions/permission-gate/helpers/mock-llm-promotion.ts`，按 `PG_E2E_COMMANDS` 用 `;;` 分隔生成命令序列）并 `cp` 到沙箱 `.pi/extensions/mock-llm/index.ts`。
> - 断言优先落在**持久化产物**（config.json / state.json / audit jsonl / 日志），其次才是屏幕文本。

### 11. Pi 挂起调试：扩展 vs 无扩展对比诊断

当 Pi 在运行中卡住（5min+ 无响应）而 `pi -ne`（无扩展模式）正常，根因通常是某个扩展的 `complete()` 调用未正确处理 API 错误，或事件处理器进入无限循环。

**诊断步骤**：

1. **确认同步状态**：检查 `.pi/extensions/` 下对应扩展是否与源码版本一致——`ls -la .pi/extensions/<name>/` 对比文件时间戳，不一致则重新 sync
2. **检查 `complete()` 错误处理**：确认每次调用有 `stopReason === "error"` 的日志和超时 signal 传递
3. **清 jiti 缓存**：`rm -rf node_modules/.cache/jiti` 后重启
4. **逐个排除**：在 `models.json` 的 `extensions` 列表中逐个去除扩展定位问题扩展

**反模式**：只在 `-ne` 模式确认正常即断定是"Pi 本身的问题"，必须先排除上述三项。

### 12. pi-lab 实验框架：消费方接入规范

pi-lab（`extensions/meta/pi-lab/`）是实验框架，不自带实验。消费方插件通过它注册 A/B 实验、选臂、录反馈。

**接入方式（按耦合强度）：** 弱依赖 A = `registerWeakExperiment()`（`globalThis.__labApi` 桥接，不 import 包，pi-lab 缺失时自然降级）；强依赖 B = `registerStrongExperiment()`（import `@zenone/pi-lab`，声明依赖）。

**两条铁律：** ① 注册必须在 `session_start` 事件中做，绝不在模块工厂函数中做（消除加载顺序竞险）；② 消费方必须自己处理降级——pi-lab 不阻塞插件启动。

**冲突裁决：** 同名实验冲突时强依赖者（B）优先于弱依赖者（A）；同级后注册覆盖先注册（last-wins）。

> 完整规范（含代码示例）见 `docs/pi-ext-knowledge/pi-lab-consumer-integration.md`；设计见 `docs/adr/0003-pi-lab-extension-registration-mechanism.md`。

### 13. pi-tui 渲染机制与自定义组件高度铁律

`tuiMode` 默认 **fullscreen**（1.0.0 起，见 pi CHANGELOG `## [1.0.0]`），走 `TuiAltScreen`（layout root + 固定输入 dock + 自管滚动）；
`firstChanged < prevViewportTop → fullRender` 那套内联渲染语义**只在 `tuiMode: "regular"` 下成立**。
两条铁律（总高 ≤ 视口、header 不得放动态内容）、观测工具（`PI_TUI_DEBUG` / `PI_DEBUG_REDRAW`）
与滚动类 e2e 盲区见 [`docs/pi-ext-knowledge/fullrender-and-fullscreen.md`](fullrender-and-fullscreen.md)。

**`ctx.ui.custom` 面板另有三铁律**（① 各视图 `render()` 行数恒定 ② 键位一律 `matchesKey`，禁止
`data === '\x1b'` ③ 入口用主视图，不传 `overlay`）。违反的典型症状是「Enter 能用、Esc 与切换视图失效、
整屏像卡死」——2026-10 `/unattended` 面板实测事故。细则与代码见
[`docs/ui/template-ui/AGENTS.md` §7.3.1](../ui/template-ui/AGENTS.md)；新增硬编码键比较会被
`npm run lint:tui` 的 `hardcoded-key-literal` 拦住（存量登记在 `LEGACY_KEY_LITERAL_FILES`）。

### 17. `pi.getFlag()`：扩展**加载期**拿不到启动参数真值

- **问题**：在扩展工厂函数里 `pi.getFlag('my-flag')` 读到的是**默认值**（`registerFlag` 声明的那个），不是用户命令行传的真值。
- **根因**：argv 解析发生在**扩展加载之后**、`session_start` **之前**。所以「工厂期读一次 flag 缓存起来」不可靠；
  若另一个扩展在**更早注册的 `session_start` handler** 里依赖这份缓存（handler 按加载顺序执行、pi 不排序），
  就会误判成「未授权/未启用」，且只留一条 warn（默认失效，静默）。实测现象（ADR-0161 之前）：`permission-gate`
  e2e 首跑时通道辅助扩展读到「未授权」，日志 `arm() 被拒绝：启动命令未带 --unattended-confirm`——该辅助扩展与
  `arm()` 已随 ADR-0161 退役，但「出厂期读 flag」这个根因不变。
- **修复**：**不要在加载期把 flag 值当最终结论**。两种写法：① 真正使用点**回读** `pi.getFlag()`——需要把 `pi`
  存进状态里，由单点函数统一回读（`selector/no-agent.ts` 的 `refreshLicense()` 即此写法，
  `isEnabled()` / `noAgentStatus()` 都经它取真值；该函数另有边界兜底（`getFlag` 在 runner
  `invalidate()` 后会 `assertActive()` 抛错，失败时沿用上次回读值并留一条 `warn`））；
  ② 或把逻辑挪到 `session_start` 之后、且不依赖 handler 顺序的事件（如 `before_agent_start`）。
- **触发条件**：用 flag 当**开关/许可**（尤其要和别处共享状态）时必踩；只做「有值就换默认行为」的一次性读取可不受影响。
  配套：`--flag` 必须由扩展 `registerFlag` 注册，否则 pi 直接以 `Unknown option` 退出（ADR-0051 `D8`）；
  e2e 沙箱里要同时装「注册 flag 的扩展」本体，只放 `node_modules` 包不会注册 flag。

---
