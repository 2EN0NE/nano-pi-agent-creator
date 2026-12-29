# ADR-0190: review 吸收 doc-review：薄壳懒加载、统一入口与 /review-end 收口

- 状态：accepted
- 日期：2026-12-27
- 关系：部分修订 ADR-0083（命令与收尾语义改由 `/review` 与 `/review-end` 承接）、ADR-0096（正式吸收进 review 同包按需加载）；延伸 ADR-0087（profile 驱动扩展为代码类方案 + 文稿管线双管线分派）；ADR-0077/0078/0079/0080/0081/0082（文稿评审的分块验算、可配边界、阻塞级别、快照、判据资产、报告范式全部保留，仅改变宿主与入口）。

## 背景

两套评审插件长期并存，造成三类可核查的问题：

1. **入口割裂与重复维护**：`/review`（ADR / 代码 / 测试覆盖，审 `git diff` 语义变更）与 `/doc-review`（文稿快照，含分块/PDF/参照源/留底快照）各有一套命令、循环修复、报告卡与配置。两者共享「方案/类型 + 向导 + 循环 + 报告卡」范式，却各自飘移。
2. **启动期全量编译与读盘**：`review/index.ts` 是 5000+ 行单体，模块顶层 `loadProfiles()` 同步读取全部方案的 `prompt.md` / `verdict.json`；`doc-review/index.ts` 顶层 `loadTypes()` 同样读取文稿提示词。即使从不调用评审，每次 Pi 启动也付出编译与读盘开销。
3. **命令发现性**：主输入栏敲 `/review` 能看到 `/review` 与 `/end-review`；文稿侧则是 `/doc-review` 与 `/end-doc-review`。两套前缀不一致，人第一次使用只能靠记忆。
4. **线上竞态事故**（2026-12-27 实测）：修复轮结束后 `custom-compaction` 异步发起压缩，循环随即进入下一轮审查；旧实现把压缩中的 `!ctx.isIdle()` 误判成「审查轮已启动」，而 `prompt()` 在压缩中静默失败，最终误报 `infra-error: 读不到本轮审查结果`。当时日志只有 `outcome/passes`，缺少失败现场与单轮耗时，必须翻 21MB 会话 JSONL 才定位根因。

## 考虑过的选项

- **选项 A（采纳）**：`review` 吸收 `doc-review` 为统一模型评审入口，内部按需分派**代码类管线**与**文稿管线**；入口拆成薄壳 + 动态 `import()`；命令面收口为 `/review` + `/review-end`；同时修复压缩竞态并补齐结构化故障日志。
- **选项 B**：把文稿强塞进 `review` 现有 `folder` 单遍引擎。否决——会丢掉已 UAT 验证的分块计划验算、PDF 提取、原文参照源抽查、代码侧留底快照与非 git 目录可用性。
- **选项 C**：保留两个独立插件、只把命令改成同前缀。否决——入口割裂、重复维护、启动全量读盘三个根因都还在。
- **选项 D**：改名的同时保留 `/end-review`、`/doc-review`、`/end-doc-review` 作为兼容别名。否决——主输入栏补全仍残留异前缀旧命令，违背「同前缀可发现」的核心诉求。
- **选项 E**：只做文件拆分，不做按需加载。否决——模块仍会被入口静态拉入，启动编译与读盘不减少。

## 决策

### D1 统一入口与双管线分派

`/review` 第一屏按「ADR 评审 → 代码审查 → 测试覆盖分析 → 文稿评审」列出四项；选中「文稿评审」后进入文稿子类型（技术文章 / 全文提炼）与既有向导。`git` 仓库前置校验从 `/review` 顶层下沉到代码类方案分支——非 git 目录（如个人笔记库）可进第一屏选文稿评审，也可用 `/review doc [...]` 命令行直达，参数语义承接原 `/doc-review`。直接带 git 目标的快捷命令（如 `/review staged`）始终路由到最近一次**代码类**方案，不因上次选过文稿评审而误路由。

### D2 薄入口壳与按需懒加载

`extensions/verification/review/index.ts` 只保留常驻轻量职责：注册两个命令、会话恢复（活跃审查/文稿状态与循环恢复点提示）、注册两个报告 entry renderer（`review-loop-report` 与 `doc-review-report`）、压缩事件追踪。执行管线（`runtime.ts`）、选择器与文稿管线（`doc/`）在首次真正使用时动态 `import()` 并复用缓存。

方案资产分两级：启动期只允许读取轻量 `config.json` 元数据；各方案 `prompt.md` / `verdict.json` 首次执行该方案时由 `hydrateProfile()` 按需读取并缓存。原先启动期 fail-fast 的资产完整性改由 vitest 静态资产测试守住（分节齐全、verdict 三块规则、default 唯一性），另加启动期零读盘与「入口无重型静态导入」断言。

