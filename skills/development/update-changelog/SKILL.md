---
name: update-changelog
description: '在更新 changelog 前阅读此技能（插件级：提交前写插件目录 CHANGELOG；仓库级：dev/main 推送前写根 CHANGELOG）'
version: 0.2.0
---

更新 changelog。本技能有两种用法，先认场景再动手：

- **插件级**（插件目录有改动、commit 前必做）→ 见下「插件级 CHANGELOG」，只写
  `extensions/<cat>/<name>/CHANGELOG.md`，不碰根 `CHANGELOG.md`。
- **仓库级**（`dev`/`main` 推送前必做）→ 走下面的「分步流程」，写仓库根 `CHANGELOG.md` 的
  `Unreleased`，可从各插件 `CHANGELOG.md` 汇总精简。

## 插件级 CHANGELOG（插件目录）

适用：一次性改动落在某个插件目录里，提交前抬版本号 + 记一笔。

1. 确认改动面（含未提交）：`git status --short -- <插件目录>`、`git log --oneline -5 -- <插件目录>`；
   需要细节时 `git diff -- <插件目录>`。
2. 定版本号（**语义判断**，lint 管不了）：
    - 不向后兼容（删/改既有命令、工具名、配置项、默认行为）→ 第一段 +1（`1.0.0` → `2.0.0`）；
    - 新能力（新命令/工具/配置项/选项）→ 第二段 +1（`0.1.0` → `0.2.0`）；
    - 只修 bug / 内部整理 → 第三段 +1（`0.1.0` → `0.1.1`）。
3. 同步两处：插件 `package.json` 的 `version`，以及 `CHANGELOG.md` 最顶部插入/改写一节：
    ```markdown
    ## 0.2.0 (2026-12-19)

    - 面向用户的一句话变更
    ```
    格式硬约束（`npm run lint:changelog` 强制）：单一级标题 `## <x.y.z> (<YYYY-MM-DD>)`、
    从新到旧严格降序、**最上一节必须等于 `package.json` 的 `version`**、每节至少一条 `- ` 条目。
4. 条目写法同下面「内容指南 / 风格指南」：写对用户有影响的，不写内部重构与笔误，
   代码引用用反引号。
5. 跑 `npm run lint:changelog`，必须绿后才能 commit。

插件级不做「TODO 审查」（那是仓库级发版动作）。

## 仓库级：分步流程

### 1. 确定基线版本

基线 = **最近一次发布 tag**。本仓库的发布 tag 约定打在 `main` 上，而 changelog 通常在 `dev` 上写，
两者在每次发版后必然分叉 —— 所以基线**必须显式锚 `origin/main`**。
下面的 `origin/main` 是本仓库口径；若在默认分支不叫 `main` 的仓库用这份技能，把它换成该仓库的默认分支
（对应「编写 changelog 时的基本规则」里那条），不要直接照抄。

```bash
# 基线 = 最近一次发布 tag（tag 打在 main 上，当前分支的 describe 会拿到旧 tag）
# fetch 失败必须停下：本地 origin/main 与 tag 会一起停在旧版本，交叉校验也会跟着"自洽"通过
# 失败原因不止网络/凭据：远端不叫 origin、本地同名 tag 与远端分叉（would clobber existing tag）、ref 被锁等。
# 先看 git 自己的报错，不要一律当成网络问题重试。
git fetch --tags origin || { echo "ERROR: git fetch 失败（先读上面 git 的原始报错：网络/凭据、无 origin 远端、本地与远端同名 tag 冲突等）。本地 origin/main 与 tag 可能已过期，不要在此基础上继续" >&2; exit 1; }
BASE="$(git describe --tags --abbrev=0 origin/main)" || { echo "ERROR: origin/main 上找不到可达的发布 tag" >&2; exit 1; }

# 交叉校验：基线 tag 必须等于 origin/main 上的 package.json 版本
# （tag 打错分支、漏打、或选中历史遗留 tag 时，这里会红）
# 注意：package.json 用 tab 缩进，版本提取必须用 [[:space:]] 容错；只吃空格会读出空值，让本校验静默失效
MAIN_VERSION="$(git show origin/main:package.json 2>/dev/null | sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)"
# 取不到版本 = 校验无法执行，同样要红（不许"校验不了就跳过"）
[ -n "$MAIN_VERSION" ] || { echo "ERROR: 读不到 origin/main:package.json 的 version，交叉校验无法执行" >&2; exit 1; }
if [ "$BASE" != "v$MAIN_VERSION" ]; then
	echo "基线不可信：tag=${BASE}，但 origin/main 的 package.json=v${MAIN_VERSION}" >&2
	exit 1
fi

echo "基线=$BASE 未发布提交=$(git rev-list --count "$BASE"..HEAD)"
```

最后一行打印的「未发布提交」条数就是本次 changelog 该覆盖的规模。数字明显偏大（把已发布内容又算进来了）
就是口径错了——停下来查，不要照着写。

