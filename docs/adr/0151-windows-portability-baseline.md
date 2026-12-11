# ADR-0151: Windows 可检出性基线与 POSIX 依赖边界

- 状态：accepted
- 日期：2026-12-11
- 关系：修订 [ADR-0137](0137-self-contained-plugin-packages.md) `D3/D4` 补充条第一句（`DEMO:<name>` 作为选择名的做法作废）；延伸 [ADR-0069](0069-offline-bundle-source-install-and-degradation.md)（离线只服务 Linux）的平台边界说明
- 术语：可检出性（checkout-ability）、junction、opener

## 背景

**观测到的事实**（不是推测）：

1. 三个源目录名含冒号（`extensions/context/DEMO:input-transform-streaming`、`extensions/context/DEMO:prompt-customizer`、`extensions/tui/DEMO:catch-the-fox`）。`:` 在 NTFS 上是 Alternate Data Stream 分隔符，受 Win32 文件 API 拒绝。后果不是"某功能不可用"，而是 **`git clone` / `git checkout` 直接报 `invalid path`，整个工作区建不起来**。
2. 仓库没有 `.gitattributes`，而 `.prettierrc` 固定 `endOfLine: "lf"`。Windows 上 `git` 默认 `core.autocrlf=true` → 检出即 CRLF → `prettier --check` 全仓报红，`npm run check` 与 husky `pre-commit` 双双失败；`.sh` / husky hook 的 shebang 变成 `bash\r`（bad interpreter）。
3. `package.json` 的 `test` / `test:watch` / `test:ci` 用 `TZ=UTC vitest ...` 前缀——环境变量前缀是 POSIX shell 语法，在 `cmd.exe` / PowerShell 下不是合法命令，`npm test` 直接报错。
4. `scripts/lib/package-manager.ts` 用 `symlinkSync(..., 'dir')` 建 `node_modules/@zenone/*` 链接。Windows 上 `'dir'` 创建的是**真符号链接**，需要 Developer Mode 或 `SeCreateSymbolicLinkPrivilege`，否则 `EPERM`——而 `sync` 每次都会修链接漂移，等于 Windows 用户跑不通 `sync`。
5. `extensions/tui/files/actions.ts` 与 `extensions/meta/worktree/lib/handlers.ts` 把「非 macOS」等同于「Linux」，opener 写死 `xdg-open`。Windows 上该命令不存在，`/files` 的打开/揭示与 worktree 的 Warp 开新标签是**死功能**（只弹一条失败）。
6. 上游 pi 1.8 已为 Windows 的 Git Bash 专门做了 `commandTransport: "env"` 分支（见 [ADR-0126](0126-pi-base-1-6-render-readonly.md) 的基座核查记录），说明 pi 本身视 Windows 为受支持平台；本仓跟上了基座却没有任何平台声明。
7. 仓库**在别处已经意识到**这个约束：`scripts/lib/materialize.mjs` 的 `localId()` 已在拦截 Windows 保留名与尾随点、ADR-0137 已规定落盘 ID 用 `demo-<name>`。也就是说同一约束只落实在"导出产物"侧，源仓库侧从未落实。
8. 已核查为**无问题**的事实（避免后人重复排查）：不存在大小写冲突路径、不存在 Win32 保留名（`CON`/`PRN`/`AUX`/`NUL`/`COM1-9`/`LPT1-9`）、除冒号外无非法字符（`? * < > | " \`）、无尾随点/空格、无控制字符；`process.env.HOME` 的用法都有 `|| homedir()` 兜底。

## 考虑过的选项

- **选项 A（采纳）：源仓库侧彻底去掉冒号，保留归一化垫片。**
  目录统一为 `demo-*`，`DEMO:` 只作为历史垫片留在 `extensionInstallId()` 与 `retiredAssets` 里，用于剪掉旧目标里的 `DEMO:*` 副本。

- **选项 B：保留 `DEMO:` 做"演示标记"，只在导出时改名。**
  被否决——ADR-0137 已走这条路，但它只解决产物，不解决 clone。演示标记是分类信息，不该靠文件名里的非法字符表达；`demo-` 前缀同样可读。

- **选项 C：把 `DEMO:` 换成别的合法标记（如 `_DEMO_`、`demo.`）。**
  被否决——`demo-` 与 `materialize.mjs` 既有的 `extensionInstallId` 映射、`LEGACY_PACKAGE_NAMES` 天然对齐，换别的标记要同时改两套归一化，收益为零。

- **选项 D：用 `.gitattributes` 之外的手段处理 CRLF（如要求 Windows 用户手动 `git config core.autocrlf false`）。**
  被否决——依赖每个使用者本地配置，新 clone 默认就错；且这类"只在 Windows 复现"的问题无法靠 CI（仅 `ubuntu-latest`）发现，必须写进仓库。

- **选项 E：把 e2e 的 bash 脚本重写成 Node，以支持 Windows 原生。**
  被否决（当前不做）——`test/e2e/scripts/` 与 100+ 个 `smoke.test.sh` 是本仓主要的验证资产，重写风险远大于收益；且其中大量依赖 POSIX 语义（`ln -sf` 造 pi shim、`/tmp` 沙箱、`chmod +x` 造 mock 二进制）。改为**声明边界**而不是假装支持。

- **选项 F：加 `package.json` 的 `os` 字段排除 Windows。**
  被否决——`os` 会让 `npm install` 直接失败，等于放弃平台；而本 ADR 的立场是"能 clone、能跑 vitest 与 sync，e2e/offline 有明确边界"。

## 决策

### D1 源仓库路径必须能被 NTFS 检出

任何纳入版本管理的路径都不得包含 Win32 非法字符（`< > : " | ? *`）、尾随点/空格、控制字符，也不得使用 Win32 保留设备名（`CON`/`PRN`/`AUX`/`NUL`/`COM1-9`/`LPT1-9`，忽略大小写，含带扩展名形式）。

