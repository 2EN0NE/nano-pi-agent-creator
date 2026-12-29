# Changelog

All notable changes to nano-pi-agent-creator are documented here.

## v0.5.0 (2026-12-30)

### 破坏性变更与语义调整

- **免确认模式改为单段生效，`/unattended` 退役为 `/no-agent`（ADR-0161）**：仅启动 flag 决定开启，任何插件都不能翻转；
  生效期内就地改写共享 `ctx.ui` 的五个询问方法，放行只能由调用点声明的 `noAgentDefault` 给出（旧名
  `unattendedDefault` 退役）。`/no-agent off|on|status` 取代专用面板；permission-gate 豁免仍限 `ctx.cwd` 内的文件系统
  目标。新增 `lint:dialog` 对话框声明门禁与 `ui_prompt_start` 运行期报警，对价「隐式收口」。
- **`subctx` 状态栏读数改为 `| subctx:P↑/D`（ADR-0152 修订）**：`P` = 本轮 `systemPromptOptions.contextFiles.length`
  （pi 原生全局 + 各级祖先 + 本插件祖先段），`D` = 后代段已加载份数；箭头各自跟随读数，只在真变时设置并持续到下一轮
  `before_agent_start` 回落（不用定时器，`/reload` 后必失效）。取消祖先段变化时的 `ui.notify`，并修 `/subpath off`
  后再 `on` 状态栏空白的既有 bug。
- **`sandbox` 收紧随项目、放宽随用户（ADR-0163 修订）**：项目/祖先层只接受收紧字段（`deny*`、网络收紧），放宽字段
  （`enabled`、`network.mode` 放宽、`allowedDomains`、`allowRead`、跨锚点写）只在用户级配置与用户授权表生效，出现在项目层
  即忽略并告警；`trust.json` 不再作为放宽授权。新增用户级 `cwdOverrides` 与绑定 cwd 的 `grants.json`
  （`write` / `domain` / `read`），`/sandbox allow` 改为会话 / 用户授权 / 拒绝三选一，面板 `a` 写入授权表、`d` 可按原文删除。
- **标签状态行与快速打标归 `pi-session-tree`（ADR-0178/0179）**：合并 `session-tree-label`，`/label` 与标签状态行由
  `pi-session-tree` 接管，`whimsical` 摘除标签展示；`review` 旁支标签改为打在本轮旁支长出的第一个节点，并摘掉旧布局留在
  分叉点的自身标签。
- **`pi-model-router` 随包 skill 目录改名（`configure-bifrost` → `configure-router`）**：同步 `pi.skills` 声明、README、
  `UPSTREAM.md` 补丁与测试断言；skill 正文其余 Bifrost 表述及 `bifrost_config` / `bifrost_diagnostics` 工具名暂按上游边界保留。
- **`review` 命令面收口并吸收 `doc-review`（ADR-0190）**：命令面统一为 `/review` 与 `/review-end`，移除 `/end-review`、
  `/doc-review`、`/end-doc-review`（不保留旧别名）；文稿评审成为 `/review` 第一屏第 4 项（`/review doc [...]` 直达），
  非 git 目录可用；独立 `doc-review` 插件目录退役并登记同步退役清单。入口改「薄壳 + 按需懒加载」，启动期零提示词/规则读取。
- **`custom-compaction` 常规主动压缩迁至 `turn_end` 无中断边界（ADR-0188）**：内置执行体直接提交压缩草稿落盘、不再中断运行中的
  工具链，外部适配器与切点准备不可用时回退 `agent_end` 中断式路径；`loop` 移除 `session_before_compact` 自建摘要、改在
  `before_agent_start` 注入循环状态，`goal` / `loop` 正常续跑迁至 `agent_before_settle`；`project-subpath-context` 兼容
  `turn_end` 压缩后重置已发集合。
- **`pi-schedule` 定时任务总控收口 `pi-sleep-memory` 调度（ADR-0187）**：记忆整理的定时调度统一迁入总控门（规则统一、存量迁移、
  设置页与调度视图只读摘要、旧 OS 调度项清理），`pi-schedule` 登记进 `user-install` profile。

### 新增

- **插件级版本台账 + `lint:changelog` 门禁（ADR-0175）**：67 个扩展目录各自补 `CHANGELOG.md`（基线节指向根
  `CHANGELOG.md`），格式固定为 `# Changelog` + 从新到旧 `## <x.y.z> (<YYYY-MM-DD>)`，最上一节必须等于该扩展
  `package.json` 的 `version`（`scripts/check-plugin-changelog.mjs`，单测在
  `test/vitest/scripts/plugin-changelog-gate.test.ts`）；全部扩展单元版本一次性统一为 `0.1.0`。升哪一段
  （第三段修 bug / 第二段新能力 / 第一段不兼容）是语义判断，归技能 `update-changelog`（新增插件级模式）与
  `AGENTS.md` 一句话：插件改动 commit 前写插件 `CHANGELOG.md` + 跑 `lint:changelog`，`dev`/`main` 推送前写根
  `CHANGELOG.md`（可从各插件 changelog 汇总精简）。
- **`lint:plugin` 新增 `manifest-host-dep`**：宿主提供的包（`typebox`、`@earendil-works/pi-*` 等）写进
  `dependencies`/`optionalDependencies` 即判 error——pi 加载期会报 `[Extension issues]`，且物化器会把它拷成
  单元内副本、造出重复运行时模块。`pi-model-router` 的 `typebox` 已改到 `peerDependencies: "*"`。
- **`ui-decision` 提升为用户级**（ADR-0140 修订）：随 `user-install` 同步、离线整包与 `export:plugins --all` 分发；
  `project` profile 保留排除以维持两个 profile 互斥。按用户裁定属对 SPEC-0003 C5「推广先于验收」偏差的逐条追认，
  不构成其它样板或 21 个 A 类面板的推广授权。
- **`pi-model-router` 独立路由插件（ADR-0166~0172、0177）**：内化 pi-bifrost 上游快照，接入两段式 Jev 池内选模、
  离线模型评分档案与加权选模、判定提示词回放与冻结题集、分类器/路由配置 TUI 与 `bifrost_config` / `bifrost_diagnostics` 工具；
  决策审计拆分为路由决策 / 状态转换 / outcome（带 `decisionId`），新增
  `/model-router decisions [--days N] [--json] [--export <dir>]`、90 天归档、池健康分区与损坏 reliability sidecar 隔离；
  `poolSelection.enabled` 开启时 `poolSelection.model` 缺省继承 classifier 判定模型。插件版本随后经历 `0.2.0`、`0.2.1`、`0.3.0`。
- **OS 级 `sandbox` 重做（ADR-0163）**：sandbox-runtime 单后端（macOS Seatbelt / Linux bubblewrap）+ cwd 锚定分层单调策略，
  统一控制 `bash` / `write` / `edit` / `read`；git worktree / `--separate-git-dir` 自动窄放行 git 元数据并拒绝 hooks/config
  写入防提权。新增 `/sandbox` 子命令面（`on` / `off` / `allow` / `?`）、可编辑多级状态面板、拦截计数、读放行、edit 冲突处理。
- **`todos` 判定模型代写完成（ADR-0162）**：完成判定支持 `off` / `remind` / `judge` 三态；`judge` 由判定模型带证据逐条判定并按
  阈值直接写完成（走非交互路径，撞锁/无人值守跳过），写入 `resolved_by` / `resolved_at` / `resolved_note` 留痕并把 GC 判删改为
  判完成时间；接入 `/ui-decision` 总控，故障退回提醒，e2e 用假判定模型覆盖命中/静默/总控停用。
- **插件自带 skills/prompts 的声明驱动安装（ADR-0164）**：统一发现实现 `scripts/lib/bundled-resources.mjs`，只认
  `pi.skills` / `pi.prompts` 声明而不回退目录约定；sync 支持内嵌 prompt 落盘与包布局，撞名 fail-fast 并并入受管资产清单，
  物化器与离线清单使用同一发现；`lint:plugin` 扩至六组并校验命令面撞名，`org` 补显式 `"skills": []`。
- **`pi-sleep-memory` 记忆整理插件与生命周期闭环（ADR-0182~0185）**：新增显式项目采集授权、手动/夜间整理、
  候选与正式记忆审阅、判定模型只读审阅建议、中文 TUI 与设置向导、macOS LaunchAgent 与 Linux cron 标记块调度；
  第二轮补齐 `doctor` 体检、`refuse` / `keep` / `demote` / `supersede` 四个显式动作、`served` 注入记账、
  整理窗口与选择性归档、跳过留痕与紧急度豁免、隔离区、重复偏好线索与回放评测。
- **三试点人工确认规则提升与统一面板（ADR-0180/0181）**：`preset` 新增偏好证据沉淀、项目级/用户级提升预览-确认-撤销、
  策略漂移归因与默认预设/治理页签；`permission-gate` 提升建议拆为待看/已采纳页签并补预览确认、撤销与审计留痕；
  `custom-compaction-rule` 支持明确人工反馈形成规则级替换候选、陈旧预览拒绝与安全撤销；三类面板统一底部主视图列表/详情/确认。
- **`session-analytics` 工具/技能用量按版本归属（ADR-0165）**：会话内记录版本快照，工具/技能视图与导出按版本维度归属；
  同时拒绝不合理的 `usage.cost` 并在面板标注对应会话 id。
- **`org` 设置、CLI 与成员列表增强**：组织/成员支持 CLI CRUD 与设置命令，设置页标注作用域与运行态，真接管显示流动彩色；
  成员列表改为「名字 + 擅长标签 + 简介」两段式可滚动布局，并补齐打标签入口提示与标签编辑 Esc 取消修复。
