# Sync Tool 参考文档

`sync-to-local-pi` 是一个配置驱动的资源同步工具，将本项目的扩展、技能、主题、提示同步到 Pi 代理目录。

## 安装

```bash
# 在工程根目录安装依赖
npm install
```

## 用法

### Profile 模式（配置文件驱动）

通过 YAML 配置文件定义 Profile，按场景同步不同组合：

```bash
# 使用默认 Profile（配置文件中第一个）
npx tsx scripts/sync-to-local-pi.ts

# 指定 Profile
npx tsx scripts/sync-to-local-pi.ts --profile user-install

# 同步所有 Profile
npx tsx scripts/sync-to-local-pi.ts --all

# 使用自定义配置文件
npx tsx scripts/sync-to-local-pi.ts --profile dev-test --config ./my-config.yaml

# Dry-run 预览
npx tsx scripts/sync-to-local-pi.ts --dry-run --profile user-install
```

### 内联模式（命令行直接指定）

适用于开发中快速测试，无需编辑配置文件：

```bash
# 同步单个扩展
npx tsx scripts/sync-to-local-pi.ts --ext sandbox --target ./.pi/test

# 同步多个扩展 + 主题
npx tsx scripts/sync-to-local-pi.ts --ext sandbox --ext pi-logger --theme nightowl --target ./.pi/test

# 同步技能
npx tsx scripts/sync-to-local-pi.ts --skill my-skill --target ./.pi/test

# 同步到用户目录
npx tsx scripts/sync-to-local-pi.ts --profile user-install

# 只同步单个插件到用户目录（推荐）
npx tsx scripts/sync-to-local-pi.ts --profile user-install --ext permission-gate
```

> **同步到真实用户目录 `~/.pi/agent` 的三种方式：**
>
> - `--profile user-install`：整个 profile（按「受管资产」语义剪 stale）。
> - `--profile user-install --ext <name>`：**单插件白名单**——只同步点名的资产，
>   其他资源类型本次不参与，且**禁用 stale 剪枝**（绝不删除未点名的资产）；
>   点名项不在该 profile 清单内时快速失败。
> - `--ext <name> --target ~/.pi/agent`：inline 单插件，**默认不删除**任何文件。
>
> ⚠️ 唯一仍然硬阻断的是 **`--purge` 指向 `~/.pi` / `~/.pi/agent`**：`--purge` 会递归删除
> 目标中不属于本次同步的一切，指向真实用户目录等于全毁（代码级护栏）。
> （profile 模式的默认删除行为见下文「删除语义」——只剪「受管资产」。）

## 配置文件结构

默认配置文件: `scripts/sync-profiles.yaml`

```yaml
profiles:
    my-profile:
        description: '用途描述'
        target: '~/.pi/agent' # 目标目录（支持 ~ 展开、相对路径、绝对路径）
        extensions: '*' # "*" = 全部，或 ["sandbox", "logger"]
        skills: '*' # "*" = 全部，或 ["my-skill"]
        themes: ['nightowl'] # 只同步指定的主题
        prompts: ['*'] # "*" = 全部
        exclude: # 排除列表（可选）
            extensions: ['sandbox'] # 排除需要特殊设置的扩展
```

### 四个资源字段的三态（`extensions` / `skills` / `themes` / `prompts`）

| 写法             | 含义               | 严格剪枝（profile 模式） | `--purge`  |
| ---------------- | ------------------ | ------------------------ | ---------- |
| 省略该字段       | **不接管**这类资产 | **不剪**（整类豁免）     | **不镜像** |
| `[]`             | 声明为空集         | 目标里该类的受管资产全删 | 同左       |
| `['*']` 或 `'*'` | 全量               | 目标里的孤儿受管资产被删 | 同左       |
| `['a','b']`      | 白名单             | 不在名单的受管资产被删   | 同左       |
| `null` / 非数组  | 配置错误           | **快速失败**（不写不删） | —          |

**为什么区分「省略」和 `[]`**：一个是「这不归我管」，一个是「我要求这里为空」，而后者会
**删除**目标里的资产（不可逆）。把两者混同，等于一个忘写的字段就能删掉用户目录里的所有主题。
`null` 是典型的 YAML 误写（`themes:` 后面留空），一律快速失败而不是当空集。

省略掉某类型后，`--purge` 也不会镜像它（运行时会 `warn` 提示「`--purge` 已忽略上述未声明类型」）——
要让目标真的变空，请显式写 `[]`。

