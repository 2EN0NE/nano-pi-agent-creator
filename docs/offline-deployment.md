# 离线部署：把 pi + 本仓库插件体系带到无网 Linux

一条命令打包、一条命令安装。目标机：**无网络、无 sudo、2019 年前后的 Linux x64**。
决策见 [`ADR-0174`](adr/0174-offline-bundle-package-layout.md)（物化包布局）与
[`ADR-0069`](adr/0069-offline-bundle-source-install-and-degradation.md)（失败隔离、运行时钉版本）；
术语见 [`GLOSSARY.md`](../GLOSSARY.md)「离线部署（offline bundle）」。

---

## 1. 源机：打包（需要联网）

```bash
bash scripts/offline.sh pack --arch x64
```

产物在 `tmp/offline/`：

| 文件                                  | 作用                                                                    | 必需     |
| ------------------------------------- | ----------------------------------------------------------------------- | -------- |
| `pi-offline-<版本>-x64.tar.gz`        | 物化插件包 / 运行时 / 第三方插件 / 原生包 / rg+fd / 可携带配置 + 主题源 | 是       |
| `pi-offline-<版本>-x64.tar.gz.sha256` | 传输完整性校验                                                          | 强烈建议 |
| `install.sh`                          | 独立的离线安装器（不依赖仓库、不依赖 npm、不依赖网络）                  | 是       |
| `README-安装说明.txt`                 | 一份最小说明                                                            | 可选     |

打包做了什么：

1. 复制 **pi 运行时**（版本钉仓库 `package.json` 的 devDependency；源机版本不一致会 fail-fast）
2. 用**统一物化器**（`scripts/lib/materialize.mjs`，ADR-0137 D11）按 `user-install` profile
   生成 `<payload>/<namespace>/<unit>` + `catalog.json`——这是目标机**唯一**的插件安装源；
   每个单元自带依赖闭包（`@zenone/*` 与非 peer 三方依赖副本，库副本剥 `pi` 字段）
3. 复制**主题源**（`themes/`，按受管清单交付；扩展内嵌技能与 prompt 随宿主包按声明发现，ADR-0164）
4. 复制**依赖快照**（`~/.pi/agent/{node_modules,npm,git}` 的第三方插件与共享依赖）
5. 生成**可携带配置**：`settings.json` 脱敏（剥内嵌密钥与机器本地键、去本地路径包声明）；
   `extensions-data/` 作用域化（只收已发布单元的顶层 `config.json`，排会话级
   `<sessionId>.json` / 备份 / 日志与历史子目录）
6. 下载 **linux 原生包**替换 darwin-only 依赖，并**实测每个包的 glibc 下限**；扫描范围覆盖依赖快照
   三棵树与**物化包内自带的依赖树**（排除临时目录与 pi 运行时内部）
7. 下载 **rg / fd**（linux musl 静态），校验 ELF 头；`rg` 用上游 `.sha256` 校验来源
8. 产出 manifest（`schemaVersion: 2`：bundle 版本、repo commit、pi 版本、namespace、catalog 哈希、
   逐单元版本/哈希/入口、主题、受管资产名、原生包与 glibc 下限、工具 sha256）
9. **打包侧门禁 fail-fast**：catalog↔manifest 一致性、无平铺受管源码、settings 无密钥且无本地路径声明、
   配置作用域合规、物化包与依赖树无截断资源——任一失败中止且不产出 tar

常用选项：

```bash
--arch arm64        # 目标机是 aarch64 时
--with-node         # 目标机没有 node 时，把 node 运行时也打进包（用 SHASUMS256.txt 校验来源）
-o DIR              # 指定产物目录（默认 tmp/offline）
--skip-verify       # 跳过下载内容的 sha256 校验（仅调试用）
```

---

## 2. 传输

把上面表格里的三个文件拷到目标机**同一目录**（U 盘 / scp / 内网均可）。
也可以先 `scp` 到目标机再 `sha256sum` 核对。目标机全程不需要网络，也不需要 sudo：所有写入都在 `$HOME` 下。

---

## 3. 目标机：安装

```bash
bash install.sh pi-offline-<版本>-x64.tar.gz
```

按提示新开终端（或 `source ~/.bashrc`），然后：

```bash
pi --version     # 应为 bundle 里钉住的版本
pi               # 正常启动
```

安装到这些位置（全部在 `$HOME` 下）：