- **TUI 交互审计 01-15 票改造**：新增帮助命令表 lint 与面板帮助覆盖检查，补齐真实 `/pricing` 参数化命令；统一
  Enter/Space、Tab/Shift+Tab 与 `matchesKey` 键位语义，修复多处面板交互与帮助接线；退役
  `demo-input-transform-streaming` 并登记墓碑。
- **离线包消费物化器 package 布局（ADR-0174）**：`scripts/offline.sh` 改为消费物化器产物，支持旧布局迁移、配置合并、
  pack gate 与离线探针复验；同步 `docs/offline-deployment.md` 与离线 e2e 断言。
- **项目离线归档脚本（ADR-0186）**：新增 `scripts/project-sync-pack.mjs`（`pack` / `check`）。`pack` 在 Docker 或 Linux 主机按
  目标架构、Node 精确版本、Pi 版本与 glibc 上限做前置检查，全部通过后须显式输入 `Y`，在容器内 `npm ci` 后产出
  tar.gz + `.project-sync-manifest.json`；归档只带源码、受控 `.git` 与 Linux `node_modules`，无条件排除 `.env*`、
  `auth.json`、`models.json`、`.npmrc`、`.netrc`，并清理 `.git/config` 中的 remote/凭据/代理项。目标机 `check` 实测复验并分层
  输出 sync/开发验证/e2e 前提（退出码 `0`/`2`/`1`），随后复用现有 sync 与测试命令；操作手册见 `docs/offline-project-sync.md`。
  新增 `project-sync:pack` / `project-sync:check` 脚本与平台支持登记。
- **新增按需加载的 Pi 扩展开发指南与 `implement-to-uat` 提示词**：`skills/development/pi-extension-authoring` 随
  `project` profile 按需加载；`prompts/implement-to-uat.md` 提供实现到 UAT 的目标提示词。
- **`pi-model-router` 0.4.0 预算护栏、在线实验闭环与中文 TUI（ADR-0192~0195）**：用户级日常预算账本（本机时区自然日 +
  单会话累计已知费用、未知费用单独计数、80% 预警 / 100% 软降级为最低成本档位与策略、pin/preset 权威优先、跨进程锁、
  损坏账本隔离为 `.corrupt-<日期>`）；双正交在线实验 `router-strategy`（会话级稳定分流）与 `router-model-effectiveness`、
  `/model-router ab` 候选建议及预览/apply/dismiss/undo 人工确认调优闭环（复用项目级遮蔽 → 原子写 → 校验 → reload 合同，失败回滚）；
  运行期 TUI 可见文案全量中文化；接入 pi-lab 公共实验 API 与 `in-pool-explore` 按有效权重抽样臂；`general` 档位默认权重改偏
  成本/速度（修复未配置 `tiers` 时与 `frontier` 生成的 classifier criteria 逐字相同的问题）。
- **`pi-lab` 0.2.0 加权 SRM 与事件流留存（ADR-0192）**：`checkSRM` 支持不等权期望频数（`weight: 0` 零份额）；活跃事件文件有界
  留存、超期惰性归档到 `archive/<name>.jsonl` 并以 `marker.json` 的 `skipLines` 判重；公共 `ExperimentAPI` 暴露
  `getContextKeys()` / `queryByCtxKey()` 与 `query` 的 `since` 时间窗；`TurnAttributor` 区分预登记臂与活跃臂并新增 `reset()`。
- **`pi-schedule` 0.2.0 定时任务总控 v2（ADR-0187）**：`config.json` 升 v2（读取兼容 v1）追加每任务持久化执行规则与单次跳过截止时刻
  （到期自动恢复、改规则自动清跳过）；20 条运行历史（`history/<taskId>.jsonl`，0600、按任务独立锁）与健康诊断；周期原语模块
  `period.mjs`（本机时区解释、跨午夜窗口、`calendar` 单次槽位跳过）；`/schedule` 升级 Master-Detail 两级面板（任务列表 → 概览与运维/
  执行规则/运行记录三 Tab，恒定 20 行、`Space` 弹闹钟式单次跳过）；零依赖 cron 审计引擎 `src/audit.mjs` 与 `npm run lint:schedule`
  门禁（挂入 `npm run check`）、`/schedule audit` 只读子命令；内嵌 `pi-schedule` 接入技能。
- **`review` 审查循环恢复点与同分支报错退避重试（ADR-0189）**：`reviewing` / `fixing` 恢复语义与 `/review resume`
  （恢复点带可选 `branchLeafId`，默认跳回原审查旁支，节点不可达降级新起旁支重审；不重放旧报告）；模型服务报错不再立刻弃枝回主线，
  当前旁支冷却退避（30s → 60s，最多 2 次，`Esc` 可中止）后自动续跑提示原地重试；模型输出截断改为独立结局
  `output-truncated` 并自动尝试一次续写恢复。

### 修复

- **`pi-model-router` working 行不再被永久隐藏**：`uiDone` 不再调用 `setWorkingVisible(false)`，只还原 working 文案，
  显隐交给 pi 的 `turn_start` / `agent_settled` 生命周期（此前路由后整个进程的 working 行隐藏直到 `/reload`，
  `whimsical` 等改写看不到）。
- **`review` footer 帮助提示错行**：修复 footer 帮助提示错行，并按 ADR-0176 记录 ADR 评审的修复形态分档与已处置对账规则。
- **`session-analytics` 成本异常提示**：拒绝不合理的 `usage.cost` 并在面板标注对应会话 id。
- **`bench` 与 e2e 稳定性修复**：`bench/smoke-test.sh` 对夹具缺失的臂改为 warn+skip（真实 `run-matrix` 仍 fail-fast）；
  `bench/run-cell.sh` 修复 Python 双引号内反引号被 shell 当命令替换；`bench-run` 臂夹具补触发口径与无口径断言；
  btw/mock-llm 的 dump 目录自动创建并统一走 `appendDump` 错误上报；preset 旧 e2e 断言对齐新面板，e2e 单文件入口改为
  递归复制传递依赖。
- **`btw` 上下文注入改走 `SessionManager`**：修复 pi 1.x 下直接覆写 `agent.state.messages` 导致主会话上下文丢失、请求未带工具
  定义（部分模型外泄原始工具调用标记）的问题；改为写入剥离主会话 `system` 消息后的种子上下文并新增 leading system 投影，
  接入 pi-logger 记录会话创建/seed/重建/请求结果，`.semgrep.yml` 增加禁止直接赋值 `agent.state.messages` 的 ERROR 级门禁。
- **`control` 控制 socket 缺 `error` 监听致 EPIPE 带走进程**：对端提前断开后写响应触发的异步 EPIPE 会冒成 uncaughtException，
  触发源是 `org` 探活 ping 不被识别；补 `socket.on('error')` 与写前判 `destroyed`/`writable`，新增 `ping` 命令探活，并加 headless 回归用例。
- **`sandbox` 兜底 pi 内置 `rg` 与失败态可读性**：`PATH` 未含 `~/.pi/agent/bin` 时不再误报缺少 `rg` 进入 fail-closed（遍历 `PATH`
  并兜底 `bin/rg`）；初始化失败与关键状态日志落盘；状态栏失败态改用 `拒:N` 区分策略拦截 `拦:N`，状态页展示失败原因与依赖探测行，
  拦截记录带 `failClosed` 标记并按本机时间显示。
- **`review` 循环落点与发提示词竞态修复**：旁支压缩/自动续跑时确认忙因并取消旁支压缩后再重判落点（`waitLandingIdle`），发提示词前
  等会话真正空闲并确认落盘（不再等 15s 误报未启动）；压缩态改由 `pi.events` 通道 `custom-compaction:state` 点亮，不依赖自身
  `session_before_compact` handler 的执行顺序。
- **`custom-compaction` 分支切换守卫与压缩态广播**：摘要生成期间分支被切换则取消本次压缩（`{cancel:true}`）并不再触发 auto-continue；
  压缩取消/中止按非失败处理（不弹失败、不记冷却）；经事件总线 `custom-compaction:state` 在阻塞摘要前后广播压缩态。

### 工程与用例

- **`docs/extensions-reference.md` 刷新**：同步更新扩展参考文档与插件目录说明。
- **CI 修复**：补齐 dev 流水线多处失败修复（bench 命令替换、缺失夹具降级、btw dump 目录、preset 面板断言、e2e
  单文件依赖递归复制、org/edge 断言与 `no-agent` 弹框阻塞断言时序）。
- **启动与工具热路径优化（工单 01-06）**：`pi-logger` 新增 `lifecycle.hookOverheadWarnMs`（默认 300ms，工具端到端与纯执行耗时差
  超阈值打 warn，人工确认与模型背书等待经 `noteAttendedWait` 计为 `attendedMs` 扣除）；`pi-rewind` 首次 checkpoint 改为后台启动，
  工具调用/回合结束/树导航/回滚前经队列屏障等快照就绪；`permission-gate` 启动只回放会话起始日以来的审计分片、全场证据懒加载；
  `org` 看板与帮助壳改为打开时动态导入。
- **插件多顶层命令同前缀规范与 `lint:plugin` 门禁（ADR-0191）**：多顶层命令的插件必须共用同一前缀，门禁校验命令面撞名与命名规范。

### 基座与兼容（pi 1.12.0）

- **基座提升 1.10.0 → 1.12.0**（ADR-0063）：家族四包 devDependency 与 `package-lock.json` 同批抬升；`tsc`（含测试
  tsconfig）零错，全量单测 6766 通过，模型路由器上游套件 2103 通过；key e2e（`no-agent`/`session-analytics`/`preset`/
  `sandbox`/`custom-compaction`/`org`）与离线演练（133 PASS / 0 FAIL）通过；1.11/1.12 无 Breaking Changes。
