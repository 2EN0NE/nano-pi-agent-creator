# SPEC-0007: preset 的锁定项可选、偏好需人工确认后才沉淀、漂移归因不足只报告

- 状态：active
- 日期：2026-12-20
- governed-by: ADR-0181 D1, ADR-0181 D2, ADR-0181 D3, ADR-0181 D4, ADR-0181 D5, ADR-0181 D6, ADR-0181 D7, ADR-0181 D8
- 作用域：`extensions/meta/preset/`（`index.ts` / `tools.ts` / `skills.ts` / `governance.ts` / `locked-toggle.ts`）、`test/vitest/extensions/`、`test/e2e/extensions/tools/`

## 目标状态

在 `/tools`、`/skills` 里操作被 preset 锁定的项时，人能在现场看到锁定来源并选「切换到满足要求的预设 /
在当前预设中临时突破 / 取消」；临时突破只对当前 preset 的本次激活生效，不写磁盘、不写会话 entry。
任何长期配置写入（偏好提升、停用扩展、撤销）只能由人类在 TUI 里逐笔预览确认后发生，目标文件在预览后
被改动则拒绝覆盖；证据与漂移事件独立存放（`preference-evidence.json` / `drift-events.jsonl`）并有界。
自动纠偏记录的归因只写「观察到的证据」，归因不足时不提供任何扩展停用建议。

## 约束与验收

| ID  | 约束（现在必须为真）                                                                                                                            | 验收方式                                                                                                                                                                                                                                                                  |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | 锁定项给出并列选项（含锁定来源），选择并确认一次即临时生效；子工具不直接改活动集                                                                | `npx vitest run test/vitest/extensions/tools-guard.test.ts`「锁定时通过治理 API 确认临时突破，子工具不直接改活动集」；`CI=true bash test/e2e/scripts/run-e2e.sh --ext tools --tui` 的 ADR-0181 用例断言「临时突破」「取消」「来源：用户级配置」与计数 4→3                 |
| C2  | 临时突破不跨激活存活（切换预设 / 清除 / reload / 恢复会话后消失），且改回原值后状态栏不再挂「临时」标记                                         | `npx vitest run test/vitest/extensions/preset-governance-runtime.test.ts`「临时突破立即生效并记录证据，切换预设后不复活」「临时突破改回原值后状态栏不再挂「临时」标记」                                                                                                   |
| C3  | 只有人工确认才产生偏好证据：按独立会话去重、保留反向证据、有界；证据库损坏时快速失败而不是降级为空库覆写                                        | `npx vitest run test/vitest/extensions/preset-governance.test.ts`「仅按独立会话计数，保留反向证据，可忽略」「证据库损坏时快速失败，不静默降级为空库后覆写」                                                                                                               |
| C4  | 同一偏好需 ≥3 个独立会话才形成建议；只在用户主动打开 `/tools`、`/skills`、`/preset` 时提示                                                      | `npx vitest run test/vitest/extensions/preset-governance.test.ts`（`listPreferenceCandidates` 断言 3 会话门槛）；`rg -n 'notifyHints' extensions/meta/preset/tools.ts extensions/meta/preset/skills.ts extensions/meta/preset/index.ts` 只落在面板/命令入口               |
| C5  | 提升写入是事务性的：预览后目标文件被外部修改则拒绝覆盖；撤销同样先确认，且按项目隔离                                                            | `npx vitest run test/vitest/extensions/preset-governance.test.ts`「项目级具名 preset 最小改动、保留其它条目，可撤销」「撤销记录按项目隔离：别的项目看不到、也无法执行」                                                                                                   |
| C6  | 目录策略链（`.agents/preset.jsonc`）写入保留手写注释，定位不到安全改写位置时拒绝写入而非整文件重序列化；用户级目标不是 cwd 祖先层时拒绝给出写入 | `npx vitest run test/vitest/extensions/preset-governance.test.ts`「目录策略链提升保留手写注释，只改目标维度的值」「目标维度未声明时新增键，其余注释与键原样保留」「用户级目录策略在 cwd 不在 $HOME 下时拒绝写入（无效写入按钮）」                                         |
| C7  | 用户级提升以用户级/内置默认为基底：缺席配置不丢内置默认 preset，无用户级同名定义时不把项目级/会话级定义拷进用户配置                             | `npx vitest run test/vitest/extensions/preset-governance.test.ts`「用户级提升在不存在的配置文件上保留其余内置默认 preset」「用户级提升没有用户级同名定义时拒绝（不把项目级定义拷进用户配置）」                                                                            |
| C8  | 把「不受约束」维度改成封闭白名单时，确认页列出全部纳入/排除项；清单不可得时拒绝写入                                                             | `npx vitest run test/vitest/extensions/preset-governance.test.ts`「把不受约束维度改成封闭白名单时完整展示排除项」「技能清单为空时拒绝把禁用技能写成封闭白名单（避免落成 []）」                                                                                            |
| C9  | 漂移归因把「工具提供者」只当来源证据：类别为 `unattributed`，`disableEligible=false`，不产生停用建议                                            | `npx vitest run test/vitest/extensions/preset-governance-runtime.test.ts`「工具提供者不等于写者：来源路径只作证据，不产生停用建议（ADR-0181 D6）」；`preset-governance.test.ts`「归因不明只报告，不提供停用建议」                                                         |
| C10 | 加载来源不受所选作用域 Pi 配置控制时不给停用按钮；可控时写 Pi settings 的 `-<path>`，可撤销                                                     | `npx vitest run test/vitest/extensions/preset-governance.test.ts`「加载来源不受目标作用域配置控制的扩展不给停用按钮」「用户级目录加载的扩展只提供用户级停用（项目级配置控制不了它）」「停用扩展落盘后该漂移候选消失，撤销后重新出现」                                     |
| C11 | 无法询问人类时（非 TUI / 免确认期收口）不得静默丢弃拒绝原因                                                                                     | `npx vitest run test/vitest/extensions/preset-governance-runtime.test.ts`「无法询问人类时返回 unavailable（不能静默当成取消）」；`rg -n "outcome === 'unavailable'" extensions/meta/preset/locked-toggle.ts` 命中（tools.ts / skills.ts 的锁定项处理已收敛到共用 runner） |
| C12 | 漂移事件与偏好证据同目录、字段含时间/preset 来源/目标项/方向/写者类别/期望值/实际值，容量有界                                                   | `npx vitest run test/vitest/extensions/preset-governance-runtime.test.ts`「turn 边界纠偏记录漂移事件（含差异与来源类别）」；`rg -n 'DRIFT_MAX_EVENTS\|EVIDENCE_MAX_RECORDS\|EVIDENCE_MAX_AGE_MS' extensions/meta/preset/governance.ts` 有界常量命中                       |
| C13 | 确认页展示目标文件、最小改动（写什么/删什么）、生效时机与撤销会恢复什么                                                                         | 人工：打开治理面板逐条确认，核对 `plan.details` 含「本层改动：…从…变为…」「生效时机：…」「撤销会恢复/移除本次提升改动（保留后续无关编辑；无法安全判断时拒绝）」三项（与 SPEC-0008 C4 的安全撤销口径一致，**不是**整文件回滚）                                             |

