---
name: worktree
description: 使用 git worktree 进行隔离开发。当用户要求隔离/并行开发多个任务、实验性改动、或在不污染当前工作区的前提下尝试某方案时使用。提供 create→开发→sync/rebase→merge→clean 的完整生命周期编排与安全护栏。
---

# worktree 隔离开发

pi-worktree 把 git worktree 变成**硬约束隔离开发**工具：切换 worktree = 切换会话 cwd 到该 worktree 目录，bash/read/write/edit 全部以 worktree 为执行根。用于把互不干扰的任务放到独立工作区并行推进，或在实验性改动不污染 main 的情况下试错。

## 何时使用

- 用户要求"隔离开发某特性/任务"、"开个独立工作区"、"并行做多个任务"
- 用户想在不污染当前工作区的情况下做实验性/探索性改动
- 用户明确提到 worktree，或要求"另起一个分支环境"工作

**不要**在以下场景用：用户只是普通地在一个分支上改代码（直接在当前 cwd 用 git 即可）。

## 核心概念

- **worktree 位置**：`<repo>-worktrees/<name>/`（仓库外，与主仓库同级）。任意 cwd 都能推导主仓库。
- **命名**：`/worktree create --name <n>` 可指定名字；缺省时自动从黄道恒星名池分配（如 `Aries-Hamal`）。分支固定为 `wt/<name>`，与路径名统一。
- **硬约束切换**：`/worktree use <name>` 通过会话切换把 cwd 变成 worktree 路径，无 prompt 软约束，模型无法绕过。

## 通用地基（git 语义，插件之外）

插件只是编排层；以下 git 事实是判断「能不能这么干」的依据。

- **共享对象库**：所有 worktree 共用同一个 `.git` 对象库（不复制历史），提交在任何 worktree 里都立刻对其它 worktree 可见。
- **一分支一 worktree**：同一个分支同时只能被一个 worktree checkout。想只读对照另一分支又不占用它，用 `git worktree add --detach <路径> <提交>`。
- **元数据在 `.git/worktrees/`**：目录被手动删掉后，记录不会自动消失，会留下"幽灵 worktree"。

原生命令兜底（插件没提供的场景才用；能做的话优先走 `/worktree`）：

| 任务              | 命令                                         |
| ----------------- | -------------------------------------------- |
| 机器可读列表      | `git worktree list --porcelain`              |
| 删除（正常路径）  | `git worktree remove <路径>`                 |
| 清理幽灵记录      | `git worktree prune [--dry-run]`             |
| 目录被手动移动后  | `git worktree repair [<路径>]`               |
| 防止被 prune 删掉 | `git worktree lock <路径>` / `unlock <路径>` |
| 迁移目录          | `git worktree move <旧> <新>`                |

故障三连：

| 症状                              | 处置                                                       |
| --------------------------------- | ---------------------------------------------------------- |
| 目录被 `rm -rf` 掉了，`list` 还在 | `git worktree prune`（清元数据）；**下次用 remove，别 rm** |
| 目录被 `mv` 了，`list` 路径失效   | `git worktree repair`（在仓库内跑）                        |
| "branch is already checked out"   | `git worktree list` 定位持有者，去那个目录干活             |

跨 worktree 取用（在 A 里参考 B 的实现）：

```bash
git diff <分支A>..<分支B> -- <路径>        # 分支级比较（任意 worktree 都行）
diff -r <worktreeA>/src <worktreeB>/src     # 目录级比较
git checkout <分支B> -- <文件>              # 只取某个文件（会覆盖当前改动，先确认）
git cherry-pick <提交>                      # 只取某个提交
```

## 生命周期编排（标准流程）

1. **创建**：`/worktree create [--name <n>]` —— 指定 `--name` 时用指定名（分支 `wt/<n>`），缺省则自动分配恒星名；创建后立即切入新 worktree（TUI 会询问 node_modules 策略与会话策略）。
2. **开发**：cwd 已是 worktree，正常改代码、跑测试。
3. **同步**：把 worktree 分支同步到上游最新：`/worktree sync <name>`（= rebase 别名，worktree-local，见护栏 5）。
4. **合并回集成分支**：`/worktree merge --source <name> [--strategy <merge|squash|rebase-ff>]`（默认目标分支经**解析链**求本地 ref，见护栏 7）。
5. **清理**：已合并的用 `/worktree clean [--dry-run]`；单个删除用 `/worktree delete <name>`。

