# 离线部署：把 pi + 本仓库插件体系带到无网 Linux

一条命令打包、一条命令安装。目标机：**无网络、无 sudo、2019 年前后的 Linux x64**。
决策与取舍见 [`ADR-0069`](adr/0069-offline-bundle-source-install-and-degradation.md)；
术语见 [`GLOSSARY.md`](../GLOSSARY.md)「离线部署（offline bundle）」。

---

## 1. 源机：打包（需要联网）

```bash
bash scripts/offline.sh pack --arch x64
```

产物在 `tmp/offline/`：

| 文件                                  | 作用                                                               | 必需     |
| ------------------------------------- | ------------------------------------------------------------------ | -------- |
| `pi-offline-<版本>-x64.tar.gz`        | 全部内容（运行时 / 仓库源码 / 第三方插件 / 原生包 / rg+fd / 配置） | 是       |
| `pi-offline-<版本>-x64.tar.gz.sha256` | 传输完整性校验                                                     | 强烈建议 |
| `install.sh`                          | 独立的离线安装器（不依赖仓库、不依赖 npm、不依赖网络）             | 是       |
| `README-安装说明.txt`                 | 一份最小说明                                                       | 可选     |

打包做了什么：

1. 复制 **pi 运行时**（版本钉仓库 `package.json` 的 devDependency；源机版本不一致会 fail-fast）
2. 复制 **仓库源码**（`extensions/` `skills/` `themes/` `prompts/`），
   并为 npm 包形态扩展补 `index.ts` 桥接（离线机不需要 `tsc`）；
   同时按扩展源码的 `@zenone/*` import 闭包补齐**纯库包**（如 `@zenone/pi-state`：不注册为扩展、只被
   `pi-config` / `permission-gate` import），否则目标机上 `@zenone` 链接会解析失败并级联拖垮安全栈
3. 复制 **依赖快照**（`~/.pi/agent/{node_modules,npm,git}`）
4. 复制 **配置**（`settings.json`、`extensions-data/`、内嵌技能、主题）
5. 下载 **linux 原生包**替换 darwin-only 依赖，并**实测每个包的 glibc 下限**
6. 下载 **rg / fd**（linux musl 静态），校验 ELF 头；`rg` 用上游发布的 `.sha256` 校验来源
   （`fd` 上游没有 per-asset 校验和 → 只记录实测 sha256；`--skip-verify` 可跳过校验，仅调试用）
7. 产出 manifest（bundle 版本、repo commit、pi 版本、逐包 glibc 下限、工具 sha256；
   `skills` / `prompts` 按 `pi.skills` / `pi.prompts` 声明收录**插件自带**的技能与 prompt
   模板，`"skills": []` 的运行期贡献式扩展如 `org` 不进清单——见 ADR-0164 D7）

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
也可以先 `scp` 到目标机再 `sha256sum` 核对。

> 目标机全程不需要网络，也不需要 sudo：所有写入都在 `$HOME` 下。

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

| 路径                                 | 内容                                                                               |
| ------------------------------------ | ---------------------------------------------------------------------------------- |
| `~/.local/share/pi-offline/runtime/` | pi 运行时（每次升级整体替换）                                                      |
| `~/.local/bin/pi`                    | 启动器（自动注入 `PI_OFFLINE=1` 与 `PI_CODING_AGENT_DIR`＝安装时的 agent 目录）    |
| `~/.pi/agent/`                       | agent 目录（扩展、技能、主题、配置、依赖）                                         |
| `~/.pi/agent/.deps-backup-<ts>/`     | 升级时被替换掉的既有依赖目录（`node_modules`/`npm`/`git`），保留可回滚，不参与运行 |
| `~/.bashrc`                          | 带 `# >>> pi-offline >>>` 标记的 PATH 块                                           |

### 安装器做了什么（按顺序）

