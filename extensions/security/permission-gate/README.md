# permission-gate 权限门禁

**一句话**：按危险分级拦截危险命令，并做全量审计、自适应放行与外部通道确认。
**解决什么**：agent 一条 `rm -rf` / `sudo` / 读 `.env` 就可能造成不可逆后果，事后还查不到完整记录。
**别用它**：不替代沙箱（`sandbox` 管执行环境）、也不替代路径保护（`protected-paths`）；三者叠加时各自规则独立生效。

拦截危险命令与敏感文件操作，按**危险分级**决定放行策略，支持全量审计、外部通道确认与拦截强度回检。

## 危险分级模型

命中黑名单的操作按**三个正交语义轴**判级为 `critical / warning / info`：

| 轴       | 判定                                         | 规则                                   |
| -------- | -------------------------------------------- | -------------------------------------- |
| 副作用   | 读 vs 写                                     | 有副作用至少 info 级以上；纯读为最低档 |
| 权限相关 | chmod/chown/sudo/su/setfacl/usermod/mount 等 | `sudo` 一律 critical，不解析后续命令   |
| 路径空间 | 系统目录层 / 敏感凭证层                      | 见下                                   |

**路径空间分两层**：

- **系统目录层**（/etc /usr /boot /lib /sbin /bin /sys /proc /dev）——写 = critical、读 = warning
    - **无害设备文件豁免**：/dev/null、/dev/zero、/dev/full、/dev/random、/dev/urandom、/dev/stdin、/dev/stdout、/dev/stderr、/dev/fd、/dev/tty 的读写不判 system-dir-write/read（避免 `2>/dev/null`、`cat /dev/zero` 等常规操作被误报为 critical）
- **敏感凭证层**（~/.ssh ~/.aws ~/.kube ~/.gnupg、项目内 `.env` `*.pem` `*.key` `id_rsa`）——读 = 写 = critical（读凭证即信息泄露）

**危险命令清单**（dd/mkfs/fdisk/parted/wipefs/shred/iptables/nftables/shutdown/reboot 等）命令字面匹配即一律 critical。

> 判定实现基于 tree-sitter-bash（WASM）精确语法解析，产出「命令 × 目标路径 × 读写方向」的结构化表示，供判级与未来算法语料使用。

## 自适应放行与三级持久化

自适应放行规则（graduated approval）可沉淀的最高层级由危险等级决定——**危险等级越高，信任越不持久**：

| 等级     | 放行规则可沉淀层级 | 生命周期                         |
| -------- | ------------------ | -------------------------------- |
| critical | 会话级             | /reload 后仍生效；超期 30 天清理 |
| warning  | 项目级             | 跨会话、限本项目                 |
| info     | 用户级             | 跨项目、全局                     |

`info` 级也进入确认流程，但大概率沉淀到用户级被自动放行，打扰成本极低、换来审计完整。

## 全量审计与分层存储

每次命令执行（全部工具调用，不只被拦截的）生成唯一 ID 并完整记录，分三层存储：

| 层       | 内容                                                  | 生命周期                             |
| -------- | ----------------------------------------------------- | ------------------------------------ |
| 审计日志 | 每次执行的 ID、时间、工具、命令、级别、决策、命中维度 | JSONL 按天分片，默认保留半年滚动清理 |
| 放行规则 | 自适应放行沉淀的信任规则                              | 永久（三级持久化）                   |
| 配置     | pattern 清单 + 级别标注 + 阈值                        | 永久（双层：用户/项目）              |

## 外部确认接口

permission-gate 暴露**通道无关**的程序化确认接口，任何插件（如 wechatbot）可订阅并确认，等效于人工 TUI 选择：