**本仓库实测反例（2026-10-30）**：在 `dev` 上跑 `git describe --tags` 得 `v0.2.0`，真实基线是 `v0.3.0`
（tag 打在 main 的 `--no-ff` merge 提交上，不在 dev 的可达路径）→ 会把 v0.3.0 已发布的一整段当新变更重写。
同一状态下若再去掉 `--tags`，还会再退一版（得 `v0.1.0`）——两种写法都错，只是偏的程度不同。

**三条禁令**（下面的 tag 分布是 **2026-10 实测快照**，会随发版变化，只用于说明「为什么」，不要当断言用）：

- 不许按版本号或日期排序取最新 tag：仓库残留无 `v` 前缀的数字 tag（如 `1.0.1`…`1.6.0`），且它们的日期可能
  比真正的新基线还早（快照里 `1.6.0` 是 2026-04-17，而 `v0.3.0` 是 2026-10-20）；`git tag --sort=-v:refname`
  会选出更早的高版本号 tag（快照里是 `v1.3.0`）。
- 不许用 commit message 找基线：`release: vX.Y.Z` 在 dev（changelog 落定提交）与 main（`--no-ff` merge 提交）各有一条同名。
- 校验不过时必须停下询问，**不许**回落到当前分支的 `describe`，也不许退化成某个内部提交号。

若用户显式给了基线版本，不要直接采信：把 `BASE` 换成它，重跑上面的交叉校验（tag 必须可从 `origin/main`
到达、且与 `origin/main:package.json` 版本一致），不满足就停下询问。

### 2. 查找 git 中的提交

复用第 1 步得到的 `$BASE`，**不要**在这里重新 `describe`（否则又会拿到当前分支的旧 tag）：

```bash
git log "$BASE"..HEAD --oneline   # 提交清单
git diff --stat "$BASE"..HEAD     # 改动面（只含未发布提交）
```

### 3. 更新 changelog

阅读现有的 changelog 文件（`CHANGELOG.md`，如果不存在则用 `CHANGELOG`），检查是否有尚未纳入的变更，然后把它们添加进去。始终只把内容添加到 "Unreleased" 部分。如果还没有这一节，就在顶部按照现有 changelog 的风格补一个（例如 `## Unreleased` 与 `## [Unreleased]`）。

仓库级更新可以拿各插件的 `CHANGELOG.md` 当原料：`git diff "$BASE"..HEAD --stat -- 'extensions/**/CHANGELOG.md'` 找出本期动过的插件，读它们的新增节，按根 changelog 的分组（破坏性变更 / 新增 / 修复）**汇总、去重、精简**后写入 `Unreleased`；插件级的细节不重复搬，只留对整仓用户有意义的。

## 编写 changelog 时的基本规则

### 内容指南

- 关注对用户有影响的显著变化（功能、修复、破坏性变更）
- 如果有 PR 号，就写上（`#NUMBER`），但不要写原始提交哈希
- 忽略不重要的变更（拼写错误、内部重构、次要文档更新）
- 相关改动可以适当归类合并
- 按重要性排序：先写破坏性变更，再写新功能，最后写修复

### 风格指南

- 使用有效的 Markdown 语法
- 每条条目都以过去式动词或描述性短语开头
- 保持条目简洁，但足够清楚地说明变更内容
- 对每一项变更使用项目符号（`*` 或 `-`）
- 对代码引用使用反引号格式（例如 `` `foo.cleanup` ``）

### 示例格式

```markdown
## 2.13.0

- Added multi-key support to the `|sort` filter. #827
- Fix `not undefined` with strict undefined behavior. #838
- Added support for free threading Python. #841

## 2.12.0

- Item or attribute lookup will no longer swallow all errors in Python. #814
- Added `|zip` filter. #818
- Fix `break_on_hyphens` for the `|wordwrap` filter. #823
- Prefer error message from `unknown_method_callback`. #824
- Ignore `.jinja` and `.jinja2` as extensions in auto escape. #832
```

### 好的示例与不好的示例

**好的示例：**

- `Fixed an issue with the TypeScript SDK which caused an incorrect config for CJS.`
- `Added support for claim timeout extension on checkpoint writes.`
- `Improved error reporting when task claim expires.`

**不好的示例：**

- `Fixed bug`（太模糊）
- `Updated dependencies`（除非是安全修复，否则不重要）
- `Refactored internal code structure`（内部改动，不是面向用户的）
- `Fixed typo in comment`（不重要）

## 备注

- 如果当前 changelog 已经有 "Unreleased" 段落且其中有内容，就把新内容追加到它里面，而不是替换它
- 保留现有 changelog 的风格与格式（标题、列表样式、顺序、空行）
- 如果仓库使用了不同的默认分支名，就把它视为"当前版本"，而不是 `main`
- 如果不确定某项改动是否重要，宁可把它写进去，也不要漏掉