| 路径                                 | 内容                                                                                         |
| ------------------------------------ | -------------------------------------------------------------------------------------------- |
| `~/.local/share/pi-offline/runtime/` | pi 运行时（每次升级整体替换）                                                                |
| `~/.local/bin/pi`                    | 启动器（自动注入 `PI_OFFLINE=1` 与 `PI_CODING_AGENT_DIR`＝安装时的 agent 目录）              |
| `~/.pi/agent/<namespace>/`           | **物化插件包**（每单元自包含 + `catalog.json`）——唯一受管插件加载路径                        |
| `~/.pi/agent/settings.json`          | 合并后的设置（`packages[]` 的本地声明按 catalog 精确重建）                                   |
| `~/.pi/agent/extensions/`            | 只保留**非本包**的第三方扩展（本仓受管扩展不在此处平铺）                                     |
| `~/.pi/agent/extensions-data/`       | 插件配置（默认合并：bundle 只补缺失的种子）                                                  |
| `~/.pi/agent/themes/`                | 主题                                                                                         |
| `~/.pi/agent/.config-backup-<ts>/`   | 升级/迁移时被替换的配置快照（`settings.json`/`extensions-data`/`skills`/`themes`/`prompts`） |
| `~/.pi/agent/.deps-backup-<ts>/`     | 升级时被替换掉的既有依赖目录与旧命名空间目录（可回滚，不参与运行）                           |
| `~/.pi/agent/.layout-backup-<ts>/`   | 迁移/剪枝时移出的旧平铺技能、prompt、下架主题（可回滚）                                      |
| `~/.bashrc`                          | 带 `# >>> pi-offline >>>` 标记的 PATH 块                                                     |

### 安装器做了什么（按顺序）

1. 校验 sha256（不匹配直接拒绝，非零退出）
2. 环境检查：node ≥ 22.19、arch 是否匹配、磁盘 ≥ 3G、`$HOME` 可写、glibc 版本
3. 打印**原生包兼容性表**（哪个包在当前 glibc 下会降级）
4. 代码类整体替换：运行时 / 依赖快照 / **物化插件包**（既有命名空间目录移入 deps-backup）
5. 配置**合并**：`settings.json` 目标机偏好优先、bundle 补缺，`packages[]` 按 catalog 重建；
   `extensions-data` 默认只在目标缺失时写入种子（`--overwrite-config` 改为以 bundle 为准）
6. **旧布局迁移**：受管平铺扩展移入 `extensions-disabled/`、受管平铺技能/prompt 移入
   `.layout-backup-<ts>/`、下架资产剪枝、旧 `@zenone` 软链与 agent 文件依赖清理（见 4b）
7. 主题安装；`auth.json` / `models.json` 与**历史缓存完全不读不写**
8. 加载探针：按 pi 的 packages 语义从 `<namespace>/` 加载每个单元（每单元独立子进程 + 超时），
   检查私有资源与单元内依赖闭包、单元版本、settings 声明与 catalog 双向一致（`packageIssues`），
   对原生包做 `require`，跑 `rg --version`/`fd --version`
9. 失败项按单元隔离到 `~/.pi/agent/extensions-disabled/<name>.<ts>`，并从 `settings.packages`
   移除对应声明（pi 仍能启动）
10. 依赖树完整性自检：扫描物化包与依赖树里单文件打包型 UI 的资源切片

### 验收（安装器已自动做，也可人工复核）

```bash
pi --version                                   # 版本正确
cat ~/.pi/agent/load-report.json               # extensionFailures / nativeFailures / packageIssues / disabled
cat ~/.pi/agent/installed-bundle.json          # bundle 版本、sha256、namespace、packages[]（逐单元版本）、备份目录
ls ~/.pi/agent/<namespace> | wc -l             # 物化单元数 + catalog
```

判定标准：

- `load-report.json` 的 `extensionFailures` 为空 → 全绿
- `packageIssues` 为空 → settings 声明与 catalog 一致（无悬空/缺失/版本不符）
- 非空时看 `disabled`：这些单元**已被移出加载路径**并从 `settings.packages` 去除，pi 不受影响；
  读 `reason` 判断是真坏了还是老 glibc 不兼容（**只有"入口导入失败"会自动隔离**）
- `nativeFailures` 里的项说明对应功能降级（例如 glibc 太老导致 `sharp` 不可用）——
  这类**只报告不隔离**，因为依赖方通常在运行期才 `require`
- 探针本身没跑完（安装日志里 `探针未完成`）→ 本次没有可加载性证据，`load-report.json` 不反映本次结果
- `load-report.json` 带 `runtimeError` → 探针判定**pi 运行时自身不可用**（bundle 与运行时布局不匹配，
  例如探针的 jiti 别名映射没跟上 pi 升版）。此时安装器**直接失败**（不会把扩展批量隔离），
  按提示用匹配的 pi 版本重新打包。
- `installed-bundle.json` 的 `sha256` 是安装器**实测**的 bundle 哈希（与交付的 `.sha256` 一致），
  `migratedFrom: "legacy/manual"` 表示这次是把旧版 restore 布局/手工安装接管过来的

---

## 4. 升级（第二次送包）

拿新 bundle 重跑同一条命令即可：

```bash
bash install.sh pi-offline-<新版本>-x64.tar.gz
```