> **平铺布局的零资源 profile 不剪枝**：若整个 profile 解析出 0 个要同步的资源（全省略，或四下都写 `[]`），
> sync 会打印 `No resources to sync` 并在有「声明为空」的类型时 `warn` 提示——这种情况下**不执行任何删除**
> （严格剪枝与 `--purge` 都跳过）。要清理平铺目标，请至少声明一个真实要同步的资产。包布局仍剪枝已声明的扩展或技能类型；显式 `[]` 可以移除该类的最后一个受管包。

### 资源类型与目录映射

| 资源类型   | 源目录                                                                                              | 目标子目录             | 说明                                                   |
| ---------- | --------------------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------ |
| extensions | `extensions/` (含 `tui/` `context/` `security/` `auto/` `accuracy/` `verification/` `meta/` 子目录) | `<target>/extensions/` | 按功能分类存放，同步脚本递归搜索所有子目录，按名字匹配 |
| skills     | `skills/`                                                                                           | `<target>/skills/`     |                                                        |
| themes     | `themes/`                                                                                           | `<target>/themes/`     |                                                        |
| prompts    | `prompts/`                                                                                          | `<target>/prompts/`    |                                                        |

> uv 的 `intercepted-commands/` 已迁入扩展目录（`extensions/accuracy/uv/shims/`，ADR-0074），
> 不再作为仓库根独立目录同步或独立用途。

### 插件自带资源（内嵌 skills / prompts，ADR-0022 / ADR-0164）

扩展目录可以自带技能与 prompt 模板，随扩展一起同步，**无需**在 `sync-profiles.yaml` 里再列一遍：

| 类型   | 源位置                               | 声明字段（扩展根 `package.json`）  | 落盘位置（flat 布局）                        |
| ------ | ------------------------------------ | ---------------------------------- | -------------------------------------------- |
| skills | `extensions/<分类>/<扩展>/skills/*/` | `pi.skills`（如 `["./skills"]`）   | `<target>/skills/<name>/`                    |
| prompt | `extensions/<分类>/<扩展>/prompts/`  | `pi.prompts`（如 `["./prompts"]`） | `<target>/prompts/<name>`（`name` 含 `.md`） |

- **只认声明，不认目录约定**：有 `skills/` 或 `prompts/` 目录却没声明（`pi.skills` / `pi.prompts` 为 `undefined`），sync 不会装它们——否则运行期贡献式扩展（`org`，声明 `"skills": []` + `resources_discover`）本应只在岗可见的技能会被装到全局。
- **包布局**（`--layout package`）：资源随单元目录原样落盘到 `<namespace>/<id>/`，`catalog.json` 条目的 `skills` 清单由同一份声明产出（`scripts/lib/bundled-resources.mjs`）。
- **撞名 fail-fast**：内嵌技能名 = 目录名，内嵌 prompt 名 = 文件名（含 `.md`）；与顶层 `skills/`、`prompts/` 或另一扩展的内嵌资源同名时，sync 直接报错退出（退出码 1），不静默覆盖。
- **受管资产**（ADR-0037）：内嵌资源名并入源清单，从目标移出后会按受管资产剪枝，而不是当第三方永久保留。
- **门禁**：`npm run lint:plugin` 第 5 组「资源声明」校验声明缺失、空声明、frontmatter、prompt 文件名与撞名（判据见 ADR-0164 D4）。

