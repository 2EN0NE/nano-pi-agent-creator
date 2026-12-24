# 项目离线归档：带自己的插件去无网 Linux 继续开发

这份流程只服务**本仓库自己的插件和开发/验证能力**：把项目源码、`.git`、Linux 依赖装进一个压缩包，带到目标机解压后，继续用仓库现有的 sync 和测试命令。它不替代 [离线部署](offline-deployment.md)：后者负责把 Pi、第三方插件和运行时安装到无源码的机器。

## 前置条件

在源机与目标机之间需要先对齐这四项，脚本会把它们列在确认清单里：

| 条件            | 要求                                             |
| --------------- | ------------------------------------------------ |
| 目标架构        | `x64` 或 `arm64`                                 |
| 目标 Node       | 精确版本；至少 `22.19.0`，与打包环境的 Node 一致 |
| 目标 Pi         | 目标机已有可运行的 `pi`，并给出 `pi --version`   |
| 目标 glibc 基线 | 形如 `2.17`；打包环境 glibc **不能新于**它       |

在目标机先确认实际值：

```bash
uname -m
node -v
pi --version
ldd --version | head -1
```

源机需要：

- 通过**主仓库**运行（`.git` 是目录，不是 linked worktree 的指针文件）；
- 能访问网络，下载 npm 依赖；
- Docker 可用，并已准备一个 Linux 镜像，镜像内同时满足：目标架构、目标 Node 精确版本、npm、`make`/`g++`/`python3`（`node-pty` 无 Linux 预编译，回退 `node-gyp rebuild`），且 glibc 不新于目标基线；
- 或者在 Linux 构建机上直接运行，且该机 Node、架构、glibc 都满足上面条件；
- 归档按 `git ls-files` + 仓库 `.gitignore` 收集：`node_modules`、`.scratch`、`tmp`、本机 `.pi`、缓存不进归档（测试夹具里被显式反忽略的 `.pi` 目录是例外，e2e 需要）；另外无条件剔除 `.env*`、`auth.json`、`models.json`、`.npmrc`、`.netrc`。不复制 `~/.pi/agent` 的第三方插件和会话状态。
- `.git` 只带仓库可用的内部数据（`HEAD`/`config`/`index`/`objects`/`refs`/`packed-refs`），`worktrees/`、`logs/` 等本机状态不进归档，`.git/config` 里的凭据项（`remote.*.url`/`pushurl`、`http.<url>.extraheader` 与顶层 `http.extraheader`、`http.<url>.proxy` 与顶层 `http.proxy`、`credential.*`、`url.*.insteadof`）会被移除（目标机保持无 remote 状态）。

目标机需要：可写的 `~/.pi/agent`（或 `PI_CODING_AGENT_DIR`）、至少 100 MiB 可用空间、`git`；跑完整验证还需要 `npm`、`bash`、`expect`、`tmux` 和可加载的 Linux `node-pty`。缺这些验证工具不会阻止 sync，但 `check` 会以退出码 `2` 明确标出“验证不完整”。

## 1. 源机打包（先检查，再输入 Y）

```bash
node scripts/project-sync-pack.mjs pack \
  --target-arch x64 \
  --target-node 22.19.0 \
  --target-pi 1.10.0 \
  --target-glibc 2.17 \
  --builder-image <linux-image>
```

- 脚本先逐项打印 `[PASS] / [WARN] / [FAIL]` 前置检查结果。
- 任一 `[FAIL]` 会直接退出（退出码 `1`），不会询问 `Y`。
- 全部通过后**必须输入明确的大写 `Y`** 才开始打包；其他输入或直接回车都不会生成归档。
- 默认输出 `tmp/offline-project/<仓库名>-offline-project-<arch>-node<版本>.tar.gz`，可用 `--output <dir>` 指定目录。目标归档已存在时不会覆盖。
- 仓库也提供了等价的 npm 别名：`npm run project-sync:pack -- --target-arch x64 --target-node 22.19.0 --target-pi 1.10.0 --target-glibc 2.17 --builder-image <linux-image>`（`pack` 的参数必填，不带参数必失败）；目标机侧 `npm run project-sync:check` 等价于下面的 `check`。
- 打包在源机 Linux 构建环境里执行 `npm ci`，不复用当前 macOS 的 `node_modules`。归档附带 `.project-sync-manifest.json`，记录目标条件、构建环境、源码 commit/dirty 和已安装的仓库 Pi 版本。
- 输出会打印归档字节数与 sha256；跨机器拷贝时请一并记录。

Linux 主机可直接构建（不传 `--builder-image` 时脚本会在 Linux 主机上检查）：

```bash
node scripts/project-sync-pack.mjs pack \
  --target-arch x64 --target-node 22.19.0 --target-pi 1.10.0 --target-glibc 2.17
```

Docker 镜像必须先在本地可用（多架构镜像请显式拉取）：

```bash
docker pull --platform linux/amd64 <linux-image>
```

`glibc` 不是口号：如果目标机是 glibc 2.17，带 Node 22 的镜像通常是更新的 Debian/Ubuntu glibc，脚本会以 `[FAIL]` 拦住，因为镜像里装的 `node-pty` 等原生开发依赖可能在目标机无法加载。请换用与目标基线匹配的 Linux 镜像/构建机，或在目标机实际加载验证。

