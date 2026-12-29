# SPEC-0002: 每个插件与技能都能被单独取件，且自证版本与依赖

- 状态：active
- 日期：2026-11-26
- governed-by: ADR-0137 D1–D12
- 作用域：`extensions/`（manifest 与 README）、`skills/`（frontmatter 版本）、根 `package.json`、`scripts/`（物化器与门禁）、`docs/`

## 目标状态

本仓库的每一个分发单元（扩展、顶层技能）都能被单独取走：取走的是一段**自包含目录**，目录内自带其
`@zenone/*` 运行时依赖副本与一份 `catalog.json` 条目，脱离源码树后在**断网**机器上可直接被 pi 加载。
取件有三种落点（用户级 `settings.json`、项目级 vendor、U 盘导出），三者由**同一个物化器**产出。

同时，每个单元的版本可被独立管理并可被外部读到：扩展读 `package.json.version`，顶层技能读 `SKILL.md`
frontmatter 的 `version`，内嵌技能跟随宿主扩展；不存在第二处版本真相。仓库对外身份只有一个名字，由
`piBundle.namespace` 显式声明，落盘目录与 `settings.json` 声明按该名字成对存在。

## 约束与验收

| ID  | 约束（现在必须为真）                                                                          | 验收方式                                                                                                                                                                                                                                                                                                                       |
| --- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C1  | 每个分发单元目录内自带其全部 `@zenone/*` 依赖副本（真实拷贝，非链接）                         | `find <namespace 落盘根> -type l` 输出为空；对每个条目执行 `node -e "import.meta.resolve"` 等价的解析检查均指向条目内 `node_modules`                                                                                                                                                                                           |
| C2  | 副本化的共享包含剥掉 `pi` 字段（不被加载为扩展）                                              | `grep -r '"pi"' <namespace 落盘根>/*/node_modules/@zenone/*/package.json` 命中仅为宿主包自身；启动探针中 `/config` 只出现一次                                                                                                                                                                                                  |
| C3  | 落盘位置与 `settings.json` 声明成对，且不在自动发现目录下                                     | `node scripts/check-distribution.mjs --verify <target>` 退出码 0（目录数 == 本命名空间条目数；不存在 `<target>/extensions/<plugin>` 形态）                                                                                                                                                                                     |
| C4  | 同步与加载**不需要网络访问**（结构性证明，不是运行期实验）                                    | 四条断言各自可执行：① `find <namespace> -type l` 输出为空且 `package.json` 无 `file:` 依赖；② 包布局分支不出现 npm 安装调用（代码级回归用例）；③ 闭包缺失在物化时 fail-fast（缺任一副本即有单测命中）；④ pi 对本地包「不安装、不构建」的早退分支已核对，且列入 pi 版本升级核对清单。满足四条即视为断网可运行，不再要求断网实验 |
| C5  | catalog 与盘上内容一致，且能识别"同版本不同内容"                                              | `node scripts/check-distribution.mjs --verify-catalog <target>` 退出码 0；人为改动一个包内文件后该命令输出对应条目的 `drift`                                                                                                                                                                                                   |
| C6  | 依赖闭包完整：`pi.requires` 声明的运行时依赖都在产物内                                        | `node scripts/check-distribution.mjs --verify-deps <target>` 退出码 0；删掉一个被依赖项后该命令 fail 并点名缺失项                                                                                                                                                                                                              |
| C7  | 版本唯一：扩展取 `package.json.version`、顶层技能取 frontmatter `version`、内嵌技能无独立版本 | `node scripts/check-version-sources.mjs` 退出码 0；每个 `SKILL.md` 顶层技能有 `version`，每个内嵌技能没有                                                                                                                                                                                                                      |
| C8  | 同一共享库在各包副本中的版本一致                                                              | `node scripts/check-distribution.mjs --verify-catalog <target>` 对版本漂移 fail 并列出冲突包                                                                                                                                                                                                                                   |
| C9  | 导出白名单内的插件都有 README，且 8 节齐全、接口表与源码注册一致                              | `npm run lint:readme` 退出码 0                                                                                                                                                                                                                                                                                                 |
| C10 | 对外身份唯一且显式                                                                            | `node -p "require('./package.json').name"` == `node -p "require('./package.json').piBundle.namespace"` == 仓库目录名；全仓无残留旧名（`grep -rn <旧名> --include=*.json --include=*.md` 仅命中测试临时目录名）                                                                                                                 |
| C11 | 旧机制残留被清除：目标无根 `package.json` 的 `file:` 依赖、无 `node_modules/@zenone` 链接     | `node scripts/check-distribution.mjs --verify-legacy <target>` 退出码 0                                                                                                                                                                                                                                                        |
| C12 | 不出现同一插件的双加载（旧平铺副本 + 新包并存）                                               | 启动日志中不存在同一扩展/命令的 `:1`/`:2` 后缀；`node scripts/check-distribution.mjs --verify-legacy` 覆盖旧路径残留                                                                                                                                                                                                           |
| C13 | 现有质量基线未被破坏                                                                          | `npm run check`、`npm test` 全绿；`bash test/e2e/scripts/run-e2e.sh --ext <受影响项>` 语义级通过（仅退出码 0 不算）                                                                                                                                                                                                            |
| C14 | 观察面在两种落点下看到同一份清单（三源合并）                                                  | 资源树对「平铺布局」与「内容等价的包布局」显示相同的单元数量与名称；`packages[]` 的本地相对路径条目被解析（现状只解析 `npm:` 前缀）；同一 id 多来源只计一次；观察面不得只读 `extensions/` 目录推断清单                                                                                                                         |
| C15 | 每个分发单元的「安装设计」在源侧即可判定合规                                                  | `npm run lint:plugin` 退出码 0；判据覆盖身份（manifest 字段、被 import 的库必须 `piCopySafe`）、边界（无跨目录相对 import、无 `file:` 依赖、无 `dist/` 残留入口）、闭包（源码引用的每个 `@zenone/*` 都能在本仓解析到）                                                                                                         |

