# ADR-0174: 离线包消费物化器产物：package 布局、迁移与配置合并

- 状态：accepted
- 日期：2026-12-18
- 关系：延伸 ADR-0137（自包含分发单元与统一物化器）、ADR-0164（内嵌资源随包声明）、ADR-0073（依赖备份）；**部分取代** ADR-0069 D1（安装源 = 仓库源码平铺）与 D8（配置备份后替换）的落地形态

## 背景

本机用户级插件安装早已迁到 **package 布局**（ADR-0137 D3）：`~/.pi/agent/<namespace>/<unit>/` 自包含目录、同目录 `catalog.json` 记录单元版本与哈希，`settings.json` 的 `packages[]` 以相对路径声明每个单元；平铺目录 `extensions/` 只剩第三方插件。

而离线包实现仍停在 **flat 布局**：`pack` 把仓库 `extensions/` 源码平铺进 bundle，`install.sh` 把它们装到 `<agent>/extensions/`、在 `<agent>/node_modules/@zenone/` 建软链，并把源机 `settings.json` **整份照搬**（里面恰好带着几十条 `./<namespace>/<unit>` 本地包声明），却从不安装 `<namespace>/` 目录。实测后果：

1. **静默幽灵声明**：pi 对不存在的本地包路径静默跳过（`package-manager.js` 的本地源解析），目标机 `settings.packages` 留着一批指向不存在目录的条目，`/packages` 与 `pi list` 显示坏条目；
2. **双加载**：若目标机已有 `<namespace>/`（来自旧同步或旧安装），bundle 的 `settings.json` 指向目标机**旧代码**的命名空间目录，同时安装器又把新代码平铺进 `extensions/`——pi 自动发现两处路径，同一插件被加载两次；安装器剪枝只看 `extensions/`，从不接管 `<namespace>/`；
3. **配置污染**：`extensions-data/` 整目录（实测 153MB、802 个文件，含会话级 `<sessionId>.json` 覆盖、历史实验数据、未打包插件目录）被原样打进包并整目录替换目标机配置——包括安全策略类配置；`settings.json` 整份覆盖源机的 `defaultProvider/defaultModel` 等机器绑定，且内嵌 provider 密钥会随 bundle 外泄（文档只承诺 `auth.json` 不进包）；
4. **版本不可观测**：flat 清单没有单元版本，目标机回答不了"装的是哪个版本的哪个插件"；
5. **主题漏包**：profile 写 `themes: ['*']`（列表）被当字面量，4 个主题全部不进受管清单。

## 考虑过的选项

- **选项 A（采纳）**：`pack` 直接消费统一物化器（`scripts/lib/materialize.mjs`，ADR-0137 D11）的产物——`<namespace>/<unit>` + `catalog.json`；目标机安装命名空间目录并按其重建 `packages[]` 声明。旧布局只做**迁移接管**（移出加载路径、可回滚），不留双轨。
- **选项 B（否决）**：保留 flat 安装，只在 `pack` 时剥离 `settings.json` 里 `./<namespace>/*` 条目并清理目标机旧目录。治标：依赖闭包、版本可观测、单例纪律（库副本剥 `pi` 字段）仍靠第二套闭包实现，违反 ADR-0137 D11「物化器唯一入口」。
- **选项 C（否决）**：维持两套布局长期并存（flat 与 package 按目标机选择）。双加载与配置分叉的根源，且 e2e 要覆盖笛卡尔积。

## 决策

### D1 离线包安装源 = 物化器产物（catalog 为唯一产物契约）

`pack` 按 `user-install` profile 选中扩展与顶层技能单元，调用与同步/导出**同一份**物化器生成 `<payload>/<namespace>/` 与 `catalog.json`；bundle 不再携带平铺扩展/技能源码，target 侧也不再运行第二套闭包实现。主题仍从仓库主题目录按受管清单交付；prompt 模板全部随宿主包按包清单加载（ADR-0164）。

判据：安装清单与盘上 `catalog.json` 一一对应（id/kind/version/sha256）；产物中不存在 `source/extensions`。

### D2 目标机布局与声明：命名空间目录 + `settings.packages` 相对声明

安装器把 `<namespace>/` 整体装到 `<agent>/<namespace>/`（既有目录进 deps-backup），并按 catalog 的 loaded 单元精确重建 `settings.json` 的本地包声明；不再平铺 `extensions/` / `skills/` / `prompts/`，不再建 `@zenone/*` 顶层软链与 agent 文件依赖。加载探针按 pi 的 packages 解析语义从命名空间目录加载，并双向校验「声明 ↔ catalog ↔ 盘上目录」。

判据：`settings.packages` 里本命名空间条目数等于 catalog loaded 单元数且每个路径真实存在；`extensions/` 无本仓受管扩展；探针 `packageIssues` 为空。

### D3 旧布局迁移：移出加载路径、可回滚、默认不删未知资产