| 类别            | 路径                                                                                                         | 升级行为                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| 代码            | runtime、`<namespace>/`、`npm/`、`git/`、`node_modules/`、`bin/`                                             | 整包替换（既有目录进 `.deps-backup-<ts>/`）                                                         |
| 配置            | `settings.json`、`extensions-data/`                                                                          | 备份到 `.config-backup-<ts>/` 后**合并**：目标机偏好优先、bundle 只补缺                             |
| 主题            | `themes/`                                                                                                    | 备份后按清单替换；下架主题剪枝                                                                      |
| 凭据/模型       | `auth.json`、`models.json`                                                                                   | **完全保留**（仅首次安装且不存在时写占位）                                                          |
| 历史/缓存       | `sessions/`、`state/`、`rewind/`、`ayu/`、`chat/`、`compact-backups/`、`fff/`、`cache/`、`web-search-cache/` | **不读不写**                                                                                        |
| 已下架扩展      | 上次安装记录里有、新包里没有                                                                                 | 移到 `extensions-disabled/<name>.removed-<ts>`（不删除）                                            |
| 已下架技能/主题 | 上次安装记录里有、新包里没有                                                                                 | 技能与下架主题移入 `.layout-backup-<ts>/`（不删除；可回滚，副本也可从 `.config-backup-<ts>/` 捞回） |

- 想保留老配置 → 默认已经保留（合并语义）；需要整份回填：`bash install.sh --restore-config <时间戳>`
- 想强制以 bundle 为准 → `--overwrite-config`
- 回退到上一版 → 拿上一版 bundle 重跑安装（`installed-bundle.json` 记着版本与 sha256）

---

## 4b. 从旧布局迁移（flat 平铺 / 旧 `restore` / 已有旧包布局）

旧机器有三种形态：0.7x 旧 `restore` 布局（无 `installed-bundle.json`）、flat 安装（本仓扩展平铺在
`extensions/`）、或已同步过 package 布局（`<namespace>/` 是旧代码）。安装器把它们统一接管为**单一加载路径**：

| 项目                                                                    | 行为                                                                                                             |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 受管平铺扩展（`extensions/<受管名>`）                                   | 移入 `extensions-disabled/<name>.migrated-<ts>`（不删除；否则与物化包双加载）                                    |
| 上一版受管但本次下架的扩展                                              | 移入 `extensions-disabled/<name>.removed-<ts>`                                                                   |
| 不属本包、也不在上一版受管清单里的扩展                                  | **默认保留**并逐个点名；确认不要了加 `--prune-unknown-extensions` 移入 `extensions-disabled/`（不删除）          |
| 受管平铺技能 / 下架技能 / 旧平铺 prompt / 下架主题                      | 移入 `.layout-backup-<ts>/`（可回滚）；不删用户自有技能                                                          |
| 既有 `<namespace>/`（旧包布局，含旧代码）                               | 整体移入 `.deps-backup-<ts>/<namespace>/` 再装新物化包（旧代码不让位就会与新包并存）                             |
| 旧 `@zenone/*` 顶层软链与 `agent/package.json` 的 `./extensions/*` 依赖 | 清理（软链 dangling 或指向平铺扩展；包布局下依赖副本在单元自身 `node_modules`）                                  |
| 配置（`settings.json` / `extensions-data`）                             | 先备份到 `.config-backup-<ts>/` 再合并（目标机偏好/既有配置保留；bundle 只补缺）                                 |
| 旧运行时 `~/.local/share/pi-runtime/`                                   | 默认保留并提示体积；`--remove-legacy-runtime` 删除它，并**一并摘掉** `~/.local/bin` 下指向它的 `node`/`npm` 软链 |

推荐流程（先看清楚再动手）：

```bash
bash install.sh pi-offline-<版本>-x64.tar.gz --dry-run     # 只看计划：会备份什么、有多少旧扩展、旧运行时多大
bash install.sh pi-offline-<版本>-x64.tar.gz               # 正式迁移（配置/旧包目录自动备份）
# 确认旧扩展/旧运行时都不要了：
bash install.sh pi-offline-<版本>-x64.tar.gz --prune-unknown-extensions --remove-legacy-runtime
```

> 迁移后 `pi --version` 必须等于 bundle 里钉的版本；若目标机 `~/.local/bin/node` 曾指向旧运行时，
> 加 `--remove-legacy-runtime` 会一并清理，避免残留悬空软链。

---

## 5. 模型接入（离线机自己配）

首次安装会写 `~/.pi/agent/models.json` 占位（Ollama 模板），升级**不会覆盖它**。
`settings.json` 的机器本地键（`defaultProvider`/`defaultModel`）不会随 bundle 带过去——目标机保留自己的选择。