- **适配 pi 1.11 文件工具路径语义**（保留前导 `@`、按 Unicode 空格与 macOS 变体回退）：`sandbox` 读守卫逐拼写判定变体
  （含 `file://` URL 解码，堵住变体或 URL 绕过 `denyRead`；解不出路径的 URL 按 fail-closed 拒绝）；
  `spin-guard` 文件身份按变体与 `file://` URL 解码识别（`write` 仍按原样路径）与 `edit` 行脚本按原样路径识别。
- **适配 pi 1.11 `ModelRuntime.dispose()`**：`replay-endorsement` 标定回放在退出路径显式释放运行时。
- **新增 `gemini` 家族指导包**：`smart-context` 对 `gemini-helium` 不再回落 `default`（`claude-opus-5-6` /
  `gpt-6.3-astra` 走既有前缀家族）。
- **判定模型技能文档更新**：`pi-classifier-doctor` 补充 pi 1.11 `models.json` 原生 `type: "classifier"` /
  `classifierModelOverrides` 口径。

- **基座提升 1.8.0 → 1.10.0**（ADR-0063）：家族四包 devDependency 与 `package-lock.json` 同批抬升；`tsc`
  （含测试 tsconfig）零错，全量单测 384 文件 / 5781 例通过。
- **1.10.0 的 Breaking Change 一条核查后零命中**：codemode 的 `reachesTools` 不再返回工具，晚注册的工具须改用
  `pi.registerPendingNamespace()`——本仓零引用 codemode（`preset` 仅在注释中提及它由内置扩展注册且默认未激活）。
- **离线包打包解锁**：仓库 devDependency 与源机 `pi` 运行时版本此前错位（声明 1.8.0，本机只有 1.9.1/1.10.0），
  `scripts/offline.sh` 的「运行时版本必须等于仓库期望」硬校验会直接中止打包；抬到 1.10.0 后打包与载荷断言恢复。

## v0.4.2 (2026-12-14)

### 破坏性变更与语义调整

- **btw 会话身份块与重建判据收紧（ADR-0159）**：btw 会话的 system prompt 追加身份块（会话 id / 会话文件 /
  cwd / 会话名），cwd 跟会话头而非进程 cwd；重建判据从「模型 key」扩成「模型 + 身份四元组」——`/new`、
  `/fork`、resume、落盘、改名都会重建会话并写 `rebuild` 事实进 journal，改名后不会再被误判为可复用会话。
- **btw 面板废弃方位词「侧聊 / 侧边」**（ADR-0160）：面板文案、README 与快捷键说明统一称 btw 面板。

### 新增

- **btw 面板键盘滚动（ADR-0160）**：裸 `PgUp` / `PgDn` 为主键（`Shift` 变体与 `Alt+↑/↓` 同义）；上翻期间
  新内容不让视图跳走（保持读者位置），内容溢出时 footer 显示当前区段。
- **`pi-session-tree` 面板 `j` 定位 transcript 消息块**：把全屏 transcript 视口顶对齐到光标节点所属消息块
  （**不改 context**）。Pi 无公开滚动接口，探针收敛到一处（`getPrimaryScrollView` / `currentLayout` /
  `layoutRoot` 三路探测），之后只用公开 `render` / `scrollTo` / `updateLayout`；块映射先按上下文条目序号对齐、
  失配退回正文匹配，失败给一行可读原因并落 `locate:` 日志。面板边框改按 `docs/ui/template-ui/AGENTS.md` §7：
  `TitleBar` 嵌名、底框纯横线、footer 走 `footerAboveBottomBorder`，行数预算 overhead 7 → 9。
- **bench 触发归因与上下文窗口口径（T02 / T16）**：`metrics.py` 落盘 `context_window` / `trigger_status` /
  压缩发起方 / 重读率，新增 `scan_compaction_decisions` 同时扫 cell 目录与隔离 HOME；`analyze.py` 支持
  `--context-window` / `--peak-percent` 重算，新增 `crossed` 重算、`context_window_source`、`evidence_class`、
  split 注册表与触发 / 过程聚合。
- **bench 跨阈值任务族与候选筛选（T02 / T19）**：新增 `corpus-{digest,facts6,incidental,mid}-{15,25,35,none}`
  与 `repo-*` 任务族；`screen-candidates.py` 做零成本候选筛选（预算上界按 mean / p95 / observed_max）。
- **bench 外部插件对照与 per-cell 隔离（T18）**：`run-cell.sh` 每个 cell 独立 `HOME`，臂夹具可覆盖任务 seed 的
  项目层配置（含臂级 `model` 覆盖、`plugins: []` = 不加载插件）；`find-extension.sh` 新增第 0 级「绝对路径」，
  可对照外部仓库里的插件；`smoke-test.sh` 增加分析口径冒烟（在真实 cell 上跑 `analyze.py`）。

### 工程与用例

- bench 单测补 `test_analyze.py` / `test_metrics.py` / `test_screen.py`；`btw` 身份块与重建事实
  （`btw.identity` / `btw.rebuild-fact`）、`pi-session-tree` transcript 定位（`transcript-locate`）各新增单测，
  三个插件的 TUI e2e 冒烟同步扩到新键位与新区段。

## v0.4.1 (2026-12-13)

### 破坏性变更与语义调整

- **`/review` 的循环修复默认模式改为「分支修复」，`Space` 次序改为 不开 → 分支修复 → 主线修复**（ADR-0153）。
  未记录过模式的会话默认分支修复：修复落在审查旁支，主分支上下文不再背修复过程的工具输出；历史记录里的
  `loopFixingEnabled: false` 仍读成「不开」，认不出的模式值仍 fail-safe 到「不开」。设置入口行现在自带
  当前模式与上限（原先被 `SelectList` 的 30 列主列截成「设置 · 循环修复 / 轮次上限 /」），`Esc` 回到列表即时刷新。
  「审查某个提交」这档在循环开启时本就不可用（修复不改已提交的历史）：现在**只有显式选过模式**的会话才拦，
  只是默认值时本次按不循环审查并提示，设置原样保留（ADR-0153 D4 修订）。
- **演示插件源目录改名 `DEMO:*` → `demo-*`（ADR-0151）**：`:` 是 NTFS 保留字符，含冒号的路径让
  `git clone` / `checkout` 在 Windows 上直接失败（工作区根本建不起来）。`export-plugins.mjs --ext`
  的选择名同步改为 `demo-<name>`，旧 `DEMO:<name>` 仅作归一化垫片保留（`extensionInstallId()`）；
  三个旧目标副本写入 `retiredAssets.extensions`，下次 `sync` 剪掉，避免与改名后的新副本双装。
- **Windows 最小可用线（ADR-0151）**：新增 `.gitattributes`（`* text=auto eol=lf`）把行尾钉在仓库里；
  `npm test*` 去掉 `TZ=UTC` 前缀（POSIX shell 语法，cmd/PowerShell 下 `npm test` 直接报错），时区改由
  `vitest.config.ts` 的 `test.env` 唯一注入（JUnit 落点与 `CI` 判定解耦，本地跑 `npm run test:ci`
  仍写 `test/results/vitest-junit.xml`，不再把整份 XML 打到 stdout）；`test:ci` 改由 `scripts/vitest-ci.mjs`
  拉起，在两种 shell 下都恢复 `CI=true`（vitest 的 CI 模式与 `test/vitest/helpers/sandbox.ts` 的 mock-llm
  默认值都靠它，不能因为换语法就静默丢掉）；`node_modules/@zenone/*` 在 win32 改用 junction（目录联接，
  无需 Developer Mode）；`/files` 的打开/揭示与 `/worktree shell` 的 Warp 开标签补齐 win32 命令
  （`rundll32 url.dll,FileProtocolHandler` / `explorer /select,"<path>"`——引号只包路径且必须以
  `windowsVerbatimArguments: true` 下发（`pi.exec` 不暴露该选项，Node 会二次加引号并转义内部引号，
  含空格路径就到不了 shell32）；后者成功也返回 1 故不判退出码，但 spawn 失败仍报错、非 0 留 `log.warn`）。
  平台承诺边界（含「哪些 vitest 用例需 POSIX shell / 符号链接特权」的例外清单）见 `docs/platform-support.md` 与 ADR-0151 `D6`。

### 新增

- **ADR 评审（`adr-review`）接入循环修复**（ADR-0153）：`## fix` 段从写下起就不可达的问题解决，「评审 → 返工 → 再审」
  闭环可用。判定规则按 ADR 报告自己的词汇——结论取「整批结论」的 `可收工` / `需返工` / `阻塞`，发现段是
  `逐条` 与 `集合发现` **两段并列**（引擎侧改为同级发现标题继续扫描，集合发现里的 `[P0]` 不再被漏数、计数与结论不再互相否定）。
  同时补上真实的「某提交之后」目标：锚点之后新增/改动的 ADR 与未跟踪 ADR 文件都会进入评审范围。
- **`project-subpath-context` 双段上下文规则（ADR-0152）**：后代段（cwd → 被访问文件）改为有序规则列表
  `descendantFiles`（默认 `["AGENTS.md"]`，支持 `*` / `**`，拒绝 `!`），同目录多份按规则序拼接；新增祖先段
  `ancestorFiles`（默认空），沿 git 仓库根 → cwd 加 `~/.pi/agent` 扫描并写进 system prompt 的
  `project_context`，与 pi 原生已加载的 `AGENTS.md` 按 realpath 去重。读不出的文件保留旧正文并标 `stale`
  （`too-large` / `invalid-utf8` / `unreadable`），文件删除才移除；配了却没命中的规则进「落空规则」，
  `/subpath` 按段列出。`/subpath` 在 TUI 下改为 master-detail 面板（四分区、`l` 切 user/project 层、
  可就地增删改规则并写回当前层），非 TUI 回退文本；新增 `/subpath reload`。

