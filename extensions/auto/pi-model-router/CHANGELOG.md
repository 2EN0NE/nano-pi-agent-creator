# Changelog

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
