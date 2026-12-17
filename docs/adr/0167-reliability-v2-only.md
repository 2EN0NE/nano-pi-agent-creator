# ADR-0167: 可靠性只保留 v2（删除 v1 存储与判定分叉）

- 状态：accepted
- 日期：2026-12-15
- 关系：落实 [ADR-0172](0172-model-router-capability-scope.md) D2（v1/v2 收敛）；触及 [ADR-0170](0170-pi-bifrost-vendor-internalization.md) D3（偏离阈值 → 本条宣告 reliability 模块不再跟随上游）；引用 [ADR-0166](0166-model-router-evaluation-form.md) D5（默认开启已落地）
- 涉及路径：`extensions/auto/pi-model-router/upstream/{index.ts,reliability.ts,reliability-store.ts(删),modules/pi/commands/reliability.ts,modules/pi/commands/diagnostics.ts,modules/pi/tools/diagnostics-tool.ts,typesafe-classifier.ts,classifier-pi-native.ts,commands.ts,legacy-reliability-migration.ts,runtime-reliability-v2.ts}`、`UPSTREAM.md`

## 背景

内化的上游同时带两套可靠性实现：

- **v1**：`reliability.ts` + `reliability-store.ts`，把每个模型的失败时间戳与 `openUntil` 写进
  `cwd/.pi/bifrost-reliability.json`（`recordModelFailure/recordModelSuccess/beginTrial/abandonTrial/
loadReliability/saveReliability/reliabilityPath`）；默认生效（`stateVersion` 缺省即 v1）。
- **v2**：`reliability-v2.ts` + `reliability-v2-store.ts` + `runtime-reliability-v2.ts`，receipt 拥有式
  准入/结算（`admitReliabilityV2Dispatch` / `settleReliabilityV2Dispatch`），只在
  `reliability.stateVersion === 2` 且 `schemaVersion >= 2` 时启用，**只覆盖 Auto 用户回合**
  （非 Auto 回合在输入阶段被拦下：`reliability stateVersion 2 supports Auto turns only`）。

两套并存造成的问题（ADR-0172 D2 已指出，票 10 拖到现在）：

1. `state.reliabilityStore`（v1）与 `state.reliabilityV2Store`（v2）在 `index.ts` 各处按
   `reliabilityV2Enabled()` 分支；19 处写/读 v1 store、16 处 v2 分支，回答「熔断为什么没生效」要先判断
   哪套在生效。
2. v1 的写入路径还背着文件锁围栏（`reliability-v1-fence.ts`）与并发写覆盖问题（上游 spec 自述）。
3. v2 sidecar 缺失时要先 `/model-router reliability migrate` 才能路由；**试过让 v1 写方法在 v2 模式下空操作，
   5 条上游用例外红**——v2 模式下 v1 存储仍被 classifier 熔断和 physical 回合当账本用，不是可一键掐掉的旁路。

产品裁决（用户）：**只保留 v2**。接受其语义代价：**可靠性/熔断只服务 `router/auto`（Auto）回合**；
直连（`reason: "direct"`）与 physical 回合、以及 classifier 不再有 v1 熔断。

## 考虑过的选项

- **选项 A（采纳）：v2 成为唯一可靠性实现，删净 v1 存储与全部判定分叉。**
  v2 sidecar 缺失按空状态工作（首次写入自动落盘，不再强求 `migrate`）；`/model-router reliability migrate`
  只保留为「把旧 v1 文件一次性导入 v2」的兼容入口（票 09）。
- **选项 B：默认切 `stateVersion: 2`，保留 v1 代码给显式 `stateVersion: 1` 的用户。** 否决（用户裁决）：
  那只是把分叉挪到配置里，v1 的写路径与测试仍然活着，回答不了「哪套在生效」；且 v2 当时会拦下非 Auto
  回合，留着 v1 等于默认安装对普通回合不可用。
- **选项 C：v2 补齐 v1 的全部覆盖面（direct / physical / classifier 熔断）再删 v1。** 否决：上游 v2 的
  设计边界就是「Auto 回合的 receipt 拥有制」，扩展到非 Auto 回合是新特性而不是收敛；且没有对应上游
  契约可对照，风险与工作量都远超本票。
- **选项 D：保留 v1 作为只读兼容层（不回写）。** 否决：读侧兼容已由一次性迁移（票 09）覆盖；
  留一个只读的 v1 账本仍需两套视图与两套判定。

## 决策

### D1 v2 是唯一的可靠性实现（删除 v1 存储与写入路径）

- 删除 `reliability-store.ts` 与 v1 写入/持久化函数（`recordModelFailure` / `recordModelSuccess` /
  `beginTrial` / `abandonTrial` / `recordSetModelOutcome` / `loadReliability` / `saveReliability` /
  `reliabilityPath`）。`reliability.ts` 只留**类型与纯视图函数**（`ReliabilityState` 视图、`getCircuitState`、
  `hasActiveAllowanceCooldown`、`nativeFailoverEnabled`、`resolveReliabilityConfig`、`emptyReliabilityState`），
  并新增 `reliabilityView(store, config, now)`：把 v2 快照投影成只读电路视图（store 缺失/快照非法 → 空视图）。
- `bifrost-reliability.json` 字面量只允许留在迁移代码（`legacy-reliability-migration.ts` 的
  `v1ReliabilitySourcePath` / `legacyV1SourcePath`），供 `/model-router reliability migrate` 一次性导入旧数据。
