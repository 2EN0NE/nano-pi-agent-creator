# Changelog

## 0.4.0 (2026-12-27)

- 新增日常运行态预算护栏（ADR-0193）：用户级账本按本机时区自然日 + 单会话累计全回合已知费用、未知费用单独计数、80% 预警 / 100% 软降级为最低成本档位与策略，pin/preset 权威优先；账本损坏隔离为 `.corrupt-<日期>` 并显式降级；面板成本页展示预算区并支持 `t`/`d`/`s` 键。
- 新增双正交在线实验与人工确认调优闭环（ADR-0194）：`router-strategy`（70/15/15 会话级稳定分流，input 阶段调用 `select()` 归因）与 `router-model-effectiveness`；`/model-router ab` 摘要、候选建议及预览/apply/dismiss/undo（apply/undo 复用项目级遮蔽检查 → 原子写 → 校验 → reload 合同，失败回滚，状态落盘失败如实告知）。
- 运行期 TUI 可见文案全量中文化并去 `Bifrost`（ADR-0195）：集中词典层 + ctx 中文代理、用户可见时间按本机时区、新增配校错误消息同步中文。
- 接入 pi-lab 公共实验 API：`getContextKeys`/`queryByCtxKey`/`since` 时间窗；策略臂常量单一来源（`upstream/experiment-arms.ts`）；`poolSelection.minConfidence` 可配置；`weighted` 策略支持按有效权重概率抽样的 `in-pool-explore` 臂并如实写 evidence。
- 档位默认权重模板调整（ADR-0168 D4 部分修订）：`general` 由七维均 3 改为偏成本/速度（推理2/编码3/长上下文3/上下文窗口3/工具4/成本5/速度4），修复未配置 `tiers` 时 `general` 与 `frontier` 生成的分类器 criteria 逐字相同的问题。
- 修复审查发现：补齐运行期中文词典（超时/回退/失败/准入/严格路由/classifier 暂停与遗留冲突通知）并统一用户可见时间为本机时区；预算降档提示并入状态栏模式标签避免被后续刷新覆盖；预算账本写入加跨进程锁并在锁内重读合并（锁等待异步化不阻塞事件循环）；A/B 候选建议排除 n=0 臂；pi-lab 归档重写前二次校验活跃文件大小防并发 append 丢失；`ab` 命令 apply/undo 失败回滚时不再先输出「已应用/已撤销」；虚拟路由（router/auto）派发记录补齐 `taskSignal`/`experiment.arm` 归因（与物理路径共用 `dispatchAttributionFields`）。
- 修复审查发现（补丁 #64/#65）：zh 兜底未命中规则保留原文并新增 `zhMessageKnown` 供结构化 widget/通知明细使用；`diagnostics`/`result-viewer` 提示中文化；`localizeError` 保留原始栈与自定义字段；预算账本锁等待上限 80ms→1000ms（异步 sleep）；预算降档未解析（无 `general`/无 cost 评分）时状态栏与通知如实标注「保留档位 + 最省策略」，不再把请求档冒充降档目标；`TuningState.loadWarning` 保存时剔除（不持久化）；`taskSignalFor`/`labelSignalsOf` 异常改为去重 warn 留痕；面板设置预算上限不再用失效的 `?? true` 默认值，护栏关闭时于成功提示中说明。
- `UPSTREAM.md` 登记本地补丁 #58–#65。

## 0.3.0 (2026-12-23)

- 随包 skill 目录去上游名：`configure-bifrost` → `configure-router`（`upstream/package.json` 的
  `files`/`pi.skills`、`upstream/README.md` 链接、skill 正文标题（`# Configure Router`）、
  `docs/guide/configuration.md` 与 `tests/config-skill.test.ts` 断言同步；UPSTREAM 补丁 #57）。
  skill 正文其余 `Bifrost` 表述、运行期诊断/提示文案与 `bifrost_config` / `bifrost_diagnostics` 工具名仍按
  SPEC-0006 C1 保留上游原文（上游套件逐条断言这些字符串，全量中文化需同步 370+ 上游断言，另行评估）。

## 0.2.1 (2026-12-21)

- 修复 working 行被永久隐藏：`uiDone` 不再调 `ui.setWorkingVisible(false)`（只还原文案），
  显隐交给 pi 的 `turn_start`/`agent_settled` 生命周期（本地补丁 #56）。此前路由每轮 `uiBusy→uiDone`
  后 `workingVisible` 一直为 `false`，直到 `/reload` 才恢复，导致 whimsical 等改写 working 行的插件全部看不到。

## 0.2.0 (2026-12-20)

- 决策审计改造（ADR-0177）：`dispatch` 记录带 `decisionId`（旧 `judgmentId` 读侧兼容）；新增 `outcome`
  记录（`turn_end` 归因、模型不一致标 `attribution:"model-mismatch"`、`promptTokens` 废弃恒 `null`），
  并覆盖物理派发 / 池判定 / `bifrost/auto` 虚拟模型三条派发路径。
- 状态转换（`not-opted-in` / `paused-by-preset` / `pinned` / `disabled`）改为进入时只写一条，
  去重标记持久化在 `runtime/state-transitions.json`（跨进程 / 跨会话一致）。
- 隐藏子命令 `/model-router decisions [--days N] [--json] [--export <dir>]`：窗口汇总、`decisions.csv`
    - `summary.json` 导出，读取回溯可参数化（默认 7 天）并回退读 `decisions/archive/<年>/`。
- 池健康视图分「熔断 / 结果」两区（结果来自真实 outcome，缺失显示「结果 尚未采集」）；决策记录按本机时区显示；
  损坏可靠性 sidecar 在安全重建时机隔离为 `.corrupt-<日期>`，仍不可读时页脚提示「可靠性数据不可用」。
- 池内选模开箱即用：`poolSelection.enabled` 开启后 `poolSelection.model` 缺省继承 `classifier.piNative.model`
  （其次单字符串 `classifier.model`），显式配置优先；解析不到时面板显示「判定模型不可用（配置 poolSelection.model）」，
  路由时池判定记 `not-called / model-unavailable` 并退回本地选择。
- 90 天前的决策分片由写入侧惰性移入 `archive/<年>/`，不删数据。
- 复审修复：`--json` 与 `--export` 同用时导出不再被跳过；池健康结果区把 dispatch 与 outcome 放进同一次读取
  （避免两次独立截断把较早的派发结果静默剔除）；无待清标记时派发不再落盘 `state-transitions.json`；
  sidecar 自愈改为有界读取（超 32MB 直接隔离）；汇总的「分类器成本 unknown」不再把成本记在 judgment
  记录上的派发计入，`not-called` 的池判定与其派发也不再计 unknown。
- 复审修复 2：派发只清全局状态转换标记（`not-opted-in`/`disabled`/`paused-by-preset`），不再清他进程的
  会话内 `pinned` 标记（`pinned` 由 unpin / 切回 virtual auto / `session_start` 显式清）；
  `bench/router_judgment_mock.py` 的判定/派发关联改读 `decisionId`（旧记录回退 `judgmentId`）。

## 0.1.0 (2026-12-19)

- 建立插件级版本台账基线；此前的变更记在仓库根 `CHANGELOG.md`。
