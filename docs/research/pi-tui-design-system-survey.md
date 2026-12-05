# 调研：Pi 插件设计语言与多通道交互

> 范围：Pi v1.7.0 上游源码、仓库依赖 1.6.0、本机 Pi 1.6.1，以及终端设计语言和跨通道交互的一手资料。本文是调研证据，不是规范或迁移决定。

## 外部先例

| 先例                                                                                                                                                                                                                                                                                                              | 可借鉴                                                                          | 不解决什么                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| [Ant Design：设计价值](https://ant.design/docs/spec/values)、[主题](https://ant.design/docs/react/customize-theme)                                                                                                                                                                                                | 区分基础 token、语义映射、组件 token；设计原则落实到组件与页面模式              | 浏览器里的像素、阴影、鼠标和布局不能直接照搬到终端                      |
| [Textual：主题](https://textual.textualize.io/guide/design/)、[组件画廊](https://textual.textualize.io/widget_gallery/)                                                                                                                                                                                           | 最像终端版设计系统：语义色角色、焦点/禁用等组件变量、可查的组件样例             | 自带 Python TUI 运行时；不是 Pi 的组件包或命令/消息协议                 |
| [OpenTUI](https://opentui.com/docs/) / [OpenCode CLI](https://opencode.ai/docs/cli/commands/)                                                                                                                                                                                                                     | 同语言生态的组件、布局与输入参考；OpenCode 有交互式 TUI 与非交互 CLI            | 自己管理终端渲染；`opencode run` 的存在不等于为任意面板动作自动生成命令 |
| [Charm Huh](https://github.com/charmbracelet/huh#accessibility)                                                                                                                                                                                                                                                   | 同一表单可通过 `WithAccessible(true)` 改走顺序式标准提示，而不是把现有 TUI 去色 | 降级仍是终端提示，不是微信适配器                                        |
| [Adaptive Cards：HostConfig](https://learn.microsoft.com/en-us/adaptive-cards/rendering-cards/host-config)、[Renderer](https://learn.microsoft.com/en-us/adaptive-cards/rendering-cards/implement-a-renderer)；[Slack：`text` fallback](https://docs.slack.dev/reference/methods/chat.postMessage/#accessibility) | 内容与动作由模型描述，宿主决定呈现与可交互性；纯文本应包含必要信息              | 不宜照搬卡片 schema，也不应假设微信支持按钮或把 TUI 帧当成文本协议      |

在这些候选中没有找到可直接嵌入 Pi、同时解决样式、命令对等和纯文本的框架。建议借规范组织和降级模式，不引入第二个终端运行时。

## Pi 原生支持与边界

- **布局与焦点。** [v1.7.0 `interactive-mode.ts`](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/modes/interactive/interactive-mode.ts) 的 `showExtensionCustom()` 把 `overlay: true` 交给 `showOverlay()`；非 overlay 走 `pushExtensionDialog()`，填入编辑器容器。前者可用 `bottom-center` 做贴底整宽**覆盖层**，后者才是不覆盖正文的编辑器区内嵌方式。仓库 1.6.0 的 `pi-tui/dist/tui.js` 会对超出 `maxHeight` 的 overlay 行做 `slice(0, maxHeight)`；不能用它代替内容视口，否则尾部命令/键位可能被裁掉。先验证短屏、焦点恢复、overlay 切到原生确认框再返回。
- **组件。** [官方 TUI 文档](https://docs.pi.dev/latest/tui) 与本地 `pi-tui/dist/index.d.ts` 都有 `Container`、`VStack`、`HStack`、`ScrollView`、`SelectList`、`SettingsList`、`Input`、`Editor`、`Text`、`Markdown` 等。可以组合现有组件。纠正前轮判断：[v1.7.0 原生扩展选择器](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/modes/interactive/components/extension-selector.ts) 已限制 10 条可见项；自定义 List 的理由是项目的标题、过滤与交互统一，不是原生没有滚动上限。现有 `extensions/meta/pi-tui-helpers/select-panel.ts` 虽注释承诺过滤，但未接过滤输入或 `setFilter()`，不能只靠换外壳达标。
- **主题与键位。** 复用 Pi 的 `accent`、`selectedBg`、`muted`、`success`、`warning`、`error` 等语义色，不引入第二套调色板。对 `ctx.ui.custom()` 用注入的 `KeybindingsManager` 做可配置操作；`keyText/keyHint` 的注入要看具体 renderer context，不能假定 custom factory 提供这两个参数。保留现有主题和 IME 机制。参见 [Pi TUI 文档](https://docs.pi.dev/latest/tui)、[Pi 1.5.0 发布说明](https://pi.dev/changelog/releases/1.5.0)。
- **命令分发。** [v1.7.0 `agent-session.ts`](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/agent-session.ts) 的 `prompt()` 先尝试分发扩展 slash 命令，`_tryExecuteExtensionCommand()` 把原始参数字符串交给 handler。RPC 可 `get_commands` 发现扩展命令并通过 `prompt` 调用，但不提供子命令 schema、动作对等校验或业务结果；内置 TUI 命令不在此列表。`handled` 不是业务成功。参见 [RPC commands](https://docs.pi.dev/latest/rpc-commands)。
- **非终端交互。** [v1.7.0 `rpc-mode.ts`](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/modes/rpc/rpc-mode.ts) 的 `custom()` 直接返回 `undefined`，不会执行自定义组件工厂。`select/confirm/input/editor` 有请求/应答协议；`notify` 和字符串数组版 `setWidget` 有推送，但后者不传组件工厂。`ctx.hasUI === true` 不能证明有真实终端。参见 [RPC Extension UI](https://docs.pi.dev/latest/rpc-extension-ui)。
- **微信不一定走 RPC。** [ADR-0068](../adr/0068-remote-mode-confirm-exemption-cwd-scoped.md) 记录了独立仓库的微信桥、命令白名单和在场判定。即使进程本身运行在 TUI 中，请求仍可能来自微信。不要按 `ctx.mode` 推断请求来源，也不要借命令入口绕过确认、授权或审计。没有检查微信桥当前源码，也没有实测微信；适配接线需单独确认。

## 可复现的本地探针

用 `--mode rpc --no-session --no-extensions --no-skills --no-prompt-templates -e <probe.ts>`，隔离 `PI_CODING_AGENT_DIR`，仅加载临时扩展。分别跑仓库依赖 1.6.0 和本机 Pi 1.6.1，不调用模型。依次验证：`get_commands` 返回探针命令；`prompt` 含参数时收到 `mode=rpc hasUI=true custom=undefined args=demo`；RPC 客户端按请求 ID 回复 `confirm` 得到 `true`；handler 抛错时仍收到 `success: true` 的 `prompt` 应答，但另有 `extension_error` 事件。两版本结果一致。1.7.0 此轮只读源码，未运行。

## 对试点的建议

沿用仓库现有共享 helper，先从一块有列表、详情和低风险写操作的面板做样例。用最小语义模型承载标题、内容、可用动作、限制原因和结果。TUI 用 Pi 渲染并用 `accent` 提示命令；纯文本用短标题、状态词和可复制的操作提示，不镜像焦点、布局或 ANSI；命令和 TUI 调用同一业务动作，保持权限、校验和日志一致。不要求只读动作有独立子命令，不要求任何命令自动开放给远端。静态 lint 查挂载和样式违规，契约断言检查动作覆盖，行为测试验证多宽度、纯文本及操作结果。可在本仓用 RPC 文本客户端跑契约，不把它误报成微信端到端验收。