```jsonc
{
	"$schema": "https://pi.dev/schemas/models.schema.json",
	"providers": {
		"ollama": {
			"baseUrl": "http://localhost:11434/v1",
			"api": "openai-completions",
			"apiKey": "ollama",
			"models": [{ "id": "qwen2.5-coder:7b" }],
		},
	},
}
```

- 同机部署了 Ollama / vLLM / 内网 OpenAI 兼容端点 → 改 `baseUrl` 即可
- 需要凭据的端点 → 用 `pi` 里的 `/login`，或设置对应环境变量；`auth.json` 从不进 bundle，
  内嵌在 settings 里的 provider 凭据也会在打包时剥离
- **bundle 不带模型权重**：模型文件体积与推理硬件是另一件事

---

## 6. 老 glibc：会降级什么

`pack` 会实测每个原生包的 glibc 下限并写进 manifest，安装时打印对照表。
本仓库当前实测（2026-10，linux x64）：

| 包                        | 要求          | 用途               | glibc 2.17（CentOS 7）     | glibc 2.27（Ubuntu 18.04） |
| ------------------------- | ------------- | ------------------ | -------------------------- | -------------------------- |
| `@yuuang/ffi-rs`          | ≥ 2.14        | pi-lens 等         | OK                         | OK                         |
| `@ast-grep/napi`          | ≥ 2.14        | pi-lens 结构化搜索 | OK                         | OK                         |
| `@mariozechner/clipboard` | ≥ 2.14        | 剪贴板             | OK                         | OK                         |
| `@img/sharp`              | ≥ 2.17        | 图像处理           | OK                         | OK                         |
| `@img/sharp-libvips`      | ≥ 2.25        | 图像处理           | 降级                       | OK                         |
| `@ff-labs/fff-bin`        | ≥ 2.30        | pi-fff 搜索        | 降级                       | 降级                       |
| `@ast-grep/cli`           | ≥ 2.34        | pi-lens CLI 模式   | 降级                       | 降级                       |
| `@amaster.ai/...ffmpeg`   | ≥ 2.35        | 视频生成           | 降级                       | 降级                       |
| `@typescript/typescript`  | 静态链接      | TS 原生工具        | OK                         | OK                         |
| `rg` / `fd`               | musl 静态     | grep/find 工具     | OK                         | OK                         |
| `node-pty`                | 需 Linux 编译 | plannotator 终端   | 取决于打包时是否编出预编译 | 同左                       |

「降级」= 该原生包 `require` 失败（`load-report.json` 的 `nativeFailures`），安装器**如实报告但不自动隔离**：
依赖它的插件可能在运行期才 `require`，探针无法可靠推断"谁依赖谁"。**其余插件正常工作**不受影响，
这也是 ADR-0069 D6 的硬要求：单项失败绝不拖垮 pi（自动隔离只针对"扩展入口导入失败"）。

> `node-pty` 上游没有提供 linux 预编译。pack 只在本机**已有** `node:22-bookworm-slim`
> 镜像时才在容器里编译出 N-API 二进制；否则标记为预期降级。

---

## 7. 排障

| 现象                                    | 原因                                             | 处理                                                                                                       |
| --------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `sha256 不匹配`                         | 传输损坏 / 不是同一批产物                        | 重新拷贝 tar.gz 与 `.sha256`                                                                               |
| `node 版本过低`                         | 目标机 node < 22.19                              | 升级 node；或打包时 `--with-node` + 安装加 `--use-bundled-node`                                            |
| `bundle 架构 x64 与本机 arm64 不一致`   | 打错架构                                         | 用 `--arch <本机>` 重打                                                                                    |
| `command not found: pi`                 | PATH 没生效                                      | 新开终端，或 `source ~/.bashrc`；标记块在 `~/.bashrc`                                                      |
| `Failed to load extension` 在 pi 日志里 | 该单元已被隔离但仍被引用                         | 看 `load-report.json` 的 `disabled` 与 `reason`；隔离时已从 `settings.packages` 去除声明                   |
| `packageIssues` 非空                    | settings 本地包声明与 catalog 不一致             | 检查 `settings.packages` 里的 `./<namespace>/*` 条目；重跑同一 bundle 会按 catalog 重建                    |
| 某个插件功能缺失                        | 原生包 glibc 不兼容                              | 看安装时的兼容性表 / `nativeFailures`                                                                      |
| 安装过程中断                            | 磁盘不足（解包峰值 ~2.5G）                       | 清理后重跑；`--prefix` 指向更大分区                                                                        |
| 安装日志提示"旧运行时目录仍在"          | 机器此前用旧版 restore 装过                      | 确认不再需要后加 `--remove-legacy-runtime`（顺带摘掉指向它的软链）                                         |
| 安装日志列出"不属本包提供的扩展"        | 旧版本遗留的第三方/未知扩展                      | 看 `load-report.json`；确认不要了加 `--prune-unknown-extensions`                                           |
| `node` 能找到但执行报错                 | `~/.local/bin/node` 是指向已删旧运行时的悬空软链 | `rm ~/.local/bin/node`，或重跑安装加 `--remove-legacy-runtime`                                             |
| 目标机原有的第三方插件"不见了"          | 它们的旧目录已整体换成 bundle 快照               | 到 `~/.pi/agent/.deps-backup-<ts>/` 里找回（`manifest.json` 列了包名清单）；确认无需回滚后 `rm -rf` 该目录 |
| 某扩展加载正常但功能不生效              | 私有资源缺失（如 uv 的 `shims/`）                | `load-report.json` 的 `staticResourceFailures` 会点名；重跑安装修好                                        |
| 升级后本机插件配置"变回默认"            | 误用了 `--overwrite-config`                      | 默认语义是合并（目标机优先）；从 `.config-backup-<ts>/` 用 `--restore-config` 回填                         |
| 插件网页能打开但**完全没有样式**        | 打包时源机插件目录处于安装窗口，HTML 被截断      | `offline-verify.json` 会点名被截断的资源；重新 pack（先让 pi 空闲），本机无法自愈                          |

