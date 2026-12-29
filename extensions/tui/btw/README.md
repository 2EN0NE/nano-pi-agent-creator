# btw `/btw` 贴底对话面板：不打断主线，关掉时把摘要回注主会话

**一句话**：`/btw` 贴底对话面板：不打断主线，关掉时把摘要回注主会话。
**解决什么**：想问一句题外话，却不想污染主上下文，也不想开新会话丢掉现场。
**别用它**：它不隔离上下文：面板仍能看到主会话，只是输出不回注；长对话会累积在主会话里。

## 安装

- 依赖（运行时）：`@zenone/pi-journal`、`@zenone/pi-logger`、`@zenone/pi-tui-helpers`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/btw`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称            | 说明                                                                    |
| ---- | --------------- | ----------------------------------------------------------------------- |
| 命令 | `/btw`          | 开 btw 面板（带文本则立即提问）                                         |
| 翻页 | `PgUp` / `PgDn` | 内容溢出时翻页；`Shift+PgUp/Dn`、`Alt+↑/↓` 同义（见下方已知边界）       |
| 帮助 | `F1`            | 面板内列出公开命令；`Enter` 只回填主输入，不发送（输入态 `?` 仍是文字） |

## 配置

本插件不读 `extensions-data` 配置。

## 可观测性

| 想确认什么     | 看哪里                                                                                                                                                                                        |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 关键动作       | `~/.pi/logs/btw_<YYYYMMDD>.log`（记录会话创建、上下文 seed 统计、重建与请求结果/错误）                                                                                                        |
| 它服务哪条会话 | btw 会话 system prompt 的 `<addendum>` 段带身份块（Session ID / 文件 / cwd / 会话名）；**不是**末尾——其后仍有 pi 渲染的 `<cwd>` 段                                                            |
| 为什么会重建   | pi-journal 事实 `writer=btw` + `kind=rebuild` + `detail.route=btw-rebuild`，带前/后 `targetKey` 与变化字段名 `detail.changed`（`model`/`sessionId`/`sessionFile`/`cwd`/`sessionName` 的子集） |

## 已知边界

- 关闭时只回注摘要，原文不回注。
- 需要终端支持自定义覆盖层（focusable container）。
- btw 会话是 in-memory 的：不落盘、不可 resume；只把主会话身份（id / 文件 / cwd / 会话名）与血统（`parentSession`）带过去。
- 身份变化（模型、会话首次落盘、改名）会让下一条提问重建 btw 会话：已完成的 Q/A 由主会话条目重新 seed，**未完成的工具往返会话内状态**丢弃，留下 `btw-rebuild` 事实。`/new`、`/fork`、resume 不走这条判据（它们先 dispose 再从主会话条目重建线程，不写事实）。
- 工具 cwd 跟主会话头（`sessionManager.getCwd()`），不是进程 cwd。
- 翻页以**裸 `PgUp`/`PgDn`** 为准：`Shift+PgUp/PgDn` 只在支持 kitty 键盘协议的终端（kitty / ghostty / wezterm / foot / alacritty / iTerm2 3.6+）送达，其余终端被终端自身吞掉，按了没反应（[ADR-0160](../../../docs/adr/0160-btw-panel-keyboard-scroll.md)）。
- 滚动只覆盖面板已渲染的线程切片，不解除上游「只渲染最近几轮」的裁剪。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