## 组：多分支批量（推荐用于固定并行花名册）

当用户固定并行几个 worktree 分支（如 `bugfix / context / security …`）并要**一次性合回集成分支**时，用「组」而不是逐个手动合并：

```bash
/worktree group list              # 先看组与成员状态
/worktree group create <组>       # 只补建缺失成员（基点 = 本地目标分支）
/worktree group merge  <组>       # 按花名册顺序批量合并（fail-fast，可续跑）
/worktree group sync   <组>       # 非破坏性对齐全组
/worktree group new               # 无组时：建组向导（TUI）
```

组的语义（挑重点）：

- **每个成员 = 目标分支 1 个提交**（默认 `squash`），顺序 = 花名册声明顺序；相对目标分支**已无领先提交的成员会被跳过**（所以重跑同一条命令是幂等的）。
- **fail-fast + 可续跑**：某成员失败即停，已完成的保留；失败成员停在冲突态，**解决后重跑同一命令**即续完剩余（命令面靠候选锁定、执行层靠幂等跳过，两条入口都能续）。绝不要手动跳过失败成员去合后面的——那会合入引用不存在代码的提交，且 git 不报错。
- **收尾对齐两阶段**：合入后立即对齐（防下轮假冲突）+ 整批后问一次统一对齐。
- **组只在仓库级生效**（`<repoRoot>/.pi/extensions-data/pi-worktree/config.json`）；用户级同名声明被忽略并告警。
- **TUI 是主入口**：`/worktree` 面板 → `Groups` 段（Enter 进组菜单，`G` 建组向导），执行前有候选多选确认，脏/不可用成员灰显禁选。

## 命令速查

| 命令                                                       | 用途                                                  |
| ---------------------------------------------------------- | ----------------------------------------------------- |
| `/worktree`                                                | 打开交互切换面板（TUI）                               |
| `/worktree create [--name n]`                              | 创建 worktree（缺省则自动分配恒星名）                 |
| `/worktree use <name>` / `use main`                        | 切换到 worktree 或切回主仓库                          |
| `/worktree list`                                           | 列出所有 worktree                                     |
| `/worktree delete <name>`                                  | 删除 worktree                                         |
| `/worktree merge --source <n> [--target b] [--strategy s]` | 合并 worktree 分支到 target（缺省经解析链求本地 ref） |
| `/worktree group list`                                     | 列出所有组（成员状态 + 目标分支）                     |
| `/worktree group create <组>`                              | 只补建缺失成员                                        |
| `/worktree group merge <组> [--members a,b]`               | 批量合并（按花名册顺序，fail-fast 可续跑）            |
| `/worktree group sync <组>`                                | 全组对齐到目标分支（非破坏性）                        |
| `/worktree group new` / `edit <组>` / `delete <组>`        | 建组向导 / 改组 / 删组声明                            |
| `/worktree rebase --source <n> [--target b]`               | 把 worktree 分支变基到 target                         |
| `/worktree sync <n>`                                       | rebase 别名：同步分支到上游最新                       |
| `/worktree continue` / `abort` / `status`                  | 处理进行中的 merge/rebase 冲突                        |
| `/worktree clean [--dry-run]`                              | 删除已合并的 worktree                                 |
| `/worktree prune [--dry-run]`                              | 清理 git 元数据中已不存在的目录记录                   |
| `/worktree shell`                                          | 在 worktree 目录打开终端                              |
| `/worktree widget <on\|off>`                               | 切换状态栏 widget 显示                                |

## 合并策略（merge --strategy）

| 策略            | 效果                                                            |
| --------------- | --------------------------------------------------------------- |
| `merge`（默认） | 保留分支拓扑，产生 merge commit                                 |
| `squash`        | 压成单提交，线性历史                                            |
| `rebase-ff`     | worktree 内先变基再 fast-forward，主干完全线性、无 merge commit |

