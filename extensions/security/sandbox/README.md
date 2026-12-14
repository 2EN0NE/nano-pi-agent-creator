# sandbox 沙箱（cwd 锚定的内核策略）

**一句话**：以 cwd 为锚，用 OS 内核（macOS Seatbelt / Linux Bubblewrap）限制 `bash` 与文件工具的读写与网络。
**解决什么**：agent 拥有与用户相同的权限，一次越界写或一次外传就穿透到宿主机；应用层守卫挡不住子进程。
**别用它**：想限制的是「模型能调哪些工具」时用 `preset`（沙箱不碰工具集，ADR-0065）；只想拦危险命令时用 `permission-gate`。

决策见 [ADR-0163](../../../docs/adr/0163-sandbox-backend-and-cwd-anchored-policy.md)。

## 安装

- 运行时依赖：`@anthropic-ai/sandbox-runtime`（取件产物已附带，Apache-2.0）。
- Linux 另需 `bubblewrap`（`bwrap`）、`socat`、`ripgrep`（`rg`）；macOS 只需 `rg`。
- pi 版本下限：跟随本仓基线。
- 三种落点：用户级 / 项目级（`.pi`）/ 离线包，均按取件说明登记，不直接引用导出目录。

## 接口

| 类型   | 名称                            | 说明                                                                                                   |
| ------ | ------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 工具   | `bash`                          | 启用时以内核策略包裹；不可用时按 ADR-0163 D5 处理                                                      |
| 工具   | `write`                         | 落盘经固定 worker 子进程，在内核策略下执行                                                             |
| 工具   | `edit`                          | 有 `@zenone/pi-edit` 时由它经受控写入口落盘；否则本扩展替换                                            |
| 拦截   | `read` / `grep` / `find` / `ls` | 经 `tool_call` 的应用层守卫：带 `path` 的只读工具一律按凭据读拒绝判定（`ffgrep` / `fffind` 同）        |
| 命令   | `/sandbox`                      | 子命令式（对齐 `/org`）：空参开状态面板；`on` / `off` / `allow <domain\|write\|read> <值>`；`?` 看全部 |
| 快捷键 | `alt+s`                         | 启用态下按一次禁用（启用请走 `/sandbox on`，避免误触一次性放开全部）                                   |
| flag   | `--no-sandbox`                  | 本次启动禁用沙箱（调试用）                                                                             |

## 配置

- 文件（三层，远 → 近）：
    - 用户级：`~/.pi/agent/extensions-data/sandbox/config.json`
    - 祖先目录链：每个祖先目录的 `.pi/extensions-data/sandbox/config.json`（根 → cwd 逐层合并）
    - cwd 项目级：`<cwd>/.pi/extensions-data/sandbox/config.json`
- **单调**：数组只能追加，任何层都删不掉上层条目；`deny` 恒优先于 `allow`。
- **读放行是显式开洞**：`filesystem.allowRead` 只对**完整覆盖**某条 `denyRead` 规则的路径生效
  （如 `["~/.ssh"]`），因为内核只懂 `denyRead`；只放行目录里的单个文件在内核层表达不了，会被丢弃并告警。
- **信任门控**：项目级与祖先链只在目录被信任时加载（`ctx.isProjectTrusted()`）；未表态（`null`）与缺失同效。
  pi 对「没有 trust-requiring 资源」的目录默认受信，所以另有自建闸门读 `~/.pi/agent/trust.json`：
  **无明确记录时项目层只能收紧**，放宽字段（`enabled:false`、放宽 `network.mode`、追加 `allowedDomains` / `allowRead`）
  被忽略并在告警里点名（ADR-0163 D10）；「项目」级写入入口（`/sandbox allow`、面板 `a`）也只在有明确信任记录时提供。
- **写白名单收紧**：`allowWrite` 条目必须落在 cwd 锚点或内置缓存白名单内，否则被忽略并告警。
  这条对三个入口（配置文件 / `/sandbox allow write` / 面板 `a`）**同一套校验**，不存在“换条路就能越界”。
  例外是 **git worktree / `--separate-git-dir`**（`.git` 是文件）：自动窄放行 git 元数据
  （worktree gitdir + 共享 `objects` / `refs` / `logs` / `packed-refs`），并把
  `hooks` / `config` / `config.worktree` 写进 `denyWrite`（ADR-0163 D8 补充）。
- **配置写坏必须可见**：策略文件不是合法 JSON 时该层整份不加载，并在 `/sandbox` 的告警里点名文件；
  面板 `a`/`d` 与 `/sandbox allow` 的写回遇到坏文件直接拒绝（避免把用户其它配置整份覆盖）。
- **`enabled` / `network.mode` 是覆盖语义**（其余数组是并集）：项目级或祖先层把它们改掉会留一条告警并点名文件，
  让「信任这个仓库」包含的放宽可审计（ADR-0163 D8）。
- 测试隔离开关：`PI_SANDBOX_CHAIN=off|0|false|no` 让整条链失效（只允许测试 harness 设置）。