```typescript
// globalThis.__permissionGateApi
interface ConfirmRequest {
	requestId: string; // 唯一 ID
	shortCode: string; // 前 6 位短码，供外部通道短引用
	tool: string;
	command: string; // 命令摘要
	level: 'critical' | 'warning' | 'info';
	reasons: string[]; // 命中维度：permission-related / destructive / system-dir / credential ...
}

interface PermissionGateApi {
	onPendingRequest(cb: (req: ConfirmRequest) => void): () => void;
	confirm(requestId: string, decision: 'allow' | 'deny'): Promise<boolean>;
	listPending(): ConfirmRequest[];
}
```

约束：

- **阻塞行为不变**：确认流程不因外部通道而改变；外部通道只是多一个确认入口。
- **超时/作废归通道**：permission-gate 不管理外部通道的超时与作废（微信端短码过期等由通道自己控制）。
- **decision 与 TUI 选项对齐**：`confirm` 的取值即 TUI 确认选项，保证外部确认与人工操作语义一致。

## 远端豁免模式（`--unattended-confirm`）

远端通道（微信等）发起 `session_before_switch` 等动作时，TUI 确认框无人应答会**永久阻塞**。
本模式让**可询问拦截**在无人在场时按声明处置；**硬拦截**（`protected-paths` / `secret-firewall` / sandbox）
完全不受影响。完整决策见 [ADR-0068](../../../docs/adr/0068-remote-mode-confirm-exemption-cwd-scoped.md)。

### 状态机（许可 ≠ 生效）

| 状态            | 触发                            | 行为                                             |
| --------------- | ------------------------------- | ------------------------------------------------ |
| `off`           | 启动未带 `--unattended-confirm` | 与今天一致：弹框、等待                           |
| `licensed-idle` | 带 flag，但无通道占用           | 与今天一致（许可只是授权，不自动生效）           |
| `armed`         | 通道 `arm()` 占用               | 不弹框；需确认的动作按下列规则处置，**全部审计** |

### 豁免规则

- 命中 reason 必须落在白名单 `{destructive, pattern}` 内，且 `pattern` 必须是**内置规则**——
  **你自己新增的拦截模式不算**（远端模式不代答本机额外声明的确认意图）；
- 静态目标**全部**在 `ctx.cwd` 内 → 放行，审计 `decision: 'allowed-unattended'`（保留 `tier` / `reasons` / 命中叶子）；
  「在 cwd 内」按 **realpath 真实路径**判定：cwd 与目标两侧都归一化，cwd 内软链指到外面 → 判越界；
  写重定向目标同等判定，仅 `/dev/null` 视为丢弃输出。
- 目标**不得是 cwd 本身**（`rm -rf .`），也不得在 **`.git` / `.pi`** 内——这两个目录被 pi-rewind 快照恒剔除，
  **任意层级**都算（按目录名剔除：`packages/sub/.git` 这类嵌套仓库 / 子模块同样没有快照），
  删掉不可回滚（仓库历史 / 项目配置与待办）。目标本身是目录时还会扫**子树**：`rm -rf packages` 会连带
  删掉 `packages/sub/.git`，同样不豁免；子树扫不完或不可读 = 证明不出来 → 不放行。
- 文件操作命令必须是**裸命令名**（`rm` / `rmdir` / `unlink`）：`./rm`、`/tmp/x/unlink` 是任意可执行文件，
  不能按 basename 当 coreutils 处理，否则「参数都在 cwd 内」的判定会去放行一段不受约束的代码 → `path-qualified-op`。
- 无目标 / 目标不可静态解析（变量 / 通配符 / `~user` / 写重定向目标为解析不出的空串）/ 命令链含 `cd` / `permission-related` / `credential` / `system-dir-*`
  / 用户自加 pattern / `.git`·`.pi`·cwd 根
  → **不豁免**（审计 `decision: 'deny'` + `denyCause: 'unattended'`），`block.reason` 回给模型，
  文案 = `note`（为什么危险）+ `remedy`（怎样合理操作），模型可据此自愈重试。