**依赖树完整性（`verify-offline.mjs`）**：`probe.mjs` 只能证明"能加载"——被**截断**的插件包加载一定成功
（入口完好），只会在用户触发具体功能时静默失效。所以安装流程末尾多跑一步 `verify-offline.mjs`，对
"单文件打包型 UI"（HTML 里藏 `<!--plannotator:packed-assets-->` 索引 + 资源原文的那种）逐个比对索引
声明的切片长度，结果落 `~/.pi/agent/offline-verify.json`，脚本本身装到 `$PREFIX/verify-offline.mjs`
可随时复查。它自动纳入 `<agent>/` 下带 `catalog.json` 的命名空间目录，也可用 `--tree DIR` 追加扫描树
（打包门禁就是这么扫物化包与依赖树的）。退出码是契约：`0` 通过 / `1` 发现截断 / `2` 参数或环境错误 /
`3` 脚本自身异常——后两者**不是**"资源被截断"。

**依赖备份（`.deps-backup-<ts>/`）**：升级时目标机既有的 `node_modules` / `npm` / `git` 与
旧 `<namespace>/` 会被整体替换，旧内容**移入**该目录而不是删除（ADR-0073 / ADR-0174 D3），并在其
`manifest.json` 与 `installed-bundle.json` 的 `depsBackup` 字段留下"原路径 + 字节数 + 顶层包名清单"。
它不参与运行、不自动清理——确认不需要回滚后可以 `rm -rf ~/.pi/agent/.deps-backup-*`。

所有安装动作都留痕：

```bash
ls -t ~/.pi/agent/logs/offline-install-*.log | head -1   # 安装日志
node -p "require('$HOME/.pi/agent/load-report.json')"    # 加载报告
node -p "require('$HOME/.pi/agent/installed-bundle.json')" # 装的是哪个包（含逐单元版本）
```

---

## 8. 目标机仿真（在源机上预演）

```bash
bash scripts/offline/e2e.sh                                  # 打包(local)+ 本机完整流程
bash scripts/offline/e2e.sh --bundle tmp/offline/xxx.tar.gz   # 针对已有包
```

覆盖内容（当前 124 条断言；本机全流程约 4~5 分钟——大头是复制 1.4G 依赖快照）：

- **全新安装**：物化包 + catalog 落位、settings 声明与 loaded 单元一一对应且无悬空、无平铺扩展/
  顶层软链、探针 0 失败且 `packageIssues` 为空、`installed-bundle.json` schema v2（含单元版本与
  catalog 哈希）、主题 4 个、内嵌技能/顶层技能包可用、`extensions-data` 只含作用域化配置
- **载荷边界**：产物无平铺 `source/extensions`、无会话级配置覆盖、settings 无内嵌密钥与本地路径声明、
  pack 关键路径跑过门禁
- **升级安装**：`models.json`/`auth.json` 字节不变、`sessions` 未被触碰、目标机 preferences 与第三方
  npm 声明保留、陈旧/悬空命名空间声明被清掉、既有插件配置保留且缺失配置由 bundle 补种、
  下架扩展进 `extensions-disabled/`、下架技能剪枝且**备份里能捞回**
- **探针负例**：删掉私有 `shims/` → 报资源缺失；源码遍历失败 → 报失败；陈旧 `load-report` 不被复用
- **完整性自检**：装进前缀、安装期跑过；npm 树与**物化包树**里的截断都能退 1 并点名；异常不报「通过」
- **`--dry-run`**：退出码 0 且不写 `settings.json` / 启动器
- **sha256 不匹配**：安装必须失败，且失败原因明确
- **迁移（旧 restore 布局 / 0.7x）**：预置旧运行时 + 软链启动器 + 旧配置 + 旧扩展 →
  配置进备份、settings 合并保留用户键、`migratedFrom` 落库、启动器由软链变普通文件、
  默认保留旧扩展；再跑 `--prune-unknown-extensions --remove-legacy-runtime` 断言剪枝与清理