1. 校验 sha256（不匹配直接拒绝，非零退出）
2. 环境检查：node ≥ 22.19、arch 是否匹配、磁盘 ≥ 3G、`$HOME` 可写、glibc 版本
3. 打印**原生包兼容性表**（哪个包在当前 glibc 下会降级）
4. 代码类（运行时 / 依赖 / 扩展 / `bin`）整体替换
5. 配置类（`extensions-data` / `settings.json` / `skills` / `themes` / `prompts`）**先备份再替换**
6. `auth.json` / `models.json` 与**历史缓存完全不读不写**
7. 加载探针：逐个 import 扩展、`require` 原生包、跑 `rg --version`/`fd --version`
8. 失败项隔离到 `~/.pi/agent/extensions-disabled/`（pi 仍能启动）

### 验收（安装器已自动做，也可人工复核）

```bash
pi --version                                   # 版本正确
cat ~/.pi/agent/load-report.json               # 看 extensionFailures / nativeFailures / disabled
cat ~/.pi/agent/installed-bundle.json          # 看装的是哪个 bundle、sha256、备份目录
ls ~/.pi/agent/extensions | wc -l              # 扩展数量
```

判定标准：

- `load-report.json` 的 `extensionFailures` 为空 → 全绿
- 非空时看 `disabled`：这些扩展**已被移出加载路径**，pi 不受影响；
  读 `reason` 判断是真坏了还是老 glibc 不兼容（**只有"入口导入失败"会自动隔离**）
- `nativeFailures` 里的项说明对应功能降级（例如 glibc 太老导致 `sharp` 不可用）——
  这类**只报告不隔离**，因为依赖方通常在运行期才 `require`，探针推不出"谁依赖它"，需人工核对
- 探针本身没跑完（安装日志里 `探针未完成`）→ 本次没有可加载性证据，`load-report.json` 不反映本次结果
- `load-report.json` 带 `runtimeError` → 探针判定**pi 运行时自身不可用**（bundle 与运行时布局不匹配，
  例如探针的 jiti 别名映射没跟上 pi 升版）。此时安装器**直接失败**（不会把扩展批量隔离——那等于静默
  下掉整个安全栈），按提示用匹配的 pi 版本重新打包。
- `installed-bundle.json` 的 `sha256` 是安装器**实测**的 bundle 哈希（与交付的 `.sha256` 一致），
  `migratedFrom: "legacy/manual"` 表示这次是把旧版 restore 布局/手工安装接管过来的

---

## 4. 升级（第二次送包）

拿新 bundle 重跑同一条命令即可：

```bash
bash install.sh pi-offline-<新版本>-x64.tar.gz
```

| 类别            | 路径                                                                                                         | 升级行为                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| 代码            | runtime、`extensions/`、`npm/`、`git/`、`node_modules/`、`bin/`                                              | 整包替换                                                                             |
| 配置            | `extensions-data/`、`settings.json`、`skills/`、`themes/`、`prompts/`                                        | 备份到 `~/.pi/agent/.config-backup-<时间戳>/` 后替换                                 |
| 凭据/模型       | `auth.json`、`models.json`                                                                                   | **完全保留**（仅首次安装且不存在时写占位）                                           |
| 历史/缓存       | `sessions/`、`state/`、`rewind/`、`ayu/`、`chat/`、`compact-backups/`、`fff/`、`cache/`、`web-search-cache/` | **不读不写**                                                                         |
| 已下架扩展      | 上次安装记录里有、新包里没有                                                                                 | 移到 `extensions-disabled/<name>.removed-<时间戳>`（不删除）                         |
| 已下架技能/主题 | 上次安装记录里有、新包里没有                                                                                 | 直接删除——但**前提是本次已成功备份**，所以一定能在 `.config-backup-<时间戳>/` 里捞回 |

- 想保留老配置 → 从备份目录捞；或直接回填：
    ```bash
    bash install.sh --restore-config <时间戳>
    ```
- 想跳过备份强制替换 → `--overwrite-config`
- 回退到上一版 → 拿上一版 bundle 重跑安装（`installed-bundle.json` 记着版本与 sha256）

---

## 4b. 从旧版迁移（0.7x / 旧 `restore` 布局）

