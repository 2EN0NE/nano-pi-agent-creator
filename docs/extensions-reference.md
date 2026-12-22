<!-- 自动生成，请勿手改：运行 `npx tsx scripts/extract-extension-docs.ts` 重新生成 -->

# Extensions Reference

> 本文件由 `scripts/extract-extension-docs.ts` 静态扫描扩展注册代码自动生成。
> 快捷键体系（leader-key 子键分发）见 [docs/adr/0015-shortcut-hub-architecture.md](adr/0015-shortcut-hub-architecture.md)。

## accuracy/ — 更精准强大信息获取与操作工具

### edit

路径: `extensions/accuracy/edit/index.ts`

**工具**

- `edit` — 通过替换精确文本来编辑文件。oldText 必须完全匹配（包括空白字符）。用于精准、外科手术式的编辑。支持 `multi` 参数跨一个或多个文件批量编辑，以及 `patch` 参数进行 Codex 风格的补丁。

### structured-output

路径: `extensions/accuracy/structured-output/index.ts`

**工具**

- `structured_output` — 返回最终的结构化答案。当用户要求结构化输出、类 JSON 输出或机器可读的摘要时，将其作为你的最后一个动作使用。

### todos

路径: `extensions/accuracy/todos/index.ts`

**命令**

- `/todos` — 管理待办 - 带会话/项目/全局/设置标签的交互式面板

### tool-registration

路径: `extensions/accuracy/todos/tool-registration.ts`

**工具**

- `todo` — 管理 … 中基于文件的待办（list、list-all、get、create、update、append、delete、claim、release）。标题是简短摘要；正文是长格式 markdown 笔记（update 替换、append 追加）。待办 id 形如 TODO-<hex>；id 参数接受 TODO-<hex> 或原始 hex 文件名。处理前先认领任务以避免冲突，完成后关闭。

### truncated-tool

路径: `extensions/accuracy/truncated-tool/index.ts`

**工具**

- `rg` — 使用 ripgrep 搜索文件内容。输出被截断到 … 行或 …（先达到哪个算哪个）。如果被截断，完整输出保存到临时文件。

## auto/ — 自动化

### checkpoint

路径: `extensions/auto/pi-rewind/commands/checkpoint.ts`

**命令**

- `/checkpoint` — Manage checkpoint storage for the current directory

### cloud-sessions

路径: `extensions/auto/cloud-sessions/src/index.ts`

**命令**

- `/cloud-sessions` — 云会话 TUI 面板：同步、配置后端、查看状态和编辑设置

### continue

路径: `extensions/auto/continue/index.ts`

**快捷键**

- `c` （子键） — agent 停止时继续（隐形续跑）
- `shift+alt+enter` （降级键） — agent 停止时继续（隐形续跑）

**命令**

- `/continue` — 隐形续跑：不向模型注入任何文本

### control

路径: `extensions/auto/control/index.ts`

**命令**

- `/control` — 会话控制 socket 开关：热切换本进程是否建 socket（/control [on|off]）。注意：它只管 socket（「可上岗」的必要条件），是否作为 org 成员上岗由 /org on 决定（ADR-0046）
- `/control-sessions` — 列出可控制的会话（通过 session-control socket）

**工具**

- `send_to_session` — 通过控制 socket 与另一个运行中的 pi 会话交互。

操作（Actions）：

- send: 发送消息（默认）。需要 'message' 参数。
- get_message: 获取最近一条 assistant 消息。
- get_summary: 获取自上次用户输入以来的活动摘要（由 LLM 生成）。
- clear: 将会话回滚到初始状态。

目标选择：

- sessionId: 会话的 UUID。
- sessionName: 会话名称（由 /name 命令设置的别名）。

等待行为（仅适用于 action=send）：

- wait_until=turn_end: 等待 AI 回复完成后，返回最后一条 assistant 消息。
- wait_until=message_processed: 消息入队后立即返回，不等待 AI 处理。

CLI 桥接（用于 shell 脚本/后台任务）：

