# SPEC-0001: AGENTS.md 收到 400 行以内，且下沉内容仍可被发现

- 状态：implemented
- 日期：2026-11-20
- governed-by: ADR-0119 D1–D7
- 作用域：`AGENTS.md` + `docs/specs/` + `docs/adr/` 指针体系

## 目标状态

根 `AGENTS.md` 只保留四类内容（一票否决 / 验证命令 / 目录地图 / 文档与技能指针），行数
≤ 400；所有被移出的内容在 `docs/`、`skills/` 或 `docs/adr/` 里可读，且指针表能走到；文档中
不再有指向不存在路径的引用。

## 约束与验收

| ID  | 约束（现在必须为真）               | 验收方式                                                                                                                                                          |
| --- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | `AGENTS.md` ≤ 400 行               | `wc -l < AGENTS.md` 输出 ≤ 400                                                                                                                                    |
| C2  | 四类常驻内容各有明确归属，无第五类 | 人工：逐节指认「一票否决 / 验证命令 / 目录地图 / 指针」其一，指认不出即不合规                                                                                     |
| C3  | 已机检规则只留「命令 + 一行说明」  | `npm run lint:tui`、`npm run lint:config:anchor`、`npm run lint:adr` 三条命令均在文档中出现，且三者对应段落合计 ≤ 15 行                                           |
| C4  | 无指向不存在路径的引用             | `grep -n 'test/extensions/' AGENTS.md \| grep -v 'vitest/extensions/'` 输出为空（`test/vitest/extensions/` 含该子串，必须排除）；另抽 5 处行内路径 `test -e` 为真 |
| C5  | 下沉内容都能从指针表走到           | 人工：随机抽 3 条已下沉内容，能在指针表找到入口；缺失即不合规                                                                                                     |
| C6  | 下沉落点不含 `.pi/` 或 `.scratch/` | `grep -nE '\.(pi\|scratch)/' AGENTS.md` 的命中处只用于说明「不要放这里」，不作为指向                                                                              |
| C7  | 本 spec 与所引 ADR 可达            | `npm run lint:adr` 退出码 0（含 `adr-ref-dangling` 与 `adr-index-drift`）；本文件的 `governed-by` 指向 `docs/adr/` 中真实存在的文件                               |
| C8  | 预算可被观测                       | `node scripts/health.mjs` 的 `agents-budget` 项输出 `AGENTS.md` 行数与余量                                                                                        |

## 未达成项

无

## 非目标

- 不重写规则内容。仅移动与压缩，**不「顺便改进」任何一条既有规则**（那是独立变更）。
- 不动 `GLOSSARY.md`（不被自动加载，不计入预算）。
- 不动「## 项目基本原则」的元规则本身，只压缩其表述。
- 本 spec 作用域内不新增门禁；`health.mjs` 与 `lint:specs` 属门禁批次，`lint:adr` 的索引一致性校验由 ADR-0117 单独授权（不属本 spec）。
- 不追求一次到位：允许先压到 ≤800 再迭代到 ≤400，但每个中间态必须过 C4 与 C5。

## 修订记录

- 2026-11-20 初版（由 ADR-0119 派生，记录 1,390 行为起点）

- 2026-11-20 收口：1,390 → 400 行。下沉 16 个章节到 `test/README.md` / `docs/tui-*` /
  `docs/pi-ext-knowledge/` / `docs/extension-authoring.md` / `extensions/*/README.md` / 技能；
  新增「目录地图与文档指针」；补 `lint:specs` 门禁；C4 五处死引用清零。