2026-10 之前的 `offline.sh restore` 把运行时放在 `~/.local/share/pi-runtime`，用 `~/.local/bin/pi` 软链启动，
并在 `~/.pi/agent` 落一份快照。这样的机器**没有** `installed-bundle.json`，但**有**真实在用的配置。
新安装器把它识别为**迁移安装**（不是"全新安装"），因此：

| 项目                                                                          | 行为                                                                                                                                                    |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 配置（`settings.json` / `extensions-data` / `skills` / `themes` / `prompts`） | **先备份**到 `~/.pi/agent/.config-backup-<时间戳>/` 再替换；`installed-bundle.json` 记 `migratedFrom: legacy/manual`                                    |
| `~/.local/bin/pi`                                                             | 先移除旧软链再写新启动器（旧布局是软链，直接写会写穿到旧运行时里）                                                                                      |
| `~/.pi/agent/extensions/` 里的旧扩展                                          | **默认保留**，安装日志逐个列出"不属本包提供"的名字；确认不要了再加 `--prune-unknown-extensions` 移入 `extensions-disabled/`（不删除）                   |
| 旧运行时 `~/.local/share/pi-runtime/`                                         | 默认保留并提示体积；`--remove-legacy-runtime` 删除它，并**一并摘掉** `~/.local/bin` 下指向它的 `node`/`npm` 软链（否则会留下"能找到但执行失败"的 node） |
| 旧的第三方插件（`npm/` `git/` `node_modules/`）                               | 按 D8 整包替换；旧插件不在备份范围，需要保留请先在旧机器上自行备份                                                                                      |

推荐流程（先看清楚再动手）：

```bash
bash install.sh pi-offline-<版本>-x64.tar.gz --dry-run     # 只看计划：会备份什么、有多少旧扩展、旧运行时多大
bash install.sh pi-offline-<版本>-x64.tar.gz               # 正式迁移（配置已自动备份）
# 确认旧扩展/旧运行时都不要了：
bash install.sh pi-offline-<版本>-x64.tar.gz --prune-unknown-extensions --remove-legacy-runtime
```

> 迁移后 `pi --version` 必须等于 bundle 里钉的版本；若目标机 `~/.local/bin/node` 曾指向旧运行时，
> 加 `--remove-legacy-runtime` 会一并清理，避免残留悬空软链。

---

## 5. 模型接入（离线机自己配）

首次安装会写 `~/.pi/agent/models.json` 占位（Ollama 模板），升级**不会覆盖它**。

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
- 需要凭据的端点 → 用 `pi` 里的 `/login`，或设置对应环境变量；`auth.json` 从不进 bundle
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
| `Failed to load extension` 在 pi 日志里 | 该扩展已被隔离但仍被引用                         | 看 `load-report.json` 的 `disabled` 与 `reason`                                                            |
| 某个插件功能缺失                        | 原生包 glibc 不兼容                              | 看安装时的兼容性表 / `nativeFailures`                                                                      |
| 安装过程中断                            | 磁盘不足（解包峰值 ~2.5G）                       | 清理后重跑；`--prefix` 指向更大分区                                                                        |
| 安装日志提示"旧运行时目录仍在"          | 机器此前用旧版 restore 装过                      | 确认不再需要后加 `--remove-legacy-runtime`（顺带摘掉指向它的软链）                                         |
| 安装日志列出"不属本包提供的扩展"        | 旧版本遗留的扩展名                               | 看 `load-report.json`；确认不要了加 `--prune-unknown-extensions`                                           |
| `node` 能找到但执行报错                 | `~/.local/bin/node` 是指向已删旧运行时的悬空软链 | `rm ~/.local/bin/node`，或重跑安装加 `--remove-legacy-runtime`                                             |
| 目标机原有的第三方插件"不见了"          | 它们的旧目录已整体换成 bundle 快照               | 到 `~/.pi/agent/.deps-backup-<ts>/` 里找回（`manifest.json` 列了包名清单）；确认无需回滚后 `rm -rf` 该目录 |
| 某扩展加载正常但功能不生效              | 私有资源缺失（如 uv 的 `shims/`）                | `load-report.json` 的 `staticResourceFailures` 会点名；重跑安装修好                                        |
| 插件网页能打开但**完全没有样式**        | 打包时源机插件目录处于安装窗口，HTML 被截断      | `offline-verify.json` 会点名被截断的资源；重新 pack（先让 pi 空闲），本机无法自愈                          |