冲突时留在目标分支，解决后 `/worktree continue`，放弃则 `/worktree abort`。

## agent 侧操作契约（模型调用不到 `/worktree`）

`/worktree` 是 **slash command，不是 tool** —— 模型无法直接调用。agent 需要动 worktree 时只能走等价 git 操作，并必须遵守以下契约；否则会造出插件看不见的「幽灵状态」，或把成员的脏状态搞成组操作的前置障碍。

### 1. 先判位置，绝不 worktree 套 worktree

```bash
git rev-parse --absolute-git-dir                            # 本处 git dir（绝对）
git rev-parse --path-format=absolute --git-common-dir       # 共享 git dir（绝对）
git rev-parse --show-superproject-working-tree              # 非空 = submodule，按普通仓库处理
```

- 两者**不同且非 submodule** = 已在 linked worktree 里 → **就地干活**，不要再建一个。
- **坑（会误判）**：`--git-dir` 常返绝对路径，而 `--git-common-dir` 在子目录下可能返**相对**路径。裸字符串比较会把普通仓库误判成「已隔离」。两边都解析成绝对再比。
- 要新建 worktree，**优先用插件**（`/worktree create`、面板、组创建）：路径约定、`.pi` / node_modules 策略、软链的本地 exclude 登记都由它负责。自己 `git worktree add` 会漏掉这些，插件之后看不见、也管不了那个目录。

### 2. 等价操作：对齐成员分支

```bash
git -C <worktree 路径> merge --ff-only <集成分支>   # 成员无领先提交时：不改工作树文件
```

- **禁止**用 `git reset --hard` / `git clean -fd` / 自动 stash / 自动 commit 来"先清理再对齐"。脏成员要么先问用户，要么先确认该成员**无领先提交**再用 `--ff-only`（ff 不触碰工作树文件，脏的 lockfile 会原样留着）。
- **一分支一 worktree**：目标分支已被别处 checkout 时不要强造第二个 worktree；需要只读对照就 `--detach` 同一提交，并说明这是临时的。
- 插件的 `/worktree group sync` 对**脏成员会锁定跳过**（`getDirtyCount > 0`）。所以"全组对齐"跑不动时，先看是不是各成员的 `package-lock.json` 之类被改了，而不是绕过护栏。
- **「分支领先 N 提交」不等于它有独有工作**——squash 合入不记祖先，提交数完全不可信。判据是内容，不是计数：
    - `git diff dev..<branch>` 有差异 **≠** 分支独有，里面绝大多数是 dev 的旧版本。
    - 真判据：在 dev 上 `git merge --squash <branch>` 看暂存区是否为空。**为空 = 该分支零独有内容**，直接 `git -C <wt> switch -C <branch> dev` 收口，不必逐文件解冲突。
    - `git diff --stat <分叉点>..<branch>` 会**高估**：它以老分叉点为基线，两边都有的改动被算成分支独有（实测出现过「250 文件独有」，实际 squash 结果为空）。

### 3. 不擅自装依赖

在 worktree 里 **不要** 跑 `npm install` / `pip install` / `cargo build` 之类。本仓依赖复用交给创建时的 node_modules 策略（`cp -al` 硬链 / symlink）。擅自 install 会改 `package-lock.json` → 成员变脏 → 组候选被锁死（实测：6 个成员的 `M package-lock.json` 就是这么来的）。

### 4. 已有 ref / PR 的隔离

checkout 到**本地分支**再建 worktree，不要 detached `FETCH_HEAD`（会让后续提交成孤儿）：

```bash
git fetch origin pull/<n>/head:pr-<n>
git worktree add <repo>-worktrees/pr-<n> pr-<n>
```

### 5. 对齐/创建后跑一次轻量基线

优先用仓库文档化的快检（本仓：`npm run typecheck`；改了扩展再跑受影响 e2e）。结果分三档并如实报告：

| 档位                | 处理                                                         |
| ------------------- | ------------------------------------------------------------ |
| `CLEAN`             | 继续                                                         |
| `KNOWN_PREEXISTING` | 既有失败，原样记录后继续 —— **不要顺手修**（会污染本次改动） |
| `UNEXPECTED`        | 停下问用户，别把环境问题当代码问题查                         |