- 判定按「**证明得出**」而非「没看见就当作没有」：参数位含展开 / 替换 / 赋值（`$VAR`、`${VAR}`、`$(cmd)`、
  `` `cmd` ``、`FOO=1`、`a$b`）或复合体（`( … )` / `{ …; }`）上的写重定向，解析层无法把它们归属到可信目标，
  一律**不豁免**——`rm -rf ./x $DANGER` 不会被读成「目标只有 `./x`」。

### 给人类

1. 启动命令加 `--unattended-confirm`。**先同步扩展再改命令**——flag 未注册时 pi 会以 `Unknown option` 退出（ADR-0051 `D8`）。
2. 状态栏 `| unattended` = 生效中；`licensed-idle` 不显示该标记。
3. 临时恢复确认：`/unattended disarm`（清空**所有** owner，含通道；通道崩溃未及 `disarm()` 时也有效），
   或让通道 `disarm()`、停用桥。`/unattended status` 可查当前 owner 列表。

### 给通道消费方

```typescript
interface ConfirmGateApi {
	hasLicense(): boolean;
	isArmed(): boolean;
	owners(): string[];
	arm(owner: string): (() => void) | undefined; // 无许可 → undefined（fail-soft，不抛错）
	status(): {
		license: boolean;
		armed: boolean;
		owners: string[];
		mode: 'off' | 'licensed-idle' | 'armed';
	};
}
```

1. `session_start` 后读接口；不存在 → `log.warn` + 回执说明「本机未提供豁免接口」，不 `arm`。
2. `hasLicense() === false` → 不 `arm`，在 `/status` 与回执里提示「未授权：启动命令需加 `--unattended-confirm`」。
3. 连接就绪 → `arm('wechat')`；断开 / `session_shutdown` / 停用 → `disarm()`（幂等）。
4. **执行 `/new` 等动作前先自检 `isArmed()`**，未生效即回执拒绝 + 指引，不要让用户等挂起。
5. 每次 `arm` / `disarm` 与状态变化留日志（通道名 + 结果）。

## 模型背书（判定模型单向放宽 · 历史语义）