**依赖树完整性（`verify-offline.mjs`）**：`probe.mjs` 只能证明"能加载"——被**截断**的插件包加载一定成功
（入口完好），只会在用户触发具体功能时静默失效。所以安装流程末尾多跑一步 `verify-offline.mjs`，对
"单文件打包型 UI"（HTML 里藏 `<!--plannotator:packed-assets-->` 索引 + 资源原文的那种）逐个比对索引
声明的切片长度，结果落 `~/.pi/agent/offline-verify.json`，脚本本身装到 `$PREFIX/verify-offline.mjs`
可随时复查。典型受害场景：`pack` 时 pi 正在 `npm install` 某个插件（**就地写目录，没有原子交换**），
rsync 抓到半截 `review-editor.html` → 服务器 `slice()` 静默钳位、回 `200`+空 body，而 **CSS 恰好是
文件里最后一块** → 页面能开、有内容、零样式。`pack` 侧同样会用同一个脚本做**打包前门禁**（有截断则
直接 `die`），所以正常流程下这种包不会被产出来。可自证的有两类：① 索引里某个资源的切片长度对不上；
② 页面引用了 `/assets/…` 但 pack 索引整个不见了（拷贝只拿到 marker 之前的前缀 → 白屏）。
盲区：截断点落在首个 `/assets/` 引用之前（文件只剩前几 KB）时它无法自证。
退出码是契约：`0` 通过 / `1` 发现截断 / `2` 参数或环境错误 / `3` 脚本自身异常——后两者**不是**
“资源被截断”，否则崩溃会被误诊成要去重新 pack。

**依赖备份（`.deps-backup-<ts>/`）**：升级时目标机既有的 `node_modules` / `npm` / `git` 会被整体替换，
旧内容**移入**该目录而不是删除（ADR-0073），并在其 `manifest.json` 与 `installed-bundle.json` 的
`depsBackup` 字段留下"原路径 + 字节数 + 顶层包名清单"。它不参与运行、不自动清理——确认不需要回滚后
可以 `rm -rf ~/.pi/agent/.deps-backup-*`。

所有安装动作都留痕：

```bash
ls -t ~/.pi/agent/logs/offline-install-*.log | head -1   # 安装日志
node -p "require('$HOME/.pi/agent/load-report.json')"    # 加载报告
node -p "require('$HOME/.pi/agent/installed-bundle.json')" # 装的是哪个包
```

---

## 8. 目标机仿真（在源机上预演）

```bash
bash scripts/offline/e2e.sh                                  # 打包(local)+ 本机完整流程
bash scripts/offline/e2e.sh --bundle tmp/offline/xxx.tar.gz   # 针对已有包
```

覆盖内容（当前 58 条断言；本机全流程约 4~5 分钟——大头是复制 1.4G 依赖快照）：

- **全新安装**：探针 0 失败、`@zenone/*` 链接指向安装目录、`.bashrc` 标记块幂等
- **升级安装**：`models.json`/`auth.json` 字节不变、`sessions` 未被触碰、配置进备份、
  下架扩展进 `extensions-disabled/`、下架技能剪枝且**备份里能捞回**
- **陈旧报告**：预置一份"上次失败"的 `load-report.json`，断言本次不被它驱动（不误隔离扩展）
- **`--dry-run`**：退出码 0 且不写 `settings.json` / 启动器
- **sha256 不匹配**：安装必须失败，且失败原因明确
- **迁移（旧 restore 布局 / 0.7x）**：预置 `~/.local/share/pi-runtime` + 软链启动器 + 旧配置 + 旧扩展 →
  断言配置进备份、`settings.json` 被替换、`migratedFrom` 落库、启动器由软链变普通文件、
  默认保留旧扩展；再跑 `--prune-unknown-extensions --remove-legacy-runtime` 断言剪枝与清理