基线只是**起点证据**，不替代最终验证（改了扩展仍要按 e2e 规范跑该模块）。

### 6. 每个 worktree 的 `.pi` 是独立真目录，要各自同步

`.pi` 被 gitignore，每个 worktree 各持一份：`extensions/` 是**创建时同步进去的副本**（不随 dev 前进自动更新），`node_modules/@zenone/*` 是指回**本 worktree 源码**的相对软链。dev 上的插件/技能有变动后，**在该 worktree 目录内**跑：

```bash
npx tsx scripts/sync-to-local-pi.ts --profile project
```

- 不要从主仓库往别的 worktree 灌 —— 会把主仓代码写进他人分支的 `.pi`，在那个 worktree 里测到的是错的插件版本。
- 也不要图省事把 `.pi` 软链到主仓：那会让所有 worktree 共用同一份插件代码（`node_modules/@zenone/*` 全部指回主仓），worktree 的隔离前提失效。
- 插件**新建** worktree 时默认软链 `.pi`（`symlinkTargetIds` 含 `pi`），在**本仓**这是不合适的（worktree 的作用就是让不同分支的插件代码各自生效）；创建时按需关掉该软链。

**隔离边界（别把 worktree 当全隔离）**：worktree 只隔离「文件 + git 状态」。以下仍是全局共享，并行操作时要自己避让：`~/.pi/agent/`（全局扩展、`sessions/`、`logs/`）、`~/.pi/agent/extensions-data/**`（用户级配置；跑 e2e 未隔离 HOME 时会互相污染）、固定端口 / 本地数据库 / 包管理器缓存 / 容器名。

### 7. 删除前先列「会一起消失的 ignored 文件」

`git worktree remove` 会**静默删掉** ignored 文件。本仓的 `.pi`（含 extensions / logs / extensions-data / todos / tmp）与 `.env*` 都在这个范围内：

```bash
git -C <worktree 路径> status --ignored --porcelain
```

把清单交给用户确认，**不要只报"工作区干净"**（`status --porcelain` 看不到 ignored 文件，会让人误以为没有东西会丢）。

## 安全护栏（必须遵守）

1. **不做远端操作**（ADR-0019）：插件不 push、不建 PR。合并成功后提示用户自行 `git push`。agent 也不要代劳 push。
2. **print 模式删除陷阱（高危）**：非 TUI 模式下 `/worktree delete <name>` 的确认弹窗自动通过——若 worktree 有未提交/未跟踪改动，会**静默 --force 强删并丢弃改动，无任何提示**。因此 print 模式下删除前必须先 `git -C <worktree 路径> status --porcelain` 确认干净，或明确警告用户有未提交改动。
3. **仅删除本地分支**：删除已合并的 worktree 会自动删除本地分支 `wt/<name>`，但**不会触碰远端**（对齐护栏 1 的"不 push"）。若远端存在 `origin/wt/<name>`，需用户自行 `git push origin --delete` 清理。
4. **会话文件不自动清理**：删除 worktree 后，其会话文件仍留在 `~/.pi/agent/sessions/`（便于 `/resume` 找回），需用户手动清理，agent 不必代删。
5. **worktree-local rebase**：git 禁止 rebase 一个正被其他 worktree checkout 的分支，变基必须在持有该分支的 worktree 目录内执行。插件已处理此约束，agent 不要从主仓库对 worktree 分支执行 rebase。
6. **组批量合并要求目标检出不在 merge 进行中**（`MERGE_HEAD` 存在即硬拒）；主检出的未提交改动**不是**拒绝理由——`execMerge` 内部会 stash → 合并 → pop，不会把在途改动卷进提交。所以不要替用户"先 commit 掉再合并"。
7. **基点默认取本地 ref，不隐式 fetch**（ADR-0061）：`create` / `merge` / `rebase` / `use main` 的目标分支都按解析链取**本地**分支；想看远端差距得显式指定 `origin/<b>`。要基于远端最新？先自己 `git fetch` 再操作，不要指望插件代劳。
8. **对齐（对齐 = 丢弃）的前提**：只有**本轮已合入**目标分支的成员才能对齐（reset）；未合入成员一律用 `group sync`（rebase，保留提交）。对齐前的旧 tip 会记入结果与日志（可经 reflog 找回）。