> **扩展分类说明**：`extensions/` 下现有 7 个分类子目录，同步脚本的 `--ext <name>` 模式会自动递归搜索，用户无需关心扩展在哪个子目录下。详情见 [AGENTS.md](../AGENTS.md#扩展分类体系)。

### 配置合并规则

全局配置 `~/.pi/agent/sync-profiles.yaml` 和项目本地配置合并，项目本地优先。同名 Profile 以项目本地为准。

## 开发工作流

```
代码开发 → 内联模式同步到测试目录 → 在 Pi 中测试
    → 通过测试 → Profile 模式同步到用户目录
```

```bash
# 1. 开发时快速测试
npx tsx scripts/sync-to-local-pi.ts --ext my-extension --target ./.pi/test

# 2. 测试通过后部署到用户目录
npx tsx scripts/sync-to-local-pi.ts --profile user-install
```

## 增量同步

脚本通过比较源和目标的 mtime（修改时间）和文件大小来判断是否需要更新：

- **mtime**：只在源文件比目标文件**更新**时才复制（秒级精度）
- **文件大小**：大小不同时也会复制
- **忽略目录**：`node_modules/`、`.git/` 等生成目录不参与比较
- **SKIP**：源和目标完全一致时跳过，不执行任何写操作

## npm install 处理

当同步的扩展目录包含 `package.json` 且有 `dependencies`、`devDependencies` 或 `peerDependencies` 时，脚本自动执行 `npm install`：

1. 资源复制到目标后，检查目标路径是否存在 `package.json`
2. 如果有依赖声明，执行 `npm install`（2 分钟超时）
3. 安装结果记录到日志（成功/失败）
4. Dry-run 模式下会提示但不会实际执行

## npm 包风格扩展支持

`extensions/` 下的某些扩展具有完整的 npm 包结构（`package.json` + `src/` + `tsconfig.json`），称为 **npm 包风格扩展**。

脚本自动检测此类扩展（目录中包含 `package.json` 且含有 `pi.extensions` 字段），并在同步后：

1. 自动执行 `npm install`（安装 `devDependencies` 如 `@earendil-works/pi-tui` 等）
2. 创建 `index.ts` 桥接文件，内容为 `export { default } from "./src/index.ts";`

这个桥接文件让 Pi 的自动发现机制能正确加载扩展（Pi 要求目录形式扩展必须有 `index.ts` 入口）。

### 示例

```yaml
profiles:
    project:
        extensions: '*'
        # npmBuild 是可选的显式声明，仅用于文档目的。
        # 脚本会自动检测所有 npm 包风格扩展，无需手动列出。
        npmBuild: ['_widget-wrangler', 'demo-catch-the-fox']
```

> **注意**：桥接文件指向 `src/index.ts` 而非编译后的 `dist/index.js`，
> 因为 Pi 使用 jiti 加载 TypeScript，不需要预编译。这避免了在目标目录
> 运行 `tsc` 所需的环境依赖。

## 本地依赖处理

### 什么是本地依赖？

本地依赖是指不发布到 npm registry、仅在本地文件系统中通过 `file:` 协议引用的包。

示例：`@zenone/pi-logger`

```json
{
	"devDependencies": {
		"@zenone/pi-logger": "file:extensions/meta/pi-logger"
	}
}
```

当 `npm install` 执行时，npm 会创建一个从 `node_modules/@zenone/pi-logger` 指向 `extensions/pi-logger/` 的符号链接。

### 为什么需要特殊处理？

当扩展被同步到目标目录（如 `~/.pi/agent/extensions/sandbox/`）后，它的 `package.json` 中可能声明了需要 `@zenone/pi-logger` 等本地包。但目标目录中没有这个本地包，所以 `npm install` 会失败。

同步脚本需要做以下事情：

1. **检测**：扫描扩展的 `package.json`，识别所有 `file:` 协议的依赖
2. **映射**：将源路径（相对于项目根）转换为目标路径可解析的形式
3. **链接**：在目标目录的 `node_modules` 中创建正确的符号链接

### 策略

对于 `file:` 协议的本地依赖，当前脚本在目标目录执行 `npm install`。由于 `file:` 路径是相对于源 `package.json` 的，复制到目标后路径不匹配。可选的解决方案：

**创建符号链接（推荐）**：在目标目录的 `node_modules` 中，为每个 `file:` 协议依赖创建指向项目源目录的符号链接：

```bash
mkdir -p ~/.pi/agent/extensions/sandbox/node_modules
ln -s /path/to/project/extensions/pi-logger ~/.pi/agent/extensions/sandbox/node_modules/@zenone/pi-logger
```

> **Windows 注意（[ADR-0151](adr/0151-windows-portability-baseline.md) `D4`）**：`ln -s` 在 Windows 上需要 Developer Mode 或管理员权限，普通账户会 `EPERM`。
> 脚本自身在 `win32` 上改用 **junction**（目录联接，`fs.symlinkSync(target, path, 'junction')`），无需任何特权；
> 手工修链接时同理——用 `mklink /J`（cmd）或 `New-Item -ItemType Junction`（PowerShell），不要用 `mklink /D`（那仍是符号链接）。

**全局 npm link**：如果依赖在多个扩展间共享，也可以通过 `npm link` 注册到全局：

```bash
cd extensions/meta/pi-logger && npm link
cd ~/.pi/agent/extensions/sandbox && npm link @zenone/pi-logger
```

### 新增本地依赖时的操作指南

1. 在工程根目录 `package.json` 中声明 `file:` 依赖
2. 执行 `npm install`，验证 `node_modules/@zenone/my-new-pkg` 已正确链接
3. 在扩展中使用 `import` 引用
4. 在本文档中添加说明
5. 确保 `sync-profiles.yaml` 中不会错误排除新包
6. 验证同步：`npx tsx scripts/sync-to-local-pi.ts --dry-run --profile user-install`

### 已知的本地依赖

| 包名                  | 源路径                       | 说明                                                    |
| --------------------- | ---------------------------- | ------------------------------------------------------- |
| `@zenone/pi-logger`   | `extensions/meta/pi-logger/` | 统一日志系统，所有扩展必须接入                          |
| `@zenone/pi-selector` | `extensions/meta/selector/`  | 共享选择器，confirm-destructive、permission-gate 等使用 |

## 排除项 / 资源变更（stale 处理）

当 Profile 的 `exclude` 列表排除了某些资源，或 Profile 的 include 列表不再包含之前同步过的资源时，目标目录中对应的旧文件/目录会被识别为 **stale**。

删除谓词（ADR-0037，profile 模式默认生效，无需 `--purge`）：

```text
受管资产（名字 ∈ 本仓库源清单） ∧ 不在当前 profile 有效集合 ∧ 不在保护名单 → 删除
```

- **受管资产**：目标中名字能在本仓库源清单（`extensions/`、`skills/`、`themes/`、`prompts/`）按名匹配到的资产。
- **有效集合** = include（`*` 或显式清单）减去 exclude。
- **第三方资产**（名字不在源清单，如 herdr 安装的集成）默认**永不删除**，仅 `--purge` 清。
- **墓碑清单**（`retired`，`sync-profiles.yaml` 顶层字段）：本仓库曾管理、现已下架/内嵌的扩展名。
  它们并入源清单，目标残留被当作受管资产删除——否则被误判为第三方永久保留，与内嵌后重新注册的
  同名扩展重名（`tools:1` / `tools:2`）。见 ADR-0037 修订 1。
- **保护名单**（`PROTECTED_EXTERNAL`）中的第三方集成，`--purge` 也跳过。
- **形态冲突残留**：平铺同步会将同名但形态不同的旧入口移入目标下的 `.flat-layout-backup-*`，不丢弃本地修改。含名称过滤的同步只处理本次点名的扩展；`--dry-run` 只报告。备份路径见同步输出与 `[BACKUP form-conflict]` 日志。备份置于自动发现目录之外，避免新旧入口双加载。若当前用户级或项目级声明禁用了旧入口，同步会在移动前拒绝，请先调整禁用规则。
- **包布局（`--layout package`）**：更新选中的已安装包前会校验旧 catalog 哈希，内容漂移时拒绝覆盖。请备份本地改动并恢复已安装版本，再重试。剪枝仅作用于命名空间内的受管包；命名空间外的主题和提示词仅同步选中项，不剪枝，即使对应字段为 `[]`。命名空间中有未登记目录时，同步会报出目录名并停止，不认领也不删除。

内联模式默认不删（仅 `--purge` 才清）。此行为适用于所有资源类型：extensions、skills、themes、prompts。

## 日志

每次同步操作追加到 `scripts/sync-to-local-pi.log`：

```
[2026-07-09T14:30:00+08:00] [INFO] Profile "user-install" started
[2026-07-09T14:30:00+08:00] [NEW] extensions:sandbox → /home/user/.pi/agent/extensions/sandbox
[2026-07-09T14:30:01+08:00] [DELETE] extensions:sandbox → /home/user/.pi/agent/extensions/sandbox
[2026-07-09T14:30:01+08:00] [WARN] Running npm install in /home/user/.pi/agent/extensions/sandbox
[2026-07-09T14:30:05+08:00] [INFO] Profile "user-install" completed (1 resources, 1 new)
```

操作类型：

- `[NEW]` — 新增文件（目标不存在）
- `[UPDATE]` — 更新已存在的文件
- `[DELETE]` — 因 exclude 或 include 列表变更而删除的老文件
- `[SKIP]` — 文件未变化，跳过

## 目标目录

| 路径             | 说明                      |
| ---------------- | ------------------------- |
| `~/.pi/agent/`   | Pi 实际读取的全局代理目录 |
| `<project>/.pi/` | 项目本地目录              |

## 删除语义与 --purge（安全机制）

**profile 模式默认「严格剪枝」**：sync 删除目标中「受管但不在当前 profile 有效集合」的资产（第三方资产保留），根治插件在 profile 间迁移后的重名/孤儿副本。

**显式全量镜像：`--purge`**：如需将目标目录镜像为"仅包含本次同步资源"（连第三方一起删除），显式加 `--purge`（仍跳过保护名单）：

> 未声明（省略）的资源类型**不在镜像范围内**：`--purge` 只清理「本 profile 已声明的类型」里的多余资产，
> 省略掉的类型会原样保留并 `warn` 提示。要让整类为空，请显式写 `[]`。

```bash
# 内联模式：清空 ./.pi/test 中不属于 pi-logger 的文件
npx tsx scripts/sync-to-local-pi.ts --ext pi-logger --target ./.pi/test --purge

# profile 模式：全量镜像（连第三方资产也删）
npx tsx scripts/sync-to-local-pi.ts --profile user-install --purge
```

每次使用 `--target`（内联模式）或 `--purge` 时，控制台输出与日志文件
（`scripts/sync-to-local-pi.log`）都会写入 `WARN` 级别警告，提示该操作的范围
与清理行为，便于审计追溯。

## 配置重置（pi-config profile）

被**删除**、且目标下存在 `extensions-data/<plugin>/config.json`
（即该插件保存过 pi-config profile）的插件，sync 结束后会弹出一个聚合多选列表
（「被更新」的插件不再进列表——更新不重置用户配置，见 ADR-0037 修订 2）：

- `↑/↓` 移动、`空格` 勾选、`a` 全选/全不选、`回车` 确认、`Ctrl+C` 中止（=全保留）
- 勾选 = 重置：先备份 `config.json` 到 `config.json.bak-<YYYYMMDD-HHMMSS>`，再删除，
  插件下次启动回落内嵌默认 profile（同目录仅保留最新 3 份备份，更早的自动清理）
- 未勾选 = 保留现有配置

非交互环境（CI / husky / e2e / 管道）自动降级为**全保留**并打印 `WARN`；
`--dry-run` 不弹交互提示、不落盘，仅打印 `[would reset] <plugin>` 预览。

## 快速参考

```bash
# 全量同步（默认：执行所有 profile）
npx tsx scripts/sync-to-local-pi.ts

# 仅同步单个 profile
npx tsx scripts/sync-to-local-pi.ts --profile user-install
npx tsx scripts/sync-to-local-pi.ts --profile project

# 开发中快速测试（内联模式，只同步不删除）
npx tsx scripts/sync-to-local-pi.ts --ext foo --target ./.pi/test

# 预览所有 profile 的变更
npx tsx scripts/sync-to-local-pi.ts --dry-run
```

> **同步到用户目录（`~/.pi/agent`）的三种方式**（ADR-0037 语义）：
>
> ```bash
> npx tsx scripts/sync-to-local-pi.ts --profile user-install                        # 整个 profile
> npx tsx scripts/sync-to-local-pi.ts --profile user-install --ext permission-gate  # 只同步一个插件（推荐）
> npx tsx scripts/sync-to-local-pi.ts --ext permission-gate --target ~/.pi/agent     # inline 单插件
> ```
>
> - **删除语义（ADR-0037）**：profile 模式默认「严格剪枝」——删除目标中「受管但不在当前 profile 有效集合」的资产（含 `retired` 墓碑清单登记的已下架/内嵌扩展）；**profile 里省略掉的资源类型整类豁免**（不接管 ⇒ 不剪，`--purge` 也不镜像）；第三方资产默认保留，仅 `--purge` 才清。inline 模式（给了 `--target`）**默认不删**目标中任何文件。
> - **单插件白名单**（`--profile X --ext Y`）是**排他过滤**：只同步点名的资产，其他资源类型本次不参与，且**禁用 stale 剪枝**（绝不删除未点名的资产）；点名项不在该 profile 清单内时快速失败，点名的类型若在该 profile 里被**省略**（不接管）同样快速失败（不会静默跳过）。
> - ⚠️ 唯一仍硬阻断的是 **`--purge` 指向 `~/.pi` / `~/.pi/agent`**：`--purge` 递归删除目标中不属于本次同步的一切，指向真实用户目录等于全毁（代码级护栏保留）。
> - 每次运行都会在控制台与日志输出 `WARN`，说明本次是否发生删除。
> - **坑**：其他 worktree 跑一次 sync 会把用户级覆盖成本 worktree 的版本；本 worktree 未提交的改动只有在**本 worktree 跑 sync** 后才生效（曾出现“新特性在用户级看不到”）。