- 当前会话 ID 可通过环境变量 $PI_SESSION_ID 获取（启用 --session-control 后自动设置）。
- 需要当前会话 ID 时直接用 $PI_SESSION_ID，无需调用 list_sessions。
- 目标会话必须已启用 --session-control 运行。
- 一次性启动发送可通过以下扩展标志完成：
  --session-control
  --control-session <session-name|session-id>
  --send-session-message <text>
  --send-session-mode <steer|follow_up>（可选，默认: steer）
  --send-session-wait <turn_end|message_processed>（可选）
  --send-session-include-sender-info（可选，高级，默认关闭）
- 启动发送默认是单向的（不包含 sender_info），避免短生命周期 'pi -p' 发送者会话试图回复。
- 如果脚本需要响应，使用 --send-session-wait turn_end 并在 stdout 读取结果。
- 示例脚本（单向）：
  pi -p --session-control --control-session "$PI_SESSION_ID" --send-session-message "后台任务完成" --send-session-mode follow_up --send-session-wait message_processed
- 示例请求/响应：
  pi -p --session-control --control-session "$PI_SESSION_ID" --send-session-message "现在几点？" --send-session-wait turn_end

注意：如果要求目标会话通过 sender_info 回复，不要使用 wait_until；等待会导致重复响应。

消息会自动附带发送者信息以便回复。如果希望目标会话回复，指示目标会话通过 send_to_session 工具直接回复发送者（不要轮询 get_message）。

- `list_sessions` — 列出暴露控制 socket 的活跃会话（可附带会话名称）。仅用于发现；在 shell/bash 中获取当前会话 ID 请使用 $PI_SESSION_ID。

**Flags**

- `session-control` — 启用 per-session 控制 socket，路径为 ~/.pi/session-control/<session-id>.sock
- `control-session` — 目标会话名称或会话 ID，用于启动时发送控制消息
- `send-session-message` — 启动时发送给 --control-session 的消息内容
- `send-session-mode` — 启动发送模式：steer（立刻处理）或 follow_up（当前任务完成后）
- `send-session-wait` — 启动发送等待模式：turn_end（等待 AI 回复）或 message_processed（仅确认送达）
- `send-session-include-sender-info` — 在启动发送消息中包含 <sender_info>（高级选项，默认关闭）

### loop

路径: `extensions/auto/loop/index.ts`

**命令**

- `/loop` — 启动一个后续循环，直到满足跳出条件

**工具**

- `signal_loop_success` — 当跳出条件满足时停止活动循环。仅当用户、工具或系统提示明确指示时，才调用此工具。

### no-sleep

路径: `extensions/auto/no-sleep/index.ts`

**命令**

- `/no-sleep` — 显示或更改 macOS 防睡眠状态

### org

路径: `extensions/auto/org/index.ts`

**命令**

- `/org` — agent 组织（目录绑定）：orgs/create/join/leave/delete、wake 显式唤醒、status/tasks/my-tasks 视图、accept/reject/claim/report 处理人操作、approve/return/cancel/reassign 派发人操作

**工具**

- `dispatch_task` — —
- `org_wake` — 把一个睡眠成员叫起来（在其注册目录启动在岗进程）。幂等、不改组织数据、不产生任务——与派活分离（只需叫醒、不必建任务时用它）。受「自动唤醒」门禁：该组织关闭时会被**明确拒绝**并给出出路（不会静默跳过）。仅该 org 负责人可调用。
- `org_abort` — 中断某个在岗成员**当前正在跑的这一轮**（相当于在它终端按 ESC）：进程、会话与记忆都保留，随后可以继续派活、重试或换人。不唤醒、不杀进程、不改组织数据。仅该 org 负责人可调用；成员不在岗、或它的控制通道不支持中断（进程版本旧）时会**据实拒绝**并说明原因，绝不假装成功。
- `org_urgent` — 在成员**正在干活**时把紧急事项推给它：默认只插话（`steer`：当前工具调用结束后、下一次模型调用前插入，不打断它这一轮、不丢进度）；`hard: true` 先中断其当前轮再投递（仅当方向已错、继续跑就是浪费时用）。仅该 org 负责人可调用；不在岗、或进程版本旧不支持中断时**据实回报**。
- `org_fleet` — —
- `org_my_tasks` — 列出我在各 org 作为处理人（待确认/进行中/待交付/返工）与作为派发人的任务。
- `org_accept` — 非负责人派发来的任务需你确认后才生效：同意接手一个子任务。
- `org_reject` — 非负责人派发的任务可拒绝（负责人派发不可拒）。拒绝必须带原因。
- `org_claim` — 领取指派给你的子任务（负责人派发直接开工；握手任务需先 accept）。
- `org_report` — —
- `org_review` — —