## 未达成项

- **C9 的「可归因」路径在真实运行期不可达**：宿主目前不提供写者身份，`rollbackDrift` 只能记 `unattributed`，
  因此 D7 的「停用该扩展」按钮只对带真实写者证据的事件生效（治理数据层与写入计划已实现并有单测覆盖，
  `preset-governance.test.ts` 的 C10 三条用手工事件驱动）。等 Pi 提供权威写者身份或其等效证据后补上推断与 e2e。
- **D6 的四类归因里「preset 自身正常施加或清除」未作为独立类别建模**：`effectivePolicy()` 让自身施加不产生差异，
  当前不会误记，但类别集合与 ADR 列出的四类不完全一致（缺该类，多出的是 `unattributed` 兜底）。

## 非目标

- 不做通用的 `.agents/preset.jsonc` 编辑器：写链文件只经本 spec 的「证据候选 → 预览 → 确认」提升流。
- 不自动学习、不按次数自动落盘；工具/扩展/脚本不得代为写入配置。
- 不读写 permission-gate 的审批历史（ADR-0181 D8）。
- `/prompt`（instructions 维度）不在本机制内，维持 ADR-0049 D4 的拒绝并告警。

## 修订记录

- 2026-12-20 建立（随 ADR-0181 实现落地）。
- 2026-12-20 修订 C13 验收文案：第三条改为与实现及 SPEC-0008 C4 一致的安全撤销口径（恢复/移除本次提升改动、保留后续无关编辑），不再写「恢复成本次写入前的内容」。