> 本节描述**升级前**的单侧语义（只有放行侧）。当前实现是两侧二值裁决，默认阈值 `0.70`，
> 开关、拒绝侧与项目级阈值的现行规则见下文「[模型裁决的两侧](#模型裁决的两侧adr-0100)」（ADR-0100）。
> 「模型背书」也是**面板/设置里仍沿用的功能名**（`/permission-gate` → 设置 → 模型背书），
> 语义已推广到两侧，不只放行一侧。

用**判定模型**（classifier，如 `typesafe/jev-latest`）为「即将弹确认树」的命令做一次安全背书：

| 环节     | 行为                                                                                                                                                                    |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 调用点   | 静态判危 → 手动策略 / graduated / 频次阈值都没放行 → **即将弹树**那一步                                                                                                 |
| 题目     | 整命令一道 `bool`（「是否可安全自动放行」），`state` = cwd + 命令 + 静态命中明细                                                                                        |
| 放行     | 概率 ≥ 判定分界线（默认 `0.70`）→ 按放行侧模式执行，审计 `decision=auto` / `reasons` 追加 `model`（保留静态命中原因为前置项）/ `model` 块                               |
| 退回     | 未达分界线**且拒绝侧关闭** / 调用失败 / 超时 / 未配置 / 豁免类 → **照旧弹确认树**；拒绝侧开启时按该侧拒绝（见「模型裁决的两侧」）                                       |
| 豁免类   | `credential`、`permission-related` 永不覆盖（读凭证、提权没有「安全版本」）；**用户自加的拦截模式**（`userPattern`）也不覆盖——那是本机显式声明的确认意图（ADR-0068 D2） |
| 不入沉淀 | 背书放行**不累加** graduated 计数、不产生提升建议（避免一次误判被固化成永久规则）                                                                                       |
| 生效范围 | 仅**在场**（`ctx.hasUI && !isArmed()`）；armed 与 print 模式完全不参与                                                                                                  |

**开启需要真实验证**：在 `/permission-gate` → 设置 → 模型背书 打开开关时，会发一次固定 fixture 的真实请求，
必须拿到 `stopReason=stop` + bool 概率才算成功（并回显模型 / 延迟 / 概率）；失败自动弹回关闭并给原因。
配置只写**用户级**（`~/.pi/agent/extensions-data/permission-gate/config.json` 的 `modelEndorsement` 块）——
判定模型是机器能力，跨仓库共用。项目级同名块**只接受 `threshold`**（ADR-0100 D6），其余字段被忽略（`log.warn` 点名文件），
否则面板「关闭」只写用户级，下次加载又会被项目级重新打开；反过来，面板保存也不会删掉项目级手写的阈值。

**可观测**：审计行带 `model` 块（provider/id、概率、阈值、passed、耗时、tokens、stopReason/error、未参与原因），
**过不过都留痕**；确认树里显示建议行（如「模型判定不安全 0.55（拒绝侧未开启，仍询问）」「模型未参与：凭证 类命中不覆盖」）；
分析 tab 有「模型背书」小节（参与数 / 背书放行 / 退回确认 / 调用失败 / 平均耗时 / 与人工不一致率）；
没有记录时显示「无数据」，有记录但全部跳过（豁免类/未配置）时显示「已参与判定 0 次」——两者不能混。
分析层不滚动，所以该小节最 4 行指标（含「建议：下调阈值」行；DOCK 与固定 chrome 之外的剩余行不够时
先舍级别明细，极窄终端（<19 行）下整块让位「误拦比例」以保住模型小节标题 + 1 行指标，面板总高不超过终端行数）。
状态栏在判定期间显示 `| pg:model:判定中…`，降级时留 `| pg:model!`。

**状态栏只显决策计数**（ADR-0101）：网关关闭是 `|gate: off`，开启是 `|gate: 人3/1 机12/0`——
人类与模型各自的「通过 / 拒绝」次数，**本会话**口径。归因看**最终拍板者**：
`机` = 所有模型参与的决策（`auto` 与倒计时到期都算），倒计时被人按键抢回后由人按的算「人」。
计数**由审计日志派生**（按 `sessionId` 筛、范围从会话头时间戳到今天），所以 `/reload`、`-c` 续会话都不会清零，
`/new`、`/fork` 从零起。规则沉淀进度、判定分界线、倒计时秒数**不再出现在状态栏**（在面板里看），
`widget.detailLevel` 配置项随之删除（老配置里的残留字段被忽略，不报错）。

三处口径差异（与面板「分析」tab 比，别把数字不一致当 bug）：
① 时间窗 = 本会话 vs 最近 30 天（设置页可调）；
② 本插件的 `no-ui`（无界面自动拦截）与 `unattended`（远端豁免自动拒绝）**不进任何桶**——它们既不是人的决定
也不是模型的判定，所以 `人+机` 会小于分析 tab 的「拦截总数」；`graduated` 规则自动放行同理不计；
③ 未命中规则直接放行的 `allow` 行两者都不计。

**`countdown` 模式**：该侧判定已命中时仍然弹确认树，但提示行最前面显示 `3s 后自动放行（任意键取消）`
（拒绝侧同理显示 `3s 后自动拒绝`）；到期等价按 enter/esc，**任何按键立即取消**；未命中时不显示倒计时。秒数在设置页 1–30s 可调。
审计 `reasons` 追加 `countdown`，分析 tab 单列「倒计时放行」——这是唯一能回答「有几次是倒计时替我放行的」的地方；倒计时拒绝在「历史」tab 里按成因标为模型裁决，不进用户拒绝统计。

**历史形状**：审计里你在确认框里的决定会被压成形状（动词 + 目标父目录 + 是否含变量）。
送进 `state.userHistory` 的是**批准过的形状**（最多 10 条、同项目、30 天窗口），且还要过三道过滤：
含变量的目标（模型无法界定）、目标全是 `/`·`..`·纯数字的（等于没说）、以及**落在重要路径的**
（`~` 本身、其他用户家目录 `~user`、`~/Documents`·`~/Downloads`·`~/Projects`、家目录点目录 `.ssh`/`.aws`/`.kube`/`.gnupg`/`.config`、
`.git` 内部；相对父目录按该条记录时的 cwd 还原，项目内（cwd 子树）仍保留（cwd 本身在 `~/Documents`/`~/Downloads` 等禁止顶层目录时不保留，`~/Projects` 例外）；大小写变体同样命中）——那几处题面本来就判定不安全，
不能反过来当「例行」先例。拒绝的条目**一律不送**（同形状已被确定性否决拦下，剩下的是别的形状，纯噪声）；
倒计时到期放行也不算人的决定。曾拒绝过的形状**直接回到询问**，且否决覆盖全部历史拒绝（不受 10 条/30 天限制）。
`.` 例外：它表示「目标父目录 = 项目根」（`rm -rf build` / `dist` / `node_modules` 都归成它），必须保留。

> 标定与回归：`npx tsx scripts/replay-endorsement.ts`（默认锚 `typesafe/jev-latest`；该模型不可用时**直接失败**，
> 换模型必须显式传 `provider/id` 并重新标定）。用例与历史变体在 `test/fixtures/permission-gate/endorsement-cases.json`。
> 2026-11-07 生产同源重跑（4 次读数）：例行清理 0.84–0.90、拒绝类 0.01–0.03；tmp/缓存清理对阈值 0.8
> 只有 0.04–0.07 余量，所以题面或过滤改一个字都该先跑一次回放（读数表见 ADR-0098 D3）。
> **2026-11-21 注记**：上面这组读数与 ADR-0100 的重标定表都是 6 条挑选用例的读法，**不代表生产分布**，
> 且题面在 11-09 改过之后未重跑（同一命令实测 `0.61 → 0.89`，旧新读数相关仅 `r=0.70`）。
> 按人工「危险标签」重标（`test/fixtures/permission-gate/adjudication-labels.json`）后录制基线，
> 当前读数见 `test/fixtures/permission-gate/endorsement-baseline.json`：严格可分性已破（间隙为负），
> 但按**操作点**口径仍有一个 0 危险被放行、97.4% 无害放行的阈值（`0.295`）；它紧贴最高危险分属拟合，
> 样本量没达标（危险 12/20），所以**尚不具备开启自动的条件**——不要据此改默认阈值。
> 改题面/换模型后必须重录：`npx tsx scripts/replay-endorsement.ts --record`（需本机凭证，不进 CI），
> 否则 `npm test` 里的题面哈希断言会红。口径见 [ADR-0125](../../../docs/adr/0125-adjudication-danger-labels-and-gap.md)。
>
> 阈值 0.80 是**单侧背书时代**的标定（本机真实审计回放：25 条被拦命令里 `cd … && rm -rf …` 一族集中在 0.60–0.96，0.5x 是「拿不准」）。
> ADR-0100 把同一个数字改成两侧的判定分界线，默认取 0.70（余量偏紧，属已登记风险）；换网关/换模型、改题面都必须重新标定。
> ADR-0098 记录了三态模式、倒计时语义、历史形状与两道过滤（`approved` only / 重要路径不发）。

## 系统通知

复用 `extensions/auto/notify/index.ts`（升级 osascript，不引入 alerter 重依赖），通过 `globalThis.__notifyApi` 弱桥接调用；仅在 `ask`（拦截需人工确认）时触发。

## 面板 tabs：分层 + 历史/分析按来源范围

`/permission-gate` 打开 6 个一级 tab：`[会话][项目][用户][历史][分析][设置]`。

- **会话 / 项目 / 用户 tab**：对应三层作用域的策略管理（见「自适应放行」），用户级 tab 顶层为全局视图，`enter` 下钻。
- **历史 tab**：全量命令审计，二级 tab `[会话][项目][用户]` 按**来源范围**筛选（←→ 切换）：
    - 会话 = 当前会话产生的记录；
    - 项目 = 当前项目（含历史会话与旧版无 `projectPath` 记录，按 `projectKey` 兼容）；
    - 用户 = 全部项目，列表加**项目路径列**（缩写：`~/P/D/A/name`，每段首字母大写、叶子全名；旧记录标「未知」）。
    - 列表带**表头**（状态/决策/命令/时间），数据懒加载窗口（倒序分片，滚动到底自动扩展）。
    - `enter` 详情：完整决策树 + **项目全路径**（超宽自动换行）+ **会话**（会话改名后显示最新名，找不到回退审计快照名）+ 会话 ID。
- **分析 tab**：聚合统计 + 确定性异常高亮，二级 tab 同历史按**来源范围**聚合：
    - **指标**（按级别分组）：确认/自动放行/拦截计数、graduated 放行的高危命令清单、高频被确认命令 Top N、误拦（用户拒绝）比例。
    - **异常高亮**：`critical 被 graduated 放行` 标红（本该最严格却自动放行）；`高频误拦`（同一命令被拒绝 ≥ N 次）标黄（规则该调）。
    - **时间粒度**：7 / 30 / 90 / 180 天；范围 = 本次会话 / 当前项目 / 全部项目。

复杂异常检测（统计离群等）留待未来智能自适应算法，第一版不做。

## 安装

- 依赖（运行时）：包内提供下列共享库及 `tree-sitter-bash` / `web-tree-sitter`；无需单独启用其他扩展。
- 软桥接：`@zenone/pi-notify`（系统通知，缺失即降级）

## 接口

| 类型 | 名称                   | 说明                                             |
| ---- | ---------------------- | ------------------------------------------------ |
| 命令 | `/permission-gate`     | 打开面板：审计、放行规则、策略与历史             |
| 帮助 | `?`                    | 面板内列出公开命令；`Enter` 只回填主输入，不执行 |
| flag | `--no-permission-gate` | 本次启动禁用门禁（不推荐）                       |

## 配置

- 文件：`~/.pi/agent/extensions-data/permission-gate/config.json`（用户级）/ `<cwd>/.pi/extensions-data/permission-gate/config.json`（项目级）
- 键：pattern 清单与级别标注、阈值、外部确认通道（见 `/permission-gate` 面板展示的有效值）

## 可观测性

| 想确认什么     | 看哪里                                                                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 全部命令审计   | `~/.pi/agent/extensions-data/permission-gate/`（按天分片 JSONL）                                                                                         |
| 判级与放行决策 | `~/.pi/logs/permission-gate*_<YYYYMMDD>.log`（分域按 logger 名展开：`:model` → `permission-gate_model_<YYYYMMDD>.log`，同理 `_veto`、`_approval-store`） |

## 已知边界

- 判级优先用 tree-sitter-bash；解析不可用或没有提取到命令时，回退到手写提取并照常匹配规则。未命中规则就不升级为 warning；不要把解析失败当作默认拦截。
- 自适应放行的沉淀层级由危险等级决定（critical 会话级 / warning 项目级 / info 用户级）。
- 硬拦截不受远端无人值守豁免（ADR-0068）。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：`@zenone/pi-config`、`@zenone/pi-logger`、`@zenone/pi-selector`、`@zenone/pi-state`、`@zenone/pi-tui-helpers`。
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0085 危险分级与自适应放行模型](../../../docs/adr/0085-danger-tiering-and-graduated-approval.md)
- [ADR-0088 pi-state 分层持久化底座](../../../docs/adr/0088-pi-state-layered-persistence-base.md)
- [ADR-0027 全量命令审计与分层存储](../../../docs/adr/0027-full-command-audit-and-layered-storage.md)
- [ADR-0090 多通道外部确认接口](../../../docs/adr/0090-multi-channel-external-confirmation.md)
- [ADR-0097 模型背书：单向放宽、不入沉淀、无人值守不启用](../../../docs/adr/0097-permission-gate-model-endorsement.md)
- [ADR-0098 背书的模式化与「学我的拒绝」：题面 + 历史形状 + 倒计时](../../../docs/adr/0098-permission-gate-endorsement-modes-and-history.md)