- **`--restore-config`**：回填后用户改动恢复
- **linux 包**：结构验证（在 macOS 上装 linux 包，`--no-probe`）——断言
  `*-darwin-*` 目录清零、linux 原生包落位、`rg`/`fd` 是 ELF、日志含 glibc 预检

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
- **配置以 bundle 为准**：离线机上改的 `settings.json` / `extensions-data` 升级后会被替换
  （备份可回填）——这是用户在 grilling 中明确选择的语义（ADR-0069 D8）。
- **bundle 与源机第三方插件版本强绑定**：升级插件版本必须重新 pack。
- **第三方插件是"活快照"**：`npm/` `git/` 直接 rsync 源机现状，`pack` 不会替你等 pi 空闲。打包前会跑
  `verify-offline.mjs` 断言文件没被截断，但它只覆盖"单文件打包型 UI"这类可自证的资源；最稳妥仍是在所有
  pi 会话空闲时 pack。
- **浏览器不在契约内**：`@plannotator/*` 的网页样式是 **Tailwind v4** 产物（大量 `oklch()` / `color-mix()` /
  `@property` / `@layer`），需要 Chrome ≥111、Safari ≥16.4、Firefox ≥128。内网/离线机器的老浏览器会让
  「页面能打开、JS 正常、整片没样式」——这与上一条的截断**症状相同但根因不同**，先用 `verify-offline.mjs`
  排除截断，再去升浏览器。
- **`--arch local`** 是给源机自测用的，不是交付物。
- **PDF 评审（`doc-review`）另需系统 poppler**：`pdftotext` 不在 bundle 里，缺它时该插件只支持
  markdown/文本评审，PDF 走优雅降级（抛中文提示，不崩）。要 PDF 评审请在目标机装
  `apt install poppler-utils` / `brew install poppler`（老 Linux 无 sudo 时由管理员预装）。

## 10. 脚本职责与改动要点（改脚本前必读）

本节是上面 1–9 节的**内部实现要点**：脚本职责切分、21 条改动陷阱、CI 覆盖边界。
决策见 [ADR-0069](../docs/adr/0069-offline-bundle-source-install-and-degradation.md)
（从本文件出发的相对路径；`AGENTS.md` 只留入口指针）。

```bash
# 源机（macOS，有网）打包 → 三个交付物在 tmp/offline/
bash scripts/offline.sh pack --arch x64            # 选项：--arch arm64 | --with-node | -o DIR

# 目标机（Linux，离线）：tar.gz + .sha256 + install.sh 拷到同一目录后
bash install.sh pi-offline-<版本>-x64.tar.gz

# 源机预演全流程（本机 4~5 分钟；CI offline-e2e job 阻塞；改 scripts/offline* 后必须先跑通）
bash scripts/offline/e2e.sh
```

**职责切分**：`scripts/offline.sh`（pack，源机、需联网）、`scripts/offline/collect.mjs`（清单）、
`scripts/offline/native-audit.mjs`（实测 glibc 下限）、`scripts/offline/install.sh`（随包分发的安装器，
**不依赖仓库**）、`scripts/offline/probe.mjs`（加载探针）、`scripts/offline/verify-offline.mjs`
（依赖树完整性，见下方第 21 条）、`scripts/offline/e2e.sh`（本机沙箱预演）。

**自动化保护**：CI `offline-e2e` job 每次 PR/push 跑本脚本（`--arch local`，无需网络，用最小 agent 目录 ~90s）；
`test/vitest/scripts/offline-collect-manifest.test.ts` 钉住 `@zenone/*` import 闭包不变量。
**边界**：CI 只覆盖 `--arch local` 流程——rg/fd 下载、原生包换血、`native-audit.mjs` 实测 glibc 下限
**都不在 CI 里**（需要联网 / Linux）。这几块只在实际交付的 x64 包路径上跑，发版前必须人工跑一次
`bash scripts/offline.sh pack --arch x64` + 目标机安装验证。

**要点（改脚本前先读）：**