### pi-dynamic-pricing

路径: `extensions/auto/pi-dynamic-pricing/index.ts`

**命令**

- `/pricing` — 查看动态定价规则与当前判定（/pricing help 查看带参命令）

### pi-model-router

路径: `extensions/auto/pi-model-router/index.ts`

**命令**

- `/model-router` — 模型路由器（面板与子命令）

### pi-rate-limiter

路径: `extensions/auto/pi-rate-limiter/index.ts`

**命令**

- `/rate-limit` — 配置大模型调用频率限制器
- `/rate-limit-retry` — 连续 429 限流后创建分支会话重试

### rewind

路径: `extensions/auto/pi-rewind/commands/rewind.ts`

**命令**

- `/rewind` — 回退到之前的检查点

### spin-guard

路径: `extensions/auto/spin-guard/index.ts`

**命令**

- `/spin-guard` — 空转检测状态（只读）：三计数器当前值与最近一次拦截

## context/ — 上下文组装

### custom-compaction

路径: `extensions/context/custom-compaction/index.ts`

**命令**

- `/custom-compaction-setting` — 打开压缩策略设置。
- `/custom-compaction-rule` — 为最近命中的自动规则提交明确方法反馈，或查看/采纳/撤销规则提升候选。
- `/custom-compact` — 手动触发压缩；不指定方法时打开选择器。

### goal

路径: `extensions/context/goal/index.ts`

**命令**

- `/goal` — 设置或查看长期任务的目标

**工具**

- `get_goal` — 获取当前线程的目标，包括状态、预算、token 与已用时间，以及剩余 token 预算。
- `create_goal` — 仅当用户或系统/开发者指令明确要求时才创建目标；不要从普通任务推断目标。仅当明确请求 token 预算时才设置 token_budget。若存在未完成目标则失败；若前一个目标已完成则被替换。
- `update_goal` — 更新现有目标。仅用此工具将目标标记为已达成或确实被阻塞。仅当目标真正达成且没有剩余必需工作时，才将 status 设为 complete。仅当相同的阻塞条件已连续重复至少三个目标轮次且 agent 陷入僵局时，才将 status 设为 blocked。不要仅仅因为预算即将耗尽或你正在停止工作就将目标标记为完成。

### pi-sleep-memory

路径: `extensions/context/pi-sleep-memory/index.ts`

**命令**

- `/sleep` — Nightly memory review: /sleep [status|doctor|review|memories|settings|schedule|run|help]

### project-subpath-context

路径: `extensions/context/project-subpath-context/index.ts`

**命令**

- `/subpath` — 查看/切换项目子路径上下文（后代段与祖先段规则、后代技能）

### register

路径: `extensions/context/smart-context/src/assembly/register.ts`

**命令**

- `/smart-context` — 打开装配面板（非 TUI 时打印状态）；子命令 pin/auto/on/off/compression/status

### resources-tree

路径: `extensions/context/resources-tree/index.ts`

**快捷键**

- `r` （子键） — 展开/收起资源树面板
- `ctrl+shift+z` （降级键） — 展开/收起资源树面板

**命令**

- `/resource-tree` — 打开资源树设置面板

### smart-context

路径: `extensions/context/smart-context/src/index.ts`

**工具**

- `recover_context` — 恢复会话上下文中被压缩/摘要的消息的完整原始内容。传入 recover_context("id") 提示中显示的 id。

## meta/ — 元插件

### _widget-wrangler

路径: `extensions/meta/_widget-wrangler/src/index.ts`

**快捷键**

- `w` （子键） — 打开小组件管理面板

**命令**

- `/wrangle` — 管理所有小组件和底部状态栏的显示/隐藏

**Flags**

- `widget-wrangler-key` — 打开小组件管理面板的快捷键 (如 ctrl+shift+g, alt+w)。空值禁用快捷键。

### commands

路径: `extensions/meta/preset/commands.ts`

**命令**

- `/commands` — 列出可用的斜杠命令

### no-agent

路径: `extensions/meta/selector/no-agent.ts`

**命令**

- `/no-agent` — Agent 免确认模式：status | off（临时恢复确认）| on

