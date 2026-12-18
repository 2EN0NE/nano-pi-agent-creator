# ADR-0137: 自包含插件包、统一物化器与按需取件

- 状态：proposed
- 日期：2026-11-26
- 关系：延伸 ADR-0022（内嵌技能随扩展分发）、ADR-0069（离线包）；部分取代 GLOSSARY「本地包」条目中「仅经 `file:` 依赖解析」的单一形态定义；离线包已按 ADR-0174 消费本物化器产物（命名空间目录 + catalog + `packages[]` 声明）
- ⚠️ **部分被修订**（2026-12-11，[ADR-0151](0151-windows-portability-baseline.md) `D1`）：**修订记录**里「`DEMO:<name>` 保留为命令行选择名」作废——冒号是 NTFS 保留字符，源目录带冒号会让整个仓库在 Windows 上无法 `git checkout`。选择名与落盘名现已统一为 `demo-<name>`，`DEMO:` 只作剪除旧目标副本的迁移垫片保留（`materialize.mjs` 的 `extensionInstallId()`、`sync-profiles.yaml` 的 `retiredAssets.extensions`）。「落盘 ID 不得含冒号」这条结论不变，被修订的只是"源目录可以带冒号"。
- 涉及路径：`extensions/`（manifest）、`skills/`（frontmatter）、`scripts/sync-to-local-pi.ts`、`scripts/offline/`、`scripts/lib/`、根 `package.json`

## 背景

本仓库此前对外只有一个交付面：整仓。根 `package.json` 的 `pi` 清单把 `./extensions` 整目录声明为扩展集合，
于是「别人只用其中一个插件 / 一个技能」没有任何机制支持——要么整仓装，要么手工拷贝文件。

三条可核查的事实说明现状不成立：

1. **git 源安装实测失败**。`pi install git:<repo>` 的做法是整仓 `git clone` 后在仓根跑 `npm install`（`dist/core/package-manager.js` 的 `installGit`），而根 `package.json` 有 `prepare: husky`（devDependency 被 `--omit=dev` 省略 → `exit 127`），且共享库以 `file:` 挂在 **devDependencies** 上（`--omit=dev` 不装 → `node_modules/@zenone` 不存在 → 大量 `import '@zenone/pi-logger'` 解析失败）。实测一次干净的 `git clone` + `npm install --omit=dev` 即复现。
2. **分发单元已具备拆分前置条件，但缺 manifest**：`extensions/` 下的分发单元中约六成没有 `package.json`；已有 manifest 里约三分之一声明的是本仓并不产出的 `./dist/index.js`，另有若干带上游残留元数据与 `private: true`。同时全仓**没有**跨扩展目录的相对 import——共享一律走 `@zenone/*` 包名。也就是说缺口在清单与身份，不在目录结构。
3. **目标的真实约束是离线，不是 npm**。本仓库的主要去向是无网环境（ADR-0069），那里不存在 registry。pi 对本地路径源的处理是**只记路径、不安装依赖、不构建**（`package-manager.js` 三处 `parsed.type === "local"` 分支直接 return），因此离线可用的原子分发单位是**目录**，且依赖必须**随目录到场**。

同时，pi 侧的四个机制事实支撑本决策（升级前需重新核对）：

- 本地包不自带依赖解析 → 自包含必须靠包内 `node_modules` 副本（node 从文件位置向上查找）。
- 资源收集按**路径**去重（`addResource` 以 path 为 key、先到先得），所以「同一插件两种形态并存」会因路径不同而**双加载**。
- 技能 frontmatter 只读 `description` / `name` / `disable-model-invocation`，用 `yaml.parse` 直接解析，**未知键静默忽略**。
- `packages[]` 支持按资源类型收窄（`[]` 为空集、`!pattern`、`+path`），`--dry-run` 类操作可由工具自行实现。

上游同类项目的做法（供对照，非依据）：`mattpocock/skills` 用**单一仓库版本** + changesets，CHANGELOG 按技能名引用，并用 `sync-plugin-version --check` 与 `check-frontmatter` 两个门禁保证一致；`vercel-labs/skills` 是 CLI + registry，版本等于 CLI 包版本。**两者都不做技能级版本**——因为它们的分发单位是整包/registry 快照；我们的约束不同：插件与技能都必须能被单独取件并在脱离原目录后自证版本。

## 考虑过的选项

- **选项 A（采纳）：单仓 + 自包含包 + 统一物化器**。`extensions/` 仍是唯一源码树，每个分发单元补 manifest，物化器把「选中项 + 依赖闭包」拷贝成自包含目录并写 `catalog.json`；同一物化器同时服务本机同步与离线导出。