1. **安装源是仓库源码**（ADR-0069 D1）：扩展/技能/主题从 `extensions/` 等目录取，不是 `~/.pi/agent` 快照；
   npm 包形态扩展（`pi.extensions` 只在 `dist/` 存在时有效）由 pack 补一个 `index.ts` 桥接，离线机不需要构建。
2. **离线模式**：安装器写的 `~/.local/bin/pi` 是 wrapper，默认 `export PI_OFFLINE=1`；已装的 npm/git 插件靠本地
   版本匹配（`satisfies()` 纯本地比较）正常加载。这也是**保留 settings.json `packages` 字段**而非清空的原因。
3. **备份判据看"目标侧有没有配置"，不看 `installed-bundle.json`**：旧版 `restore` 布局（0.7x 老机器）没有这个
   身份文件，若按它判"全新安装"会直接把 `settings.json`/`extensions-data` 覆盖掉且不备份。改这段务必保留
   "配置存在就备份"的语义。
4. **启动器写入前先 `rm -f "$BIN_DIR/pi"`**：旧布局里它是软链，`cat >` 会写穿到旧运行时、软链却仍指向旧运行时。
   `--remove-legacy-runtime` 删旧运行时前，还要摘掉 `$BIN_DIR` 下指向它的 `node`/`npm` 软链（否则留下悬空
   node，PATH 里"能找到但执行失败"）。
5. **tarball 的 sha256 只能由安装器实测写入**：它不可能在包内 `manifest.json` 里（tar 已封口，打包后再写永远
   进不了交付物）。sidecar `.sha256` 是唯一来源；缺 sidecar 要**大声告警**，不要假装校验过。
6. **下载内容要校验来源**：`rg` 用上游 `<asset>.sha256`、`node` 用 `SHASUMS256.txt`；镜像站（ghproxy/ghfast）
   只保证"下载得到"。`fd` 上游没有 per-asset 校验和 → 记实测 sha256 进 manifest 供追溯。
7. **失败隔离只覆盖"扩展入口导入失败"**：原生包失败（`nativeFailures`）只报告——依赖方通常运行期才
   `require`，探针推不出"谁依赖谁"，别在文档里承诺自动隔离。
8. **探针报告不得跨安装复用**：探针前 `rm -f load-report.json`，且只有 `PROBE_OK=ran` 才读它做隔离，
   否则"探针崩了 → 拿上次失败清单再禁用一遍扩展"。
9. **bash 3.2 兼容坑**：macOS 自带 bash 3.2 + `set -u` 下，① `local VAR` 分离声明后命令替换赋值可能丢值，
   一律用单行 `local VAR="$(...)"`；② `$VAR` 后紧跟中文全角标点（`（`/`）`/`，` 等，UTF-8 首字节 0xEF）
   会被吞进变量名报 unbound，**必须**写成 `${VAR}`。这条踩过两次（offline.sh 与 install.sh 都中过）。
10. **无 rsync 时的复制必须仍遵守 excludes**：退回到 `cp -R` 会把 `node_modules/.cache`、`*.log` 和指向源机
    的 `@zenone` 软链一起打进包；用 tar 管道（`--exclude`）保持与 rsync 同语义。
11. **原生包"换血"而非重编译**：pack 阶段按已装 darwin 版本 `npm pack` 对应 linux 变体，安装时删掉 darwin 副本
    并落位 linux 副本；node-pty 仅在本地有 `node:22-bookworm-slim` 时才在容器里编 N-API 预编译。
12. **模型**：离线机需在 `models.json` 配本地 provider（如 ollama `http://localhost:11434/v1`）；`auth.json`/
    `models.json` 升级时**不读不写**（只在首次安装缺失时写占位）。
13. **`@zenone/*` 纯库包必须按源码 import 闭包随包**（`collect.mjs`）：只按 profile 推导会漏掉纯库包——
    `@zenone/pi-state` 不在 `user-install.extensions` 里，却被 `pi-config` / `permission-gate` / `preset` 直接
    `import`。漏了它 → `pi-config` 加载失败 → 十几个扩展级联失败 → 探针把安全栈整批隔离（安装仍打印成功）。
    新增 `@zenone/*` 依赖时不用改清单（闭包自动推导），但要跑 `npm test` 里的 collect 不变量测试。
