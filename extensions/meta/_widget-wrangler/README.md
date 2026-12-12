# @zenone/widget-wrangler 🤠

**一句话**：把所有扩展注册的 widget 与状态栏收进一个面板，逐项显示/隐藏。
**解决什么**：装了十几个扩展后状态栏被挤爆，想关掉某个 widget 却不知道归谁注册。
**别用它**：只管理显示开关，不改各扩展行为；也不解决 widget 内容本身的宽度/样式问题（那是各扩展自己的 lint:tui 责任）。

把零散的小组件都圈起来。每个 Pi 扩展都可以通过 `ctx.ui.setWidget(...)` 在编辑器上方或下方绘制一个小组件。装了几个扩展后，屏幕很快就会变得杂乱。**小组件管理（Widget Wrangler）** 把所有扩展的所有小组件都收进一个面板，你可以逐个切换**显示**或**隐藏**。

它完全通用：不关心你运行哪些扩展。任何调用 `setWidget` 的扩展都会自动出现在围栏中。

## 功能

- 拦截 `ctx.ui.setWidget`（所有扩展共享的 UI 接口），以小组件 id 为键维护一个实时注册表。
- 面板（`/wrangle` 或 `Ctrl+Shift+W`）列出所有已发现的小组件，每个带 **显示**/**隐藏** 开关——体验与 Pi 的 `/mcp` 面板相同。
- 隐藏的小组件在到达屏幕之前就被抑制。你的选择会**全局**持久化（保存到 `~/.pi/agent/extensions-data/widget-wrangler/config.json`），所以跨会话、重载和分支，相同的小组件都保持隐藏。一次设置，全局生效。
- 它不会干扰 `ctx.ui.notify`，因此扩展的错误/信息通知仍然会正常弹出并自动消失——即使对于已隐藏的小组件也是如此。

## 用法

- `/wrangle` — 打开围栏面板。
- `Ctrl+Shift+W` — 打开围栏面板（默认快捷键，可配置）。
- 在面板中：`↑↓` 移动，`Space` 显示/隐藏（`Enter` 不绑定动作），`/` 进过滤（过滤中空格是文字），`Esc` 清过滤或关闭。修改即时生效。
- 行内状态词：有内容时「已启用 / 已停用」；暂时没有内容的 widget/状态栏写「不可用（已显示 / 已隐藏）」——它们仍可被 `Space` 切换，所以必须把开关态一并说出来。
- `?` — 面板内帮助，列出 `/wrangle`；`Enter` 只回填主输入，不执行。

### 修改快捷键

快捷键通过 CLI 标志 `widget-wrangler-key` 配置。启动 pi 时覆盖：

```bash
pi --widget-wrangler-key=alt+w
```

传入空值可完全禁用快捷键，仅使用 `/wrangle` 命令：

```bash
pi --widget-wrangler-key=
```

> 关于 `Alt`/`Option`：`alt+*` 快捷键在 Linux 上可靠，但在 macOS 上取决于终端配置（例如 iTerm2 需要 "Use ⌥ as Meta"）。默认的 `ctrl+shift+g` 是跨 macOS、Linux 和 Windows 最通用的选择。

## 安装

将其添加到你的 Pi 扩展中（npm 包或本地文件）。它会注册一个命令和一个快捷键；无需其他配置。

## 工作原理（以及注意事项）

所有扩展共享同一个 `ctx.ui` 对象，因此只包装一次 `setWidget` 就能拦截所有扩展的 widget/status 调用。

**加载顺序保证**：widget-wrangler 放在 `extensions/meta/_widget-wrangler/`，利用目录名前缀 `_` 确保在所有 meta 扩展中最先加载（依赖 `fs.readdirSync` 的字母排序——这是 Node.js 在 Linux/macOS 上的实现行为，非跨平台保证），从而在 `session_start` 中最先安装 `ctx.ui` 补丁。扩展在 `security/`、`tui/`、`verification/` 目录下的 widget/status 设置调用均会被正确拦截。

**`accuracy/`、`auto/`、`context/` 目录扩展**：这些目录的扩展在字母序上先于 `meta/` 加载，因此它们在 `session_start` 中的首次 `setWidget/setStatus` 可能绕过 wrangle 补丁。但由于这些扩展中的 UI 组件大多在后续事件（`turn_start`、`agent_start` 等）中重新设置，wrangle 会通过后续调用的拦截来完成注册。唯一初次设置不再更新的静态 widget 可能存在短暂的不受控窗口期。

**配置持久化位置**：`~/.pi/agent/extensions-data/widget-wrangler/config.json`

## License

MIT

## 接口

| 类型   | 名称                    | 说明                                   |
| ------ | ----------------------- | -------------------------------------- |
| 命令   | `/wrangle`              | 打开统合一览，逐项切换 widget / 状态栏 |
| 快捷键 | leader `w`              | leader-key 下折叠/展开                 |
| flag   | `--widget-wrangler-key` | 覆盖 leader-key 前缀                   |

## 配置

不读 `extensions-data` 配置；开关状态由 pi 的 widget 注册表决定。

## 可观测性

| 想确认什么   | 看哪里                                      |
| ------------ | ------------------------------------------- |
| 开关是否生效 | `~/.pi/logs/widget-wrangler_<YYYYMMDD>.log` |

## 已知边界

- 只对**已注册**的 widget 生效；扩展卸载后残留的状态栏文本不会被它清掉。
- 状态栏文本缺 `|` 前缀时会在中间人层补齐并 `log.warn`（见 `docs/ui/template-ui/AGENTS.md` §2.1）。
- **widget 与 status 是两个独立命名空间**：同一个 key 既 `setWidget` 又 `setStatus` 是合法的，两张表各记各的。曾有一条「widget 表里有同名 key 就跳过 status 登记」的旁路，后果是 status 登记**冻结在第一次写入的值**（`setStatus(key, undefined)` 也删不掉），而 `session_start` / `session_tree` 会按登记重放 → 状态栏被打回旧值。实测症状：`/review` 分支循环跑到第 5 轮，状态栏一直显示 `review:1/10`（每轮 `navigateTree` 都重放一次）。现在同名也安全，但面板里会列出两行同名项（一行「小组件」、一行「状态栏」），扩展侧建议用不同 key —— 参考 review 的 widget `review` / status `review-loop`。

## 依赖与版本

- 运行时依赖：包内提供 `@zenone/pi-config`、`@zenone/pi-logger`；无需单独启用其他扩展。
- 随包共享库：`@zenone/pi-config`、`@zenone/pi-logger`、`@zenone/pi-state`、`@zenone/pi-tui-helpers`。
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