```json
{
	"enabled": true,
	"network": { "mode": "allowlist", "allowedDomains": ["example.com"], "deniedDomains": [] },
	"filesystem": {
		"denyRead": ["~/.ssh"],
		"allowRead": ["~/.ssh"],
		"allowWrite": ["."],
		"denyWrite": [".git/hooks"]
	}
}
```

网络档位：`off`（全禁）/ `allowlist`（默认拒绝 + 白名单）/ `open`。
`open` 在本后端（`@anthropic-ai/sandbox-runtime` 0.0.26）**表达不了「通配放行」**：它的域名校验明确拒绝 `*`，
代理的 `matchesDomainPattern` 也只认 `*.example.com`（`*` 落到精确比较、永不命中）——下发 `*` 等于全禁网络。
所以 `open` 会被**降级为白名单处理**并在 `/sandbox` 告警里说明：只放行 `network.allowedDomains` 里显式枚举的域名。
域名的形态（不带协议/路径/端口、至少一个点、通配只能作前缀且后缀至少两段）在配置解析与
`/sandbox allow domain` / 面板 `a` 三处**同一套校验**，写错的条目会被丢弃并告警（库侧是静默永不命中）。
未知键会被**上报**而不是静默丢弃：`network.disabled` 是上游 0.0.26 不存在的 fork 键，写了不生效。
`filesystem.allowRead` 是本扩展实现的（上游没有）：解析时把被完整覆盖的 `denyRead` 条目拿掉再下发给内核，
所以内核与应用层看到的是同一套判定（否则会出现「视图放行、内核仍拒」的分叉）。

## 可观测性

| 想确认什么       | 看哪里                                                                          |
| ---------------- | ------------------------------------------------------------------------------- |
| 沙箱是否真的启用 | `/sandbox` 的「状态」分类；日志里的 `后端已初始化` / `启用判定`                 |
| 这次会话拦了几次 | 状态栏 `\|沙箱:<后端> 拦:N`；`/sandbox` 状态页的「拦截次数」与拦截记录          |
| 为什么某次写被拒 | 日志 `写入被拒绝`（含 path / kind / rule）；越界写会带「越界写」原因            |
| 为什么读被拦     | `/sandbox` 的「文件」分类看读拒绝/读放行；要开洞用 `/sandbox allow read <目录>` |
| 策略从哪来       | `/sandbox` 的「来源」分类（`Enter` 展开看 `文件（层级）`）                      |
| 配置写错了吗     | 日志与 `/sandbox` 状态页的「告警」行（展开看全文）                              |
| 后端/依赖缺失    | `启用判定` 的 `dependencies` 字段；Linux 缺 `bwrap`/`socat`/`rg` 会失败         |

`/sandbox` 在 TUI 里是**多级面板**（ADR-0091 同款分层，本插件自用实现）：
顶框嵌名 `── sandbox `，一级分类 `状态 / 网络 / 文件 / 来源 / 帮助` 用 `←`/`→`（或 `Tab`）切换，
二级列表 `↑↓` 移动、`Enter` 展开详情（`+`/`-` 标记可展开），`?` 直接进帮助，`Esc` 关闭；
总行数恒定（切分类/展开/编辑不抖高度）。非 TUI 会话**与免确认期**（无人应答）退回同源文本通知。

**名单可在面板里编辑（与配置文件双向联动）**：

| 键                           | 行为                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `Enter`（状态页首行 · 开关） | 开/关沙箱（**本次会话**，与 `/sandbox on\|off` 同一条路）                                                                        |
| `a`                          | 向当前分组**追加**一条：选用户级 / 项目级（未信任目录不可选） → 输值 → 写配置文件 → 重新解析并重装内核                           |
| `d`                          | 删除选中条目：**只能删配置文件里写的那条**（按原文回写该文件）；内置的凭据 deny、缓存白名单、硬 deny 行标 `内置，不可删`，只提示 |

编辑只动**配置文件**（不是运行时叠加），所以重启/换会话后仍然生效；删除也只删自己写的条目，
不会绕过合并与硬 deny（ADR-0163 D8）。想只在本会话放行仍用 `/sandbox allow`（不落盘）。
拦截计数是**会话级**的，`session_start` 归零。

日志：`~/.pi/logs/sandbox_<YYYYMMDD>.log`（由 `@zenone/pi-logger` 按日切分，保留策略跟随 pi-logger 全局配置）。
关键字段：`anchor` / `mode` / `allowWrite` / `denyRead` / `layers` / `state` / `backend` / `path` / `kind` / `rule`。

## 已知边界

- **Windows**：没有可用内核后端，按 ADR-0151 D6 不启用并给可见提示（不是 fail-closed 全禁）。
- **Linux**：bwrap 只能 bind 具体路径，**glob 白名单无效**，须用字面路径；白名单里的 `*` 只在 macOS 生效。
  同一条限制适用于 `denyWrite`：**任何含通配的条目都会在 Linux 上被后端丢弃**（`containsGlobChars` 看 `* ? [ ]`）。
  `.git/hooks` / `.git/config` 在任何深度都挡得住（这是 `sandbox-runtime` 自己的 mandatory deny：macOS 走 SBPL
  regex，Linux 用 ripgrep 扫）；但 `.env*` 这条**不是字面路径**，所以 Linux 上除锚点根的 `.env` 以外，
  `.env.*` 变体（`<cwd>/.env.local`、`<cwd>/.env.production` 及子目录里的同类）只由应用层守卫
  （`write` / `edit` / pi-edit 落盘）拦，**经 bash 的写不受它约束**；macOS 两侧都在。
  即：Linux 上 `denyWrite` 里真正下发给内核的 `.env` 条目只有锚点根那一条字面路径。