## 未达成项

spec 落地前如实记录（落地过程中逐条划掉）：

- C1–C2、C6、C8：物化器已落地（`scripts/lib/materialize.mjs`，含库副本剥 `pi` 字段与目录级 sha256），并有单测；**但尚未把默认 sync 切过去**（当前靠 `--layout package` 显式启用，flat 仍是默认）。默认切换属 C4 的前置。
- C3、C5、C11、C12：`scripts/check-distribution.mjs` 已落地（`--verify` / `--verify-catalog` / `--verify-deps` / `--verify-legacy`），**尚未在真实目标机上跑过**（迁移脚本 `scripts/migrate-to-package-layout.mjs` 默认只报告；显式 `--yes` 才移走已确认归属的旧扩展，完整副本保留在目标下的 `.package-layout-backup-*`，具体路径由脚本输出）。
- C4：`sync --layout package` 已不再调 npm install。按 2026-12 修订，C4 不再要求断网实验，改为四条结构性断言，**尚缺 ② 的代码级回归用例与 ④ 的 pi 版本升级核对项**（工单 09）。
- C14：已达成（2026-12-09）。三源合并（目录 ∪ `packages[]` 本地路径 ∪ `packages[]` `npm:`）、同 id 去重、相对路径按 settings 文件目录解析、`file://` 与 scoped `npm:@scope/pkg@v` 形态、同一命名空间共用一个来源标签（启动头按来源分组而非按单元膨胀）。用例：`test/vitest/extensions/resources-tree-scanner.test.ts`（10 例，含两布局渲染比对）。
- C15：已达成（2026-12-09；2026-12-14 扩至六组，见 ADR-0164）。`npm run lint:plugin`（`scripts/check-plugin-design.mjs`）覆盖身份/边界/闭包/可副本化/资源声明/命令面撞名六组；89 单元 0 违规，并已接入 CI 的 `config-compliance` job 与本地 `npm run check`。门禁自测：`test/vitest/scripts/plugin-design-gate.test.ts`（5 例初始四类违规 + 「资源声明门禁 / 命令面撞名门禁」用例，各类违规各命中）。
- C6：`org` 已声明 `pi.requires` 指向 `control`，导出缺失硬依赖会失败。README 中的运行时依赖说明仍未纳入机器校验。
- C7：已达成（`scripts/check-version-sources.mjs` + 22 个顶层技能 `version`）。
- C9：门禁与公式已落地（`lint:readme` + 基线棘轮），**基线已清零**（`scripts/plugin-readme-baseline.json` 的 `missing: []`，66 个单元全部通过 `npm run lint:readme`）；后续只剩「新增单元必须自带合规 README」的日常维护，基线不再提供缓冲。
- C13：`npm test` 全量通过（新增 materialize 单测 8 条），受影响项 e2e 未复跑。
- C10：已完成 —— 根 `package.json` 的 `name` 与 `piBundle.namespace` 已同值；子包锁文件的根身份随 manifest 更新。迁移识别旧包名的映射及其测试不作为当前分发身份。
- 工单 10：`offline.sh` 已消费 `catalog`（ADR-0174）：`pack` 用统一物化器产出 `<namespace>/` + `catalog.json`，安装器按 catalog 重建 `packages[]` 声明，旧平铺布局只做迁移接管；离线校验（探针/完整性/打包门禁）已接入物化包树。

## 非目标

- 不拆多仓（ADR-0137 选项 B）：`pi install git:…/<单插件>` 明确不支持，git 仅作整仓安装。
- 不做 npm 发布（ADR-0137 D9 的**发布白名单**）：发布流水线、changesets、registry 认证均不在本 spec 内。
- 不改 pi 自身机制：不引入符号链接、不要求 pi 支持子目录 git 源、不修改 `~/.pi/agent` 之外的宿主行为。
- 不重写各插件的设计文档：README 只做 8 节收敛，模型/算法细节仍留在 `docs/adr/`、界面细节留在 `docs/ui/`。
- 不为共享库副本增加一致性机制（如跨副本缓存失效）：ADR-0137 已将其列为已知边界。
- 不追求一次切换：允许新物化器与旧路径并存一个版本用于回退，但并存期间 C12 必须成立。

## 修订记录

- 分发体检接受 `--target DIR` 或单个位置参数 `DIR`；有发现时默认失败，`--report-only` 仅报告。独立导出不覆盖已有取件目录；重新导出使用新目录。使用前先复制到稳定的 agent 或项目目录，再登记相对路径，避免 Pi 引用仍在取件区的目录。导出前验证扩展 README。
- 双加载预检覆盖目标、与该目标相关的当前用户级 / 项目级目录及本地显式入口，包括本地包里实际启用的技能。诊断输出列出实际检查的目录；不会访问注册表，也不声称核对了其他项目或远程包。
- 包布局仅剪枝命名空间内的受管包；命名空间外的平铺主题和提示词不剪枝。
- `ui-decision` 已按用户裁定（2026-12-14）追认推广为 `user-install`：随默认 profile、离线整包与 `export:plugins --all` 分发；`project` profile 排除以保持互斥。SPEC-0003 C1–C4/C6–C7 的首批验收状态不受此变更影响。
