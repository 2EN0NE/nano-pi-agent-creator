# ADR-0164: 插件自带 skills/prompts 的声明驱动与门禁

- 状态：accepted
- 日期：2026-12-14
- 关系：延伸 [ADR-0022](0022-embedded-skill-bundling.md)（原决策只覆盖技能，本 ADR 把 prompt 模板纳入同一规则并补门禁，不改写其决定）；受 [ADR-0037](0037-sync-tool-managed-prune-and-config-reset.md)（受管资产清单）与 [ADR-0137](0137-self-contained-plugin-packages.md)（包布局）约束
- 涉及路径：`scripts/lib/bundled-resources.mjs`、`scripts/sync-to-local-pi.ts`、`scripts/lib/materialize.mjs`、`scripts/check-plugin-design.mjs`、`docs/sync-tool.md`
- 术语：见 `GLOSSARY.md`「内嵌资源（bundled resource）」节

## 背景

事实（2026-12-14 于本仓核查）：

| 事实                                                                                                                                                                                                         | 证据                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| 技能内嵌（ADR-0022）只在**平铺布局**按 `pi.skills` 声明收集；**包布局**的物化器只按 `skills/` 目录约定扫，忽略声明                                                                                           | `scripts/sync-to-local-pi.ts` 的收集走 `pkg.pi.skills`，`scripts/lib/materialize.mjs` 的 `listEmbeddedSkills` 只读目录 |
| prompt 模板没有任何内嵌支持：顶层 `prompts/` 源目录为空，profile 里 `prompts: []` / `['*']` 都是空转                                                                                                         | `prompts/` 只有 `.gitignore`                                                                                           |
| 全仓唯一未按 ADR-0022 约定的扩展是 `org`：带 `skills/` 却无 `pi.skills` 声明                                                                                                                                 | `extensions/auto/org/package.json` 的 `pi` 只有 `requires` + `extensions`                                              |
| pi 对 package 的加载规则**按源形态分叉**：字符串源（`npm:` / `git:` / 裸路径字符串）只要出现任一 `pi.<资源>` 字段，四类资源就**只认显式声明**，目录约定整体失效；对象源 `{source: ...}` 才逐类型回退目录约定 | 用 `DefaultResourceLoader` 对两种 settings 形态各跑一次探针（对象源加载 `pkg-a` 的 skills/prompts，字符串源不加载）    |
| 平铺布局的「受管资产」清单只扫顶层 `skills/`、`prompts/`，内嵌资源不在其中                                                                                                                                   | `sourceInventory` 由 `resolveSourceItems('<kind>', '*')` 构造                                                          |

最后两条是坑：本仓 settings 用对象源，所以 `org` 今天「碰巧」能加载技能；一旦以 npm/git/字符串源分发，或将来把本仓打包成单包，未声明的资源会**静默不加载**（无报错、无诊断）。

## 考虑过的选项

- **A 声明驱动 + 共用一份发现实现（采纳，与 pi 的回退规则有意分叉，见 D1）**：脚本侧收敛出一个模块，sync（两条布局）、物化器、门禁都调它；只认声明、不取并集，未声明即视为不提供内嵌资源。
- **B 只按目录约定（现状的包布局）**：零改动，但字符串源下与 pi 行为不一致，且「有目录就该能用」的假设一换分发形态就破。
- **C 声明与目录约定取并集**：容错更好，但与 pi 不同构——门禁就再也判不出「未声明」这件事，等于放弃 D4。
- **D 顺手支持扩展 `registerCommand` 的 slash 命令**：不在本次范围——它随扩展代码加载，不需要安装到 `<target>/prompts/`。

## 决策

### D1 一份发现实现，只认声明、不回退目录约定

`scripts/lib/bundled-resources.mjs` 是插件自带资源的唯一发现实现。`pi.skills` / `pi.prompts` 有声明就只认声明（数组，支持 glob）；**该字段未声明 = 本插件不提供内嵌资源**（返回空）。sync、物化器、门禁三处只能调它，不另写扫描；**不得**把声明与目录约定取并集。

与 pi 的 `collectDefaultResources` 有意分叉：pi 对**对象源** package 在缺字段时逐类型回退 `skills/`、`prompts/` 目录约定，脚本侧不回退——否则运行期贡献式扩展（如 `org`，ADR-0042 D4）本应只在岗可见的技能会被 sync 装到全局。代价是「有目录未声明」的扩展在 sync 侧静默不装资源，由 D4 的 error 级门禁兜住（`lint:plugin` 报 `resources-undeclared`，不静默丢资源）。前提失效条件：pi 让字符串源与对象源统一为逐类型回退时重审本节。

### D2 平铺布局：技能与 prompt 模板都随扩展安装，同名 fail-fast

内嵌技能落到 `<target>/skills/<name>/`，内嵌 prompt 落到 `<target>/prompts/<name>.md`（`name` 含 `.md`，与顶层 `prompts/` 命名一致）。与顶层同类资源或另一扩展的同名资源撞名时 sync fail-fast（退出码非 0），不静默覆盖、不自动加命名空间前缀。内嵌资源名并入「受管资产」清单（ADR-0037），否则从目标移出后会按第三方资产永久保留。

