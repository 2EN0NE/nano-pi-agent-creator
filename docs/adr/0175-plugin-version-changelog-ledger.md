# ADR-0175: 插件级版本台账与 CHANGELOG 门禁

- 状态：accepted
- 日期：2026-12-19
- 关系：延伸 [ADR-0137](0137-self-contained-plugin-packages.md) D5（扩展的 `package.json.version` 是扩展版本唯一来源）；本 ADR 给这个版本配上人读台账、机械门禁与写作配方，不改写其决定
- 涉及路径：`scripts/check-plugin-changelog.mjs`、`test/vitest/scripts/plugin-changelog-gate.test.ts`、`skills/development/update-changelog/SKILL.md`、`extensions/**/CHANGELOG.md`、`extensions/**/package.json`
- 术语：见 `GLOSSARY.md`；本文的「扩展单元」定义见 D1

## 背景

2026-12-19 于本仓核查的事实：

| 事实                                                                                                                                                                                       | 证据                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| 版本口径门禁只要求「`package.json.version` 必填且 semver」，没有任何一处记录「这个插件改了什么、为何抬这个版本」——于是大部分扩展单元的版本长年停在初始值，无法从版本号判断插件是否真的变过 | `scripts/check-version-sources.mjs`；版本分布以 `npm run lint:changelog` 的输出为准（易变，不抄具体数） |
| 仓库根 `CHANGELOG.md` 是整仓发布台账：改一个插件要在整仓条目里按主题反查，per-plugin 视角不可得                                                                                            | `CHANGELOG.md` 的 `Unreleased` 分组结构                                                                 |
| `update-changelog` 技能原本只有仓库级用法（基线锚 `origin/main` 的发布 tag，往根 changelog 的 `Unreleased` 写），插件级该怎么写、抬哪一段没有配方                                          | `skills/development/update-changelog/SKILL.md`                                                          |
| 同批暴露的相似问题（宿主包被写进扩展 `dependencies`）此前也只有 pi 启动期告警，没有任何源侧门禁，直到加 `manifest-host-dep` 才拦住——只靠文档约束的规范会漂                                 | `scripts/check-plugin-design.mjs` 的 `manifest-host-dep`                                                |

## 考虑过的选项

- **A 每插件目录自带 `CHANGELOG.md` + 源侧门禁 + 技能插件级模式（采纳）**：台账与插件同生命周期、随包分发，机械可查的部分交给 `lint:changelog`，语义判断留在技能里。
- **B 继续只在根 `CHANGELOG.md` 记**：零改动，但 per-plugin 视角仍然不可得，版本号继续空转。否决。
- **C 从 git 提交自动生成（conventional commits + 生成器）**：本仓提交不是 per-package scope、描述是中文整句，机器生成质量差且要引入新工具链。否决。
- **D 写规范文档但不设门禁**：「改版本必写台账」只能靠自觉，必然漂（同批 manifest-host-dep 的教训）。否决。

## 决策

### D1 每个扩展单元目录自带 `CHANGELOG.md`，格式唯一

本文的**扩展单元**指 `extensions/<cat>/<name>/` 下带 `package.json` 的目录；顶层技能（`skills/*/`）的版本口径仍按 [ADR-0137](0137-self-contained-plugin-packages.md) D5，不在本 ADR 范围。`extensions/<cat>/<name>/CHANGELOG.md` 必须存在，结构固定：一级标题 `# Changelog`，其下为**从新到旧**的版本节 `## <x.y.z> (<YYYY-MM-DD>)`，每节至少一条 `- ` 列表项，节内可用 `### ` 分组；不允许其它层级的标题或其它格式的版本节。

### D2 最上一节必须等于 `package.json` 的 `version`，由 `lint:changelog` 强制

`scripts/check-plugin-changelog.mjs`（`npm run lint:changelog`，并入 `npm run check`）对每个扩展单元判：文件存在、格式合法、日期合法、版本节严格降序且不重复、每节非空、**最上一节 == `package.json` 的 `version`**。违规点名到单元并退出 1。改了版本不写节、或写了节不抬版本，都在这里红。

### D3 版本号语义由人 / AI 判断，门禁只管对齐

不向后兼容（删改既有命令、工具名、配置项、默认行为）→ 第一段 +1；新能力（新命令/工具/配置项/选项）→ 第二段 +1；只修 bug / 内部整理 → 第三段 +1。这条不可机检，写成技能 `update-changelog`「插件级 CHANGELOG」的分步配方 + AGENTS.md 一句话；这是 D2 之外**唯一例外的自觉项**。

### D4 基线统一：全部扩展单元版本初始化为 `0.1.0`，历史不回填

一次性把全部扩展单元的 `package.json.version` 与各自 `CHANGELOG.md` 首节统一到 `0.1.0`（基线节注明「此前的变更记在仓库根 `CHANGELOG.md`」）。不回填各单元的历史版本节——历史变更的事实来源仍是根 `CHANGELOG.md`，此处捏造逐插件历史只会制造假精确。

### D5 工作流：插件级先写，仓库级汇总

- 插件有改动、**commit 前**：按技能 `update-changelog` 的插件级模式抬该插件 `version` + 在该目录 `CHANGELOG.md` 顶部写一节，跑 `npm run lint:changelog` 通过后再提交；
- **`dev` / `main` 推送前**：写仓库根 `CHANGELOG.md`，可取各插件 `CHANGELOG.md` 的新增节**汇总、去重、精简**（细节留在插件级，根只留整仓用户视角）；
- 技能 `update-changelog` 扩为双模式（插件级 / 仓库级），描述的触发表述同步更新；插件级不做「TODO 审查」（那是仓库级发版动作）。

### D6 门禁自测：fixture 根目录 + 退出码断言

`test/vitest/scripts/plugin-changelog-gate.test.ts` 用 `--root=` 指向最小 fixture 仓根，对六类违规（缺文件、首节与版本不一致、乱序、重复、空节、标题格式错）各断言退出码 1 且输出点名到单元；合规单元断言退出码 0。门禁自测与门禁同仓，防止门禁「永远绿灯」。

## 权衡

选择了「per-plugin 台账 + 门禁 + 技能配方」三件套，放弃了「零成本只记根 changelog」。代价是每次插件改动多一步（抬版本 + 写一节，约一分钟），收益是插件版本号与它自己的变更记录重新一致。前提失效条件：若将来引入每插件独立发布流水线（每插件 tag / 独立 npm 发布），D1/D2 需扩展为「插件发布 tag ⇔ 插件 `version`」的交叉校验，届时重审本节。

## 后果

- 正向：每个插件目录能自答「我当前 0.1.x 包含什么、上次改了什么、为什么抬的是这一段」；插件随包分发后台账一起带走；根 changelog 可自上而下汇总。
- 代价 / 已知限制：每个扩展单元各一份基线 `CHANGELOG.md` 入仓（每份约 5 行，份数随手写「几十份」，现算见 `npm run lint:changelog` 的输出）；台账只保证「存在、格式、与版本对齐」，「该抬哪一段」「条目写得对不对」不可机检。
- 验证方式：`npm run lint:changelog` 输出「✓ 版本台账一致：N 个扩展单元都有 CHANGELOG.md 且与 package.json 对齐」；把任一单元 `package.json.version` 改到没有对应节的版本 → 该单元被点名、退出码 1（单测 `plugin-changelog-gate.test.ts` 7 例覆盖）。
- 人判项：换一个执行者/agent 后，抬哪一段仍按技能里「不兼容 / 新能力 / 修 bug」三分法判断，条目按原技能的内容指南（面向用户、过去式/描述性短语、反引号）。
