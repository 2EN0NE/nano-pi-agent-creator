# 平台支持边界

承诺边界由 [ADR-0151](adr/0151-windows-portability-baseline.md) `D6` 定义。**没有列出"支持"的，就是没有承诺**——不支持的路径要么给出可见提示，要么在本文表格里登记；"没有提示 + 没有登记"即违规。

`README.md` 只放摘要与本文件的指针，操作性细节（例外清单、排障步骤）留在本页。

## 总表

| 能力                                               | macOS / Linux                                  | Windows（原生）                                                       | Windows（Git Bash / WSL）            |
| -------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------ |
| `git clone` / `npm install`                        | ✅                                             | ✅                                                                    | ✅                                   |
| `npm test`（vitest）、`format:check`、`lint*`      | ✅                                             | ✅（少数用例需 POSIX shell 或符号链接特权，见 [例外清单](#例外清单)） | ✅                                   |
| `npm run sync`（含 `@zenone/*` 链接、npm install） | ✅                                             | ✅（用 junction，无需特权）                                           | ✅                                   |
| `npm run e2e`                                      | ✅                                             | ❌                                                                    | ✅                                   |
| `scripts/offline.sh` 打包 / `install.sh`           | ✅（目标是老 Linux）                           | ❌                                                                    | ❌                                   |
| `scripts/project-sync-pack.mjs`（`pack`/`check`）  | ✅（glibc Linux 目标）                         | ❌                                                                    | ❌（Git Bash 不行；WSL 按 Linux 用） |
| 插件系统调度注册（pi-sleep-memory）                | ✅（macOS LaunchAgent / Linux crontab 标记块） | ❌（`unsupported-platform`，状态显示不支持）                          | ❌                                   |

## Windows 用户需要知道的六件事

1. **行尾**：仓库带 `.gitattributes`（`* text=auto eol=lf`），不要改 `core.autocrlf`。若你之前用 CRLF 检出过，`git ls-files --eol` 里出现 `w/crlf` 说明需要重检。
2. **`TZ`**：时区只由 `vitest.config.ts` 的 `test.env` 注入，npm 脚本里不再有 `TZ=UTC` 前缀（那是 POSIX 语法）。
3. **`sync` 的链接**：`node_modules/@zenone/*` 用 **junction**（目录联接）而非符号链接，普通账户无需 Developer Mode。若手工建过 `'dir'` 型链接，删除后重跑 `npm run sync`。手工修链接用 `mklink /J`（cmd）或 `New-Item -ItemType Junction`（PowerShell），**不要**用 `mklink /D`（那仍是符号链接）。
4. **不支持的路径**：`sandbox`、`tmux` 相关（org / selector / pi-tmux-status）、`notify`、`no-sleep` 在 Windows 不启用——只有 `sandbox` 会给可见提示，其余静默不生效（已在 ADR-0151 `D6` 表格登记）。`tui/files` 也只是**部分支持**：只有 opener 做了三分支，它的 git 根发现（`find`）、difftool 探测（`which`）与面板 diff（`diff`）仍依赖 POSIX 工具，Windows 原生会静默降级（同样登记在 `D6`）。
5. **少数 vitest 用例需要 POSIX shell（6 个文件）**：`test/vitest/scripts/` 下 5 个 + `test/vitest/extensions/plannotator-tui.test.ts`（写 `#!/bin/sh` 假命令并执行，只要 Git Bash 在 `PATH` 上）。前者分三类——`changelog-baseline`（`spawnSync('bash')`）与 `e2e-tui-helpers`（`spawn('bash')`）只要 Git Bash 在 `PATH` 上即可；`e2e-pi-home-guard`（硬编码 `/bin/sh` + `symlinkSync`）与 `e2e-preset-chain-guard`（硬编码 `/bin/bash`）**不认 `PATH`**，必须存在 `/bin/sh`、`/bin/bash`（WSL 或 Git Bash 的 `/bin` 挂载）；`project-sync-pack` 写**无扩展名**的 `#!/bin/sh` 假命令（`docker`/`sh`）并 `chmod`，Windows 无法直接执行这种假命令，同样要 WSL 或跳过。否则请单独跳过这 6 个文件。
6. **少数 vitest 用例需要符号链接特权（10 个文件）**：它们会建**文件**链接、**断链**，或未指定类型、实际落成 `'dir'` 真符号链接的链接——junction 只覆盖「目标已存在的目录」，这些形态它表达不了（或尚未迁移），普通账户未开 Developer Mode 时一律 `EPERM`。`test/vitest/scripts/` 6 个：`distribution-cli`、`materialize`、`package-manager-links`、`package-manager-junction`、`e2e-pi-home-guard`、`e2e-preset-chain-guard`（最后两个同时受第 5 条约束）；`test/vitest/extensions/` 4 个：`spin-guard-hooks`、`ui-decision`、`project-subpath-context/discovery`、`project-subpath-context/path`。要全绿请开 Developer Mode（或以管理员 / 具备 `SeCreateSymbolicLinkPrivilege` 的账户跑），否则单独跳过这 10 个文件。目录链接已改用 junction 的目前**只有** `unattended-exempt`（经 `test/vitest/helpers/symlink-dir.ts`）；其余目录链接仍是 `'dir'` 真符号链接，同样需要特权——`package-manager-junction` 就是这种形态：它的 win32 用例走 junction（无需特权），darwin/linux 两例要真实建 `'dir'` 链接，所以仍需登记在此。

## 例外清单

「第 5、6 条」提到的两份文件清单集中在此，**它们是易变坐标**：测试文件增删改名后请同步本表，不要让它变成过期清单。

| 例外类型                                             | 文件                                                                                                                                                                                                                                                                                                 | 解不开怎么办                                                                   |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 需要 POSIX shell（`$PATH`）                          | `test/vitest/scripts/changelog-baseline.test.ts`、`test/vitest/scripts/e2e-tui-helpers.test.ts`、`test/vitest/extensions/plannotator-tui.test.ts`                                                                                                                                                    | 把 Git Bash 加进 `PATH`                                                        |
| 需要硬编码 `/bin/sh`、`/bin/bash`                    | `test/vitest/scripts/e2e-pi-home-guard.test.ts`、`test/vitest/scripts/e2e-preset-chain-guard.test.ts`                                                                                                                                                                                                | 用 WSL，或 Git Bash 的 `/bin` 挂载；否则跳过这两个                             |
| 需要 POSIX 可执行假命令（`#!/bin/sh` + `chmod`）     | `test/vitest/scripts/project-sync-pack.test.ts`                                                                                                                                                                                                                                                      | 用 WSL；否则跳过该文件                                                         |
| 需要符号链接特权（文件链接 / 断链 / `'dir'` 真链接） | `test/vitest/scripts/` 的 `distribution-cli`、`materialize`、`package-manager-links`、`package-manager-junction`、`e2e-pi-home-guard`、`e2e-preset-chain-guard`；`test/vitest/extensions/` 的 `spin-guard-hooks`、`ui-decision`、`project-subpath-context/discovery`、`project-subpath-context/path` | 开 Developer Mode，或以具备 `SeCreateSymbolicLinkPrivilege` 的账户跑；否则跳过 |

## macOS / Linux 侧

- `scripts/offline.sh` 打包机必须是 **macOS 或 Linux**：产物是 Linux 运行时 + `install.sh`（内含 `chmod`、`ln -s`、`fs.symlinkSync(..., "dir")`），目标是**无网、无 sudo 的老 Linux**（[ADR-0069](adr/0069-offline-bundle-source-install-and-degradation.md)）。完整手册见 [offline-deployment.md](offline-deployment.md)。
- `npm run e2e` 三平台里只有 Windows 原生不支持，原因见 [`test/e2e/scripts/run-e2e.sh`](../test/e2e/scripts/run-e2e.sh) 对 `ln -sf`（造 pi shim）、`/tmp` 沙箱、`which`、`chmod +x`（造 mock 二进制）的依赖。

## 怎么验证本页没写错

```bash
# 行尾：应全部 w/lf（*.bat|cmd|ps1 除外）
git ls-files --eol | grep -c 'w/crlf\|w/mixed'

# 路径可检性：两条都应无输出
git ls-files | grep -E '[<>:"|?*]'
git ls-files | grep -iE '(^|/)(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|/|$)'

# Windows 原生：以下三条应能启动（不需要 Git Bash）
npm test -- --run test/vitest/scripts/materialize.test.ts
npm run format:check
npm run lint
```

最后一条无法机检的部分：本页「总表」与实现是否仍一致——换执行者时看两处：`scripts/offline.sh` 的 shebang 与 POSIX 命令清单、`test/e2e/scripts/run-e2e.sh` 的同项。有人新增了 Windows 不可用的流程却没登记，即违反 ADR-0151 `D6`。