**Flags**

- `no-agent-confirm` — Agent 免确认模式：任何扩展的询问类对话框都不弹（ADR-0161）

### pi-config

路径: `extensions/meta/pi-config/index.ts`

**命令**

- `/config` — 查看插件配置文件状态。用法：/config [插件名]

### pi-journal

路径: `extensions/meta/pi-journal/index.ts`

**命令**

- `/journal` — 显示本会话的事件流水与介入归类

### pi-lab

路径: `extensions/meta/pi-lab/index.ts`

**命令**

- `/lab` — 管理pi插件相关的实验

### pi-logger

路径: `extensions/meta/pi-logger/index.ts`

**命令**

- `/log` — 控制 pi-logger 系统（config、level、tail、path、set-output）

**Flags**

- `log-level` — 设置默认日志级别（trace、debug、info、warn、error、off）

### pi-session-tree

路径: `extensions/meta/pi-session-tree/index.ts`

**快捷键**

- `l` （子键） — 标签模式: …

**命令**

- `/tree-stats` — 显示会话树结构指标
- `/custom-session-tree` — 打开会话树检查器 TUI 面板
- `/label` — 标记节点: /label <…|status|reload>

**工具**

- `session_tree_resolve` — 解析会话树表达式（如 "@~3:user" 或 "m1..@"）为节点信息。返回节点 id、类型、角色和摘要。
- `session_tree_query` — 解析范围表达式（如 "@~3:user..@" 或 "m1..@"）并返回节点及结构化分析（计数、用户问题、工具调用、压缩、分支点）。

### pi-shortcuts

路径: `extensions/meta/pi-shortcuts/index.ts`

**快捷键**

- `alt+.` （降级键） — 扩展快捷键
- `ctrl+shift+space` （降级键） — 扩展快捷键

**命令**

- `/shortcuts` — 编辑扩展快捷键

### preset

路径: `extensions/meta/preset/index.ts`

**快捷键**

- `p` （子键） — 打开 preset 选择面板
- `ctrl+shift+p` （降级键） — 打开 preset 选择面板

**命令**

- `/mode` — 临时切换 model+thinking 组合（会话级，不落盘 preset）
- `/preset` — 切换预设配置

**Flags**

- `preset` — 要使用的预设配置

### prompt-editor

路径: `extensions/meta/preset/prompt-editor.ts`

**快捷键**

- `e` （子键） — 打开 prompt 组装面板

**命令**

- `/prompt` — 检查和控制 prompt 组装

### skills

路径: `extensions/meta/preset/skills.ts`

**命令**

- `/skills` — 启用/禁用技能

### tools

路径: `extensions/meta/preset/tools.ts`

**命令**

- `/tools` — 启用/禁用工具

### ui-decision

路径: `extensions/meta/ui-decision/index.ts`

**命令**

- `/ui-decision` — 管理各插件的决策模型能力开关；总控允许不等于模型接管

### worktree

路径: `extensions/meta/worktree/index.ts`

**命令**

- `/worktree` — 管理 git worktree。使用 /worktree 打开交互面板。

## observability/ — observability

### pi-time-journal

路径: `extensions/observability/pi-time-journal/index.ts`

**命令**

- `/time` — 时间账本：/time 面板（项目 ⇄ 时间线，← → 切日，t 切窗口）· /time export [--project] · /time purge · /time registry

### session-analytics

路径: `extensions/observability/session-analytics/index.ts`

**命令**

- `/session-analytics` — 查看近期会话统计。方向键切换窗口和视图；e 导出当前扫描的完整统计。

## security/ — 审计与安全

### permission-gate

路径: `extensions/security/permission-gate/index.ts`

**命令**

- `/permission-gate` — 打开权限门控制面板

**Flags**

- `no-permission-gate` — 完全禁用权限门

### sandbox

路径: `extensions/security/sandbox/index.ts`

**快捷键**

- `alt+s` （降级键） — 沙箱：启用态下按一次禁用（启用请走 /sandbox on）

**命令**

- `/sandbox` — 沙箱：状态面板 / on / off / allow（`?` 看全部子命令）

**工具**

- `bash` — —
- `write` — —
- `edit` — —

**Flags**

- `no-sandbox` — 本次启动禁用 OS 级沙箱（调试用）