安装器识别并接管：受管平铺扩展（迁入 `extensions-disabled/`）、受管技能/prompt（移入 `.layout-backup-<ts>/`）、上一版受管但下架资产（剪枝并可从 `.config-backup-<ts>/` 或布局备份捞回）、既有 `<namespace>/` 旧目录（进 `.deps-backup-<ts>/`）、旧的 `@zenone` 软链与 `package.json` 文件依赖（清理）。**不属本包、也不在上一版受管清单里的扩展默认保留**并点名，`--prune-unknown-extensions` 才移入 `extensions-disabled/`。

判据：迁移后同一单元只由物化包加载一次；旧文件夹具与旧包布局夹具的 e2e「单次加载」断言为真，且备份目录可恢复被移走资产。

### D4 配置语义：settings 合并（目标优先）、凭据脱敏、插件配置作用域化

- `settings.json` 不再整份照搬：打包侧剥掉内嵌凭据（密钥类键）与机器本地键（`defaultProvider`/`defaultModel`），只保留非本地源的 `packages` 声明；安装侧合并为「目标机偏好优先 + bundle 补缺」，`packages` 去重并只按 catalog 重建本命名空间条目，第三方 npm 包声明保留。
- `extensions-data/` 只收**已发布单元**对应目录的顶层 `config.json`（单元↔目录映射显式声明，如 `worktree→pi-worktree`）；会话级 `<sessionId>.json`、备份、日志/流数据与历史子目录一律不进包。安装默认只在目标缺失时写入种子（不覆盖目标机既有插件配置，尤其安全策略类），`--overwrite-config` 整目录替换、`--restore-config` 回填备份。
- `auth.json` / `models.json` 仍完全不读不写。

判据：产物 settings 无密钥字段；无会话级配置文件；升级后目标机偏好与第三方声明保持原值；既有插件配置默认不被覆盖。

### D5 版本与观测：以 catalog 为真相

`installed-bundle.json` 升 schema v2，记录 `namespace`、`catalogSha256` 与每个单元的版本/哈希；加载报告记录解析路径、单元版本、`packageIssues`（悬空/缺失声明）；完整性校验自动纳入带 `catalog.json` 的命名空间目录并支持打包门禁显式追加扫描树。

判据：`installed-bundle.packages` 与 catalog 一致；`load-report.packageIssues` 为空且能被篡改用例点名。

### D6 原生包换血覆盖物化包依赖树

darwin-only 原生包扫描与 glibc 审计的根覆盖物化包内自带的依赖副本与共享依赖快照三棵树；排除临时目录与 pi 运行时内部 `node_modules`。安装时在命名空间内完成 darwin 删除 / linux 落位。

判据：linux 结构安装后整个 agent 目录（含 `<namespace>/`）无 `*-darwin-*` 残留。

### D7 打包侧门禁 fail-fast

`pack` 在压缩前跑独立门禁：catalog↔manifest 一致性、catalog 哈希、目标条目与入口存在、无平铺受管源码、settings 无密钥且无本地路径声明、extensions-data 作用域合规、物化包与依赖树无截断资源。任一失败中止打包且不产出 tar。

判据：负例（篡改 catalog、缺单元、密钥、本地声明、截断）全部非零退出并点名原因。

## 权衡

选择「安装源=物化器产物」放弃的是：不再支持把 `extensions/` 平铺作为受管交付形态（旧目标机必须走迁移），bundle 需要自带每单元依赖副本（体积变大，但由物化器统一裁剪与哈希）。前提失效条件：pi 改变本地包语义（如开始为本地包安装依赖）或物化器产品契约（ADR-0137 D7）变更时，D1/D2 需重新核对；`settings.json` 若新增机器绑定或凭据承载键，D4 的脱敏规则需同步扩展（门禁会因残留密钥失败，属可见失败）。

## 后果

- 正向：离线包与本机安装同一套布局/同一份物化器；幽灵声明、双加载、配置覆盖与密钥外泄四类危害结构性消除；单元版本可观测。
- 代价 / 已知限制：离线包仍需在打包前让 pi 空闲（依赖快照是活快照，由 verify-offline 兜底）；`--overwrite-config` 仍是有损操作（语义是强制以 bundle 为准）；project-only 单元仍不进离线包（由 profile 决定）。
- 验证方式：`npm test`（清单不变量、配置策略、打包门禁、完整性自检）；`bash scripts/offline/e2e.sh`（全新安装/升级/旧平铺迁移/旧包布局迁移/回填/负例矩阵）；发版前人工跑一次 `bash scripts/offline.sh pack --arch x64` 与目标机安装验收。日志/报告检查位置：`~/.pi/agent/logs/offline-install-<ts>.log`、`load-report.json`、`installed-bundle.json`、`offline-verify.json`。
- 人判项：迁移是否清掉了旧平铺残留，以 `extensions/` 只剩第三方资产、`load-report.packageIssues` 为空且备份目录可恢复为判断依据；若未来出现不在映射表里的配置目录别名，需要显式补映射（scope 阶段会跳过并计入 skipped，门禁保证未映射目录不进包）。
- 修订记录：2026-12-18 首次实现落地（工单 01–11）；ADR-0069 D1/D8 的落地形态由本 ADR D1–D4 取代（失败隔离、运行时钉版本、离线模式等其余决策不变）。