### 移除

- **`go-to-bed` 扩展退役**：凌晨 00:00–05:59 硬阻断全部工具（含 bash）、只留一条确认口令，日常用不上；扩展目录、
  e2e 用例与 README 条目一并删除，墓碑入 `scripts/sync-profiles.yaml` 的 `retiredAssets.extensions`
  （下次 `project` profile 同步会剪掉目标残留副本）。

### 修复

- **`smart-context` 生成式预热的用量进账**：该预览图（`warmup.mode: generative`）走自己的一次 `modelRegistry.complete()`，
  原先这笔 token 只出现在 provider 账单上，footer 成本 / `/session` 统计都少算。现按 `pi.appendUsage({kind:'warmup'})` 记账，
  且**响应用量到手就记**——空文本、超预算这类“预热不算成功”的调用同样花钱，一样入账。日志新锚点：
  `生成式预热用量已记账 \| <provider>/<model> in=… out=… cost=…`。
- **`pi-rate-limiter` 432 自动继续在重试下的重复排程**：1.8.0 起 `after_provider_response` 对 4xx/5xx 与**每次重试**都触发，
  同一请求的多次 432 会连续通知并把续跑定时器一次次重排。判定抽成纯函数 `decideAutoResumeOn432()`，
  “本窗口已排过渡跑定时器”一律只记 debug（`reason=already-scheduled`），定时器触发后的新 432 照常处置。

## v0.4.0 (2026-12-05)

### 破坏性变更与语义调整

- **跨扩展共享一律走本地包（ADR-0074）**：扩展不得引用自身目录之外的仓库路径。仓库根 `src/tui/` 退役，
  `helpers` / `select-panel` 收为 `@zenone/pi-tui-helpers` 本地包，31 处 `../../src/tui/*.js` 相对引用改为包名；
  `manifest.shared`、pack 的 `src/tui` 复制段、`install.sh` 的 shared 段一并删除。离线安装不再产生
  `~/.pi/src/tui`，也不再需要目标机手工补共享模块。
- **uv 的 shim 内聚到扩展目录（ADR-0074 D3）**：仓库根 `intercepted-commands/` 迁为
  `extensions/accuracy/uv/shims/`（`uv` 由单文件型变目录型）。此前离线安装后运行时路径解析到不存在的
  `~/.pi/intercepted-commands`，pip/python 拦截**静默失效**。
- **`git-merge-and-resolve` 扩展退役**：`/git-merge-and-resolve` 命令与扩展目录、单测、e2e 一并删除。独有能力只有
  「`agent_end` 时自动 fetch+rebase」，已被 `/worktree rebase` / `rebase-ff`（ADR-0018）与 `git pull --rebase` 覆盖，
  且它**不确认就改写历史**；历史日志 39 份 339 行全是 `enabled=false`。墓碑入 `scripts/sync-profiles.yaml` 的
  `retiredAssets.extensions`，已同步过该插件的目标机由 sync 清理残留。
- **分发单元统一为「目录 + manifest」，整仓交付面拆成按需取件（ADR-0137）**：每个插件是自包含单元（`index.ts`、
  `package.json`、私有资源），66 份插件 README 收敛到 8 节模板并由双向校验守住；新增物化器与分发体检，
  `npm run package` / 离线导出同步新布局。取件侧加固：本地包约定入口纳入**双加载预检**，剪枝拒绝内容漂移，
  迁移保护项目对旧资产的引用，缺 manifest 的扩展入口在门禁与导出阶段直接失败（不再等到运行时才发现）。

### 基座与兼容（pi 1.8.0）

- **基座提升 1.7.0 → 1.8.0**（ADR-0063 / ADR-0126 修订）：家族四包 devDependency 与 `package-lock.json` 同批抬升，
  顺带消除此前三层错位——声明与 lock 是 1.7.0，`node_modules` 实际停在 1.6.0（`npm ls` 报 invalid），于是
  `tsc` 与 vitest 的 TUI 用例（`resolvePiBin()` 按 D7 仓库内 lock 优先）测的是 1.6.0，而 e2e 走全局 pi 是 1.8.0。
- **1.8.0 的 Breaking Changes 三条核查后零命中**：① `getShellConfig()` 对 Git Bash 改走 `commandTransport: "env"`
  （`SHELL_COMMAND_ENV_VAR`）——本仓无 `getShellConfig` 引用，且仅 Windows 生效；② `SessionManager.open(path)`
  不传 `sessionDir` 时新会话落到 cwd 默认目录——本仓唯一创建会话的 `worktree` 走 `forkFrom(src, cwd, sessionDir)`
  显式传目录，其余 `open` 仅读 `getCwd()`；③ OpenRouter 图片 API `openrouter-images` 更名
  `openrouter-chat-images`——仓内零引用。
- **新增可选能力 `pi.appendUsage()`**：把不进入 LLM 上下文的用量（如子会话、缓存保温）计入 footer 成本与会话统计。
  `session-analytics` 已按会话条目的 `usage` 类型通用归桶（读 `kind`），无需改导出层；本仓补记账属后续可选工作。

### 基座与兼容（pi 1.7.0）

- **基座提升 1.6.0 → 1.7.0**（ADR-0063 / ADR-0126 修订）：类型基座（家族四包 devDependency）与运行基座同批抬升，
  两层恢复同版本。1.7.0 的 Breaking Changes 只有移除安装遥测（`/api/report-install`、`enableInstallTelemetry`、
  `PI_TELEMETRY`），本仓零引用；`@earendil-works/pi-telemetry` 仍随 1.7.0 发布。

### 基座与兼容（pi 1.7.0）

- **基座提升 1.6.0 → 1.7.0**（ADR-0063 / ADR-0126 修订）：类型基座（家族四包 devDependency）与运行基座同批抬升，
  两层恢复同版本。1.7.0 的 Breaking Changes 只有移除安装遥测（`/api/report-install`、`enableInstallTelemetry`、
  `PI_TELEMETRY`），本仓零引用；`@earendil-works/pi-telemetry` 仍随 1.7.0 发布。

### 基座与兼容（pi 1.5.0）

- **基座提升 1.4.0 → 1.5.0**（ADR-0075）：类型基座与运行基座同批抬升；工具参数校验改由 `@earendil-works/pi-schema`
  执行（本仓工具 schema 全是标准 JSON Schema，无 `Type.Refine/Codec/BigInt/Undefined/Void/Format.Set`，无需改写）。
- **修 `pi-thinking-steps` 启动即崩**（`TypeError: isStreaming is not a function`）：该扩展 monkey-patch 宿主
  `AssistantMessageComponent` 时按 1.4 的老签名传布尔值，而 1.5.0 把它改成了 getter（每次 render 现读流式状态）。
  已按新签名（含 `messageId`/`timestamp`）打本地补丁，并在 ADR-0075 记录重装后如何重施；上游适配后应卸载。
- 工具参数里的 `StringEnum` 一律改用 TypeBox 原生 `Type.Enum(values, { type: 'string' })`（1.5.0 的 `StringEnum`
  改为返回 pi-schema `Schema`，嵌进 TypeBox `Type.Object` 会让参数类型退化为 `{}`）：`todos` / `goal` / `control`。

### 新增：分析结果导出（session-analytics）

- **面板内按 `e` 导出该时刻的完整快照**（ADR-0104）：`daily.csv`（7/30/90 天 × 每日）、
  `breakdown.csv`（窗口 × 视图 × 各自合法 metric 的长表）、`run-meta.json`（导出/扫描时刻、数据源、
  扫描与解析计数、pi/插件版本、快照指纹）、`index.html`（单文件、零外部请求、零 JS 的静态报告，
  页面顶部自述出处）。导出内容是与屏幕状态无关的全量快照，同样数据逐字节可复现。
- **落点与保留**：`~/.pi/agent/extensions-data/session-analytics/exports/<UTC 时间戳>/`（用户级，跨 cwd
  统一），滚动保留最近 20 份；写入走「临时目录 → rename」原子替换，半成品不会被当成功快照。
- **形态变化**：`session-analytics` 由单文件变为目录插件（新增 `package.json` 与 `export/` 子模块）。
  已同步过的目标机由 sync 工具的形态冲突清理（`findExtensionFormConflicts`）删除旧的同名单文件。

### 新增：空转检测（spin-guard）

- **弱模型空转检测：三计数器 + 停而不回退（ADR-0138）**：新增 `spin-guard` 插件，按触发源分型拦「没有新信息
  增量却持续消耗」的循环（纯文本复述 / 工具失败循环 / 工具空转 / 假完成循环）。三个计数器命中即停，并把判定结果
  落成会话事实（ADR-0107）；自动续跑（`loop`、`goal`）在 `agent_end` 读到 hold 即停止并提示「循环因空转检测停止」，
  而不是继续烧上下文。只停不回退：不改写已有会话分支，也不动 preset 的工具集（ADR-0050 / ADR-0065）。

### 功能增强

- **`resources-tree` 折叠行 Skills 列显示技能清单成本**（ADR-0124 D7 修订）：`Skills 12/45 ~1.2k⊂`，`⊂` 表示这笔
  成本**已含在** `Context ~k` 内（加总时一律不计，避免同一笔钱被算两次），展开视图给一次标记释义。只报个数
  （不给 `~k`）的情况：拿不到结构、没有 `skills` section、或该段被强制 prompt 整段替换。窄终端里数字被截断时标记
  与数字一起不出场——不会只剩一个孤立的 `⊂` 把读者引向「已计入」的结论；展开行 `Context` 合计仍是全量（不做减法）。