- **迁移（已有旧包布局 + 平铺残留）**：旧 `<namespace>/` 进 deps-backup、旧平铺扩展/技能移出
  加载路径（extensions-disabled / layout-backup）、settings 中该单元只声明一次、探针无悬空声明
- **`--restore-config`**：回填后用户改动恢复
- **linux 包**：结构验证（在 macOS 上装 linux 包，`--no-probe`）——断言整个 agent 目录（含物化包树）
  `*-darwin-*` 清零、linux 原生包落位、`rg`/`fd` 是 ELF、日志含 glibc 预检

> e2e 需要在本机复制/打包约 1.4G 的依赖快照。**CI 已纳入**（`offline-e2e` job，`--arch local`，无需网络，
> 最小 agent 目录约 90s；本机默认 4~5 分钟）：改动 `scripts/offline*` 后必须跑通它再交付
> （本机 `bash scripts/offline/e2e.sh` 等价）。
> 空间紧张时用 `PI_OFFLINE_E2E_WORK=<绝对路径>` 把沙箱搬到大盘（脚本会 `rm -rf` 该目录，故拒绝 `/`、
> `$HOME`、仓库根，以及它们的**祖先目录**；目录非空时会先打印将要清空的路径）；失败时沙箱保留并打印清理命令。

真实容器验证（需要能拉镜像）：

```bash
docker run --rm -it -v "$PWD/tmp/offline:/bundle:ro" -v "$PWD/tmp/home:/home/u" \
  -e HOME=/home/u node:22-bullseye bash -lc '
    cd /bundle && bash install.sh pi-offline-*-x64.tar.gz && /home/u/.local/bin/pi --version'
```

> 本机实测环境（macOS arm64）无法拉取镜像，因此 e2e 默认只跑到结构验证；
> 真实 ELF 执行结果以目标机 `load-report.json` 为准。

---

## 9. 已知边界

- **不含模型权重、不含 Ollama**：那是另一件事（体积与硬件）。
- **不含会话历史/回滚点**：目标是"在新机器上从配置开始用"，历史不带。
- **配置默认合并，不是替换**：目标机 `settings.json` 偏好与 `extensions-data` 既有插件配置默认保留；
  bundle 只补缺失的种子（`--overwrite-config` 才以 bundle 为准）。bundle 侧的内嵌密钥与机器本地键
  （`defaultProvider`/`defaultModel`）在打包时剥离。
- **bundle 与源机第三方插件版本强绑定**：升级插件版本必须重新 pack。
- **第三方插件是"活快照"**：`npm/` `git/` 直接拷贝源机现状，`pack` 不会替你等 pi 空闲。打包前会跑
  `verify-offline.mjs` 断言文件没被截断，但最稳妥仍是在所有 pi 会话空闲时 pack。
- **只打 `user-install` profile**：project-only 单元与 `project` 技能不进离线包（由 profile 决定）。
- **`~/.agents/skills` 上游技能不打包**（如 `code-review`/`tdd` 的英文上游），需另装。
- **浏览器不在契约内**：`@plannotator/*` 的网页样式是 **Tailwind v4** 产物，需要 Chrome ≥111、
  Safari ≥16.4、Firefox ≥128。内网/离线机器的老浏览器会让「页面能打开、JS 正常、整片没样式」——
  先用 `verify-offline.mjs` 排除截断，再去升浏览器。
- **`--arch local`** 是给源机自测用的，不是交付物。
- **PDF 评审（`review` 的文稿管线）另需系统 poppler**：`pdftotext` 不在 bundle 里；文稿评审已并入
  `review` 并随 `user-install` 进离线包，因此离线包内的 `review` 要支持 PDF 文稿评审时需在目标机预装 poppler。

## 10. 脚本职责与改动要点（改脚本前必读）

本节是上面 1–9 节的**内部实现要点**：脚本职责切分、改动陷阱、CI 覆盖边界。
决策见 [`ADR-0174`](adr/0174-offline-bundle-package-layout.md) 与
[`ADR-0069`](adr/0069-offline-bundle-source-install-and-degradation.md)。

```bash
# 源机（macOS，有网）打包 → 三个交付物在 tmp/offline/
bash scripts/offline.sh pack --arch x64            # 选项：--arch arm64 | --with-node | -o DIR

# 目标机（Linux，离线）：tar.gz + .sha256 + install.sh 拷到同一目录后
bash install.sh pi-offline-<版本>-x64.tar.gz

# 源机预演全流程（本机 4~5 分钟；CI offline-e2e job 阻塞；改 scripts/offline* 后必须先跑通）
bash scripts/offline/e2e.sh
```