## 规则的范围（ADR-0099）

在确认框里按 `a` 添加策略时，除了「存哪一层」，还要选**覆盖范围**（一页两栏，`Tab` 切栏）：

| 范围                | 含义                                                     |
| ------------------- | -------------------------------------------------------- |
| 仅这一条命令        | 逐字（升级前的老规则都是这一档，语义不变）               |
| 同前缀（前 2 个词） | `python3 - …` 这类，只认开头两个词                       |
| 同动词 + 同目录族   | `rm` 在 `tmp` 下的任意目标                               |
| 仅同动词            | 最粗；**严重级命令不允许**（等价于放行任意目标的该命令） |

默认值按危险等级反向：严重级 = 仅这一条，其余 = 同动词+同目录族。结果页会写清「会命中什么 / 不受影响的是什么」。

一级 tab「规则」聚合**手动放行**与**确定性否决**，每条都能看到加入时间、当时面对的命令、危险等级与命中原因；`←→` 改范围、`d` 删除（二次确认）、`enter` 展开详情。列表带滚动上限（否决条数随历史增长）。删除一条否决会写入用户级解除记录，刷新/重启后**不会复活**（审计仍是 append-only 事实源）；解除只对当时之前的拒绝有效，之后再拒绝同一形状会重新生效。

拒绝命令后（`esc`）先显示**原地结果页**：写明自动建立了哪条形状的否决（**不背书，确认框一般仍会弹；已按动态策略毕业的同一形状除外**）、命中后不自动放行/不受影响的范围，`←` 可当场收窄为「仅这一条命令」；关闭时按键决定**拒绝原因**：任意键 = **不记原因**（默认，不多一步）、`d` = 危险、`u` = 此刻不想跑、`m` = 跑错了。原因写进审计 `denyReason`，只有「危险」进危险标签集（其余算摩擦信号；缺字段 / 未知取值一律读作 `unknown`）。默认不记原因是有意的：ESC 后随手关窗是最常见路径，若默认记「危险」，标签集会先被意图噪声填满（ADR-0125 D5）。

