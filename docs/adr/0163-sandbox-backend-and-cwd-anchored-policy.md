# ADR-0163: 沙箱：sandbox-runtime 单后端 + cwd 锚定的分层单调策略

- 状态：accepted
- 日期：2026-12-13
- 补充（2026-12-14）：D11 的签发入口命令名从 `/sandbox-allow` 收敛为子命令 `/sandbox allow`；`/sandbox` 于
  同一轮收编 `on` / `off` / 状态面板（对齐 `/org` 的子命令式命令面，`?` 列出全部子命令）
- 补充（2026-12-19）：**收紧随项目，放宽随用户**——放宽字段（`enabled` / `network.mode` 放宽 / `allowedDomains` /
  `allowRead` / 跨锚点写）只在用户级配置与用户授权表 `grants.json` 生效；D8 / D10 / D11 中涉及放宽签发与
  `trust.json` 授权语义的部分被修订，见文末「修订（2026-12-19）：收紧随项目，放宽随用户」
- 关系：延伸 [ADR-0072](0072-cwd-preset-policy-chain.md)（只取链的**发现形态**，合并语义刻意不同，见 D9）；参照
  [ADR-0094](0094-pi-rewind-storage-rollback-model.md) 定下的兜底范围（见 D4）；受
  [ADR-0065](0065-tool-authority-and-default-tool-selection.md)（限制权归属，见 D12）、
  [ADR-0068](0068-remote-mode-confirm-exemption-cwd-scoped.md)（硬拦截不设免确认豁免，见 D7）、
  [ADR-0161](0161-no-agent-confirm-single-stage.md) D4（放行弹框必须显式声明 `noAgentDefault`，见 D11）、
  [ADR-0151](0151-windows-portability-baseline.md) D6（Windows 不启用且给可见提示，见 D5）约束
- 涉及路径：`extensions/security/sandbox/`、`GLOSSARY.md`
- 术语：见 `GLOSSARY.md`「sandbox 沙箱（cwd 锚定的分层策略）」节

## 背景

本轮需求经 grilling 收敛为三条（2026-12-13）：

1. **威胁模型是「防恶意」而非「防手滑」**：必须假定存在提示注入、恶意 `postinstall`、agent 读到恶意 README
   后主动外传。因此策略必须 fail-closed 且模型不可改。
2. **网络必须双模**：既要有总开关全控，也要在「开网」之后支持域名级精细化。
3. **策略以 cwd 为锚**：cwd 内尽量放权，cwd 外尽量管控，网络要有兜底黑名单且允许每个 cwd 定制。

现状三处不成立：

| 事实                                                                                        | 证据                                                                        |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 现有 `sandbox` 扩展只护 `bash`；`read` / `write` / `edit` 在 Node 进程内直连文件系统        | OS 级沙箱在结构上覆盖不到进程内 fs 调用，只护 bash 等于把主要攻击面留在外面 |
| 配置只有「全局文件 + 项目文件」两层浅合并，**没有祖先目录链**，且没有把「只能收紧」写成契约 | 配置读取只用 `pi-config` 的两份文件；合并逻辑只做覆盖，缺单调性断言与测试   |
| 不存在「不可配置」的内置硬 deny                                                             | 现有实现只有用户可编辑的 `denyWrite` 列表                                   |

选型时的候选实现（**当时核查于 2026-12-13**，核查用的 `temp/` 副本不入库、现已不可复核；要恢复「可核查」
标签须以 `repo@commit` 记坐标并留复跑方法）：`pi-better-harness` 的 `sandbox-core` + `pi-better-sandbox`、
carderne 的 `pi-sandbox`。它们与「双模网络」的关系是决定性的：