- **`/review` 循环修复改为三态模式（ADR-0136）**：设置项由「启用/禁用循环修复」换成
  `循环修复：不开 / 主线修复 / 分支修复`。三种模式的**审查**完全一致（都从会话第一条 user 消息之前分叉冷读），
  唯一差别是**修复落在哪条会话分支**：`主线修复` 让主分支当工作台账（每轮报告与修复对话都留痕，代价是修复过程的
  工具输出进入主线上下文），`分支修复` 把修复关在审查旁支里、主分支只在收尾收到一次总结（代价是修复过程在主分支上
  不可见，回看需 `/tree` 翻旁支）。`分支修复` 停在中途时审查状态保持 active 并提示 `/end-review`，不会把人困在旁支。
  旧会话的 `loopFixingEnabled: true` 就地迁移为 `主线修复`（行为不变，不写回历史条目），新用户默认 `不开`。
- **`smart-context` 新增 `toolResults` 配置**（默认 `with-recovery`）：工具结果折叠现在一律登记原文并附
  `recover_context("<id>")`，`bash` / `grep` 的输出可随时取回；设为 `none` 可让工具结果保持逐字原文
  （消息级压缩不受影响）。不提供「折叠但不可恢复」档。当前生效值在 `/smart-context` 状态行可见。
- **TUI 统一设计语言与 A/B 类面板迁移（ADR-0139 起）**：五层（原则 / Token / 组件 / 模式 / 文案）与七个共享组件
  落地，同类动作在终端、命令与编号文本里共用同一套关键操作：A 类 21 个插件与 B 类 `loop` / `selector` 面板完成迁移，
  `preset` 面板补只读策略来源行，`review` 面板提供 `?` 帮助与 accent 在前的 footer。改动只在渲染与键位层，
  数据与配置语义不变。
- **`/review` 循环收尾改为会话内报告，失败落点按类型分叉（ADR-0146 / ADR-0147）**：收尾不再调分支总结，改回主线并写
  一条不参与模型上下文的 `review-loop-report`（默认一行，`ctrl+o` 展开每轮计数 / 依据 / 剩余条目），收敛 / 未收敛 /
  失败 / 中止四种结局全覆盖。阻塞口径默认收窄为 **P0/P1**（P2 不再阻塞，可经策略层 `loopFixing.blockingLevels` 调整，
  空集与未知档位回落默认）；轮次上限 `loopFixing.maxPasses` 走 pi-config 双层（项目级 > 用户级 > 默认 10），
  两项都有命令入口与选择器内设置二级页，共用同一条校验 / 写入路径。失败落点：基础设施故障（`error` / `length` /
  启动超时）自动回主线并清状态，中止与未收敛留旁支；`/end-review` 标注「仅返回」不需要模型，总结失败自动降级。
  状态栏显示轮次 / 阶段 / 上轮阻塞。
- **`plannotator-tui` 差异评审走上游原生 review（ADR-0148）**：自建 git 层只服务候选集，差异视图交给上游原生能力。

### 修复

- **循环修复的 fix 交接不再依赖 pi 分支总结（ADR-0135）**：`/review` 循环修复每轮「回到原分支 → 修」原先走
  `navigateTree({ summarize: true })`，而 pi 的分支总结是**单次** LLM 调用、输出上限等于模型 `maxTokens`，且与
  **会话思考级别共享**同一份预算（本仓默认 `high`）。方案的 `## summary` 段又要求「不要遗漏任何发现」，于是长
  审查分支上必然撞满上限 → `stopReason: "length"` → 报
  「总结失败：Branch summarization failed: generation hit the token cap and the summary is incomplete」，
  整轮审查作废（用户现象：`Loop fixing pass 1: found blocking findings…` 之后立刻报错）。现在改注入**报告原文**：
  `summarize: false` 返回 + `<review-report>` 包裹的审查报告 + `## fix` 提示词，关键路径上没有任何输出上限可截断。
  可观测：`<cwd>/.pi/logs/review_<YYYYMMDD>.log` 的 `Loop fix handoff:` 行（带 `report_chars` 与
  `summary_skipped=true`），journal 记 `inject` / `route: review-fix-handoff`。已知残留：循环
  **收尾**（无阻塞 → 返回并总结）仍走 pi 总结，失败时表现为「修复已完成但返回失败」，可重试 `/end-review`。
- **压缩摘要缺失不再删正文（ADR-0103）**：`smart-context` 的压缩管线在摘要器不可用时（分类器 provider/model
  不存在、鉴权失败、调用报错、返回空）会把整条消息正文换成一行
  `[compressed <role> message — N chars — recover_context("id")]` —— 上下文里堆满这种样例后模型会照抄它当回答，
  表现为「会话莫名停止」（2026-11-13 现场日志：`12:49:23` 摘要失败 → `12:50:37` 用户看到占位符）。现改为
  **fail-open**：拿不到摘要或摘要不够短一律保留原文，不可恢复占位符这一形态从代码里删除；`store.put()`
  只在真正产出替换时调用，`/smart-context` 的「可恢复 N 项」不再虚高。压缩统计新增
  `forms=summary/lowRel/stub/trim/delta` 形态计数（`Context compressed` 日志行，覆盖全部会改写正文的路径）；
  摘要不可用时**每会话显式提示一次**并在状态行常驻显示；`/smart-context-toggle` 改为同时关闭路由、消息压缩与
  工具结果压缩（此前只管路由，压缩无条件执行）。

- **目录级策略链加测试隔离开关 `PI_PRESET_CHAIN`**（ADR-0072「修订」）：`off|0|false|no` 时整条链不生效
  （语义等价「该 cwd 没有链文件」，照旧走会话记忆）。链从 cwd 扫到 `/`，而沙箱在仓库内 → 开发机真实的
  `~/.agents/preset.jsonc` 会渗进 e2e/vitest，让「无 preset / 工具未受限」这类基线不可复算。harness 默认
  `off`（`pi-home-guard.sh`、`sandbox.ts`、`tui-runner.ts`），需要真链的用例显式 `on` 且沙箱放仓库外；
  关闭时仍先扫一次链：**确有链文件被丢弃 → `log.warn`（点名路径）**，一个都没有 → `log.info`。
  生产环境设置它等于让项目策略静默失效，AGENTS.md 已写明约束。
- `chain_require_clean_ancestors` 改为只查**祖先**（不再把用例自己要施加的那层算作污染），
  `preset` 的 9 个链用例因此从 SKIP 转为 PASS，并升到「净效果」断言。
- `ci-watch` 的 e2e 沙箱**每次都重建 dist**（原先只在 `dist/` 缺失时构建）：源码换了 import 而陈旧 dist
  仍指向 1.5.0 已删除的导出时，用例曾照样绿。
- `todos` 工具展开提示删掉 1.4 兼容回退（基座单点钉 1.5.0，ADR-0063）：拿不到注入的 `keyHint` 就不渲染提示行，
  而不是渲染一条没有键名的 `(展开)`。
- **离线升级不再永久删除目标机既有依赖**（ADR-0073）：`install.sh` 把既有 `~/.pi/agent/{node_modules,npm,git}`
  移入 `.deps-backup-<ts>/`（含字节数与包名清单，写入 `installed-bundle.json` 的 `depsBackup`），
  而不是 `rm -rf`。目标机此前用官方 pi 装的第三方插件不再静默消失。
- **扩展形态变更清理同名残留（ADR-0074 D4）**：装目录型扩展时删除同名 `.ts/.js/.mjs`，装单文件型时删除同名目录，
  避免 `uv.ts` 与 `uv/` 并存被加载两次。
- **同步时清理改名/下架留下的旧扩展副本**（`sync-profiles.yaml` 的 `retired` 补 `git-checkpoint` / `qna` /
  `input-transform-streaming`）：这些旧副本按「第三方资产」保留，却 import 已被 ADR-0074 退役的 `src/tui/*`，
  使 pi 在该目录**启动即退出**（`Failed to load extension … Cannot find module '../../src/tui/helpers.js'`）。
  实测本项目 `.pi/extensions` 命中 3 个，`--profile project` 全量同步后清除。
- **加载探针新增静态资源断言**：`probe.mjs` 检查每个扩展的私有资源目录（`dirname(import.meta.url)` + 字面量
  子路径）与它 `import` 的 `@zenone/*` 是否已链接，失败计入 `extensionFailures` 并被隔离——修复前
  "扩展加载成功但功能静默失效"无法被发现。
- **探针与依赖备份清单不再静默降级**：`probe.mjs` 读不到源码/遍历失败改为报失败（此前 `continue`，
  "反静默失效"的检查自己会静默通过）；`install.sh` 的 `record_deps_backup` 与 `installed-bundle.json`
  的 `depsBackup` 对坏 JSON / `du` 失败改为带上下文抛错（`|| die` 中止），不再把备份清单重置为空。
- **打包器不再长时间无输出**：`offline.sh` 增加阶段行（序号 + 累计耗时）与慢命令心跳——拷贝运行时/依赖、
  下载、容器编译、压缩期间每 10s 打印一次"进行中（已用 Ns）"，下载回退链会显示"正在试第几个源"。
  此前静默数分钟，容易被当成卡死。
- **工具结果折叠不再不可逆**（ADR-0103 补正）：`tool_result` 钩子、历史工具消息的结构折叠与
  `[unchanged]/[delta]` 标记此前都是无指针的有损替换 —— `bash` / `grep` 输出被折叠或去重后永久丢失
  （重跑命令未必得到同一份输出）。四条路径现在都登记原文 + 带恢复指针，且「加提示后没有净收益就不替换」。

### 测试