### D3 包布局：内嵌资源随包落盘，catalog 清单由 D1 产出

包布局仍把整个单元目录拷进 `<namespace>/<id>/`，内嵌 skills/prompts 随包原样落盘；`catalog.json` 条目的 `skills` 清单改由 D1 的发现结果产出（认 `pi.skills` 声明，声明到非 `skills/` 目录也能被记录）。内嵌技能仍不得单独声明 `version`。

### D4 门禁：`lint:plugin` 第 5 组「资源声明」

`scripts/check-plugin-design.mjs` 的扩展单元必须满足：① 存在 `skills/` 或 `prompts/` 目录就必须在 `package.json` 声明对应的 `pi.skills` / `pi.prompts`（error；运行期贡献式同样要写 `[]` 显式关闭，门禁**不**做 `resources_discover` 之类的源码豁免）；② 声明了却找不到任何命中（error）；③ 内嵌技能 `SKILL.md` frontmatter 缺 `name` / `description`，或 frontmatter 解析失败（error）；④ prompt 文件名不合 kebab-case（error）、缺 frontmatter `description` 或解析失败（warn）；⑤ 内嵌资源与顶层或彼此撞名（error）。

### D5 prompt 约定

prompt 模板放 `extensions/<分类>/<扩展>/prompts/<命令名>.md`，文件名（去 `.md`）即 `/命令名`，须匹配 `^[a-z0-9][a-z0-9-]*$`；声明写法 `"prompts": ["./prompts"]`。

### D6 命令面撞名：`/` 命名面共享，门禁静态比对

技能走 `/skill:<name>` 命名空间，不与他人相撞；**prompt 模板（`/<stem>`）、扩展 `registerCommand` 的 name、内建 `/` 命令共用同一个命名面**，而 pi 只过滤内建命令（`builtinCommandNames`），模板与扩展命令同名时不互检、由展开顺序决定生效者。`lint:plugin` 第 6 组静态提取各扩展 `registerCommand` 的字面命令名（测试目录排除），与提示模板名、内建命令名（从 pi 自身模块读 `BUILTIN_SLASH_COMMANDS`，读不到就只比扩展命令）比对：撞名 error（`prompt-command-collision` / `command-name-conflict`）；动态拼接的命令名判不了，只 warn（`command-name-unresolved`）。

### D7 离线包清单收录内嵌资源

`scripts/offline/collect.mjs` 按 D1 同一份发现逻辑扫描 `user-install` 扩展，把内嵌 skills 并入 `manifest.skills`、内嵌 prompts 并入 `manifest.prompts`（重名进 `problems` 失败）；安装器连同剪枝（`managedPrompts`）。声明 `[]` 的运行期贡献式扩展（如 `org`）因此不进清单——离线机不再静默缺 `preset` / `pi-logger` / `review` / `worktree` / `custom-compaction` 的技能。

## 权衡

选择「只认声明、不回退目录约定」换来「门禁能判未声明」和「换分发形态不静默丢资源」，代价是扩展作者多写一行 `package.json` 声明——由一个 error 级门禁强制，属于一次性成本；同时与 pi 对象源的回退行为分叉（见 D1）。前提失效条件：若 pi 让字符串源与对象源行为统一（逐类型回退目录约定），D1 的「不回退 / 不取并集」与 D4 的① 都需重审。

## 后果

- 正向：插件自带技能与 prompt 在两条布局、两种 settings 源形态下都能被安装与加载；`org` 的漏声明已补齐；`prompts/` 从空转变成可下发的资源类型；`/` 命名面不再静默撞名；离线包不再漏装内嵌技能。
- 代价 / 已知限制：`registerCommand` 注册的 slash 命令本身不经过本机制安装（它随扩展代码走），只在 D6 里被静态比对；动态拼接的命令名判不了（只 warn）；顶层 `prompts/` 目录仍按 profile 白名单管理。
- 验证方式：`npm run lint:plugin` 报 `✓ 无违规`（含 `test/vitest/scripts/plugin-design-gate.test.ts`「资源声明门禁 / 命令面撞名门禁」用例）；`npx vitest run test/vitest/scripts/bundled-resources.test.ts test/vitest/scripts/offline-collect-manifest.test.ts`；`npm test`；用带 `prompts/` 的临时扩展跑 `--layout flat` 内联同步，目标里应出现 `prompts/<name>`（`<name>` 含 `.md`）与 `skills/<name>/SKILL.md`，重名时应退出码 1 并点名冲突方；`node scripts/offline/collect.mjs` 的 `manifest.skills` 应含 `preset` 等内嵌技能、不含 `org` 的在岗技能。
- 人判项：新增带资源的扩展后，检查 `package.json` 的 `pi.skills` / `pi.prompts` 是否与该扩展实际提供的目录一致——门禁只能判「声明缺失/空声明/撞名」，判不了「内容是否值得做成技能/提示」。