- **选项 B：拆多仓（polyrepo）**。否决——它是让 `pi install git:…/<单插件>` 成立的唯一路径，但代价是把共享库版本矩阵摊到几十个仓、把现有测试集与门禁复制多份，日常「改一个共享库 + 三个插件」变成跨仓接力。收益（git 单插件安装）与离线主轴无关。

- **选项 C：保持单包，用 `packages[].extensions` 收窄**。否决——机制上确实能「装了整包只启用几个」，但版本永远是一个，直接放弃「每个插件独立版本管理」这一总命题。

- **选项 D：共享库用符号链接而非副本**。否决——链接在 U 盘、压缩包解出、跨平台拷贝、权限受限环境里都会断；且它让"包内容"不再等于"目录内容"，sha256 契约失效。

- **选项 E：每个技能一个 `package.json`**。否决——技能是纯文本目录，为一行版本号引入一份清单会产生「manifest 说 1.2.0、正文已改」的双真相；frontmatter 已能承载且 pi 静默忽略。

- **选项 F：npm 联邦（每插件一个 npm 包）+ 离线另建一套**。否决为**主轴**，但保留为**正交分发面**——npm 面解决「有网的人一键装」，离线面解决「无网的人按需取件」，两者共用同一份 manifest 与 catalog，不必二选一。

## 决策

### D1 分发单元 = 自包含目录

一个可被单独取走的单元必须是**目录**（单文件扩展先被包装成目录），且目录内自带其全部 `@zenone/*` 运行时依赖副本（真实拷贝，不用链接）。判据：把该目录整体拷到任意机器、在无网条件下 `pi` 能加载它并完成首次运行，不需要任何安装步骤。

### D2 统一身份与命名空间必须显式声明

仓库对外身份是**一个**名字：根 `package.json.name`、落盘命名空间、仓库名同值，并在根 `package.json` 顶层自有键 `piBundle.namespace` 显式写出（不放进 `pi` 清单，避免占用 pi 的命名空间）。判据：任何工具**不得**从 git remote、目录名或 `pi` 清单推导命名空间——离线副本常常没有 `.git`，推导必然随机失效。

### D3 落盘位置与声明成对

插件落在 `<target>/<namespace>/<plugin>/`，并在同目标的 `settings.json` 的 `packages[]` 里以**相对路径**声明；**不得**落在 pi 的自动发现目录（`extensions/`）下。判据：目标机上 `pi list` 能看到该包；`settings.json` 中本命名空间的条目与盘上目录一一对应。

### D4 单例纪律：库副本剥 `pi` 字段

凡作为**副本**进入某插件 `node_modules` 的共享包，一律剥掉 `pi` 字段（含 `extensions` / `skills`），使其只能被 `import`、不可能被当作扩展加载；共享包自身作为独立包安装时才保留入口。判据：启动后由共享包注册的命令（如 `/config`）只出现一次；`py`/`pi` 侧加载清单中不出现来自副本的扩展条目。

### D5 双模式版本模型

- 扩展：版本 = 源 `package.json.version`。
- 顶层技能：版本 = `SKILL.md` frontmatter 的 `version`（pi 忽略该键，本仓工具链消费）。
- 内嵌技能（扩展目录内 `skills/`）：**不单独设版本**，跟随宿主扩展。

catalog 以 `versionSource: "package" | "frontmatter"` 标注口径。判据：不存在「同一技能两个版本号」或「扩展一个版本、其内嵌技能另一个版本」。

**版本号不承担新鲜度职责**（2026-12 修订）：副本化之后，「共享库改了一行 → N 个宿主内的副本过期」这一失效模式若靠人工 bump 下游版本号来发现，实际必然退化成不 bump。因此把职责切开：

- **版本号**只服务「对外发布白名单」那一小撮单元，用于对外标示；
- **新鲜度**的唯一真相是 catalog 条目的**目录级 sha256**：源侧任何改动都会让对应条目 `drift`，由 `--verify-catalog` 报出，由同步动作整体重新物化消解。

判据：改共享库一行、不动任何版本号 → `--verify-catalog` 必须报出全部受影响宿主条目 drift，一次同步后全部消解。

### D6 依赖分两类，来源不同

- `runtimeRequires`（运行时需要一个**被加载的扩展**）：由作者在源 `package.json` 的 `pi.requires` 显式声明，工具校验其目标必须也在本次产物内，否则 fail。
- `libraries`（import 依赖）：由 `@zenone/*` import 闭包自动推导，无需声明。