**职责切分**：`scripts/offline.sh`（pack，源机、需联网）、`scripts/offline/collect.mjs`（解析 profile、
调用物化器、产出 manifest 骨架）、`scripts/offline/config-policy.mjs`（脱敏 / settings 合并 /
配置作用域 / 旧布局迁移；双模块 + CLI，随包分发）、`scripts/offline/pack-gate.mjs`（打包侧门禁）、
`scripts/offline/native-audit.mjs`（实测 glibc 下限）、`scripts/offline/install.sh`（随包分发的安装器，
**不依赖仓库**）、`scripts/offline/probe.mjs`（加载探针）、`scripts/offline/verify-offline.mjs`
（依赖树完整性）、`scripts/offline/e2e.sh`（本机沙箱预演）。

**自动化保护**：CI `offline-e2e` job 每次 PR/push 跑本脚本（`--arch local`，无需网络，用最小 agent 目录 ~90s）；
单测：`test/vitest/scripts/offline-collect-manifest.test.ts`（清单/闭包/主题/扫描范围不变量）、
`offline-config-policy.test.ts`（脱敏/合并/作用域/迁移）、`offline-pack-gate.test.ts`（门禁正负例）、
`offline-verify-offline.test.ts`（截断判据与退出码）。**边界**：CI 只覆盖 `--arch local` 流程——
rg/fd 下载、原生包换血、`native-audit.mjs` 实测 glibc 下限**都不在 CI 里**（需要联网 / Linux）。
发版前必须人工跑一次 `bash scripts/offline.sh pack --arch x64` + 目标机安装验证。

**要点（改脚本前先读）：**

1. **安装源 = 物化器产物（ADR-0174 D1 / ADR-0137 D11）**：`collect.mjs` 按 `user-install` profile
   调用 `scripts/lib/materialize.mjs` 生成 `<payload>/<namespace>/` + `catalog.json`；不要在
   `scripts/offline/` 里再写第二套 `@zenone` 闭包或桥接逻辑。清单 `schemaVersion: 2` 不再带平铺字段。
2. **目标机布局**：装 `<agent>/<namespace>/` + `settings.packages` 相对声明；**不得**把受管扩展平铺回
   `extensions/`、**不得**再建顶层 `@zenone/*` 软链（会让同一插件双加载；ADR-0137 已说明路径不同不去重）。
3. **迁移必须保证单次加载**：`config-policy.mjs` 的 `migrate-layout` 管三件事——平铺受管资产移出
   （`extensions-disabled/` 或 `.layout-backup-<ts>/`）、旧 `<namespace>/` 由 `replace_dir` 进
   `.deps-backup-<ts>/`、未知扩展默认保留只在 `--prune-unknown-extensions` 时移走。改它先跑迁移单测。
4. **配置语义是合并不是替换（ADR-0174 D4）**：`settings.json` 目标机偏好优先、bundle 补缺，
   `packages[]` 只按 catalog 精确重建本命名空间条目（去重、清悬空），第三方非本地声明按
   `source` 并集去重（目标机已有条目保留，bundle 有而目标机没有的补入——`deps/npm` 已装但不声明
   的插件永远不会被加载）；`extensions-data` 只收已发布单元的
   `config.json`（单元↔目录映射显式声明，如 `worktree→pi-worktree`、`_widget-wrangler→widget-wrangler`），
   会话级 `<sessionId>.json`、备份、日志/历史子目录与未发布插件目录不进包；安装默认只补缺失种子。
5. **脱敏是打包侧的硬边**：`sanitize-settings` 剥内嵌密钥（`apiKey`/`token`/`secret`/…）与机器本地键
   （`defaultProvider`/`defaultModel`），并去掉本地路径包声明；`pack-gate` 对最终产物复扫，残留即 fail。
6. **版本真相是 catalog**：`installed-bundle.json` schema v2 记录 `catalogSha256` 与逐单元版本/哈希；
   加载报告的 `packageIssues` 双向核对 settings 声明 ↔ catalog ↔ 盘上目录与版本。
7. **失败隔离按单元**：探针 `extensionFailures` 的 name 是单元 id；隔离 = 把
   `<agent>/<namespace>/<id>` 移入 `extensions-disabled/<id>.<ts>`，**并**从 `settings.packages`
   与 `<namespace>/catalog.json` 摘掉该条目（`config-policy.mjs isolate-units`；不摘 catalog，
   之后每次探针都会报「单元目录缺失/未在 settings.packages 声明」且 `ok=false`）。
   `installed-bundle.json` 记 `disabled` 与**盘上现装** catalog 的哈希。原生包失败
   （`nativeFailures`）仍只报告不隔离。