- **cwd 内的破坏不归沙箱管**：cwd 内是放权区，`rm -rf .` 可执行；恢复能力受 ADR-0094 范围边界约束
  （嵌套 git 子仓库整目录排除，`node_modules` / `dist` / `.gitignore` 项与超大、二进制跳过项**不恢复**）。
- **`edit` 的跨插件契约**：`@zenone/pi-edit` 通过 `__sandboxWrite` 弱依赖桥把破坏性落盘交给沙箱。改它的落盘路径
  时必须重新校验该契约，否则会变成「看起来受控、实际绕过 worker」——**没有门禁能自动发现**。
  桥有三态：`active`（内核策略下写）/ `blocked`（后端不可用，**仍拒**，不得报缺席）/ `off`（禁用或平台不支持，
  调用方回退裸写）。
- **`org` 成员进程不包沙箱**：唤醒成员 pi 时**不**把启动命令包进沙箱，成员按自己的 cwd 自建策略。
  原因：成员是长驻 agent、要调模型 API，而 provider 域名不在本扩展的知识范围内；试图用派生配置
  （会话策略 + `~/.pi` + 网络不收窄）包裹时，`@anthropic-ai/sandbox-runtime` 0.0.26 表达不了「网络不按域名收窄」
  ——配置 schema 要求 `network.allowedDomains` 必填（空数组即全禁、省略则整份校验失败），通配 `*` 又被
  `domainPatternSchema` 拒绝且 `matchesDomainPattern` 只认 `*.example.com`。包进去的成员会「起得来但每一次
  模型请求都被拒」，比不包更糟；`srt -s <cfg>` 端校验失败还会静默回落到全空的默认配置。前提一旦失效
  （上游允许 `*` 或允许省略 `network`），`test/vitest/extensions/sandbox.backend.test.ts` 的 schema 用例会红。
  代价：成员的读写**不受**本会话策略约束（它自己的 pi 若装了本扩展，会按自己的 cwd 另起一份策略）。
- **读拒绝的两种形态**：目标落在 `denyRead` 内（`~/.ssh`）**以及**目标是某条 `denyRead` 的祖先（`~`、`/`
  这类）都会被拒——后者是因为 `grep` / `find` 会递归读到子树里的凭据。锚点内是例外（cwd 是放权区）：
  用户把 `denyRead` 写在自己项目里时，`grep <锚点>` 不会被挡掉，那条规则对递归工具不生效（既有限制）。
- **网络域名级断言**：`off` / `allowlist`（白名单内可达、白名单外不可达）以及「`*` 不是可用通配」各有实际
  HTTP 结果断言，正负两腿都在选入型用例 `test/vitest/extensions/sandbox.network-live.test.ts` 里
  （`SANDBOX_NET_E2E=1` 才跑，默认 skip：需外网）。已知限制：`sandbox-runtime` 0.0.26 的代理在部分环境下
  出口会超时（同一台机器直连 `curl` 正常），此时**正向腿**（白名单内可达）也会失败——这是运行时行为，
  不是策略错误，逐案排查即可。
- **git worktree 的元数据加白是窄的**：只放行 git 自己写的那几条路径，**不**整体放行主仓库 `.git`。
  因此 `git gc` 在 commondir 根写 `gc.log`、`FETCH_HEAD` 等其他文件仍会被拒（需要时 `git fetch` 改在主仓库做）；
  Linux 上 `packed-refs` 这类**尚不存在**的条目会被 bwrap 跳过（只影响首次创建，可接受）。
  防提权靠 `hooks` / `config` / `config.worktree` 三条 deny：它们**不在** allowWrite 里，且被显式 deny。
- **与其他 operations 替换型插件互斥**：同一条路径只能一个人接管；同时启用会互相覆盖。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：`@zenone/pi-config`、`@zenone/pi-logger`、`@zenone/pi-selector`、`@zenone/pi-tui-helpers`（`commands.ts` 的 `renderHelpText` 来自它）
- 版本：见 `package.json`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0163 沙箱：sandbox-runtime 单后端 + cwd 锚定的分层单调策略](../../../docs/adr/0163-sandbox-backend-and-cwd-anchored-policy.md)
- [ADR-0151 D6 Windows 不启用登记](../../../docs/adr/0151-windows-portability-baseline.md)
- [ADR-0094 rewind 覆盖范围](../../../docs/adr/0094-pi-rewind-storage-rollback-model.md)
- [ADR-0065 工具权威与默认工具选择](../../../docs/adr/0065-tool-authority-and-default-tool-selection.md)