- `smart-context` 新增三条回归：`smart-context-fail-open.test.ts`（摘要返回 null 时原文逐字不变、非 text 块保留、
  未替换不入库）、`smart-context-summarizer-notice.test.ts`（摘要不可用每会话只提示一次、新会话可再提示）、
  `smart-context-toggle.test.ts`（关闭后 `context` 处理器直接返回）；e2e 新增「分类器配错 + 强制 aggressive 臂 +
  三轮对话」用例（锁臂失败即抛错，防 balanced 臂整体让位导致假绿），断言 **mock-llm 实际收到的 messages** 里原文仍在、不含 `[compressed`
  （先把旧实现放回去验证过它确实红）。

- `offline/e2e.sh` 新增 4 组断言：共享模块通道退役、探针负例（删 `uv/shims` 必须报失败）、
  `deps-backup` 保留既有依赖、file→dir 形态清理。
- `offline/e2e.sh` 再补 3 组负例：入口变目录 + 悬空软链时探针必须报"遍历源码失败"（不再静默跳过）、
  `du` 不可用时安装必须以"记录依赖备份清单失败"中止（不再静默写空清单）。
- `uv.test.ts` 改为断言 PATH 指向前置于**扩展目录内的 `shims/`**（且不跨出扩展目录）。
- 基座 1.5.0 回归（锚定本次实测，不用历史中间数）：`npm run typecheck` 通过、`npm test`
  **196 文件 / 3017 例全过**（2026-11-03 12:51 UTC+8）；**全量 e2e 344 PASS / 0 FAIL / 12 REVIEW / 1 SKIP
  （357 例，`test/results/2026-11-03T13-41-03`，全部插件在预算内）**——残留 12 REVIEW + 1 SKIP
  只在 `cloud-sessions` / `pi-lab` / `review` 三个本轮未触及的模块；`todos` 的展开提示在 1.5.0 下改用
  render context 注入的 `keyHint`（直接 import 会读不到宿主键位）。
- 测试层改造（原 4 个既存红 + 30 个空断言 `[REVIEW]` 全部换成硬断言）：`tools` 的 TUI 用例改用扩展名
  `preset`（旧写法只拷 `preset/tools.ts` 片段、缺 `./chain.js`）；`quit` 的旧 `.exp` 删除并改断言总结卡片内容；
  `pi-rate-limiter` 的沙箱从旧路径拷不到扩展（假绿）已修；`bench-run` 的隔离 PATH 改用真解释器
  （uv 扩展的 `shims/python3` 在只有 `$dir` 的 PATH 下会失败，导致模型库分类误判）。
- 新增 `extension-import-boundaries.test.ts`：扫描 `extensions/` 下所有相对 import（`from` / 裸 `import` /
  `import()` / `require`，匹配前剥注释），越出目录型扩展的自身目录（单文件型放宽为所属分类目录）即失败
  （ADR-0074 D1 的第一个自动化门禁），
  并对提取规则本身有回归用例（裸 side-effect import 曾整条漏检）。
- **e2e 沙箱的 `@zenone/*` 链接收敛为单一清单**（`test/e2e/helpers/zenone-links.sh`）：审计发现通用
  `run_pi_and_check` 沙箱漏 `pi-state`、pi-lab 沙箱漏 `pi-selector`/`pi-state`，另有 5 个模块 smoke
  各自手写清单、各缺 1~3 个包——全部被仓库根 `node_modules` 上溯兜住，测试长期假绿。
  现由 `zenone_link_packages <沙箱>` 一处定义、13 处沙箱调用，链接后立即 `zenone_assert_links`
  fail-fast：缺链接 = 沙箱初始化失败，而不是"能借到就算过"。
- 新增 `e2e-zenone-links.test.ts` 守住三条不变量：清单 ↔ 根 `package.json` 的 `file:` 依赖一一对应、
  `extensions/` 里 import 的 `@zenone/*` 都在清单里、e2e 脚本不得再手写 `ln -s … @zenone/…`。
  另删除 7 个 smoke 里残留的 `src/tui` 拷贝。
  遗留（未做）：`@zenone/*` 仍以软链指向仓库目录，其**传递依赖**依旧经仓库路径解析；彻底隔离需按
  AGENTS 第 20 条把沙箱移出仓库。
- **模块级失败不再静默消失**（`run-e2e.sh`）：`test_it` 的 `|` 守卫、`preset` 沙箱根守卫都在 source 期
  `exit 1`，而调用点用 `|| true` 吞掉退出码、聚合又只统计 `.results`/`.cases`——模块在跑任何用例前死掉时
  整块从汇总里消失且退出码 0（实测 `Total: 0 cases` + `EXIT=0`）。现改为 `|| rc=$?` 取码，
  非零（≠124 超时）调 `record_module_failure` 落 `.module-failures/` + 一条合成用例行，聚合阶段计 FAIL；
  池化的 slot 补充循环与收尾等待都经 `reap_worker` 对账（早先那里直接丢弃已退出的 pid）。
  新增 `e2e-runner-exit-accounting.test.ts` 挡回退。
- **`chain_guard_work_root` 改 fail-closed**：相对路径（首跑时目录不存在）会按**用例 cwd** 解析、
  `pwd` 的逻辑路径让指向仓库/`$HOME` 的软链绕过比对——两者都能通过旧守卫，而其守护的是 `rm -rf`。
  现在先要求绝对路径，再 `mkdir -p` + `pwd -P` 取物理路径后比对；新增 8 例
  `e2e-preset-chain-guard.test.ts`（相对/已存在相对/仓库内/软链→仓库/软链→$HOME/`/`/祖先）。
- **纯横线边框断言改逐字符 `grep -F`**：`btw` / `pi-shortcuts` / `custom-compaction` 的
  `grep -E '[┌┐└┘│]'` 在 `LC_ALL=C` 下按字节比较——`─`(E2 94 80) 与 `┌`(E2 94 8C) 共享前缀 E2 94，
  合法纯横线边框会被判成方角（非 UTF-8 locale 假红）。
- **独立 `.exp` 例外显式登记**：`test/README.md` / ADR-0004 曾写「`.exp` 已废弃」，
  而 `sync-tool/tui-integration.test.exp` 仍在并被 runner 执行通过。现登记为唯一例外（它驱动 sync 脚本的
  raw-mode 提示，不经 pi TUI），并由 `e2e-exp-allowlist.test.ts` 固定：新增 `.exp` 不登记即失败。
- **删除 `test/helpers/` 遗留副本**（`mock-llm.ts` / `tui-functions.sh`）：`ci-watch` 的默认 mock 曾指向
  这份没有 `MOCK_LLM_TOOL_SCRIPT` 能力的旧版（与 `test/e2e/helpers/` 必然漂移）。现全仓只认
  `test/e2e/helpers/`：`ci-watch` 默认路径、`bench/find-extension.sh` 与 bench smoke 夹具、各处注释一并对齐。

### 工程与 CI

- **TUI 键位门禁覆盖面补全**：`hardcoded-key-literal` 不再只认形参名 `data`（`input` / `ch` / `s` / `str` /
  `key` 等同形写法同样拦下）——此前 `input === '\x1b'` 能静默绕过检查。
- **ADR 链接门禁扫到根文档**：`lint:adr` 的相对链接检查从 `docs/` 扩到 `AGENTS.md` / `README.md` /
  `CONTEXT.md` / `CHANGELOG.md`（代码块与行内代码里的示例链接不算），并修掉根文档里 4 处真死链
  （含一处 `.pi/skills/…` 只在本地存在的路径）。
- **配置锚点门禁补登 `custom-compaction`**：项目级策略层锚 `repoRoot` 这件事现在被门禁保护
  （此前代码对、门禁不管，退回 `ctx.cwd` 不会告警）。
- **扩展参考文档不再过期**：新增 `npm run docs:extensions`，CI 跑生成器后 `git diff --exit-code` 阻塞过期生成物
  （此前 4 个新插件缺席也无人发现）。
- **`eslint` 忽略清单与 `.gitignore` 的临时目录边界对齐**（`tmp/` `temp/` `.scratch/`）：临时脚本不再把
  `npm run lint` 变成 300+ 条 error。
- **提交边界提醒（不改写历史）**：本批有两个提交的边界与内容不符 —— 一个 `feat(context)` 混装了三件互不相关的
  特性，一个 `test(e2e)` 夹带了 6 个生产文件改动。回滚/排查时请按文件而非按提交边界操作；后续提交遵守
  「1 特性 = 1 提交、提交类型与内容一致」。

## v0.3.0 (2026-10-20)

### 破坏性变更与语义调整

- preset 的 tools / skills / instructions 改为叠加层（overlay）：激活即硬约束，清除预设即撤回；无预设时不施加任何限制。激活期间 `/tools`、`/skills`、`/prompt` 的写操作一律拒绝并告警；声明 `tools` 时为封闭集，运行时新注册的工具视为不可用；`/reload` 不再复活已清除的预设（ADR-0049/0050）。
- `pi-rewind` 取代 `git-checkpoint`：自动 checkpoint + 自主回滚，存储路径迁移；原 `git-checkpoint` 扩展及其 e2e 移除（ADR-0094）。
- 运行基座连续提升：pi 家族三包（`pi-ai` / `pi-coding-agent` / `pi-tui`）1.2.0 → 1.3.0，均为零兼容修复；e2e 与 vitest 的基座来源改为以 lock 为唯一来源并留痕（ADR-0063）。

### 新增：多 agent 框架（org）

- 目录绑定多 agent 框架：具名 org（create / join / 回归三选一 / leave / delete 归档）、任务 → 子任务 → 参与者状态机（终态铁律、返工轮次、期望时间继承）、派发（负责人单方 + 非负责人握手）、TUI 看板。
- 在岗协作框架：`/control` 握手上岗与回落、派活闭环（dispatch → claim/report → review/accept/reject）、活动可见性、在岗干预、收件箱消化、成员串行执行与队列上限、唤醒授权（`autoWake` 门禁 + `org_wake` 工具 + `/org wake`）（ADR-0038~0055）。