| 事实                                                      | 证据                                                                                                                                                                                                        |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sandbox-core` 的网络策略**只有二值**，且是刻意不做精细化 | 其运行时状态的 `networkPolicy` 取值域为 `"unrestricted" \| "blocked"`；机制层唯一手段是 Seatbelt `(deny network*)` 与 bwrap `--unshare-net`；其自身测试断言 `"network is never restricted by this sandbox"` |
| 该实现全仓**不存在**域名过滤/代理代码                     | 全仓 `allowedDomains` 只出现在两份 README 的**否定句**里（"This package never reads it"）；语义检索「filtering proxy / approved hosts」只命中 SSH 主机选择与评审审批                                        |
| `sandbox-runtime` **天然双模**                            | `NetworkConfig.allowedDomains` / `deniedDomains`，且 `deniedDomains` 优先；`allowedDomains: []` 即「一个域名都不许」且**仍是内核级**（配置存在即开启网络限制，只是不起代理）                                |
| 该依赖**已在仓内**                                        | 根 `package.json` 依赖 `@anthropic-ai/sandbox-runtime` ^0.0.26（Apache-2.0），离线取件包已附带                                                                                                              |
| `sandbox-core` 的独门能力在**文件系统**侧，不在网络侧     | "可写不可删"（`(deny file-write-unlink)`）、凭证路径独立分级、canonicalize + symlink 逐跳保护                                                                                                               |
| `pi-better-sandbox` 与本仓结构不匹配                      | Main/Subagents/Background 三剖面依赖 in-process subagent 与 background task 受体，本仓没有（`org` 是另起 pi 进程）；其外层多个文件依赖 harness settings 体系                                                |
| carderne `pi-sandbox` 需要**另一个** runtime              | 依赖 `@carderne/sandbox-runtime`（个人 fork，版本线与仓内 0.0.26 不同）                                                                                                                                     |
| `pi-better-sandbox` 的配置层已走在对的方向上              | 项目级配置仅在项目被信任时加载，路径/域名数组是「全局 + 项目并集」（"a project can add permissions without repeating the global configuration"）                                                            |

三条**依赖库行为事实**（不是本 ADR 的承诺，见「权衡·前提失效条件」）：

- `sandbox-runtime` 的文件系统配置只有 `denyRead` / `allowWrite` / `denyWrite`（+ `allowGitConfig`）三张路径表，
  可表达语义里**没有**「可写不可删」，也**没有**白名单式的 `allowRead`——读是「默认允许 + deny 排除」。
- 名字相近但**不属于** 0.0.26 的两个键：`network.disabled` 与 `filesystem.allowRead`，二者都是 carderne fork
  的增补。凡按 fork 文档写配置，在本仓会静默失效（zod schema 是 `strip`，未知键被丢弃）。
- Linux 下它需要 `bubblewrap` + `socat` + `ripgrep`，且 bwrap 只能 bind 具体路径，**glob 无法强制**。

四条**基座行为事实**（同上，不是本 ADR 的承诺）：

- pi 的扩展工具合并是 **first-wins**：`getAllRegisteredTools()` 逐扩展遍历、同名只取第一个；`registerTool` 只写本扩展的
  map，不查重、不告警。`ToolInfo` 是 `Pick<ToolDefinition, "name" | "description" | "parameters" |