判据：不存在「工具推导出的运行时依赖」；缺 `pi.requires` 的插件进不了导出白名单。

### D7 catalog 是唯一产物契约

`<namespace>/catalog.json` 由工具**全量重写**、人只读，含 `schema` / `namespace` / `source{commit,dirty,packageVersion}` / `target` / `items[]`（`id,kind,loaded,version,versionSource,sourceName,entry,skills,runtimeRequires,libraries,sha256,bytes`，可选 `drift`）。`sha256` 为**目录级**（包内文件按相对路径排序后逐项哈希再聚合）。判据：同名同版本但内容不同 → 被识别（`drift`），不同包内同一共享库版本不一致 → fail。

### D8 受管包与剪枝

受管包 = 「目录」∩「settings 条目」，缺一即残留，两者一起删。剪枝只在**本命名空间内**生效。判据：删除一个插件后，目录、settings 条目、catalog 条目三者同时消失，且不触碰其它命名空间与第三方包。

### D9 两个白名单必须分开

- **导出白名单**（catalog 可列举）：机制性判据，manifest + README + `requires` 完整即可入，目标是**全部**分发单元。
- **npm 发布白名单**（对外挂牌）：成熟度判断，少量，另行决定。

判据：任何"是否可被取件"的判断只引用前者；不得用发布白名单去限制 catalog。

### D10 README 是取件门槛，接口表禁止手写

每个导出白名单内的插件必须有 README，8 节固定模板（定位 / 安装 / 接口 / 配置 / 可观测性 / 已知边界 / 依赖与版本 / 相关 ADR），其中接口表（工具、命令、快捷键、flag）由 `scripts/extract-extension-docs.ts` 的提取结果生成，不得手写。判据：`npm run lint:readme` 通过；README 中出现的工具/命令名均能在源码注册处 grep 到。

### D11 物化器唯一入口

本机同步与离线导出**共用同一个物化器**（`sync` 与 `export` 只是落点与 `catalog.target.kind` 不同）。实现用 `.mjs`，以便离线路径用 `node` 直接执行、不依赖 `tsx`。判据：修一处闭包/哈希/剥字段逻辑，两侧同时生效；不存在第二份 `@zenone` 闭包实现。

### D12 同步不得依赖网络

`sync` 到目标目录的过程**不执行 `npm install`、不访问 registry**，也不在目标留下「根 `package.json` + `node_modules/@zenone` 链接」这类需要后续安装的状态。判据：包布局分支上不存在任何 npm 安装调用（代码级断言，见 SPEC-0002 C4），且目标目录内不存在 `file:` 依赖声明。

### D13 可副本化（copy-safe）是共享库的准入性质

D1 的真实代价是「同一个库在同一进程里可能有多份实例」。今天扁平安装下 `pi-config` 只有**一个**模块实例、一份配置缓存；切成自包含后 N 个宿主各带一份，缓存发散与写句柄竞争**不会报错，只会静默给出旧值或撕裂行**——这是本决策唯一会引入的正确性回退，不能只记录、必须约束。

一条库要允许被拷贝进宿主，必须满足：

- 不持有**进程级可变单例**：配置缓存必须可失效（按 mtime 校验或不缓存），不得假设「本实例写入后别的实例能看见」；
- 不长期持有**文件句柄**：日志/流水一律追加写，不留常驻写流；
- 不独占 `globalThis` 键：跨插件状态一律走既有的 `globalThis.__xApi` 弱桥接（它本来就是为「同一进程多个插件各自成包」设计的），不走模块级单例共享。

准入方式：库在源 `package.json` 声明 `piCopySafe: true`；**未声明者物化器拒绝拷贝**（不是警告）。验收方式是**双实例用例**：同一进程内加载两份副本，行为必须与只有一份相同。

判据：`pi-config` 的 A 实例写入后 B 实例立即读到新值；`pi-logger` 两份实例的日志不丢行、单行不被切碎；`pi-journal` 并发追加不丢事件。三库之外新增任何「会被 import 且会被拷贝」的库，同样适用。

## 权衡

选择「单仓 + 目录自包含 + 统一物化器」，放弃了三项：一是 git 单插件安装（必须整仓）；二是磁盘与启动扫描的经济性（同一共享库在 N 个插件内各存一份）；三是「一份代码只有一个实例」的天然保证（改由 D4 的纪律 + D7 的断言来守）。

这个选择在以下前提下失效，届时须重开决策：