### 新增扩展

- `message-time`：对话流每条消息注记三段式时间（今日 `[HH:MM:SS]` / 同年 `[MM-DD HH:MM:SS]` / 跨年 `[YYYY-MM-DD HH:MM:SS]`）；纯 markdown transformer 实现，零配置常开。

### 功能增强

- `permission-gate`：提升建议机制（tier 门禁 → 面板建议行 → 一级选择器 → 二级确认卡片 → 采纳/撤销，ADR-0058~0060）；信任范围改为多根列表，每根可挂「仅限本会话创建」出处条件；新增路径出处账本（字面路径 / 命令内变量绑定 / 跨命令变量，mtime 兜底仅限临时区）；`ctrl+shift+O` 展开命令全貌并支持 ↑↓ 滚动；审计 decision 拆分为 `blocked-no-ui` / `deny-legacy`。
- `worktree`：本地优先基点解析（显式参数 → 组声明 → 本地同名 ref → 当前 HEAD，不猜远端，ADR-0061）；Worktree 组批量合并与同步（按花名册顺序逐个 squash、fail-fast 可续跑、脏成员双重拒绝，ADR-0062）；面板一级列表分 Groups / Worktrees 两段。
- `bench`：新增前置检查模块与臂注册表 + 先导门（ADR-0056/0057）。
- `custom-rename`：模型 ref 留空改为「跟随当前模型」，非法 ref 仍 fail-fast。
- `custom-compaction`：默认自动继续文案改为压缩打断恢复提示。
- `pi-logger`：自带默认 / 用户级 / 项目级三层配置分离；file appender 改同步写（进程被杀不丢尾行）；无 EventBus 时直接落盘并缓冲，总线建立后补投（消除启动期与退出期日志丢失）。
- `sync`：墓碑清单清理下架扩展残留，修复内嵌后同名命令重复注册；配置重置仅「删除」进候选并在删除前备份；新增 `--profile <name> --ext <name>` 单插件白名单同步。

### 工程与 CI

- 新增仓库级配置锚点阻塞门禁 `lint:config:anchor`：白名单内的仓库级配置消费者必须显式锚仓库根（`git-common-dir` 派生），纳入 CI 与 pre-push。
- e2e 耗时治理：插件级 300s 硬预算门禁（超预算判失败）+ 固定 sleep 改条件等待 + TUI 就绪改「读到输出静默」；实测 pi-session-tree 805→137s、preset 633→219s、worktree 466→173s、sync-tool 465→34s、pi-lab 366→140s。
- e2e 结果统计改为文件驱动（修池化并行下 total=0 与退出码恒 0 的假绿）；新增 `--exclude` 排除清单，主矩阵分片改按模块名确定性 hash 分桶，CI 设 `E2E_BUDGET_STRICT=1`；permission-gate smoke 恢复为阻塞 job。
- e2e 配置隔离改为前置 guard（注入 `PI_CODING_AGENT_DIR`），取代「删除-恢复」式隔离，修复中断时用户插件配置整批丢失；环境哨兵改为文件内容哈希 + 目录 + 符号链接口径。
- e2e 与 vitest TUI 用例的运行基座统一取 lock（`node_modules/.bin/pi`）并打印留痕；本仓库工作树迁移到 Worktree 组管理，收敛 ADR-0062 残留。

### 修复

- `tui-testing` 的 `dispatchInput` 兼容 pi-tui 0.85 的 `handleTerminalInput`。
- `org` vitest 用例的 `ORG_ROOT` 兜底改为指向临时目录，修复测试写入真实 `~/.pi/org`。
- `permission-gate` 分析面板 vitest 时间炸弹；mock 助手类型对齐 `pi-ai/compat` 入口。
- pre-push 门禁：e2e 运行基座路径改为绝对解析（husky 注入的相对 `node_modules/.bin` 曾让 guard 在所有沙箱里 ENOENT，导致每个模块 e2e 全红）；嵌套调用不再把父级 guard shim 当成真实 pi（`e2e-test` 技能自测曾因此无限递归空转），guard 增加自指快速失败；已删除的模块不再被选入 pre-push e2e。
- `ci-watch` 的 TUI 用例改为按字节偏移断言条目顺序：pi-tui 以光标定位重绘、同一帧条目可能落在同一条物理行，行号比较会假失败。

## v0.2.0 (2026-09-06)

### 安全门禁（permission-gate）

- 危险命令分级阻断门禁落地：按危险等级分级确认，历史/分析支持会话-项目-用户三级溯源（ADR-0085/0027）。
- critical 级命令放行与手动策略跨 `/reload` 保留，30 天过期清理（ADR-0033）。
- 豁免 `/dev/null` 等无害设备文件，收窄块设备写拦截。
- 阻断确认树多行命令压平渲染，限制叶子窗口。
- 命中原因解释体系（ADR-0085/0030 补充）：多命中明细逐条陈列（每条带来源标记与解释文案）；内置解释文案 `notes.ts`（dangerCommands 15 条 / permissionCommands 22 条 / 默认拦截模式 8 条）；`sudo rm -rf /etc` 等提权前缀读写语义落到真实命令，不再误判为读取系统目录。
- 命令清单对象化（`CommandEntry{command, note}`、`PatternEntry.note`）+ 危险/权限命令与路径空间三个设置页（增删 + 备注编辑）。

### preset（预设 / 模式）

- 吸收 mode-switcher，升级三级来源（内置/用户/项目）与 master-detail 面板（ADR-0093/0032）。
- 迁移为文件夹插件，支持 skills 白名单与 SettingsList 多选编辑。
- 四维度单选 + 锁定守卫 + `/mode` 命令 + 会话持久化（ADR-0034/0035）；锁定守卫在 turn 边界兜底回滚并修复 footer 按键提示。

### 上下文与压缩

- `custom-compaction` 支持隐形 continue，修复状态栏刷新时机；`selectBestProfile` 优先 activeProfileId 使手动激活真正生效；引入触发选择范式（启用集 + 触发集 + 路由规则择一，ADR-0036）。
- `smart-context` 压缩时保留 assistant 的 toolCall 块，避免 tool/tool_calls 失配导致的 400。

### 新增扩展

- `offline`：pi 插件体系离线打包 / 恢复迁移工具。
- `bench`：插件离线配对基准评测体系（ADR-0026/0028）。
- `custom-rename`：会话自动命名（自动标题 + `/auto-rename` 面板）。
- `bash-timeout`：为内置 bash 工具注入默认 300s 超时兜底（ADR-0025）。
- `widget-wrangler`：status 缺 `|` 前缀时中间人自动补齐。

### 工程与架构

- `sync`：profile 架构调整（meta→auto、12 个扩展升为 user-install、演示插件 DEMO 前缀）；新增受管资产剪枝、配置重置与形态冲突清理（ADR-0037）；纯库包内部模块不再被误判为扩展。
- `worktree`：本地优先合并策略与失败面板，fetch 诊断异步化；clone/fork 会话改写源 cwd 路径并迁移为全局插件；修复「合并中」状态不消失。
- `pi-state`：会话状态跨 `/reload` 持久化与 30 天过期清理（ADR-0033）。
- `pi-lab`：接入 smart-context / tools / preset / mode 实验。
- `review`：合并 review 与 test-analysis 为 profile 驱动的目录插件（ADR-0087），跨会话记住最近 profile。
- `questionnaire`：支持多选，修复取消后 400。
- `quit`：金额对齐内置 footer 口径，新增分支费用分析。
- 新增 observability（观察分析）第八分类，迁移 session-analytics（ADR-0029/0030）。

### 修复

- `ci-watch`：修复会话替换崩溃与自动监控误报旧 run。
- `pi-session-tree`：递归遍历改迭代，修复长会话树栈溢出。
- `questionnaire`：多选「输入其他」后清空勾选集合，避免回访残留复选框。
- `whimsical`：颜色改为 default / warning / error 三档高对比。

## v0.1.0