## 组声明与日常三件套（本机，不入库）

仓库级组声明：`<repo>/.pi/extensions-data/pi-worktree/config.json`（`.pi` 被 gitignore → **不随仓库分发**，
新机器 / 新 clone 需重建一次）。当前声明一个组：

| 组    | baseRef | 成员                                                              | 策略   |
| ----- | ------- | ----------------------------------------------------------------- | ------ |
| `all` | `dev`   | bugfix / context / observability / security / tool / verification | squash |

```bash
/worktree group create all   # 只补建缺失成员（补建 ≠ 重建）
/worktree group merge  all   # 按花名册顺序 squash 合并，fail-fast 可续跑
/worktree group sync   all   # 非破坏性对齐（未合入成员走 rebase）
```

`scripts/recreate-worktrees.sh` **保留**：它是「销毁重建」（删目录与分支），组 `create` 只补建缺失成员，
二者不等价——灾难恢复 / 彻底重来仍用脚本。

## worktree 重建

6 个 worktree 对应 extensions 子类（bugfix 为跨类修复）：

| worktree      | 分支               | 对应                       |
| ------------- | ------------------ | -------------------------- |
| bugfix        | `wt/bugfix`        | 跨类 bug 修复              |
| context       | `wt/context`       | `extensions/context`       |
| observability | `wt/observability` | `extensions/observability` |
| security      | `wt/security`      | `extensions/security`      |
| tool          | `wt/tool`          | `extensions/accuracy`      |
| verification  | `wt/verification`  | `extensions/verification`  |

```bash
# 清空并重建全部 worktree（从当前 dev 拉）
bash scripts/recreate-worktrees.sh

# 仅重建某一个
bash scripts/recreate-worktrees.sh context
```

> ⚠️ 脚本会删除对应 worktree 目录及其分支，**未提交改动会丢失**。运行前先 `git -C <worktree> status --short` 检查无未提交工作。

仓库级组声明（`all` = 6 个成员 worktree）与 `group create/merge/sync` 见技能 `worktree`。

## 合并规则（强制）

| 边界           | 方式                 | 约束                                                                   |
| -------------- | -------------------- | ---------------------------------------------------------------------- |
| worktree → dev | `git merge --squash` | 1 特性 = 1 提交，dev 历史保持干净                                      |
| dev → main     | `git merge --no-ff`  | dev 永不 reset、连续开发；**禁止 squash dev → main**（丢历史导致分叉） |

> 批量执行等价于逐条手工：`/worktree group merge all` 按花名册顺序逐个 squash 合并（fail-fast、可续跑）；
> 单次仍可用上表手工命令。

**worktree 复用铁律**：worktree 通过 squash 合入 dev 后，自身与 dev 分叉。**合入的当轮就要对齐**（不要等下次复用时才做），否则分支会带着已合并的旧版本继续漂移，下一次合并变成「假分叉 + 真冲突」。

- 对齐（agent 侧，不碰 `reset --hard`）：`git -C <worktree> switch -C <branch> dev`（工作区脏时先问用户，别硬来）。
- 整组对齐可用 `/worktree group sync all`（未合入成员走 rebase 保留提交，不丢改动；手工 `reset --hard` 仅人类兜底）。
- 为什么不能拖：squash **不记祖先**，迟迟不对齐会让「落后 N 个提交」持续累积，冲突全落在 ADR 编号、`docs/adr/INDEX.md`、`README` 表格这类文本上，看起来像功能冲突，实际是同一份内容的新旧版本。

**特殊情况**：仅在 dev 历史严重混乱（如大量 merge 提交）且用户明确要求时，才允许 squash dev → main 一次性压平；压平后立即 `git reset --hard main` 让 dev 重新对齐，并在压平前打 `archive/dev-<日期>` tag 保留历史。