### D3 命令面收口为 `/review` 与 `/review-end`

移除 `/end-review`、`/doc-review`、`/end-doc-review`，不保留旧别名。`/review-end` 统一结束代码类评审分支与文稿评审分支，并能恢复并收尾历史会话残留的旧 `doc-review-session` 活跃状态。命令帮助表（面板 `?` 与无 UI 文本帮助）、状态栏、所有交互提示同步改为 `/review-end`（文稿入口提示改为 `/review doc`）。

### D4 配置合一与会话兼容

文稿分块三项可配键（`splitThresholdChars` / `defaultStrategy` / `maxChunks`）并入 `extensions-data/review/config.json` 的 `doc` 段，保持 pi-config 项目级 > 用户级双层合并；历史配置兼容策略：review 配置无 `doc` 段时回退读取旧 `doc-review` 配置文件。TUI 只写用户层，写 `doc` 段时保留同层其他字段；畸形值一律 clamp 回默认并告警，不抛错。

文稿判据边界不变：阻塞级别保持代码硬编码 `P0/P1`（ADR-0079），无参照源的全文提炼停用 `P0` 并显式降级；不把分块/级别判据暴露为配置（ADR-0078/0081）。历史会话兼容：常驻注册 `doc-review-report` renderer 使旧报告可渲染；旧 `doc-review-session` 活跃状态可被 `/review-end` 识别并收尾。

### D5 压缩竞态防护与结构化故障日志

新增共享压缩追踪（`compaction.ts`）：监听 `session_before_compact` / `session_compact` / `session_compact_failed` 维护压缩态；`session_compact` 后让出一次宏任务等待 `compact()` 清除控制器后再视作可发送提示词。审查/修复/文稿提示词发送前调用 `waitForCompactionToSettle()` 等待压缩收尾，状态栏显示「等待上下文压缩完成…」，超时则明确告警并中止。

`waitForLoopTurnToStart()` 不再仅凭 `!ctx.isIdle()` 判启动（压缩中同样非空闲），改为「非压缩态 + 出现本轮新 user 消息 / 新助手消息 / 待发消息」。所有失败停止点输出结构化现场日志：`runId`、`pass`、`stage`、`failureDetail`、`elapsedMs` 与快照（`baselineAssistantId` / `gotAssistantId` / `stopReason` / `errorMessage` / `isIdle` / `hasPendingMessages` / `leafType` / `compacting`）；双管线共用这些原语与 `formatTurnSnapshot()`。

### D6 doc-review 独立插件退役

删除 `extensions/verification/doc-review/` 目录，并在 `scripts/sync-profiles.yaml` 的 `retiredAssets.extensions` 登记 `doc-review`（旧安装副本会被剪枝）。文稿评审随 `review` 进入 `user-install` 全局分发。

## 权衡

- 放弃独立插件目录与旧顶层命令别名：换来单一入口、同前缀可发现、启动保持轻量；代价是旧习惯与脚本需迁移，故在 CHANGELOG/README 明确说明。
- 懒加载把资产 fail-fast 从启动期后移到首次执行：代价由静态资产测试与首用报错补救；换来 Pi 启动不再编译重型模块、不再同步读取全部提示词。
- 文稿与代码保持双管线而非合引擎：保留阻塞口径/配置/向导差异，只共享报告范式、压缩防护与日志原语；代价是 review 包内文件变多，但启动路径不变重。
- 压缩等待选择「只等压缩态清除」而非等会话彻底空闲：压缩后的自动续跑轮可能仍在运行，等空闲会把别人的轮次误认成本轮结果；前提失效条件是 pi 若暴露独立的 `isCompacting()` 到 `ExtensionContext`，可简化事件追踪。

## 后果

- 正向：`/review` 成为唯一模型评审入口；启动期零 prompt/verdict 读取且不再静态加载重型管线；文稿评审随 `review` 全局可用；评审循环与文稿评审都具备压缩等待反馈与可定位的结构化失败日志；命令前缀统一。
- 代价 / 已知限制：旧命令不再存在；文稿配置写盘统一落到 review 用户配置的 `doc` 段（旧 doc-review 文件仅作回退读）；`review` 包体积增大但启动成本下降。
- 验证方式：vitest（review 既有全量 + 迁移后的文稿全套 + 新增启动懒加载/资产完整性/压缩竞态/融合集成测试）；`npm run check` 门禁；真实 Pi e2e（代码评审、文稿评审、`/review-end` 收尾）。日志检查点：`review_*.log` 的 `Loop stop [failure]` / `Waiting for compaction to settle` / `Compaction settled` 行。
- 人判项：首次输入 `/review` 是否一眼看出可审文稿、结束评审用 `/review-end`；非 git 目录下 `/review` 能否顺利完成文稿评审。