14. **探针必须复刻 pi 加载器的 jiti 别名**（`probe.mjs` 的 `piAliases`）：映射写死了 pi 的 `dist` 布局，
    布局一变（升版）→ 扩展一律解析失败。pack 前 `probe.mjs --preflight` 自检（源机就失败）；安装期探针
    以**退出码 2** 上报 `runtimeError`，安装器 `die` 而不是把扩展隔离掉（ADR-0069 D6）。
15. **跨扩展共享代码一律是本地包，不是裸目录**（ADR-0074）：扩展**不得**引用自身目录之外的仓库路径。
    历史上共享 TUI 辅助放在仓库根 `src/tui/`，靠 `../../src/tui/helpers.js` 相对路径引用——它只在
    "源树与安装树深度恰好相等"时成立，离线安装/项目级安装下会 `Cannot find module '../../src/tui/helpers.js'`
    并要求目标机手工补 `~/.pi/src/tui`（"目标机改写"）。现已收为 `@zenone/pi-tui-helpers` 本地包；
    `manifest.shared`、pack 的 `src/tui` 复制段、install.sh 的 shared 段**全部删除**。新增共享单元时：
    建 `extensions/meta/<pkg>/package.json`（`name: @zenone/<pkg>` + `exports`，**不写 `pi.extensions`**，
    否则会被当扩展加载），根 `package.json` 加 `file:` 依赖、`tsconfig.json` 加 paths——离线包的
    `@zenone/*` import 闭包会自动把它收进 bundle。
16. **扩展私有运行时资源留在扩展目录内**（ADR-0074 D3）：需要随扩展分发的脚本/模板（如 uv 的
    `shims/pip|pip3|python|python3|poetry`）放在扩展目录下，用 `dirname(import.meta.url)` + 子目录定位；
    **禁止** `dirname + '../..'` 跨出扩展目录——离线安装后该路径不存在，功能会静默失效而扩展照样加载成功。
17. **升级替换依赖目录时移入 deps-backup，不删除**（ADR-0073）：`install.sh` 的 `replace_dir` 对既有
    `~/.pi/agent/{node_modules,npm,git}` 执行 `mv` 到 `.deps-backup-<ts>/`（同盘 rename，零拷贝），
    并把字节数与顶层包名清单写进 `.deps-backup-<ts>/manifest.json` 与 `installed-bundle.json` 的
    `depsBackup` 字段。原因：目标机此前用官方 pi 装的第三方插件整体替换后会**永久消失**，且不在
    `CONFIG_ITEMS` 备份通道里。不要把 `npm`/`git` 塞进配置备份（代码 vs 配置两条通道不要混）。
18. **file ↔ dir 形态变更必须清理同名残留**（ADR-0074 D4）：`install.sh` 装目录型扩展时删除同名
    `.ts/.js/.mjs`，装单文件型时删除同名目录。否则 `uv.ts` 与 `uv/` 并存 → pi 加载同名扩展两次。
19. **探针必须能发现"私有资源缺失"**（`probe.mjs` 的 `staticResourceFailures`）：扩展加载成功不等于
    它能工作。探针对每个扩展静态检查 ① `dirname(import.meta.url)` + 字面量子路径是否真实存在
    ② 它 import 的 `@zenone/*` 是否已链接，失败即计入 `extensionFailures` 并被隔离。uv 的 shims
    曾经就是在"加载成功"的情况下静默失效的——加静态断言前探针报 0 失败。
20. **e2e 沙箱必须在仓库之外**：Node 解析裸模块会逐级上溯，沙箱在仓库内时缺失链接会被 `$REPO_ROOT/node_modules`
    掩盖（曾让 `@zenone/pi-state` 未打包一路 PASS）。空间不足用 `PI_OFFLINE_E2E_WORK` 指到大盘；
    脚本对 `/`、`$HOME`、仓库根及其祖先目录 fail-fast（它会 `rm -rf` 该目录）。