判据：Windows 上 `git clone` + `git checkout` 成功且工作树完整；`git ls-files` 全量路径对上述规则零命中。目录名的**业务标记**不得借用文件系统非法字符（`DEMO:` 这种写法即违反本条）。

### D2 行尾由仓库声明，不依赖使用者本地 git 配置

仓库根必须存在 `.gitattributes`，默认 `* text=auto eol=lf`；Shell / 解释器脚本（`*.sh`、`.husky/*`、无扩展名的 shim）显式 `eol=lf`；Windows 批处理（`*.bat`/`*.cmd`/`*.ps1`）显式 `eol=crlf`；二进制资产标记 `binary`。

判据：`git ls-files --eol` 中工作树行尾不含 `crlf`/`mixed`（`*.bat`/`*.cmd`/`*.ps1` 除外）；把 `.gitattributes` 加进一个 `core.autocrlf=true` 的 Windows 检出后，`npm run format:check` 通过。

### D3 `npm scripts` 不得包含 POSIX shell 语法

环境变量赋值前缀（`FOO=bar cmd`）、`bash script.sh` 之外的 shell 特性、管道与重定向，不得出现在**跨平台构建目标**的脚本里。同一语义若有配置文件注入点，以配置文件为准。

判据：在 Windows `cmd.exe` 下 `npm test`、`npm run format:check`、`npm run typecheck`、`npm run lint*` 均能启动；`TZ` 的注入点在 `vitest.config.ts` 的 `test.env`（唯一来源）。

### D4 Windows 上本地包链接用 junction，不用目录符号链接

`node_modules/@zenone/*` → 源目录的链接在 `process.platform === 'win32'` 时必须使用 `fs.symlinkSync(target, path, 'junction')`，禁止 `'dir'`。junction 目标必须为绝对路径。

判据：无 Developer Mode 的普通 Windows 账户执行 `npm run sync -- --profile project`，`node_modules/@zenone/pi-config` 等链接建立成功且 `require.resolve` 可解析；`sync` 第二次运行不报链接修复失败。

### D5 平台 opener 必须显式分支，不得把"非 macOS"等同于 Linux

启动外部程序（打开文件、在文件管理器中揭示、打开 URL）必须覆盖 `darwin` / `win32` / 其余三分支。Windows 侧的 opener 为 `rundll32 url.dll,FileProtocolHandler`（不经过 shell，避免元字符注入；与 pi 自身 `openBrowser` 一致）；"在文件管理器中揭示"用 `explorer /select,"<path>"`，两条硬约束：

- **引号必须只包路径本身**（`/select,"C:\…\a.md"`），不能是 `/select,C:\…`——explorer 只认前者，否则会打开「文档」而不是选中目标。
- **必须以 verbatim 语义下发**：`pi.exec`（`spawn(..., { shell: false })`）不暴露 `windowsVerbatimArguments`，Node 会给含空格或引号的参数整体加引号、并把内部 `"` 转义成 `\"`，而 shell32 不做反斜杠转义 → `/select,"<path>"` 到不了 explorer。因此揭示路径改走 `spawnSync('explorer', [...], { windowsVerbatimArguments: true })`。
- **不得以退出码判失败**（explorer 成功也返回 1），但 `spawn` 自身失败（`ENOENT` 等）必须报错，退出码非 0 至少 `log.warn` 留痕。

判据：`process.platform` 的每个分支都有可走通的命令；`win32` 分支以 `windowsVerbatimArguments: true` 下发 `/select,"<path>"`（单测钉住该选项与参数），退出码非 0 不打扰用户但有日志，spawn 失败走错误提示。

### D6 平台支持边界必须明示，不得静默降级

**规则**：每条 Windows 不可用或只能部分可用的能力，要么给出可见提示，要么在 [`docs/platform-support.md`](../platform-support.md) 的边界表里登记——"没有提示 + 没有登记"即违反本条。

**具体名单与计数不写在本 ADR**：它们随测试文件增删、插件上下架而漂移。本 ADR 只定**能力分级**，权威副本是那张表。

