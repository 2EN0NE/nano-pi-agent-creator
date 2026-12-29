# ADR 索引

<!-- 自动生成，请勿手改：npm run adr:index（ADR-0117 D1） -->

共 192 份。按编号升序；状态取自各 ADR 的状态行，标题取自 H1。检索示例：`grep -i '关键字' docs/adr/INDEX.md`。

| 编号     | 标题                                                                                     | 状态                   | 日期       |
| -------- | ---------------------------------------------------------------------------------------- | ---------------------- | ---------- |
| ADR-0003 | pi-lab 扩展注册机制设计                                                                  | 未标注                 | —          |
| ADR-0004 | TUI E2E 测试分层架构                                                                     | proposed               | —          |
| ADR-0006 | Smart Context / pi-lab / pi-session-tree TUI 设计文档                                    | 未标注                 | —          |
| ADR-0007 | pi-session-tree 光标节点与 @ 锚点（叶子）的语义分离                                      | accepted               | —          |
| ADR-0008 | pi-lab 定位：从 bandit 在线优化转向测量+分析基础设施                                     | 未标注                 | —          |
| ADR-0009 | pi-lab Metric 抽象：声明式多指标 + 派生指标查询时投影                                    | 未标注                 | —          |
| ADR-0010 | pi-lab 统计推断：贝叶斯后验为主，频率学派不预建                                          | 未标注                 | —          |
| ADR-0011 | pi-lab 存储：append-only JSONL 时序事件流，替代聚合计数                                  | 未标注                 | —          |
| ADR-0012 | pi-lab 多信号入口与信号适配器                                                            | 未标注                 | —          |
| ADR-0013 | pi-lab 分流控制：臂间权重分配，分层互斥与受众定向不预建                                  | 未标注                 | —          |
| ADR-0014 | pi-lab 面板定位：展示分析结论，不做切换推荐                                              | 未标注                 | —          |
| ADR-0015 | 快捷键体系 — leader-key 前缀 + pi-shortcuts 中心                                         | accepted               | —          |
| ADR-0016 | pi-lab 注册身份模型与三语义裁决                                                          | 未标注                 | —          |
| ADR-0017 | custom-compaction 分层写入与压缩实验接入                                                 | accepted               | 2026-08    |
| ADR-0018 | worktree 变基的执行目录约束（Worktree-Local Rebase）                                     | accepted               | —          |
| ADR-0019 | pi-worktree 职责边界——本地 git 操作，远端 push 归用户                                    | accepted               | —          |
| ADR-0020 | TUI 交互模式三轴分类与规范落地三件套                                                     | accepted               | —          |
| ADR-0021 | custom-compaction 自动切换 profile（接口设计）+ 移除运行时实验覆盖                       | 未标注                 | —          |
| ADR-0022 | 技能随扩展内嵌分发（Embedded Skill Bundling）                                            | accepted               | —          |
| ADR-0023 | pi-lab 被动信号源与信号分层架构                                                          | accepted               | —          |
| ADR-0024 | worktree merge 异步化与结果导航面板                                                      | accepted               | —          |
| ADR-0025 | bash 工具默认超时兜底                                                                    | accepted               | —          |
| ADR-0026 | 离线配对基准（bench）与在线 A/B（pi-lab）的分野                                          | 未标注                 | —          |
| ADR-0027 | 全量命令审计与分层存储                                                                   | accepted               | —          |
| ADR-0028 | bench 任务形态锁定为真实 repo 改动                                                       | 未标注                 | —          |
| ADR-0029 | observability 作为第 8 个扩展顶层分类                                                    | 未标注                 | —          |
| ADR-0030 | permission-gate 阻断确认树与策略管理重构（UX 2.0）                                       | accepted               | —          |
| ADR-0031 | bench 后台运行、进度查询与断点续跑                                                       | 未标注                 | —          |
| ADR-0032 | preset 三级来源配置（会话内存 / 项目文件 / 全局文件）                                    | accepted               | —          |
| ADR-0033 | 会话级状态跨 /reload 持久化（30 天过期清理）+ 内置默认 preset                            | accepted               | —          |
| ADR-0034 | 恢复轻量 `/mode`（会话级 model+thinking 切换）并让 instructions 纳入 prompt 组件偏离检测 | accepted               | —          |
| ADR-0035 | preset 四维度统一、单选交互与锁定守卫                                                    | accepted               | —          |
| ADR-0036 | custom-compaction 触发与选择范式升级——启用集 + per-profile 触发 + 路由规则               | superseded by ADR-0109 | —          |
| ADR-0037 | sync 工具受管资产剪枝 + 配置重置交互                                                     | accepted               | —          |
| ADR-0038 | agent 框架选型——目录绑定 agent 实体，自有地基 + 模块级移植外部约定                       | accepted               | —          |
| ADR-0039 | 目录绑定 agent 框架——人类操作台身份模型与健壮性补全                                      | accepted               | —          |
| ADR-0040 | 成员进程生命周期治理——可感知状态与主动唤醒                                               | accepted               | —          |
| ADR-0041 | 在岗门控——org 能力与在岗痕迹绑定                                                         | accepted               | —          |
| ADR-0042 | 在岗简报——把"使用 org 所需的知识"注入在岗成员的会话                                      | accepted               | —          |
| ADR-0043 | 在岗入口、在岗判据与状态栏                                                               | accepted               | —          |
| ADR-0044 | 成员消息溯源                                                                             | accepted               | —          |
| ADR-0045 | 多 agent 自主闭环的验证设计                                                              | accepted               | —          |
| ADR-0046 | org 上岗自决（与 control 只保留必要条件关系）                                            | accepted               | —          |
| ADR-0047 | 扩展告知通道分层——面向人 vs 面向模型                                                     | accepted               | —          |
| ADR-0048 | 唤醒授权与自动唤醒门禁                                                                   | accepted               | —          |
| ADR-0049 | preset 作为 tools/skills/instructions 的硬约束策略源，子工具激活即锁死                   | accepted               | —          |
| ADR-0050 | 活动工具集的写者与限制权归属                                                             | accepted               | —          |
| ADR-0051 | 成员启动参数（默认豁免权限门）                                                           | accepted               | —          |
| ADR-0052 | 成员动态（看板里的"某成员最近在干什么"）                                                 | 未标注                 | —          |
| ADR-0053 | 人工干预在岗成员（中断与重试）                                                           | 未标注                 | —          |
| ADR-0054 | 收件箱消化闭环与「有活即动」触发                                                         | accepted               | —          |
| ADR-0055 | 成员串行执行——一次一个任务、完成时限、排队上限                                           | accepted               | —          |
| ADR-0056 | bench 前置检查：纯自检、聚合报告、两处入口                                               | 未标注                 | —          |
| ADR-0057 | bench 编排层：臂注册表与先导门                                                           | accepted               | —          |
| ADR-0058 | permission-gate 提升建议 —— 产物落在用户级配置，不做策略层搬迁                           | accepted               | —          |
| ADR-0059 | 信任范围以目录为单位（与项目身份 projectKey 分离）                                       | accepted               | —          |
| ADR-0060 | 提升候选键的锚点 = 目标路径类别（不是目标路径）                                          | accepted               | —          |
| ADR-0061 | pi-worktree 本地优先——远端只提示，不动作                                                 | accepted               | —          |
| ADR-0062 | worktree 组——显式花名册与批量创建/合并/同步                                              | accepted               | —          |
| ADR-0063 | pi 版本基座——双层固定 + latest 探测（拒绝隐式跟随）                                      | accepted               | —          |
| ADR-0064 | plannotator-tui——「变更」是选择器的候选集过滤，非差异视图；插件自持 git 层               | accepted               | —          |
| ADR-0065 | 工具权威与"默认工具选择"复位                                                             | accepted               | —          |
| ADR-0066 | 技能轴的运行时裁剪走 `systemPromptOptions`，不再做提示词字符串手术                       | accepted               | —          |
| ADR-0067 | pi 0.85 → 1.4 的变更面评估，与「版本能跑 ≠ 语义对齐」的处置清单                          | accepted               | —          |
| ADR-0068 | 远端模式的确认豁免（`--unattended-confirm`，cwd 限定）                                   | accepted               | —          |
| ADR-0069 | 离线包——以仓库源码为安装源、失败隔离、配置备份式升级                                     | accepted               | —          |
| ADR-0070 | /org 看板的「所属组织」区分、tab 排序，与跨进程变更感知                                  | accepted               | —          |
| ADR-0071 | preset `tools: []` 语义统一为「空集」，`null`/缺失才是「无规则」                         | accepted               | —          |
| ADR-0072 | cwd 目录级 preset 策略链（`.agents/preset.jsonc`）                                       | accepted               | —          |
| ADR-0073 | 离线升级把既有依赖目录移入 deps-backup，而不是直接删除                                   | accepted               | —          |
| ADR-0074 | 跨扩展共享一律走本地包（包名引用通则）                                                   | accepted               | —          |
| ADR-0075 | pi 1.5.0 基座提升：变更面评估、三项代码处置与第三方扩展补丁                              | accepted               | —          |
| ADR-0076 | session-analytics 只统计 tool/skill，命令维度与行为级变更不可观测                        | accepted               | —          |
| ADR-0077 | doc-review 的分块策略由用户选，块计划必须过代码验算                                      | accepted               | —          |
| ADR-0078 | doc-review 的可配边界——成本类可配、正确性类硬编码                                        | accepted               | —          |
| ADR-0079 | doc-review 的 MVP 类型、阻塞级别与参照源贯穿                                             | accepted               | —          |
| ADR-0080 | doc-review 循环在原文件上改，快照由代码留底                                              | accepted               | —          |
| ADR-0081 | doc-review 的判据面是插件资产，配置面碰不到判据                                          | accepted               | —          |
| ADR-0082 | doc-review 的报告只进会话，由代码渲染，不进文件                                          | accepted               | —          |
| ADR-0083 | doc-review 的命令集与收尾语义照抄 /doc-review 的两命令形态                               | accepted               | —          |
| ADR-0084 | TUI 视觉规范补全——字符白名单、纯横线边框范式与三层验收                                   | accepted               | —          |
| ADR-0085 | permission-gate 危险分级与自适应放行模型                                                 | accepted               | —          |
| ADR-0086 | pi-lab 实验形态分类学（select vs record + 臂来源二分类）                                 | accepted               | —          |
| ADR-0087 | review 扩展合并为 profile 驱动                                                           | accepted               | —          |
| ADR-0088 | pi-state 分层持久化底座                                                                  | accepted               | —          |
| ADR-0089 | 插件有效性 = 边际价值，plugin_triggered 为独立指标                                       | 未标注                 | —          |
| ADR-0090 | 多通道外部确认接口                                                                       | accepted               | —          |
| ADR-0091 | permission-gate 策略面板 scope × 维度两级分层 Tab                                        | accepted               | —          |
| ADR-0092 | observability 首批迁移边界与改名                                                         | 未标注                 | —          |
| ADR-0093 | preset 吸收 mode-switcher 的预设切换职责                                                 | accepted               | —          |
| ADR-0094 | pi-rewind 存储与回滚模型                                                                 | accepted               | —          |
| ADR-0095 | pi-rewind 架构分层与跨插件边界                                                           | accepted               | —          |
| ADR-0096 | doc-review 从 review 派生，目标收敛为文稿路径，路径补全走共享本地包                      | accepted               | —          |
| ADR-0097 | permission-gate 模型背书：单向放宽、不入沉淀、无人值守不启用                             | accepted               | —          |
| ADR-0098 | 模型背书的模式化与"学我的拒绝"（题面 + 历史形状 + 倒计时）                               | accepted               | 2026-11-04 |
| ADR-0099 | 规则形状：把「加为规则」的粒度变成用户可选的维度                                         | accepted               | 2026-11-08 |
| ADR-0100 | 模型裁决两侧化：从「放行背书」到「二值判定」                                             | accepted               | 2026-11-09 |
| ADR-0101 | 状态栏只显决策计数：人机归因四桶与审计派生                                               | accepted               | 2026-11-12 |
| ADR-0102 | ADR 的书写规范与门禁分层（模板 / 骨架 / 墓碑）                                           | accepted               | 2026-11-12 |
| ADR-0103 | 压缩摘要缺失即保留原文（fail-open），废除不可恢复占位符                                  | accepted               | 2026-11-13 |
| ADR-0104 | 分析类插件的导出产物契约（observability 目录锚定）                                       | accepted               | 2026-11-13 |
| ADR-0105 | review 方案吸收 code-review 技能检查项并采用两级准则                                     | accepted               | 2026-11-13 |
| ADR-0106 | 循环修复对不可收敛目标从第二轮起降级审查目标                                             | accepted               | 2026-11-13 |
| ADR-0107 | 会话事件日志：事实层与介入归类分层，单一真相采集面                                       | accepted               | 2026-11-13 |
| ADR-0108 | 隐形 marker 的中央登记与过滤                                                             | accepted               | 2026-11-13 |
| ADR-0109 | custom-compaction 策略模型重构：方法库 + 有序条件表 + 门/计划/降级                       | accepted               | 2026-11-14 |
| ADR-0110 | 压缩决策与 pi 自身 compaction 层的分工                                                   | accepted               | 2026-11-14 |
| ADR-0111 | 判定模型作为可选的压缩决策输入                                                           | accepted               | 2026-11-14 |
| ADR-0112 | 压缩策略面板作为插件能力的完整入口                                                       | accepted               | 2026-11-15 |
| ADR-0113 | 时间账本的数据模型、口径与导出作用域                                                     | accepted               | 2026-11-15 |
| ADR-0114 | whimsical 工作提示改为事件驱动的当下状态相                                               | accepted               | 2026-11-14 |
| ADR-0115 | 项目子路径上下文按需注入，且后代技能服从 preset 的 skills 策略                           | superseded by ADR-0152 | 2026-11-15 |
| ADR-0116 | 会话日志分层：诊断日志与会话事实流水                                                     | accepted               | 2026-11-19 |
| ADR-0117 | ADR 索引——让决策可被发现                                                                 | accepted               | 2026-11-20 |
| ADR-0118 | e2e 全量执行节奏与金丝雀分层                                                             | accepted               | 2026-11-20 |
| ADR-0119 | AGENTS.md 常驻预算与三层约束下沉                                                         | accepted               | 2026-11-20 |
| ADR-0120 | 文档三层——ADR / SPEC / 索引各管一件事                                                    | accepted               | 2026-11-22 |
| ADR-0121 | review 增加 sinceCommit 审查目标                                                         | accepted               | 2026-11-21 |
| ADR-0122 | 时间账本的日历档：周/月窗口与作用域                                                      | accepted               | 2026-11-22 |
| ADR-0123 | 时间账本不可加指标的口径修正（周期片内整段重算与跨午夜归属）                             | accepted               | 2026-11-22 |
| ADR-0124 | resources-tree 的 prompt 组成按「静态/动态」分区检测                                     | accepted               | 2026-11-22 |
| ADR-0125 | 模型裁决的验收基线是危险标签，阈值来自分数间隙                                           | accepted               | 2026-11-21 |
| ADR-0126 | pi 基座提升到 1.6.0：render() 只读契约、缓存数组与升级验收口径                           | accepted               | 2026-11-24 |
| ADR-0127 | smart-context 改为上下文装配器（Context Assembler）                                      | accepted               | 2026-11-22 |
| ADR-0128 | 可插拔决策器（Decider）与降级链                                                          | accepted               | 2026-11-22 |
| ADR-0129 | 模型指导包的声明与载体                                                                   | accepted               | 2026-11-22 |
| ADR-0130 | 装配的度量、埋点与实验口径                                                               | accepted               | 2026-11-22 |
| ADR-0131 | org 归属层与规则送达：动态内容全走每轮尾部块，静态面只留工具描述与技能段                 | accepted               | 2026-11-25 |
| ADR-0132 | org 派活顾问：判定模型划标签与路由成员，只提醒不拦截                                     | accepted               | 2026-11-25 |
| ADR-0133 | 压缩策略按会话模型选组与上下文预算评估                                                   | proposed               | 2026-11-25 |
| ADR-0134 | 压缩 TUI 以真实规则顺序和方法库为入口                                                    | proposed               | 2026-11-25 |
| ADR-0135 | 循环修复的 fix 交接改为注入审查报告原文，不再走 pi 分支总结                              | accepted               | 2026-11-25 |
| ADR-0136 | 循环修复改为三态模式：不开 / 主线修复 / 分支修复                                         | accepted               | 2026-11-26 |
| ADR-0137 | 自包含插件包、统一物化器与按需取件                                                       | proposed               | 2026-11-26 |
| ADR-0138 | 弱模型空转检测：三计数器 + 停而不回退                                                    | accepted               | 2026-11-28 |
| ADR-0139 | Pi 插件统一设计语言：终端、命令与编号文本共用关键操作                                    | accepted               | 2026-11-28 |
| ADR-0140 | 判定模型能力总控只管理开关，插件保留业务裁决权                                           | accepted               | 2026-11-28 |
| ADR-0141 | org 人类强制处置保留看板专属入口                                                         | accepted               | 2026-11-28 |
| ADR-0142 | org 当面唤醒保留看板专属例外                                                             | accepted               | 2026-11-28 |
| ADR-0143 | 远端豁免运维用状态区与可发现救援入口替代专用面板                                         | accepted               | 2026-11-28 |
| ADR-0144 | preset 面板呈现改造的边界                                                                | accepted               | 2026-12-04 |
| ADR-0145 | List / Confirm 的归属与场景分工                                                          | accepted               | 2026-12-04 |
| ADR-0146 | 循环修复的收尾契约与运行期可见性：会话内报告、P0/P1 判定、可配置轮次上限                 | accepted               | 2026-12-04 |
| ADR-0147 | 循环失败时的落点按失败类型分叉：基础设施故障回主线，未收敛留旁支                         | accepted               | 2026-12-04 |
| ADR-0148 | 差异评审走上游原生 review，自建 git 层只服务候选集                                       | accepted               | 2026-12-04 |
| ADR-0149 | pre-push hook 不再跑受影响模块的 e2e：长 hook 会杀死 ssh 连接                            | accepted               | 2026-12-06 |
| ADR-0150 | 动态定价：以可编辑规则修正会话成本                                                       | accepted               | 2026-12-11 |
| ADR-0151 | Windows 可检出性基线与 POSIX 依赖边界                                                    | accepted               | 2026-12-11 |
| ADR-0152 | 项目子路径上下文的双段规则：祖先段进 system prompt、后代段进工具结果                     | proposed               | 2026-12-12 |
| ADR-0153 | review 循环修复对 ADR 评审开放：判定规则、模式次序与主列表状态可见                       | accepted               | 2026-12-12 |
| ADR-0154 | whimsical 命令对象改为动词 + 形状受限的子命令词                                          | accepted               | 2026-12-12 |
| ADR-0155 | whimsical 分支标签状态栏：第二展示位只放分支级会话标签                                   | accepted               | 2026-12-12 |
| ADR-0156 | org 在岗意愿持久化：默认落地目录级，临时只在内存（`control` 保持会话级）                 | accepted               | 2026-12-12 |
| ADR-0157 | org 领地是一等事实，越界先成为事实再软拦一次                                             | accepted               | 2026-12-12 |
| ADR-0158 | org 派活策略落在数据里，配置缺失只走一条通道                                             | accepted               | 2026-12-12 |
| ADR-0159 | btw 面板的会话身份块与重建判据                                                           | accepted               | 2026-12-13 |
| ADR-0160 | btw 面板键盘滚动：裸 PgUp/PgDn 为主键                                                    | accepted               | 2026-12-13 |
| ADR-0161 | Agent 免确认模式：单段生效 + 询问收口                                                    | accepted               | 2026-12-13 |
| ADR-0162 | 待办完成判定：判定模型可代写完成，但须留痕可撤销                                         | accepted               | 2026-12-14 |
| ADR-0163 | 沙箱：sandbox-runtime 单后端 + cwd 锚定的分层单调策略                                    | accepted               | 2026-12-13 |
| ADR-0164 | 插件自带 skills/prompts 的声明驱动与门禁                                                 | accepted               | 2026-12-14 |
| ADR-0165 | 会话内版本快照与工具/技能版本维度                                                        | accepted               | 2026-12-17 |
| ADR-0166 | pi-model-router 的评测形态：两段式、不预注册、预算按轮次                                 | accepted               | 2026-12-14 |
| ADR-0167 | 可靠性只保留 v2（删除 v1 存储与判定分叉）                                                | accepted               | 2026-12-15 |
| ADR-0168 | 离线模型评分档案、加权选模型与分类器 TUI 闭环                                            | accepted               | 2026-12-15 |
| ADR-0169 | 模型路由的档位判定与池内选模分权                                                         | accepted               | 2026-12-17 |
| ADR-0170 | 内化 pi-bifrost 为 pi-model-router：上游快照与增量改造                                   | accepted               | 2026-12-14 |
| ADR-0171 | 模型路由的权威边界：preset 退避与三插件分工                                              | accepted               | 2026-12-14 |
| ADR-0172 | pi-model-router 的能力边界：全量承接、v1/v2 收敛与运行态归属                             | accepted               | 2026-12-14 |
| ADR-0173 | pi 基线抬到 1.10.0：类型基座与运行基座一起对齐                                           | accepted               | 2026-12-14 |
| ADR-0174 | 离线包消费物化器产物：package 布局、迁移与配置合并                                       | accepted               | 2026-12-18 |
| ADR-0175 | 插件级版本台账与 CHANGELOG 门禁                                                          | accepted               | 2026-12-19 |
| ADR-0176 | review 的 ADR 评审：修复形态分档与已处置对账                                             | proposed               | 2026-12-14 |
| ADR-0177 | 模型路由决策审计：状态转换去重、outcome 与 decisionId                                    | accepted               | 2026-12-20 |
| ADR-0178 | 标签状态行与快速打标归 pi-session-tree（合并 session-tree-label）                        | proposed               | 2026-12-20 |
| ADR-0179 | review 旁支标签打在本轮旁支节点，不再打在下标分叉点                                      | proposed               | 2026-12-20 |
| ADR-0180 | 跨插件的人工确认规则提升：先试点，后抽取                                                 | accepted               | 2026-12-20 |
| ADR-0181 | preset 人工确认的偏好沉淀与漂移治理                                                      | accepted               | 2026-12-20 |
| ADR-0182 | pi-sleep-memory 采用全 TypeScript 与人工批准的记忆边界                                   | proposed               | 2026-12-20 |
| ADR-0183 | pi-sleep-memory 由用户级调度独立运行夜间整理                                             | proposed               | 2026-12-20 |
| ADR-0184 | pi-sleep-memory 判定模型只提供可独立停用的审阅建议                                       | proposed               | 2026-12-20 |
| ADR-0185 | pi-sleep-memory 记忆生命周期闭环与 Linux 调度                                            | proposed               | 2026-12-21 |
| ADR-0186 | 项目离线归档——源机打包自己的源码与 Linux 依赖，目标机用现有 sync                         | accepted               | 2026-12-25 |
| ADR-0187 | 定时任务收拢到 meta 基础组件与用户级总控                                                 | proposed               | 2026-12-27 |
| ADR-0188 | turn_end 无中断边界压缩与续跑边界收口                                                    | accepted               | 2026-12-27 |
| ADR-0189 | 审查循环恢复点：显式恢复、分支作用域与不重放旧报告                                       | accepted               | 2026-12-27 |
| ADR-0190 | review 吸收 doc-review：薄壳懒加载、统一入口与 /review-end 收口                          | accepted               | 2026-12-27 |
| ADR-0191 | 插件多顶层命令共享主命令前缀（同前缀规范与 lint:plugin 门禁）                            | accepted               | 2026-12-27 |
| ADR-0192 | pi-lab 加权 SRM、事件流留存归档与分桶时间窗查询                                          | proposed               | 2026-12-27 |
| ADR-0193 | pi-model-router 日常运行态预算账本与软降级护栏                                           | proposed               | 2026-12-27 |
| ADR-0194 | pi-model-router 双正交在线实验与人工确认调优闭环                                         | proposed               | 2026-12-27 |
| ADR-0195 | pi-model-router 运行期 TUI 文案全中文化与上游豁免收口                                    | proposed               | 2026-12-27 |

> 存量债：20 份未标注状态（最大编号 0092）、93 份未标注日期（最大编号 0097）；`lint:adr` 的骨架检查不覆盖它们，见 ADR-0117「后果」。
