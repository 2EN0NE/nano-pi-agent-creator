# ADR-0186: 项目离线归档——源机打包自己的源码与 Linux 依赖，目标机用现有 sync

- 状态：accepted
- 日期：2026-12-25
- 关系：延伸 ADR-0069（离线包以仓库源码为安装源）；边界互补——ADR-0069 负责把**运行时与第三方插件**装到无源码的机器，本条只负责把**本仓库源码 + 自己的开发/验证能力**带到已有 Node/Pi 的机器

## 背景

有两类互不重叠的场景，此前只覆盖了第一类：

1. **无源码的机器**（老旧 Linux、无 sudo）——由 `scripts/offline.sh` 交付自包含运行时包（ADR-0069 / ADR-0174）。这条路径会连 pi 运行时、第三方插件一起搬运，产物与安装器都重，且要在打包前让 pi 空闲。
2. **已有 Node 与 Pi、但没网也没源码的机器**——目标只是继续开发本仓库自己的插件：源码、`.git`、能跑的 `node_modules` 与 `npm run` 验证入口。用离线包体量搬运运行时是浪费，且装完还会覆盖目标机 `~/.pi/agent` 布局。

第二类场景的硬约束：目标机的 `node-pty` 等原生依赖必须在**glibc 不新于目标机**的环境里编译，否则装得出、跑不起；目标机的 Node 版本必须与编译环境精确一致（`node-gyp` 的 ABI 依赖它）；归档会跨机器传递，所以凭据、第三方插件快照、本机会话状态一律不得进包。

## 考虑过的选项

- **选项 A（采纳）**：新增 `scripts/project-sync-pack.mjs`（`pack` / `check` 两个子命令）——`pack` 在源机按 `git ls-files` 收项目文件 + 受控的 `.git` 子集，在符合目标 glibc/Node 的 Linux 构建环境（Docker 或 Linux 主机）里 `npm ci`，产出 tar.gz + `.project-sync-manifest.json`；目标机解压后 `check` 实测复验，再走**仓库现有** `scripts/sync-to-local-pi.ts` 安装。
- **选项 B（否决）**：扩展 `scripts/offline.sh` 增加一个「只带项目」的模式。两者的失败判定、构建环境依赖与产物布局都不同（离线包要自带运行时与安装器、要 pid 空闲快照；项目归档要 glibc 上限与 Docker 构建），合进同一脚本会让 ADR-0069 的契约同时服务两种目标，且 e2e 覆盖面变成笛卡尔积。
- **选项 C（否决）**：源机直接打包现有 macOS `node_modules`，目标机免编译。原生模块（`node-pty` 等）平台/ABI 不符，装出来必然加载失败——这是最容易被"看起来成功了"掩盖的一类失败，故由构建环境探测直接拦住。
- **选项 D（否决）**：目标机解压后 `npm install` 自行装依赖。目标机无网（或只有受限网络），且由目标机自己选依赖版本会使"归档里到底是什么"不可复现；`check` 也就无从复验。

## 决策

### D1 项目归档只带源码 + 受控 `.git` + Linux `node_modules`，不带任何凭据

`pack` 用 `git ls-files --cached --others --exclude-standard` 收文件（未跟踪且未被忽略的文件也算，保持"当前工作区"，manifest 记 `commit` + `dirty`），并**无条件剔除** `.env*`、`auth.json`、`models.json`、`.npmrc`、`.netrc`。`.git` 只复制 `HEAD`/`config`/`index`/`objects`/`refs`/`packed-refs`/`branches`/`shallow`，不复制 `worktrees/`、`logs/`、`hooks/` 等本机状态；`.git/config` 里的凭据项（`remote.*.url|pushurl`、`http.<url>.extraheader`、裸 `http.extraheader`、`http.<url>.proxy` 与裸 `http.proxy`、`credential.*`、`url.*.insteadof`）在进包前删除。

判据：归档与解压结果里不出现上述敏感文件名，且 `.git/config` 不含上述任一键；linked worktree（`.git` 是文件）与不是主工作树的目录被前置检查拒绝。

### D2 原生依赖的构建环境由 glibc **上限**与 Node/架构精确匹配把关

`pack` 必须指定 `--target-arch`（x64|arm64）、`--target-node`（精确 `x.y.z`，≥ 22.19.0）、`--target-pi`、`--target-glibc`（`x.y`）；构建环境（`--builder-image` 的 Docker 镜像或 Linux 主机）须满足：同架构、同 Node 精确版本、**glibc 不新于**目标基线、有 npm 与 `make`/`g++`/`python3`（`node-pty` 无 Linux 预编译，回退 `node-gyp`）。musl 平台按"无法识别 glibc"直接拒绝（不能把 musl 的 `Version 1.2.4` 当成 glibc 版本放行）。