| 能力                                                                               | Windows 承诺                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `git clone` / checkout、`npm install`                                              | **完全支持**                                                                                                                                                                                                                                                                                                 |
| `npm test`（vitest 层）、`format:check`、`typecheck`、`lint*`                      | **支持，但有例外**：少量用例依赖 POSIX shell（需 Git Bash 在 `PATH`，或硬编码 `/bin/sh`、`/bin/bash`）或符号链接特权（建**文件**链接、**断链**，或未指定类型而落成 `'dir'` 真符号链接——junction 只覆盖「目标已存在的目录」，表达不了这些形态）。名单与逐个处置见 [例外清单](../platform-support.md#例外清单) |
| `npm run sync`（含 junction 链接、npm install）                                    | **完全支持**                                                                                                                                                                                                                                                                                                 |
| `tui/files` 扩展（打开 / 揭示 / diff）                                             | **部分支持**：opener 已三分支（`D5`）；仍依赖 POSIX 工具的部分（git 根发现用 `find`、difftool 探测用 `which`、面板 diff 用 `diff`）**未跨平台，属静默降级**，已在该页登记                                                                                                                                    |
| `npm run e2e`                                                                      | **仅 Git Bash / WSL**（POSIX 语义 + `which`/`ln -sf`/`chmod`；不承诺原生 cmd）                                                                                                                                                                                                                               |
| `scripts/offline.sh` 打包、`install.sh`                                            | **仅 Linux/macOS**（[ADR-0069](0069-offline-bundle-source-install-and-degradation.md)，目标是老 Linux）                                                                                                                                                                                                      |
| `sandbox` / `tmux` 相关（org / selector / pi-tmux-status） / `notify` / `no-sleep` | 不启用（前两者有可见提示，后两者静默；`tmux` 系实际需要 WSL）                                                                                                                                                                                                                                                |

判据：`docs/platform-support.md` 的边界表与上表**不矛盾**（该页是权威副本，允许更细）；`README.md` 只放摘要与该页指针，不是权威副本。

## 权衡

选择了什么：把 Windows 支持压到"可检出 + 可跑测试 + 可同步"这条最小可用线上，e2e / offline / 桌面集成明示为不覆盖。

放弃了什么：

- e2e 无法在 Windows 原生跑 → 贡献者在 Windows 上只能跑 vitest 层——少数用例需要 POSIX shell 或符号链接特权，名单见 [例外清单](../platform-support.md#例外清单)，涉及交互的改动仍需 Linux/macOS/Git Bash 复核；追求全绿需要开 Developer Mode。**这是本 ADR 最大的代价**。
- 保留 `DEMO:` 垫片 → 源码里仍会出现"处理一个已经不存在的命名法"的分支（`extensionInstallId`、`retiredAssets` 三条）。这是迁移期的必要脏，等旧目标全部剪干净后可再删。
- 仍无 Windows CI job → D1~D5 的判据靠人工在 Windows 上验，回归只能靠"有人报告"。

前提失效条件：

- 若 CI 加上 `windows-latest`，D2/D3 的判据可自动化，D6 的"边界表"才真正可守。
- 若将来要求 e2e 在 Windows 原生运行，选项 E 会被重新摆上桌，届时 `test/e2e/` 的 bash 依赖需要逐项清点。

## 后果

- 正向：Windows 用户能 `git clone` 并跑单元测试与 `sync`；三类"死功能"（打开文件、揭示、worktree Warp 标签）恢复或明确降级；CRLF/时区这类"只在别人机器上红"的故障源被钉在仓库里。
- 正向：平台约束从"散落在个别扩展的 `process.platform` 判断"变成可核对的判据表，`materialize.mjs` 早已有的 Windows 意识不再孤立。
- 代价 / 已知限制：Windows 上 `npm run e2e` 仍需 Git Bash；`offline` 打包机必须 macOS/Linux；`sandbox` / `tmux` / `notify` / `no-sleep` 在 Windows 不可用（已登记）。
- 验证方式：
    - `git ls-files | rg '[<>:"|?*]'` 零命中（D1）
    - `git ls-files --eol` 无 `w/crlf`（D2）
    - Windows 下 `npm test` 能启动（D3）
    - 无特权 Windows 账户 `npm run sync -- --profile project` 后 `node_modules/@zenone/*` 为 junction（D4）
    - 单测覆盖 opener 的三分支与 win32 退出码豁免（D5）：`test/vitest/extensions/files-opener.test.ts`（openPath / revealPath）、`test/vitest/extensions/worktree-shell-opener.test.ts`（handleShell 的 Warp 开标签）；junction 分支见 `test/vitest/scripts/package-manager-junction.test.ts`（D4）
    - `docs/platform-support.md` 的边界表与 D6 不矛盾，且例外清单里的文件真实存在（D6）
- 人判项：D6 的"边界表"是否仍与实现一致无法机检——换执行者时看两处：`docs/platform-support.md` 的边界表、以及 `scripts/offline.sh` 与 `test/e2e/scripts/run-e2e.sh` 的 shebang 与 POSIX 命令清单。若有人新增了 Windows 不可用的流程却没登记，本条被违反。