- 判据（能区分违反）：生产源码里 `rg -n 'recordModelFailure|saveReliability|loadReliability|reliabilityPath'`
  只命中注释与迁移代码；`rg -n 'bifrost-reliability\.json' -g '*.ts' extensions/auto/pi-model-router/upstream | grep -v '/tests/'`
  的命中只在迁移模块 `legacy-reliability-migration.ts`（另允许 `reliability.ts` 头注释与
  `modules/pi/commands/reliability.ts` 一条用户提示里的 lock 文件名 —— 两处都不是读写路径）。

### D2 不再有「哪套可靠性在生效」的判定分叉

- `reliabilityV2Enabled()` 改名 `reliabilityEnabled()`，语义退化为 `config.reliability?.enabled !== false`；
  `index.ts` 里所有 `stateVersion === 2` 的分支判定删除或合并。
- `state.reliabilityV2Store` 在 `reliability.enabled !== false && 配置合法` 时**始终**创建；
  `createReliabilityV2Store` 用 `requireInitialized: false`：sidecar 缺失读作空状态、首次写入自动落盘。
  不再要求先跑 `/model-router reliability migrate` 才能路由。
- 删掉 v2 对非 Auto 回合的拦截：`index.ts` 的 `direct_unsupported` 抛错与两处
  `reliability stateVersion 2 supports Auto turns only` 输入拦截（非 Auto 回合照常路由，只是不经 receipt 记账）。
- 判据：生产源码里 `rg -n 'stateVersion === 2|stateVersion !== 2'` 只允许命中 `config.ts` 的配置校验
  （兼容旧配置字段）与 `config-agent` 报告字段；不再有行为分叉。

### D3 覆盖面收缩（接受的代价）

- 可靠性（失败计数、冷却、half-open trial、allowance 冷却结算）**只服务 Auto 回合（receipt 路径）**。
- classifier 的 v1 熔断删除：`typesafe-classifier.ts` / `classifier-pi-native.ts` 去掉 `reliability` 选项与
  `tryClaimTrial/recordFailure/recordSuccess/abandonTrial` 调用；provider 级冷却（`providerCooldownStore`）
  与 `providerAvailable` 仍保留（属于 provider 准入，不是 v1 model circuit）。
- physical / direct 回合不再写模型熔断状态；`/model-router` 池健康视图的「冷却分钟」改读 v2 投影
  （`reliabilityView`），`c` 恢复冷却调 `store.clearScopeCooldown(model)` 并留 `cooldown-reset` 决策记录。
- 判据：classifier 单测里「circuit_open / half-open trial」类断言随 v1 删除；`/model-router inspect` 与
  `bifrost_diagnostics` 的 `model_v1` 来源改为 `model_v2`。

### D4 与上游的关系：reliability 模块脱离上游（触发 ADR-0170 D3）

删除 v1 重写了 `index.ts`、`reliability.ts`、`modules/pi/commands/reliability.ts` 与两个 classifier 模块，
超过 ADR-0170 D3「3 个以上核心模块被重写」的阈值。本条按 D3 宣告：
**reliability 相关模块不再跟随上游同步**；后续同步上游时这些文件的人工重做是预期成本（记在
`UPSTREAM.md` 补丁表 #22–#24）。其余模块继续按 `UPSTREAM.md` 的同步步骤跟随。

## 权衡

- 选择：单一实现 + 覆盖面收缩。放弃：对 direct/physical 回合与 classifier 的模型级熔断
  （上游 v1 曾提供）。
- 前提失效条件：如果将来需要「直连回合也要熔断」，正确做法是给 v2 加 receipt 覆盖（新 ADR），
  而不是恢复 v1 存储；如果上游后来自己删掉 v1 并给出等价实现，应按 `UPSTREAM.md` 同步步骤取回其实现
  并重新评估本条的本地补丁。
- 已知代价：上游 v1 专属测试（`reliability*.test.ts`、`runtime-reliability-hooks.test.ts` 等）随 v1
  删除；一些 v1-era 行为断言（如「v2 拦截非 Auto 回合」「classifier circuit」「physical 回合写熔断」）
  在测试里被删除或改写成 v2 语义。上游套件从 2207 条变为 2098 条（差额全是随 v1 删除的用例）。

## 后果

- 正向：`state.reliabilityStore` 字段消失；路由/结算/诊断/面板都读同一份 v2 投影；
  fresh install 无须 `migrate` 即可路由；配置文件里不再需要 `stateVersion: 2`。
- 代价 / 已知限制：reliability 只服务 Auto 回合；`config.ts` 仍接受 `reliability.stateVersion`
  字段（兼容旧配置与 `config-agent` 报告），但不再有行为差异；旧 v1 文件只能经
  `/model-router reliability migrate` 导入一次（票 09 的标记机制不变）。
- 验证方式：
    - `npm run typecheck` / `npm run test:model-router`（2098 条）/ `npm test` / `npm run lint:tui` 等 8 门绿；
    - `CI=true bash test/e2e/scripts/run-e2e.sh --ext pi-model-router`（9 例：8 PASS + 1 REVIEW）；
    - `rg -n 'bifrost-reliability\.json' -g '*.ts' extensions/auto/pi-model-router/upstream | grep -v '/tests/'` 的源码命中只在迁移代码
      （例外：`reliability.ts` 头注释、`modules/pi/commands/reliability.ts` 一条用户提示里的 lock 文件名）。
- 人判项：判断「某条行为差异是 v1 残留还是 v2 本身」时，看它是否依赖 `reliabilityView` / v2 receipt；
  依赖 `state.reliabilityStore` 或 `stateVersion` 分支的即为残留（应为零）。