21. **依赖快照是"活快照"，打包/安装两端都要断言文件完整性**（2026-11）：`node_modules/` `npm/` `git/` 拷的是
    源机现状（rsync `-a`，无 rsync 时 tar 管道保 excludes，见第 10 条），而 pi 装插件是
    `npm install <specs> --prefix <installRoot>`（`dist/core/package-manager.js`）——**就地写目录，没有原子
    交换**。pack 落在某个插件的安装窗口里，bundle 就可能带一个**被截断的包**：入口完好、加载照常成功，只在
    用户触发具体功能时静默失效。最典型的受害形态是"单文件打包型 UI"——`<plaintext hidden><!--plannotator:packed-assets-->`
    这个 marker 之后跟一行索引 JSON，再接全部资源原文（`generated/packed-app.ts` 按
    `bundle.slice(dataAt+start, dataAt+end)` 切资源）：截断时切片**静默钳位**，回 `200` + 自洽
    `Content-Length`，既不 404 也不报错；plannotator 当前构建把 **CSS 排在最后一块**（`review-editor.html`
    与 `plannotator.html` 实测），于是表现成「网页能打开、内容正常、零样式」。别和另一条码路混淆：marker
    本身被截掉时 `openPackedApp` 走 `markerAt < 0` 分支，`/assets/*` 一律回 **404**（页面本体照发、无样式）。
    - **两个脚本分工不可互替**：`probe.mjs` 判「能否加载」，但它只 import `extensions/` 树的扩展入口（每
      个子进程 + 超时）；对 `agentDir/npm/node_modules` 只有一处用途——`nativeSpecs()` 的原生包 require
      测试（硬编码 7 个 npm 包 + `node_modules/tree-sitter-bash`）。第三方插件的入口与资源文件**都不在它
      判定范围内**。`verify-offline.mjs` 判「文件是否被截断」：扫 `npm/node_modules`、`node_modules`、
      `git`、`extensions` 四棵树，只认带 marker 的打包型 UI。截断落在**入口以外的资源**上时加载必然成功，所以探针全绿
      不代表能工作。
    - **退出码是契约**：`0` 通过 / `1` 发现截断 / `2` 参数或环境错 / `3` 脚本自身异常（`uncaughtException`
      单独捕获——node 默认的退 1 会和「发现截断」撞车）。`1` 只能表示发现截断，调用方不得把非 0/非 1 当
      截断，否则脚本崩溃会被误诊成"资源坏了，去重新 pack"。
    - **pack 侧 `die`、install 侧只 `warn`**：前者产物坏必须拦在出厂前；后者装完无法自愈（根因在打包侧），
      按 ADR-0069 D6「任何单项失败都不得让 pi 无法启动」只报告。**故意不自动禁用**——禁用只会让用户连页面
      都打不开，而坏包在目标机修不好。
    - **报告不得跨安装复用**：跑前先 `rm -f offline-verify.json`（与第 8 条同因），否则脚本崩溃时会把上一次
      的结论当成本次结论。
    - **已知盲区**：截断点落在首个 `/assets/…` 引用之前（文件只剩前几 KB）无法自证，只能人工看；散装
      `dist/*.css` 型 UI（不打包进单文件）完全不在判定范围内；浏览器也不在契约内——plannotator 的样式是
      **Tailwind v4** 产物（大量 `@property` / `color-mix()` / `oklch()`），官方要求 Chrome ≥111 /
      Safari ≥16.4 / Firefox ≥128，老浏览器会「页面能开、JS 正常、整片没样式」，与截断**症状相同但根因
      不同**：先跑 `verify-offline.mjs` 排除截断，再去升浏览器。
    - **回归保护**：`test/vitest/scripts/offline-verify-offline.test.ts`（误报与退出码语义）+ `e2e.sh` 的
      1e/1f 段（装进前缀、安装期跑过、注入截断后退 1 并点名、异常不得报通过、陈旧报告不得复用）。