## TODO 审查（发版/更新 changelog 前必做）

本仓库的工程级 TODO 统一集中在 `.pi/todos/TODO.md`（单一事实来源，本地开发记录，不随代码分发）。每次更新 changelog 前，先做一次 TODO 审查，把「已完成」和「未完成」区分清楚，避免 changelog 遗漏已落地的修复。

> **文件不存在则跳过**：`.pi/todos/TODO.md` 是本地开发记录（gitignore 内），其他机器 clone 后可能没有此文件。若文件不存在，直接跳过本节审查，无需创建或报错。

### 审查流程

1. **读取集中清单**：`.pi/todos/TODO.md`，定位「已完成（归档）」和各级未完成分区。
2. **逐项验证未完成项**：对每条 `[ ]`（未完成）TODO，按它标注的「验证方式」检查代码/文件/测试是否已落地：
    - 检查对应文件/函数是否存在
    - 检查是否有测试覆盖
    - 用 `git log --oneline -- <相关文件>` 确认是否已有提交落地
3. **划掉已完成项**：把 `[ ]` 改为 `[x]`，移动到「已完成（归档）」分区，并在对应的 changelog 条目里体现这次落地。
4. **未完成项**：保留原状；如优先级发生变化（如某个 TODO 变成发布阻断），在清单里调整它的分区。
5. **新增 TODO**：一律登记到 `.pi/todos/TODO.md` 对应优先级分区（带状态、现状、验证方式），**禁止散落在代码注释之外的临时文件**（如 `TUI-TODO-*.md`、`*.scratch/*.md`）。

### 代码注释 TODO 的处理

- 代码内 `// TODO:` 注释**允许保留**（就近原则，方便阅读者当场看到），但必须同步登记到 `.pi/todos/TODO.md`，否则只有代码注释而无集中跟踪，审查时会被遗漏。
- 反之，`.pi/todos/TODO.md` 里某条 TODO 落地后，应同步删除/更新对应代码注释。

### 常用检查命令

```bash
# 列出所有未完成 TODO
grep -nE "^### \[ \]" .pi/todos/TODO.md

# 列出已归档 TODO
grep -nE "^### \[x\]" .pi/todos/TODO.md

# 确认某 TODO 相关的提交历史（示例）
git log --oneline -- extensions/meta/pi-lab/ui/panel.ts
```

## Tag 与 changelog 基线

- **tag 只打 `main`，且只用 annotated**（`git tag -a`），名字只允许 `v<major>.<minor>.<patch>`。
  理由：dev 是允许被 `reset --hard` / 压平重建的一侧，tag 钉在 dev 上会被改写丢成孤儿 tag；main 不会被改写。
  规则只约束新 tag：历史遗留 tag（lightweight、无 `v` 前缀等）保留不动、不追改，因此仓库里会长期混着
  不合规旧 tag。**这类 tag 的具体清单与计数不要写进本文档**（每次发版都会变，写进来必过期），需要时现查：
  `git tag --format='%(refname:short)|%(objecttype)'`。
- **tag 必须推到 `origin`**：基线与交叉校验读的都是 `origin/main` 与**远端** tag，没推送的本地 tag 会被
  `git fetch --tags` 忽略 → 下次写 changelog 时基线回落到上一个版本、交叉校验直接红。发版片段用
  `git push --follow-tags origin main` 一次推送分支与 annotated tag（`--follow-tags` 不带 lightweight）。
- **取基线一律锚 `origin/main`**：`git describe --tags --abbrev=0 origin/main`，并用「基线 tag ⇔
  `origin/main:package.json` 版本」交叉校验。dev 与 main 每次发版后必然分叉，**当前分支上的 `describe`
  会静默落到更旧的 tag**（带不带 `--tags` 落点还不同），把已发布的一整段当新变更重写；配方与实测反例见第 1 步。
- **不要靠 tag 列表挑基线**：不许按版本号排序（`--sort=-v:refname` 会选中历史遗留的高版本号 tag）或按日期
  取最新；也不许按 commit message 找——`release: vX.Y.Z` 在 dev（changelog 落定提交）与 main
  （`--no-ff` merge 提交）各有一条同名。
- **不再使用 lightweight tag**：`git describe` 不加 `--tags` 时只看 annotated，混用会导致再偏移一个版本。
- 若将来加 tag/changelog 一致性门禁：CI 必须 `fetch-depth: 0` + `fetch-tags: true` 并锚 `origin/main`，
  否则 CI 里既无 tag 也无 `origin/main`，门禁会假绿。**当前 tag 命名 / annotated 规则只被文档文本门禁覆盖，
  实际 tag 对象没有任何自动化门禁**（`test/vitest/scripts/changelog-baseline.test.ts` 校验 AGENTS/README
  的发版配方文本 + changelog 基线配方的执行层；执行层在缺 `origin/main`/tag 的环境自动跳过），属已知欠账。