> 官方 `node:22-bookworm` 镜像是 glibc 2.36（Node 22.24.0）。如果目标机确实是 glibc 2.17，需要自备 glibc **不高于 2.17** 且含目标 Node 的构建镜像/构建机（通常需非官方 Node 构建或源码编译）；本脚本不会替你绕过该约束。

## 2. 目标机解压与预检

只把生成的 `.tar.gz` 带到目标机：

```bash
tar -xzf <归档>.tar.gz
cd <解压后的项目目录>
node scripts/project-sync-pack.mjs check
```

`check` 是目标机实测，不是源机声明的复读：

- **sync 必需项**：实际架构、Node 精确版本、glibc 不低于声明基线、`pi --version` 与声明一致、`tsx` 可运行、项目与 `.git` 存在、解压目录与 Pi 配置目录可写、磁盘空间；
- **开发/headless 验证前提**：`vitest`、`tsc`、`npm`、`bash`、`git`；
- **真实 Pi TUI e2e 前提**：`node-pty` 可加载、`expect`、`tmux`。

退出码含义：

| 退出码 | 含义                                                                      |
| ------ | ------------------------------------------------------------------------- |
| `0`    | sync 与开发/验证前提全部通过                                              |
| `2`    | sync 前置通过，但有验证依赖/系统工具缺失；可以试 sync，但不能声称验证通过 |
| `1`    | sync 前置失败，不要继续安装                                               |

目标机 `pi` 不在 PATH 时可用 `PI_BIN=/path/to/pi` 指定。

## 3. 用现有 sync 安装自己的插件

预检（退出码 `0` 或 `2` 的 sync 部分都通过）后，直接用本地 `tsx`，不依赖网络：

```bash
./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --profile user-install --dry-run
./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --profile user-install
```

安装单个插件时沿用现有参数，例如 `--profile user-install --ext <插件名>`。命令和在线环境一致，只是从归档内的本地依赖启动。

归档不带本项目 `.pi/`（见「边界」），项目级 profile 需要在目标机自己再同步一次：

```bash
./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --profile project
```

## 4. 目标机沙箱验证

归档只带本仓库自己的测试，不建新验证框架。命令与在线相同，沙箱会隔离 `HOME` / Pi agent 配置，不污染真实 `~/.pi`：

```bash
npm run typecheck
npm test
npm run lint:tui
CI=true bash test/e2e/scripts/run-e2e.sh --ext <自己的插件> --tui
```

`check` 退出码为 `2` 时，先看缺的是 `vitest/tsc/npm` 还是 `expect/tmux/node-pty`；补齐对应工具后再跑验证。不要把缺少工具的空跑当成测试通过。

目标机环境还有两条现有测试的隐含前提：先执行 `git config --global init.defaultBranch main`（与 `scripts/setup-ci.sh` 一致，worktree 系列测试依赖 `main`）；运行测试时 `HOME` 不要设在 `/tmp` 下（`permission-gate` 测试假设 home 不属于系统临时目录根）。

## 5. UAT 验收清单

- [ ] 源机缺目标参数或任一核心检查失败时，脚本退出且不出现 `Y` 提示，不生成归档。
- [ ] 所有前置检查通过后输入非 `Y`，归档不存在；输入 `Y` 才生成。
- [ ] 归档中不含 `.env*`、`auth.json`、`models.json`、`.npmrc`、`.netrc`、第三方插件快照或源机 macOS `node_modules`；`.git` 里没有 `worktrees/`、`logs/` 与任何凭据项（`remote.*.url`、`http.extraheader`、`credential.*`）；包含项目源码、可用的 `.git`、Linux `node_modules` 和 `.project-sync-manifest.json`。
- [ ] 目标机断网解压后 `node scripts/project-sync-pack.mjs check` 实测 Node/Pi/架构与声明一致。
- [ ] 现有 sync `--dry-run` 通过，再实际安装一个自己的插件，重启 Pi 后可加载。
- [ ] 不再连接网络的情况下，`typecheck`、`npm test`、`lint:tui` 和一条代表性真实 Pi TUI e2e 通过（或退出码 `2` 明确指出缺失的验证前提）。
- [ ] 整个验证过程后真实 `~/.pi` 配置/会话没有被测试改动。

## 边界

- **不打包**目标机第三方 Pi 插件、运行时会话、凭据、模型配置、缓存、本机 `.pi`（测试夹具里的 `.pi` 目录除外）。
- **不包含 Node/Pi 运行时安装**：使用目标机已有的 Node 和 Pi；目标机 Node 低于 `22.19.0` 或没有 Pi 时，先按现有离线部署流程解决运行环境。
- **不做目标机重新打包**：目标机只负责开发、测试、sync，给其他机器的新运行时包仍在有网源机生成。
- 当前只支持 **glibc Linux**（x64/arm64）；musl 平台、Windows 和 linked worktree 主目录不支持。
- 归档路径默认留在仓库 `tmp/`（已 gitignore）；移交前按你的传输方式自行拷贝。