"promptGuidelines" | "reachesTools">`，**不含 `execute`**。
- 因此「后注册同名工具把它顶掉」与「包一层别人的实现」两条路都不存在；两条插件争同名工具时，**后者的注册静默
  失效**（看起来生效、实际没跑）。
- 跨插件交接已有两处先例，形态一致——**globalThis 弱依赖桥 + 拉取式 + 缺席无感降级**：`__labApi`（pi-lab，
  消费者 2 处：`accuracy/edit`、`context/custom-compaction`）与 `__contextAssemblerApi`（smart-context ↔ preset，
  ADR-0129 D4）。反例规则见 AGENTS.md「跨包内容注入必须走拉取式交接」：先写后读会在加载反序时静默丢内容。
- 本仓当前 `edit` 由 `@zenone/pi-edit`（`extensions/accuracy/edit/`）提供，它在**加载时就无条件注册**同名工具，
  且已进 `project` profile（`extensions: '*'`）；它的落盘全部经 `shared/workspace.ts` 的 `Workspace` 接口，
  真实实现只有一个工厂 `createRealWorkspace()`、调用点两处。

## 考虑过的选项

### 后端选型

- **选项 A（后端选型，采纳）：`sandbox-runtime` 单后端 + 自写策略层；只吸收 `sandbox-core` 的设计资产，不 vendor 其代码。**
- **选项 B：双层嵌套（外层 `sandbox-runtime` 管网络，内层 `sandbox-core` 管文件系统）。** 被否决——每条命令多两次
  进程包夹；Linux 的 bwrap-in-bwrap 未验证；两套 canonicalize 与 deny 语义要长期保持一致，维护成本高于收益，
  而收益只是「可写不可删」这一项我们不急需的能力（见 D4）。
- **选项 C：`sandbox-core` 单后端 + 自研域名过滤。** 被否决——要自己实现 Seatbelt 的「仅允许代理端口」规则与
  Linux 的 netns/socat 桥，等于重写 `sandbox-runtime` 的核心；而它恰好**刻意不做**我们要的那一半。
- **选项 D：整包 fork `pi-better-sandbox`。** 被否决——约一半代码是 harness settings / subagent / background /
  ssh 耦合，剥离后剩下的差异化能力服务的是本仓没有的受体；且它同样没有域名过滤。
- **选项 E：原样采用 carderne `pi-sandbox`。** 被否决——会引入第二个 sandbox-runtime fork，与仓内 0.0.26 并存
  = 两套代理实现、两个漏洞面；其配置格式（`.pi/sandbox.json`）也不符合 `pi-config` 双层规范。
  但保留其**交互范式**作为参考（见「后果·实施参考」）。
- **选项 F：维持现状，只护 bash。** 被否决——`read` / `write` / `edit` 跑在 Node 进程内，OS 沙箱结构上够不着；
  在「防恶意」威胁模型下这是最大的一块裸奔面。

### 策略形态

- **选项 G（策略形态，采纳）：三层作用域（全局基线 / 祖先目录链 / cwd 项目级）+ 单调合并 + trust 门控 + 会话临时放行。**
- **选项 H：只认 cwd 一层的 `.pi/` 配置，不做祖先链。** 被否决——monorepo 每个子目录要各配一遍，
  而「仓库根放一份策略、全子目录继承」是最常用的场景。
- **选项 I：照搬 `preset` 的链语义（子层可放宽父层）。** 被否决——`preset` 管的是「人给 agent 多大自由度」，
  可放宽是人的决定，放宽与收紧都是合法意图；沙箱面对的是「仓库里的代码可能恶意」，放宽必须显式且留痕，
  不能与收紧用同一套「就近覆盖」语义（ADR-0072 的链文件还绕开项目信任，见其「已知代价」第 3 条）。
- **选项 J：项目级完全禁止放宽，只能收紧。** 被否决——那样每次给某个项目加白名单都要改全局配置，
  日常不可用，落地即被绕过（用户会直接用 `--no-sandbox`）。
- **选项 K：不做内置硬 deny，全部交给配置。** 被否决——`.git/hooks`（下次 git 命令才执行）与 `.env*`（凭据）
  是最常见的两条提权/窃取路径，默认挡不住就谈不上「默认安全」。
- **选项 L：策略落在会话分支 entry 而不是配置文件。** 被否决——会话 entry 无法表达「这个仓库永远允许写某目录」，
  且分支恢复语义会让策略随分支漂移；entry 只适合承载「本会话临时放行」（见 D11）。

## 决策

### D1 唯一 OS 后端是 `@anthropic-ai/sandbox-runtime`

`bash` 与文件工具的执行体都必须经由它包裹，不得出现第二条内核封装路径。

**判据**：`/sandbox` 显示的后端名与可执行路径来自 runtime 的实际解析结果（不是配置值）；仓库内不出现
`@carderne/sandbox-runtime`，不出现自写的 SBPL profile 拼接或 bwrap argv 构造。

### D2 网络双模：总开关 + 域名白名单，`deny` 恒优先

「网络双模」指**两层**：① 总开关；② 开网后的域名级精细化。对外展示的**档位**是这一层的名词，不是第三个状态位：

| 档位     | 语义                     | 手段                                                                  |
| -------- | ------------------------ | --------------------------------------------------------------------- |
| `off`    | 全禁                     | `allowedDomains: []`（内核级：配置存在即限制网络，空名单 = 谁都不许） |
| `on`     | 默认拒绝，白名单放行     | `allowedDomains` + 默认 deny                                          |
| `on + *` | 通配放行（必须显示警告） | `allowedDomains: ["*"]`（不是独立状态位）                             |

`deniedDomains` 在任何档位都优先于 `allowedDomains`，是白名单之上的**额外收窄**，不是 `on` 档的放行兜底；
空 `allowedDomains` **不等于**放行。

**判据**：三档各有一条 e2e 断言实际网络结果（域名可达 / 不可达），而非仅「命令没报错」；`*` 档位下 `/sandbox`
必须出现警告文案。

> 更正（2026-12-15）：上表的 `on + *` 档（`allowedDomains: ["*"]`）在 `@anthropic-ai/sandbox-runtime` 0.0.26
> **不成立**，已从实现中撤下：其 `domainPatternSchema` 明确拒绝 `*`（"Overly broad patterns ... `*` are not
> allowed"），代理侧的 `matchesDomainPattern` 也只认 `*.example.com`、`'*'` 落到精确比较永不命中；库内
> `initialize()` 不做 schema 校验，所以下发 `*` 不会报错，只会让**所有**域名都连不上（对照面：`/sandbox` 还写着
> 「通配放行」）。故有效档位只有 `off` 与 `allowlist`：`network.mode = "open"` 在解析期**降级为白名单处理**
> 并在告警里点名（只放行显式枚举的域名）。判据相应收窄为：`off` / `allowlist` / 「`*` 不是可用通配」三条
> 实际 HTTP 断言（`test/vitest/extensions/sandbox.network-live.test.ts`）；域名形态在配置解析与
> `/sandbox allow domain` / 面板 `a` 三处同一套校验（写错形态在库侧静默永不命中）。

### D3 只吸收设计资产，不 vendor 机制代码

**吸收四项**（须能指出本仓对应实现位置）：凭证路径清单的分类口径（SSH/AWS/GH/云厂商/Docker/npm/netrc 等）、
canonicalize 规则（真路径解析 + 拒绝穿越）、deny 规则「是具体路径不是 pattern」的语义、
「文件操作经 worker 子进程落在内核策略下」的形态。

**不吸收**：SBPL 生成、bwrap 挂载构造、`write` 与 `read-write` 的删除判定、Main/Subagents/Background 三剖面。

**判据**：仓库内不存在 `sandbox-core` 的文件副本（无 vendored 副本、无 sync 脚本）；代码评审能对每一项「吸收」
指出落地位置，不能指出的视为未吸收。

### D4 放弃「可写不可删」；cwd 内破坏由 `pi-rewind` 兜底，且只在其覆盖范围内

cwd 内既然是放权（D6），`rm -rf .` 必然可执行；这类**破坏**不由沙箱负责。兜底能力受
[ADR-0094](0094-pi-rewind-storage-rollback-model.md) 范围边界约束：快照/回滚只覆盖**会话 cwd 内、未被排除的普通文件**——
cwd 内的嵌套 git 子仓库被整目录排除，`node_modules` / `dist` / `.gitignore` 项与超大、二进制等跳过项回滚时
**不恢复**。

**判据**：README 与 `/sandbox` 文案**不得**声称「cwd 内无法删除文件」，也**不得**承诺「一定能恢复」；必须写明
「cwd 内的删除/覆盖**仅在 pi-rewind 覆盖范围内**可恢复；被排除路径（嵌套仓库、`node_modules`、`dist`、
`.gitignore` 项）不可恢复」。

### D5 fail-closed 的边界：只在「本平台支持」的前提下生效

- **本平台不支持**（Windows 等）：按 ADR-0151 D6 登记的现状——本扩展**不启用**，受控工具回到无沙箱状态并给
  可见提示。**不得**据此在全平台全禁 `bash`：那会让平台不可开发，也不是 ADR-0151 D6 的登记口径。
- **本平台支持，但**后端启动失败、或启动目录过宽（`/`、`$HOME`）：受控工具**必须被拒绝**，不允许「初始化失败
  但命令照样跑」。

**判据**：后两种情形各有一条用例，断言「工具调用被拒」而非「退出码非零」；`/sandbox` 输出的后端名不得直接回显
配置值。

### D6 cwd 内放权，cwd 外默认只读

新会话的默认策略：cwd 内 `read-write`（读、写、删、改名都可）；cwd 外**默认 Read**，写只放缓存与临时目录白名单。
凭据路径（`~/.ssh`、`~/.aws`、gh/gcloud/docker/npm 的凭证文件等）**读也 deny**。

白名单只涵盖**缓存与临时**目录（`~/.cache`、`~/.npm`、`~/Library/Caches`、`/tmp`、`$TMPDIR` 一类）；
**不得**出现 `$HOME`、`~`、`.`，也不得把凭据路径的祖先放进白名单——否则 cwd 外写等于全面放行，并与 D5 的
「`$HOME` 视为过宽启动目录」自相矛盾。具体枚举是实现的常量，每条须在评审中给出理由。

**判据**：默认策略下，cwd 内写/删成功，cwd 外写被拒且给出可读原因，凭据路径读被拒；`npm install` 在默认策略下
**能成功**（缓存白名单生效）——这条不成立则整份策略不可用。

### D7 内置硬 deny 不可配置

`.git/hooks`、`.git/config`、`.env*` 三条内置 deny：配置层删不掉、加白也无效、命中**不弹确认**直接拒绝
（属 `GLOSSARY.md` 的「硬拦截」，ADR-0068 的免确认豁免对其无效）。

**判据**：把这三条从配置里删掉或写进 `allowWrite` 后，写入仍被拒；命中时不产生确认弹框。

> 补充（2026-12-14）：三条 deny 的作用范围**不限于 cwd 根**——`packages/app/.env` 与
> `<cwd>/.env` 一样是凭据。落地方式：锚定字面路径（任何平台的内核都认）+ 一条深度通配的
> `.env` 规则（应用层判定全平台生效，内核层仅 macOS 生效——Linux 的 bwrap 只能 bind 具体路径，
> 后端会丢弃通配条目，且这条丢弃会被 `log.warn` 点名）。`.git/hooks` 与 `.git/config` 不需要
> 自己写通配：`sandbox-runtime` 的 mandatory deny 已把它们列到任意深度（macOS 走 SBPL regex，
> Linux 用 ripgrep 按 `mandatoryDenySearchDepth` 扫）。残余缺口（Linux 上经 bash 写子目录 `.env`）
> 已登记在 README「已知边界」。
>
> 更正（2026-12-15）：上面「锚定字面路径（任何平台的内核都认）」只对 `.git/hooks` / `.git/config` /
> `.env` 三个**真字面**路径成立——`.env.*` 本身含通配，Linux 侧的后端同样会丢弃它（`getFsWriteConfig`
> 按 `containsGlobChars` 过滤）。所以 Linux 上除锚点根的 `.env` 外，`.env.local` 这类变体（根级与子目录）
> 都只有应用层守卫，**经 bash 的写不受约束**；`log.warn` 已改成把所有被丢弃的通配条目一条不落地点名。
> 读侧同理：凭据读拒绝不能只护 `read`——`grep` / `find` / `ls`（pi 内置）与 `ffgrep` / `fffind`
> 都在进程内直读文件，同为拦截点（`PATH_READ_TOOLS`）。`edit` 也要罩，且不能只看顶层 `path`：
> pi-edit 还接受 `multi[].path` 与 `patch` 载荷（路径在文本里，三种 `*** Add|Update|Delete File:` 头部），
> 两者都要逐个路径判定；解析不出路径时留 `log.warn`，不静默当作「无需检查」。

> 补充（2026-12-15）：读侧判定有两种形态，**不只看「目标落在 deny 内」**。`grep` / `find` 这类工具会递归
> 读子树，`grep({ path: "~" })` 的路径本身不是凭据路径，却能把 `~/.ssh` 读出来（pi 的 grep 带 `--hidden`，
> `~` 下没有 `.gitignore`）。因此「目标是某条 `denyRead` 的祖先」同样拒。锚点内是例外：cwd 是放权区，
> 用户把 `denyRead` 写在自己项目里时 `grep <锚点>` 不该被整片挡掉——那条规则对递归工具不生效属于既有限制。

### D8 单调性：`deny` 只能加，`allow` 只能加，`deny` 恒优先；载体是基线层的锚定 `deny`

任何一层都不得删除上层条目。项目级写 `allowWrite: ["/"]` 之后，cwd 外的写**仍然被拒**。

> 补充（2026-12-14）：`/sandbox` 面板可以对**配置文件层的条目**做增删（`a` 追加 / `d` 删除，写回
> 用户级或项目级 `config.json`）——那是编辑**自己那层的源文件**，不是运行时遮盖上层，与本条不矛盾；
> 内置规则（凭据 deny、缓存白名单、D7 三条硬 deny）在面板里标 `内置，不可删`，`d` 只给提示。
> 写回后重新解析策略并重装内核，面板读的还是同一份 `loadSandboxPolicy` 结果。
>
> 补充（2026-12-15）：**git worktree 的元数据加白是锚点校验的唯一内置例外**。worktree（及
> `--separate-git-dir`）的 cwd 里 `.git` 是文件（`gitdir: …`），git 实际写的是主仓库的 `.git`：
> 私有 `worktrees/<name>/`（index / HEAD / COMMIT_EDITMSG / logs/HEAD）与共享 `objects` / `refs` /
> `logs` / `packed-refs`——全在 cwd 锚点外，不加白则 `git commit` 一律撞 `index.lock: EPERM`。
> 解析期自动识别并**窄放行**上述路径（`policy/worktree.ts`），**绝不**整体放行主仓库 `.git`；
> 同时把 `hooks` / `config` / `config.worktree` 写进 `denyWrite`（内置硬 deny 与上游 mandatory deny
> 都以 cwd 为锚点，管不到锚点外的 `.git`，`core.hooksPath` 会立刻变成提权跳板）。这是**内置层**
> 自动加白，不改变「用户配置条目越界即忽略」的规则。

落地物件是**基线层的一条锚定 `deny`**：`denyWrite` 里以 cwd 为锚点覆盖 cwd 之外（按 cwd 相对锚定判定，
**不引入** sandbox-runtime 未声明的「具体路径优先」语义）；D7 的三条内置 deny 不是它的载体。`allowWrite` 中
落在锚定 deny 之外的绝对路径一律**视为无效并 `log.warn`**，不得因「条目被追加了」就放行。

**判据**：单测覆盖四个方向——上层 allow 被下层 deny 收紧、上层 deny 被下层 allow 尝试放宽（应失败）、下层只追加
不清空、`deny` 与 `allow` 同时命中时 `deny` 胜。断言对象是这条锚定 deny 的**最终决策**，不是合并后的数组形状。

### D9 祖先链只同构「发现形态」，合并语义刻意不同

cwd 及其祖先目录下的策略文件组成一条链，从 `/` 方向向 cwd 逐层合并（与 ADR-0072 的**发现形态**同构），
并提供 `PI_SANDBOX_CHAIN=off` 让测试 harness 整条链失效（对齐 `PI_PRESET_CHAIN` 的语义与用途）。

「同构」**只指发现形态**。合并语义与信任门控刻意不同于 ADR-0072：其链文件不受项目信任门控、其合并是
「就近覆盖可放宽」——两者正是选项 I 否决的方向。把「同构」读成合并语义的依据，落地出来就是选项 I。

**判据**：两层配置（`~/a/` 与 `~/a/b/`）同时存在时，`/sandbox` 能逐条列出「这条规则来自哪个文件、哪一层」；
`PI_SANDBOX_CHAIN=off` 时祖先链整条不生效且有 `log.info` 说明，生产环境显式设它时若确有链文件被丢弃则
`log.warn` 点名路径。

### D10 trust 门控：未信任目录的项目级配置整份不加载

门控依据是 `ctx.isProjectTrusted()`（`SettingsManager.isProjectTrusted()` 的布尔投影）与 pi 的 `project_trust`
事件，**不是** ADR-0059 的 `scope`——后者是 permission-gate 由历史批准**自动学习**产生的放行边界（≥2 个目录、
≥3 个会话、0 次真拒绝），不构成任何门控；拿它当门控等于让目录用若干会话后自动受信。信任存储里 `null`
（未表态）与缺失同效，一律视为**未信任**。

pitfall（勿读成「`.pi/` 整片免门控」）：pi 的 `TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES` 是固定枚举——
`.pi/` 下的 `settings.json`、`mcp.json`、`extensions`、`skills`、`prompts`、`themes`、`SYSTEM.md`、
`APPEND_SYSTEM.md`。本扩展的落点 `.pi/extensions-data/<plugin>/` 在枚举**之外**，故必须自建闸门；日后策略文件
若换到枚举内，闸门仍按本条保留（不因上游会拦而省掉）。

**判据**：未信任目录下放一份 `allowWrite: ["/"]`，该条目不得出现在 `/sandbox` 的生效视图里，且有一次 `log.warn`；
信任后生效时，`/sandbox` 每条放开项都带「来自哪个文件」；`trust-github-repos` 的自动 `yes`（`remember: true`）
必须在 `/sandbox` 标出「自动信任来源」。

> 修订（2026-12-19）：`trust.json` 的 `true` **不再**是放宽授权——项目/祖先层无论是否被信任都只能收紧，
> 放宽字段出现在项目层即忽略并告警（见文末修订）。`trust.json` 只保留「未信任目录的项目策略整份不加载」
> 与 pi 自身资源信任两件事。

### D11 会话临时放行只由 `/sandbox allow` 的弹框签发，且受 D8 约束

> 补充（2026-12-14）：原命令名 `/sandbox-allow` 已并入子命令 `/sandbox allow <kind> <值>`，语义不变；
> 命令面收敛为单个 `/sandbox`（`on` / `off` / `allow` / `?`），帮助从 `commands.ts` 同源渲染（ADR-0139 D6）。
> 另：`write` 放行在**三个入口**（配置文件 / `/sandbox allow write` / 面板 `a`）走同一套锚点校验，
> 越界值一律拒绝并给可读原因——不能出现「经配置文件被丢弃、经子命令却生效」的两套语义。

「临时放行」只存在会话分支 entry（resume/fork/reload 后按分支恢复，**不写配置文件**）。签发入口只有
`/sandbox allow` 打开的一个 **B 类弹框**，四选一：会话 / 项目 / 全局 / 拒绝，必须声明
`noAgentDefault: 拒绝`（ADR-0161 D4）并过 `lint:dialog`；工具调用触发的放行弹框与此互斥（越界写**不弹框**，
命中即拒绝，见 D7）。两个持久化选项的落点：

- **项目**：追加到**已信任目录**的项目级配置；目录未信任（`null` / 缺失视为未信任）时该选项**禁用**并说明原因，
  不得因「用户点了」而绕过 D10 的闸门。
- **全局**：写用户级基线，必须留一条含命令名与目标路径的 `log.warn` 审计。

两者都只是配置层的**追加**，同样受 D8 单调约束（只能增条目，不得删除上层 deny）。

**判据**：临时放行后 `/reload`、`/new`、切换分支各一次，断言放行状态**没有**泄漏到新会话与新分支；
无人值守（`isAttended(ctx)` 为假）时断言「拒绝 + 无弹框」，而非仅「没有卡住」。

> 补充（2026-12-15）：`@zenone/pi-selector` 的 `SelectOption` 没有 `disabled` 字段，未信任时「项目」这一项
> 只能**不出现在选项里**；「禁用并说明原因」落地为「少一项 + 弹框正文写清为什么」（`detail` 传
> 「目录未被信任，项目级配置整份不加载」）。只删选项不写原因的旧做法已去掉——那样用户只会以为漏配。
>
> 修订（2026-12-19）：弹框由四选一改为**三选一**（会话 / 用户授权 / 拒绝）——项目级不能放宽；
> 「用户授权」写用户侧 `grants.json` 并绑定当前 cwd（见文末修订）。

### D12 沙箱不缩减活动工具集

沙箱只拦 `tool_call`，不调用 `setActiveTools()`、不写 `disabledTools`。与激活中的 `preset` 叠加时，
沙箱是**第二条限制**（被 preset 放行的工具仍可能被沙箱拒绝），但不是第二个限制权来源。

**判据**：启用沙箱前后 `getActiveTools()` 集合完全相同；与带 `tools` 的 preset 叠加时，`/tools` 视图只反映 preset。

### D13 `edit` 的强制点：给 pi-edit 注入受控写入口；无 pi-edit 时替换内置 `edit`

由于基座是 first-wins 且 `ToolInfo` 不含 `execute`，沙箱既**不能**靠注册同名 `edit` 抢位，也**不能**包一层别人的
现有实现。在本仓（`@zenone/pi-edit` 先加载）沙箱注册的 `edit` 只会静默失效。所以 `edit` 分两种情况，**两者都
必须是内核级**：

- **存在 `@zenone/pi-edit`**：只把两个破坏性动作 `writeText` / `deleteFile` 交给沙箱的受控写入口（经 worker 子进程
  落在内核策略下）；`readText` / `exists` / `checkWriteAccess` 留在进程内，由 D6 的应用层规则守卫（与「读走守卫」
  同一条取舍）。交接**只能拉取式**：沙箱在被调用的那一刻才计算策略，不得依赖任何注册/加载顺序；沙箱缺席或已禁用时
  pi-edit 回退 `createRealWorkspace()`（无感降级，与它现有的 `__labApi` 姿态一致）。
- **不存在 `@zenone/pi-edit`**：沙箱替换内置 `edit`（`createEditToolDefinition` + 受控 operations）。

> 补充（2026-12-14）：替换内置 `edit` 的注册**不能放加载期**——基座的 `detectExtensionConflicts` 对两个扩展
> 注册同名工具**直接报错**（`Tool "edit" conflicts with …/edit/index.ts`，不是静默 first-wins），所以在
> `session_start` 查运行期 `getAllTools()`：仍是 `builtin:` → 注册自己的封装；已有扩展版（pi-edit）→ 不动它，
> 落盘走 `__sandboxWrite` 桥。`bash` / `write` 没有同名风险，仍在加载期注册。

**判据**：本仓（有 pi-edit）与其他项目（无 pi-edit）各一条用例：越界写被拒且原因是沙箱（不是文件权限）；本仓里
`edit` 仍支持 `multi` / `patch`（反证未被沙箱顶掉）；沙箱禁用时 pi-edit 的写入正常完成。

上述两分支只应短期并存：若基座改成 last-wins 或 `ToolInfo` 暴露 `execute`，本条的「双分支」应合并为
「统一替换」（见「权衡·前提失效条件」）。

> 补充（2026-12-14）：两种缺席要分开。**沙箱禁用 / 平台不支持** = 真的不管，pi-edit 回退裸写；
> **后端不可用（`failed`：初始化失败或启动目录过宽）** = 仍要「在场并拒绝」——向 pi-edit 报「我不存在」
> 会让它静默回退，把 D5 的 fail-closed 变成 fail-open。实现上受控写接口有三态（`active` / `blocked` / `off`）。
>
> 同类交接还有**进程型**一份：`org` 唤醒成员 pi 时把启动命令包进沙箱，且只在**成员目录落在当前锚点内**时
> 才包（`wrap()` 用的是当前会话策略，`allowWrite` 以本会话 cwd 为锚；而成员目录按「一目录 = 一员工」
> 必定另有其处，跨锚点包裹会把成员锁在自己项目外）。跨目录时原样启动，由子进程按自己的 cwd 自建策略。
>
> 补充（2026-12-15）：进程型交接**不能直接复用会话策略**——那份配置是给短命令设计的。成员 pi 是长驻
> agent，它要写自己的会话与日志（`~/.pi`）、读自己的 auth 存储，并调模型 API，而内置域名白名单里没有任何
> provider 域名：照抄会话策略的后果是「成员起得来但每一次模型请求都被父代理拒掉」。落地为一份**派生配置**
> （`wrapForProcessHandoff`）：文件系统侧 = 本会话策略 + `~/.pi`（读写，同时把 `~/.pi` 下的读拒绝让开），
> 网络侧 `allowedDomains: ["*"]` 且保留 `deniedDomains`。这次交接仍**比不包沙箱更严**（不包时该进程有全盘
> 读写权限），但它**不是**「成员也受域名白名单约束」，README「已知边界」有登记。
>
> 更正（2026-12-15）：上一段的派生配置**已被撤回，进程型交接不做**（`org` 唤醒成员时不包沙箱，成员按自己的
> cwd 自建策略）。原因同 D2 的更正，且更严重：`srt -s <cfg>` 这条路径走 CLI 的 `loadConfig`，它会用
> `SandboxRuntimeConfigSchema` 校验，`allowedDomains: ["*"]` 校验失败 → 回落 `getDefaultConfig()`
> （`allowWrite` / `denyRead` / `denyWrite` 全空、网络全禁）——成员因此写不了 `~/.pi` 与自己的项目目录，
> 「比不包更严」变成「起得来但干不了活」。而 0.0.26 表达不了「网络不按域名收窄」（schema 要求
> `network.allowedDomains` 必填、空数组即全禁、省略则整份校验失败），所以无从补救。
> 前提失效的判据已钉在 `test/vitest/extensions/sandbox.backend.test.ts`（上游若允许 `*` 或允许省略
> `network`，schema 用例会红，届时才重新评估）。

## 权衡

- **换来的**：双模网络（只有它能给）+ 零新增第三方依赖；bash 与文件工具共享一套策略；恶意仓库无法靠自己的
  `.pi/` 自开后门（D8+D10）；monorepo 一份策略全子树继承（D9）；默认配置下日常开发（装包、构建、测试）不被拦。
- **放弃的**：「可写不可删」；凭证路径的独立三级（只能用路径表近似为 off / read / write）；
  「这个仓库放宽到一个绝对路径」的表达能力（放宽只能是追加白名单，且永不覆盖上层 deny）。
- **前提失效条件**（升级时先看这里，而不是怀疑 ADR 写错）：
    1. `sandbox-runtime` 改 `NetworkConfig` / `FilesystemConfig` 的 schema，或改变 `deniedDomains` 的优先序；
    2. 其 Linux 侧对 `bubblewrap` / `socat` / `ripgrep` 的依赖发生变化；
    3. `sandbox-core` 后来加入域名过滤且被证明更可靠 → 重新评估选项 B/C（恢复可判断性需先按 `repo@commit`
       重做那份选区核查，见「背景」）；
    4. `pi-config` 的「项目级覆盖用户级」语义改变、或信任模型换了粒度 → D8 / D10 需要重新实现；
    5. pi 的工具合并改成 last-wins、或 `ToolInfo` 暴露 `execute` → D13 的两条分支可合并为「统一替换」，
       届时 `@zenone/pi-edit` 不必再作受控入口。
- **前提**：威胁模型是「防恶意，但执行体与用户同权限」；决策权在人手里——模型既不能改策略，也不能读策略细节
  （避免它针对规则做规避）。一旦要做多租户或远程执行，单后端 + 同权限模型不够，需要重新开会话。

## 后果

- **正向**：策略有三个可解释的层次与一条明确优先序；每条放开项都能追到来源文件；bash 与文件工具共享一套策略；
  会话内的临时放行不会污染长期状态（与 ADR-0049/0065 的「不污染长期状态」同一条原则）。
- **代价 / 已知限制**：Linux 上文件系统白名单的 glob 无法强制，须降级为字面路径并提示；项目/祖先层只能收紧
  （放宽只在用户级，修订 2026-12-19），信任一个仓库不再意味着接受它的沙箱放宽；
  Windows 无后端，按 ADR-0151 D6 不启用。`edit` 路径引入一条**跨插件契约**（D13）：改 `@zenone/pi-edit` 的落盘
  路径时必须重新校验该契约，否则会变成「看起来受控、实际绕过 worker」——这一条没有门禁能自动发现。
- **验证方式**：`npm test`（D8 四个方向、D6 的缓存白名单）+ `CI=true bash test/e2e/scripts/run-e2e.sh --ext sandbox`
  （真内核：网络可达性、写入落点、越界拒绝）+ `/sandbox` 状态渲染的 headless 用例。
  本 ADR 各条的判据里出现的 e2e / 单测属 SPEC 内容：在 `docs/specs/` 建立 `governed-by: ADR-0163 D<n>` 的验收
  文件之前，这些判据是**唯一验收源**且不另建第二份清单；日后搬迁不因此放宽「语义级断言」的要求。
- **实施参考（非决策）**：交互范式参考 carderne `pi-sandbox`——`/sandbox allow` 子命令、footer 锁标记。
  其四选一弹框的语义已按 D11 收口（含「拒绝」项）。
- **人判项**：换一个执行者时，能否只读「考虑过的选项」独立得出「为什么不用 better-sandbox」与「为什么不双层」；
  能否只读 D8 判断出「项目级写 `allowWrite: ["/"]` 会发生什么」——若不能，说明这两处写得不够直白。

## 修订（2026-12-19）：收紧随项目，放宽随用户

起因：原设计把「放宽的声明」放在项目自己的 `.pi/extensions-data/sandbox/config.json`（cwd 是放权区，
沙箱内的 agent 也能写），把「放宽的授权」放在 `trust.json` 的一个永久布尔上。这有两个问题：
① 被约束方可以改写自己的约束声明；② 信任一次 = 该目录以后任意改写放宽字段（`enabled:false`、
追加域名、`allowRead` 开凭据）都自动生效，授权不与内容/目标绑定。同时用户级的 `allowWrite`
被锚点校验一并拒绝，导致「按目录持续关闭沙箱」成为唯一的持久化出路（用全局放弃沙箱换一个目录）。

### 原则

**收紧随项目，放宽随用户**：项目/祖先层只接受指向更严的字段（追加 `denyRead`/`denyWrite`、网络档位收紧
为 `off`、追加 `deniedDomains`）；所有放宽字段（`enabled:false`、放宽 `network.mode`、追加
`allowedDomains` / `allowRead`、跨锚点写）只在用户级配置与用户授权表生效，出现在项目/祖先层即
忽略并告警（`log.warn` + `/sandbox` 告警）。`trust.json` 只保留「未信任目录的项目策略整份不加载」
与 pi 自身的资源信任（D10 的放宽部分被本条取代）。

### 按目录开关（cwdOverrides）

用户级配置新增 `cwdOverrides: [{ cwd, enabled, note?, since? }]`：**canonical cwd 精确匹配**
（不走祖先继承，避免父目录一条误伤整棵子树），命中即覆盖用户级 `enabled`，并在 `/sandbox` 的
「配置启用」来源、告警与日志里点名；`--no-sandbox` 仍是本次启动最高优先级。

### 用户授权表（grants.json）

放宽的唯一持久载体是 `~/.pi/agent/extensions-data/sandbox/grants.json`（与用户级配置同目录）：
每条 `{ kind: write|domain|read, target, cwd, grantedAt?, note? }`，**绑定 cwd** 只在该目录启动的
会话生效；`deny` 与内置硬 deny 恒优先；`write` 目标是 `/` 或包含 `$HOME` 的祖先时拒绝（等于关闭沙箱）。
写入入口：`/sandbox allow` 的「用户授权」选项与面板 `a`（放宽键）；面板 `d` 按原文删除。
会话级放行（分支 entry）不变，但用户显式确认的会话写放行可以跨锚点（放宽的合法性来自用户签发，
不再由锚点校验本身充当授权）。

### 可观测性与边界提示

- 私有/回环网段 IP 字面量在 `allowedDomains` 里**已接受但通常不生效**（上游把私网段硬编码进
  `NO_PROXY`，客户端绕过代理直连，而内核只放行本地代理端口；裸 TCP 不走代理）——解析期给出告警。
- `sysctl` / `ps` 等 CLI 在 macOS profile 下不可用（上游 SBPL 白名单硬编码）；`node` 的 `os.totalmem()` /
  `os.cpus()` 可读。没有配置口，本扩展不自拼 SBPL（D1）。

**判据**：项目层写 `enabled:false` / `allowedDomains` / `allowRead` 一律不生效且有一次告警；
`cwdOverrides` 只对精确匹配的 cwd 生效、同目录的无关子目录不受影响；`grants.json` 中 `cwd` 不匹配的条目
不生效、`write` 授权过宽被拒、命中 `denyWrite` 时仍拒；用户授权写入后 `/sandbox` 来源显示
`用户授权（grants）` 且面板 `d` 可删；私网 IP 条目保留并带 NO_PROXY 告警。