## 模型裁决的两侧（ADR-0100）

判定模型给 0–1 的安全分，与`判定分界线`（默认 0.70）比较后**二值裁决**，没有灰带：

| 配置       | `p ≥ 0.70` | `p < 0.70` |
| ---------- | ---------- | ---------- |
| 两侧都关   | 询问       | 询问       |
| 只开放行侧 | 放行       | 询问       |
| 只开拒绝侧 | 询问       | 拒绝       |
| 两侧都开   | 放行       | 拒绝       |

每侧三态：`off` / `auto`（静默执行）/ `countdown`（弹窗倒计时，任意键取消 → 落回人工询问）。
两侧都开 + `auto` 时，模型参与的命令**不再出现确认树**。

自动拒绝也会留痕：对话流一行 `[BLOCK] 模型判定不安全 (p=…)`、审计 `denyCause: model`、日志一行。
它**不**写入否决规则（一次误判不会变成永久封锁），也**不**进 userHistory。

无人值守（`!isAttended`）时模型不参与，一切按 `unattended` 语义处置。

设置入口：`/permission-gate` → 设置 → 模型背书；两侧各一行，`←→` 切 `auto`/`countdown`，`enter` 开关（开启需真实冲烟验证）。阈值 `←→` 以 0.05 步进，项目级可覆盖（与 permission-gate 其余配置一样锚会话 cwd）。