首个独立版本——在继承自上游 [agent-stuff](https://github.com/mitsuhiko/agent-stuff) 1.6.0 的基础上，完成 251 个提交的体系化重构，建立四根支柱：Extension 架构分层、统一日志体系、实验框架、TUI 视觉与交互规范。

### 总体设计：四根支柱

#### 1. Extension 架构分层

`extensions/` 不再平铺，按核心功能重组为 7 个分类目录：

| 目录            | 分类                   | 说明                                      |
| --------------- | ---------------------- | ----------------------------------------- |
| `tui/`          | 交互界面               | 命令面板、选择器、编辑器等交互式 UI       |
| `context/`      | 上下文组装             | 修改/增强/组装 system prompt 与会话上下文 |
| `security/`     | 审计与安全             | 安全保护、权限控制、危险操作拦截          |
| `auto/`         | 自动化                 | 无需或少量交互的自动执行插件              |
| `accuracy/`     | 更精准的信息与操作工具 | 增强或替换内置工具                        |
| `verification/` | 验证与评估             | 代码审查、质量评估                        |
| `meta/`         | 元插件                 | 最基础层服务，供其他层依赖                |

- **分层依赖单向化**：`meta/` 层（pi-logger、pi-config、pi-rate-limiter 等）是基础设施，其他层通过 npm 包引用依赖；`meta/` 内部不反向依赖其他分类。
- **内嵌技能（ADR-0022）**：扩展可自带 `skills/<name>/SKILL.md`，随 sync 同步——「技能跟着插件走」。
- **配置标准化（`@zenone/pi-config`）**：所有扩展配置走统一双层路径（用户级 `~/.pi/agent/extensions-data/<name>/config.json`、项目级 `<cwd>/.pi/extensions-data/<name>/config.json`），内置深合并、原子写入、缓存。

#### 2. 统一日志体系（pi-logger）

- `createLogger(name)` API：每个扩展拿到自己的 logger，禁止裸 `console.*`。
- 按插件分文件输出到 `.pi/logs/<name>_*.log`，配置文件 `pi-logger.json` 按 logger 控制级别。
- 自动捕获所有扩展（含 npm 安装）的生命周期日志。

#### 3. 实验框架（pi-lab）

`meta/pi-lab/` 是贝叶斯 A/B 测试框架，用数据回答「哪个 prompt / 模型 / 策略更好」。

- **双轨注册 API**：强依赖（`registerStrongExperiment`）或弱依赖（`registerWeakExperiment`，`globalThis.__labApi` 桥接，pi-lab 缺失时自然降级）。
- **注册时机铁律**：必须在 `session_start` 事件中注册，消除加载顺序竞险。
- **已接入消费方**：`edit`、`smart-context`（5 种模型路由策略）、`custom-compaction`（压缩策略 A/B）。

#### 4. TUI 视觉与交互规范

- **字符白名单（ADR-0084）**：禁双宽 emoji 与 Unicode 图标，放行单宽箭头，杜绝渲染超宽崩溃。
- **纯横线边框范式**：顶边框 `── 插件名` + 内容行缩进 + `truncateToWidth` 兜底，对齐只用 `visibleWidth`。
- **三轴正交交互模式**：先选入口，再定模式（只读/导航/表单/确认），导航强制 master-detail 两级 + 滚动上限。
- **Headless 测试强制化**：新增 `src/tui-testing/` 框架（`renderToSnapshot` / `assertWithinWidth` / `dispatchInput`）。
- 全量中文化文案。

### 工程体系

- **双层测试**：`test/vitest/` 单元 + 组件测试（mock 全部 Pi API，<30s）；`test/e2e/` 集成测试（真实 Pi 进程，仅 mock LLM）。当前覆盖 64 文件 / 1155 用例。
- **CI 与 Git Hooks**：CI 为绝对标准（Prettier / TypeScript / ESLint / Vitest / E2E / Semgrep / TUI 全阻塞），Config 合规门禁暂为 WARN（列出违规但不阻塞，待基础组件与插件解耦后收紧）；本地 husky 分层对齐。
- **Sync 工具**：双 Profile 架构（`user-install` 全局 vs `project` 项目级），支持内联测试目标、本地依赖解析、内嵌技能打包。

### 新增与重构的扩展

**新扩展：**

- `worktree`（auto/）—— git worktree 隔离开发全生命周期（本地 rebase、sync/prune、merge 冲突面板）。
- `permission-gate`（security/）—— 危险 bash 命令确认门禁。
- `pi-session-tree`（meta/）—— 会话树 TUI 面板、标签规则引擎与 range 分析。
- `pi-shortcuts`（meta/）—— leader-key 快捷键中心。
- `cloud-sessions`（tui/）—— 云端会话同步与冲突解决。
- `ci-watch`（meta/）—— PR/分支 CI 状态监控。
- `sandbox`（security/）—— OS 级沙箱执行 bash。
- `select` 元组件、`resources-tree`（context/）、`secret-firewall`（security/）、`tmux-status`、`recap`、`goal`、`questionnaire`、`session-tree-label`、`rate-limiter` 等。

**重构与增强：**

- `todos` —— 三层 scope（session/project/global）、状态分离（done/close）、句子级完成检测。
- `custom-compaction` —— 模型感知 profile 自动切换、会话复杂度分析与压缩实验接入。
- `sync` —— 内嵌技能打包（ADR-0022）、双目标同步、stale 依赖修复。
- `files`、`review`、`control` 等 —— 全中文化 + 规范化。

**主题：** 新增 Tokyo Night、dayowl 浅色主题。

**依赖：** 升级 `@earendil-works/*` 至 0.84.1 并适配新扩展契约。

### 架构决策（ADR）

21 篇 ADR 记录关键设计决策，位于 [`docs/adr/`](docs/adr/)：

- ADR-0006 ~ 0014：smart-context 与 pi-lab 实验框架
- ADR-0015：shortcut hub 架构
- ADR-0017、0021：custom-compaction 分层写入与自动切换
- ADR-0018、0019、0024：worktree 本地 rebase、本地边界、merge UX
- ADR-0020：TUI 交互模型（三轴正交）
- ADR-0022：内嵌技能打包
- ADR-0084：TUI 视觉规范补全

### 文档

- [`README.md`](README.md) —— 快速开始、目录说明、测试与 CI
- [`docs/ui/template-ui/AGENTS.md`](docs/ui/template-ui/AGENTS.md) —— TUI 设计规范
- [`docs/ui/template-ui/tui-interaction-patterns.md`](docs/ui/template-ui/tui-interaction-patterns.md) —— 交互模式规范
- [`docs/ui/template-ui/tui-headless-testing.md`](docs/ui/template-ui/tui-headless-testing.md) —— headless snapshot 测试
- [`docs/sync-tool.md`](docs/sync-tool.md) —— 同步工具
- [`AGENTS.md`](AGENTS.md) —— 工程规范与 Pi 插件开发补充知识

## 上游历史（agent-stuff 1.x）

以下版本继承自上游 agent-stuff 仓库，保留作为历史记录。

## 1.6.0

- Added a redesigned `btw` extension with side chat markdown rendering, tool visibility, deferred session creation, and main-context improvements.
- Added a `/split-fork` Ghostty fork command for opening split sessions.
- Added email-based multi-account authentication to the `google-workspace` skill.
- Added left/right arrow key paging in the todo detail overlay. (#15)
- Added a shared custom instructions toggle to review workflows.
- Updated extensions for the new command and API-key APIs, including namespaced keybindings and `sourceInfo` support.
- Improved the `multi-edit` extension with sequential same-file ordering, redundant-edit skipping, and clearer patch-mode diff output.
- Fixed the `web-browser` skill and session-control refresh behavior after forks. (#16)
- Fixed `intercepted-commands/python` and `intercepted-commands/python3` to avoid recursive `uv` spawn loops by resolving a uv-managed non-shim interpreter for `uv run --python`.

## 1.5.0

- Added a `multi-edit` extension that replaces `edit` with support for batched `multi` edits and Codex-style `patch` payloads.
- Added preflight validation before mutating files for both `multi` edits and `patch` operations in `multi-edit`.
- Added `/session-breakdown` views for cwd, day-of-week, and time-of-day breakdowns.
- Added `pi-share` support for `pi.dev` URLs and `#session_id` inputs.
- Improved day rendering in `/session-breakdown`.
- Fixed PDF handling in the `summarize` skill.
- Hardened `uv` command handling by blocking pip/poetry bypasses.
- Fixed `web-browser` startup behavior to avoid killing user Chrome instances.
- Updated README extension docs to include `pi-extensions/multi-edit.ts`.

## 1.4.0

- Added a prompt editor extension for managing prompt modes (create, rename, delete, and edit), with persistence and detection fixes.
- Added a loop-fixing mode to `/review` with improved blocking-aware detection, plus branch/commit filtering and related review flow improvements. (#10)
- Added new skills for native web search, cached repository checkout (`librarian`), Google Workspace, and Apple Mail.
- Added a CLI interface for session control and gated control tool registration behind `--session-control`.
- Added the `go-to-bed` late-night safety guard and improved auto-disable behavior.
- Improved `/files` labels by appending git status information.
- Improved `uv` command handling by blocking `py_compile` and suggesting AST-based syntax checks.

## 1.3.0

- Added `/session-breakdown` command with interactive TUI showing sessions, messages, tokens, and cost over the last 7/30/90 days with a GitHub-style contribution calendar.
- Added messages/tokens tracking and large-count abbreviations to `/session-breakdown`.
- Added progress reporting while analyzing sessions in `/session-breakdown`.
- Added folder snapshot review mode to `/review`.
- Improved review rubric with lessons from codex.
- Added a `summarize` skill for converting files/URLs to Markdown via `markitdown`.

## 1.2.0

- Updated pi-extensions to use the new `ToolDefinition.execute` parameter order.
- Fixed notify extension notifications to render plain Markdown.

## 1.1.1

- Removed the deprecated `qna` extension.
- Added `uv` extension and skill for uv integration.

## 1.1.0

- Added project review guidelines and preserved review state across navigation.
- Added the `/diff` command to the unified file browser and merged diff/file workflows.
- Added new skills for commits, changelog updates, and frontend design.
- Expanded the whimsical "thinking" messages.
- Added prompts directory configuration support for Pi.
- Fixed reveal shortcut conflicts and improved the PR review editor flow.

## 1.0.5

- Fixed the release CI pipeline for the published package.

## 1.0.4

- Added the session control extension with socket rendering, output retrieval, and copy-todo text actions.
- Added support for session names and custom message types in session control.
- Improved control socket rendering and reconnection handling.
- Added control extension documentation.

## 1.0.3

- Added todo assignments and validation for todo identifiers.
- Added copy-to-clipboard workflows for todos and improved update UX.
- Switched answer tooling to prefer Codex mini and refined prompt refinement.
- Documented todos and refreshed README guidance.

## 1.0.2

- Introduced the todo manager extension (list/list-all, update, delete, and garbage collection).
- Added TODO-prefixed identifiers and refined the todo action menu behavior.
- Improved todo rendering and the refinement workflow ordering.
- Added support for append-only updates without requiring a body.
- Removed the unused codex-tuning extension.

## 1.0.1

- Added core extensions: /answer (Q&A), /review, /files, /reveal, /loop, and cwd history.
- Added skills for Sentry, GitHub, web browsing, tmux, ghidra, pi-share, and Austrian transit APIs.
- Added Pi themes including Night Owl and additional styling.
- Added and refined the commit extension and review workflow.
- Improved packaging and initial repository setup.