判据：镜像 glibc 新于基线时前置检查 `[FAIL]` 且不进入确认与打包；`ldd --version` 无 `GNU libc|GLIBC` 标识时解析结果为空。

### D3 目标机 `check` 是实测复验，不以源机声明代替

归档附带 `.project-sync-manifest.json`（目标条件、构建环境、源码 commit/dirty、已安装的仓库 Pi 版本）。目标机 `check` 实测架构、Node 精确版本、glibc 下限、`pi --version`（可 `PI_BIN` 覆盖）、`tsx` 可运行、`.git` 存在、解压目录与 Pi 配置目录可写、≥100 MiB 空间，再分层报告开发/headless 验证前提（`vitest`/`tsc`/`npm`/`bash`/`git`）与真实 Pi TUI e2e 前提（`node-pty` 可加载、`expect`、`tmux`）。退出码三值：`0` 全通、`2` sync 可用但验证前提不完整、`1` sync 前置失败。

判据：声明与实测不一致即 `[FAIL]` 退出 `1`；仅在 sync 必需项之外缺工具时给出 `2`，且提示"不能声称验证通过"。

### D4 目标机安装与验证复用仓库现有入口，不另建框架

安装走 `./node_modules/.bin/tsx scripts/sync-to-local-pi.ts --profile user-install [--ext <名>]`（可先 `--dry-run`）；验证走仓库现有 `npm run typecheck` / `npm test` / `npm run lint:tui` / `test/e2e/scripts/run-e2e.sh`。归档不携带、也不创建任何第二套安装器或测试框架；`check` 只报告前提是否具备，缺时不拦截 sync。

判据：目标机过程不产生新脚本/新命令；`docs/offline-project-sync.md` 给出的命令与在线环境完全相同。

### D5 打包过程需要一次人工确认，取消与失败都不留半成品

`pack` 先打印全部 `[PASS]/[WARN]/[FAIL]` 前置结果：任一 `FAIL` 直接退出 `1` 且**不**询问确认；全通过后要求显式输入大写 `Y`（非 TTY 管道读入，5 分钟超时按取消处理）。归档已存在时不覆盖（前置 `[FAIL]`）；暂存区建在 `project/tmp/`（已 gitignore，避免 Linux 构建机 /tmp 是受限 tmpfs），结束即删；`tar` 失败删除写了一半的归档。

判据：非 `Y` 输入或超时后归档不存在；前置失败时输出里没有确认提示；`tmp/` 下不残留暂存目录。

## 权衡

选择"独立脚本 + 复用现有 sync"放弃的是：不把两种离线交付统一到一个入口（选项 B），代价是文档与 ADR 各有一份，需要读者分辨用哪条路径。前提失效条件：若将来目标机也要"零预装 Node/Pi"，D1–D4 的前提（目标机已有 Node ≥ 22.19.0 与 Pi）不成立，那时应回到 ADR-0069/0174 的离线包路径而不是给本脚本加运行时安装；若 `scripts/sync-to-local-pi.ts` 的 profile 机制或 `~/.pi/agent` 布局改变（ADR-0137/0174），D4 的命令需要同步更新。

## 后果

- 正向：无需搬运运行时即可在无网机器继续开发与验证自己的插件；原生依赖的 ABI/glibc 不匹配在打包前就失败而不是在目标机运行时暴露；凭据与本机状态不随归档外泄。
- 代价 / 已知限制：只支持 glibc Linux（x64/arm64）且要求目标机已有 Node/Pi 与 git；不支持 linked worktree 作为打包源；目标机 glibc 基线过老（如 2.17）时往往需要自建 Node/glibc 构建镜像，脚本不替你绕过；一次打包在 Docker 内跑完整 `npm ci`，耗时与网络依赖不可忽略。
- 验证方式：`npm test` 覆盖前置检查（缺参数/过旧 Node/过新 glibc 均不询问 `Y`）、取消路径、归档内容与敏感文件排除（含 `.git/config` 凭据清理、`.git` 脱敏后可 `git rev-parse HEAD`）、`check` 的 `0`/`1`/`2` 三态；发版/交付前在目标机按 `docs/offline-project-sync.md` §5 UAT 清单人工跑一遍 pack → 解压 → `check` → sync → 验证。
- 人判项：目标机是否真的断网可验证，靠人按 UAT 清单执行确认（脚本无法自证网络状态）；构建镜像与目标机 glibc 是否匹配仍需目标机实际加载 `node-pty` 才算证毕（`check` 的 `node-pty` 项是必要不充分条件）。