- pi 改变本地包语义（例如开始为本地包安装依赖）——D1/D12 的前提消失。
- pi 技能 frontmatter 开始**拒绝**未知键——D5 的载体必须换（退到 package.json）。
- pi 资源去重改为按包名而非路径——D3 的「不进自动发现目录」约束可放宽，但双加载风险需重评。
- npm 侧出现"单个插件 npm 包也能离线安装"的标准做法——D12 与选项 F 的分工需重排。

## 后果

- 正向：别人可以只取一个插件或一个技能，且拿到的目录自证版本、自证依赖、可校验完整性；同步不再需要网络；版本管理从"整仓一个号"变成"每单元一个号"；README 从"各自发挥"变成门槛。
- 代价 / 已知限制：磁盘重复（每个插件各带一份共享库）；共享库副本的多实例（配置缓存各一份，跨副本不一致窗口存在）；物化器是一次真实重构，需要旧路径并存一个版本做回退。
- 已知边界：`pi-config` 的配置缓存是实例级而非全局，多副本时存在不一致窗口；本决策不为此增加复杂度，只记录。
- 验证方式：见 SPEC-0002 的约束与验收表（断网同步、settings↔目录↔catalog 三方一致、`/config` 只注册一次、共享库版本一致、`lint:readme`）。仅"无报错/退出码 0"不算通过。
- 人判项：判断"某插件是否可被单独取走"时，以「目录自包含 + `pi.requires` 完整」为准，不以"本机能跑"为准——后者在源机上必然为真（共享库由仓库根解析）。

## 修订记录

- D6 补充：`org` 的在岗功能依赖 `control` 提供的 socket，写入 `pi.requires`。可降级的桥接（如 permission-gate→notify）写入 `pi.requiresOptional`，只提示，不参与硬依赖校验。
- D3/D4 补充：`DEMO:<name>` 保留为命令行选择名，落盘 ID 使用 `demo-<name>`，避免 U 盘文件系统拒绝冒号；含旧冒号 ID 的试验产物请在空目标重新生成。独立导出的纯库保留 catalog 条目，但不需要 settings 声明；其 manifest 显式声明空的 `pi.extensions`，避免 Pi 把包目录误认成扩展。嵌入消费者的库副本仍完全剥掉 `pi` 字段。
- D7 补充：catalog 使用 `runtimeRequires`，产物哈希覆盖包内依赖；顶层技能落在 `skill-<name>/skills/<name>/`，与同名扩展分开。schema 3 将文件执行位纳入哈希；schema 1/2 产物需在空目标重新生成。顶层 `source` 表示本次物化来源；条目 `source` 表示其实际物化来源，增量同步时保留。没有条目来源的早期 catalog 不可反推，保留条目的 `source` 记为 `null`。
- D1 修订（2026-12）：原文字只要求自带 `@zenone/*` 副本，与实现不符——`materialize.mjs` 的 vendor 逻辑已把非 peer 的 registry 三方依赖一并拷入并在缺失时抛错。按**实现**修文字（反过来会把 permission-gate 一类离线必炸的单元判为合规），闭包定义扩为「`@zenone` 库闭包 ∪ 非 peer 三方依赖」，peer 一律不 vendor。
- D5 修订（2026-12）：**版本号不再承担新鲜度职责**。副本化后「共享库改一行 → N 个宿主副本过期」若靠 bump 下游版本号发现，实际必然退化为不 bump。版本号只服务对外发布白名单；新鲜度唯一真相是 catalog 目录级 sha256，源侧改动由 `--verify-catalog` 报 drift、由同步整体重新物化消解。
- D13 新增（2026-12）：可副本化（`piCopySafe`）成为共享库准入性质，未声明者物化器拒绝拷贝，验收方式是双实例用例。理由是 D1 的代价（多实例）在今天扁平安装下不存在、切换后必现，且表现为静默错值而非报错。
- **D3/D4 补充（2026-12，被 [ADR-0151](0151-windows-portability-baseline.md) `D1` 修订）**：上一条「`DEMO:<name>` 保留为命令行选择名」作废——冒号是 NTFS 保留字符，源目录含冒号会让整个仓库在 Windows 上无法 `git checkout`。选择名与落盘名已统一为 `demo-<name>`；`DEMO:` 仅作为剪掉旧目标副本的迁移垫片存在（`materialize.mjs` 的 `extensionInstallId()`、`sync-profiles.yaml` 的 `retiredAssets.extensions`）。「落盘不用冒号」这条结论本身不变，被修订的是"源目录可以带冒号"。