### secret-firewall

路径: `extensions/security/secret-firewall/src/index.ts`

**命令**

- `/secret-firewall` — 显示 secret-firewall 状态（受保护的密钥、脱敏次数）
- `/secret-firewall-toggle` — 启用或禁用 secret-firewall 脱敏
- `/secret-firewall-rescan` — 重新扫描环境变量和 .env 文件中的密钥

## tui/ — 交互界面

### answer

路径: `extensions/tui/answer/index.ts`

**快捷键**

- `a` （子键） — 提取并解答最后一条回复的问题
- `ctrl+.` （降级键） — 提取并解答最后一条回复的问题

**命令**

- `/answer` — 从最后一条 assistant 消息提取问题到交互式问答

### btw

路径: `extensions/tui/btw/index.ts`

**命令**

- `/btw` — 打开 btw 面板；带问题直接发送。

### commands

路径: `extensions/tui/custom-rename/src/commands.ts`

**命令**

- `/auto-rename` — 自动重命名设置（TUI 面板：开关 / 模型 / 标题长度 / thinking）

### demo-catch-the-fox

路径: `extensions/tui/demo-catch-the-fox/src/index.ts`

**命令**

- `/fox` — 控制狐狸: /fox <sleep|sniff|dig|run|jump|caught|error|sad|hide|show|scale <0.1-1>>

**Flags**

- `fox-reduced-motion` — 保持狐狸静止，不播放连续动画
- `fox-scale` — 缩放狐狸的像素图 (0.5=半大小, 1=原尺寸)

### files

路径: `extensions/tui/files/index.ts`

**快捷键**

- `f` `o` （子键） — 浏览会话中引用的文件
- `f` `r` （子键） — 在 Finder 中显示最近引用的文件
- `f` `q` （子键） — 快速预览最近引用的文件
- `ctrl+shift+o` （降级键） — 浏览会话中引用的文件
- `ctrl+shift+f` （降级键） — 在 Finder 中显示最近引用的文件
- `ctrl+shift+r` （降级键） — 快速预览最近引用的文件

**命令**

- `/files` — 浏览文件（含 git 状态和会话引用），支持 reveal/open/edit/diff/quicklook
- `/diff` — 打开文件选择器，选中 tracked 文件后直接打开 diff 视图
- `/changes` — 列出本次会话所有被记录的文件变更。/changes cls 清空记录。

### plannotator-tui

路径: `extensions/tui/plannotator-tui/index.ts`

**命令**

- `/plannotator-tui` — 在 Herdr 面板（herdr TUI / herdr app）里评审文档 / 文件夹 / 变更文件 / agent 回复 / 终端输出（不会走网页）

### questionnaire

路径: `extensions/tui/questionnaire/index.ts`

**工具**

- `questionnaire` — 向用户提出一个或多个问题。单个问题时显示简单选项列表；多个问题时显示带导航与提交确认步骤的标签页界面。

### recap

路径: `extensions/tui/recap/src/index.ts`

**命令**

- `/recap` — 总结你本次会话进行到哪了

### split-fork

路径: `extensions/tui/split-fork/index.ts`

**命令**

- `/split-fork` — 将会话分叉到右侧 Ghostty 分屏中的新 pi 进程。用法：/split-fork [可选提示词]

## verification/ — 验证与评估

### ci-watch

路径: `extensions/verification/ci-watch/src/index.ts`

**命令**

- `/ci-watch` — 监控 CI。用法：/ci-watch <PR编号|分支名> 或 /ci-watch（打开交互面板）

**工具**

- `ci_watch` — 监控 GitHub PR 或分支的 CI 状态，等待完成并报告结果。如果 CI 失败，返回失败日志供修复。支持 PR 编号（如 12）或分支名（如 main）。

### doc-review

路径: `extensions/verification/doc-review/index.ts`

**命令**

- `/doc-review` — 评审文稿（技术文章 / 全文提炼）：大文档分块 + 可选循环修复
- `/end-doc-review` — 结束文稿评审并返回原位置

### review

路径: `extensions/verification/review/index.ts`

**命令**

- `/review` — 审查代码变更 / 分析测试覆盖 / 评审 ADR（PR、未提交、分支、提交、某提交之后或文件夹）
- `/end-review` — 完成审查并返回原位置