8. **报告不得跨安装复用**：探针/完整性检查前先删旧报告（`rm -f load-report.json` / `offline-verify.json`），
   且只有探针 `PROBE_OK=ran` 才读报告做隔离。`verify-offline` 退出码是契约：
   `0` 通过 / `1` 截断 / `2` 参数环境错 / `3` 自身异常，调用方不得把非 0/非 1 当截断。
9. **打包门禁 fail-fast**：`pack-gate.mjs` 检查 catalog↔manifest、catalog 哈希、条目/入口存在、无平铺源码、
   settings 无密钥/无本地声明、配置作用域、物化包与依赖树无截断；`pack` 在压缩前调用它，失败不产出 tar。
10. **主题通配符**：profile 的 `themes` 支持字符串 `'*'` 与列表（含 `'*'` 即为全选）——两种写法等价，
    新增通配形态记得同步 `collect.mjs` 与清单单测。
11. **原生包换血覆盖物化包树**：`collect.mjs` 扫描范围 = 依赖快照三棵树（`node_modules`/`npm`/`git`）+
    `<payload>/<namespace>/`，跳过 `tmp/` 与 pi 运行时内部 `node_modules`；manifest 的 `root` 是相对
    agent 目录的落点（如 `<namespace>/<unit>/node_modules`），安装器据此在目标机替换。
12. **bash 3.2 兼容坑**：macOS 自带 bash 3.2 + `set -u` 下，① 一律用单行 `local VAR="$(...)"`；
    ② `$VAR` 后紧跟中文全角标点（`（`/`）`/`，` 等，UTF-8 首字节 0xEF）会被吞进变量名报 unbound，
    **必须**写成 `${VAR}`——`offline.sh` 与 `install.sh` 都踩过多次。
13. **复制用 tar 管道**：`copy_tree` 统一走 tar 管道并保留 `--exclude` 语义；rsync 在受限沙箱下会因
    临时文件名（如 `.environments.*` 命中 `.env*` 保护规则）或 `.gitmodules` 写失败而中断。
14. **安装器日志用 FIFO 不用进程替代**：`exec > >(tee …)` 会打开 `/dev/fd`，受限沙箱里报
    `Operation not permitted`；用 `mkfifo` + 后台 `tee` 等价留痕且可移植。
15. **探针必须复刻 pi 加载器的 jiti 别名**（`probe.mjs` 的 `piAliases`）：映射写死了 pi 的 `dist` 布局，
    布局一变（升版）→ 扩展一律解析失败。pack 前 `probe.mjs --preflight` 自检（源机就失败）；安装期探针
    以**退出码 2** 上报 `runtimeError`，安装器 `die` 而不是把单元隔离掉（ADR-0069 D6）。
16. **私有资源留在单元目录内**（ADR-0074 D3）：`dirname(import.meta.url)` + 子目录定位；探针的
    `staticResourceFailures` 对每个单元检查私有资源目录与 `@zenone/*` 在**单元自身** `node_modules`
    里的可达性。
17. **升级替换依赖目录时移入 deps-backup，不删除**（ADR-0073 / ADR-0174 D3）：`replace_dir` 对既有
    `node_modules`/`npm`/`git`/`<namespace>` 执行 `mv` 到 `.deps-backup-<ts>/`（同盘 rename），
    并把字节数与顶层包名清单写进 `.deps-backup-<ts>/manifest.json` 与 `installed-bundle.json`。
18. **形态冲突不再出现（平铺已退役）**：旧 `uv.ts` 之类同名单文件/目录由 `migrate-layout` 移出加载路径；
    不要重新引入 `extensions/` 下的受管安装。
19. **e2e 沙箱必须在仓库之外**：Node 解析裸模块会逐级上溯，沙箱在仓库内时缺失链接会被
    `$REPO_ROOT/node_modules` 掩盖；脚本对 `/`、`$HOME`、仓库根及其祖先目录 fail-fast。
    打包产物也落在沙箱内（仓库内 tmp 会撞上受限沙箱对 `.env*`/`.git*` 的保护规则）。
20. **依赖快照是"活快照"，两端都要断言文件完整性（2026-11）**：pack 前对源机 agent 目录跑
    `verify-offline.mjs`，pack 门禁对物化包与依赖快照再跑一次；`verify-offline.mjs` 自动纳入带
    `catalog.json` 的命名空间目录并支持 `--tree DIR`。典型受害形态是"单文件打包型 UI"（HTML 藏
    `<!--plannotator:packed-assets-->` 索引 + 资源原文；截断时切片静默钳位 → 页面能开、零样式）。
21. **空间预算**：e2e 会先后安装多个 HOME 夹具，磁盘峰值 > 7G；空间紧张用
    `PI_OFFLINE_E2E_WORK=<大盘绝对路径>`，脚本在若干步骤后会清掉已用完的夹具 HOME。
