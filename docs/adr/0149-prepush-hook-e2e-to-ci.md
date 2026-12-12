# ADR-0149: pre-push hook 不再跑受影响模块的 e2e：长 hook 会杀死 ssh 连接

- 状态：accepted（已实施）
- 日期：2026-12-06
- 关系：延伸 [ADR-0063](0063-pi-version-base-and-latest-probe.md)（本地 hook 与 CI 的分工）；**部分修订** [ADR-0118](0118-e2e-full-suite-cadence-and-canary.md) 选项 A 中「本地 pre-push 只跑变更模块 + 一片金丝雀」（承载层从 pre-push 移到 CI，金丝雀分层本身不变）；不动 [ADR-0102](0102-adr-writing-and-gate-spec.md) / [ADR-0117](0117-adr-index-and-retrievability.md) 要求的 ADR 门禁（它们仍在 pre-push 无条件跑，纯文本扫描，秒级）

## 背景

`pre-push` 一直按「与 CI 对齐但降权」策略工作：用 `git diff --name-only "@{push}..HEAD"` 找出本次推送涉及的扩展/技能，逐模块跑 `test/e2e/scripts/run-e2e.sh`（改到 `test/e2e/scripts/*` 或 `test/e2e/helpers/*` 时再加一个金丝雀分片）。

分发单元收敛为「目录 + manifest」（ADR-0137）后，**一次大改动可命中的模块数**从十位数升到数十个量级（本仓共 66 个分发单元，实测一次 TUI/分发体系改造命中 37 个）。每个模块的 e2e 又都要真起 `pi` 进程 + TUI expect，单模块耗时从数秒到数分钟不等，于是**单次 pre-push 的 e2e 段达到数十分钟量级**。

在这个量级上暴露了一个此前被忽略的事实——**`git push` 的执行顺序是「先建立远端连接，再跑 pre-push hook」**，不是「跑完 hook 再连接」。因此 hook 跑多久，那条 ssh 连接就空闲多久。观测（可复现，见「权衡·验证方式」）：

- hook 期间连接被 GitHub 侧断开，`git push` 输出 `Connection to github.com closed by remote host.`；
- hook 以 0 退出后，git 往已断开的连接写数据 → `EPIPE` → **SIGPIPE，进程退出码 141**；
- 此时对象一个字节都没传，所以**看不到任何 push 进度输出**——失败原因与「推送被拒绝」「凭据错误」在现象上完全不同，容易被误判为环境/权限/沙箱问题（本仓库有一次真实的排错就误判到沙箱上）。

用假 hook（只 `sleep` 15 分钟，不做任何事）即可稳定复现 141；把同一实验加上 ssh `ServerAliveInterval` 后推送成功。这说明**与 hook 内容无关，只与「连接空闲时长」有关**。

## 考虑过的选项

- **选项 A（采纳）**：`pre-push` 默认不跑受影响模块的 e2e，改由 CI 分片矩阵承担；本地需要时用 `PI_PREPUSH_E2E=1` 显式开启。
- **选项 B**：保留 e2e，只给 ssh 加 keepalive 保活。**不作为唯一方案**——它把连接存活下来，但推送仍要空转数十分钟；且 keepalive 只在 ssh 层有效，中间设备/代理若按字节流空闲断连，保活仍可能失效。它降级为 D2 的配套措施。
- **选项 C**：把 e2e 缩成「只跑金丝雀分片」留在 pre-push。**否决**——金丝雀只能抓「脚本语法/沙箱助手整体坏掉」这类全局回归，抓不到具体模块的断言过期；本仓库最近一批四处过期断言（菜单文案、等待条件被启动横幅误命中、就绪条件、沙箱单文件入口依赖）正是**逐模块跑**才暴露的，缩成金丝雀等于把这类回归全部推到 CI 之后才对使用者可见。
- **选项 D**：用 `--no-verify` 推送。**否决**——违反 `AGENTS.md` 的一票否决项；而且它把校验责任整体让给 CI 却不留任何本地信号，正是本 ADR 要避免的「静默失去信号」。

## 决策

### D1 pre-push 默认不跑受影响模块的 e2e

`pre-push` 只保留 `lint:adr` / `lint:specs`（无条件）、`typecheck` 与 `lint:tui` / `lint:config:anchor`（有 `.ts` 变更时）、`npm test`。受影响模块 e2e 的执行需要显式开关 `PI_PREPUSH_E2E=1`。

判据：一次普通 `git push` 的 hook 输出包含 `⏭  pre-push: 受影响模块的 e2e 已交给 CI 分片矩阵（ADR-0149）。`，且**不出现** `→ Testing extension:` 行。

### D2 推送链路的 ssh 保活是推送成功的前提

仓库级配置带 keepalive（`core.sshCommand` 含 `ServerAliveInterval` 与 `ServerAliveCountMax`），保证任何「连接已建立但长时间无字节」的推送场景（长 hook、慢索引、大仓库准备）不会因对端空闲断连而失败。

判据：断开空闲时长超过对端超时阈值的推送仍能成功；失败时不再出现 `Connection to github.com closed by remote host.` 伴随退出码 141。

### D3 受影响模块 e2e 的覆盖责任在 CI 分片矩阵

本地推送不再承担该信号，因此 CI 的 e2e 分片 job 必须保持**阻塞**（非 warn、非 allowed-failure）。

判据：CI 配置里该 job 无 `continue-on-error`，且合并前必须绿。

## 权衡

- 选择：把「本地推送前的 e2e 前置拦截」换成「CI 阻塞 + 显式本地开关」。放弃的是「推送那一刻就知道模块 e2e 是否绿」；代价是回归的发现点后移到 CI，反馈延迟从分钟级升到「一次 CI 往返」。
- 前提失效条件（1）：CI 分片矩阵被停用或降级为非阻塞 → 本地就再无 e2e 信号，D3 必须重新评估。
- 前提失效条件（2）：hook 里剩下的 `npm test` 若也增长到数十分钟量级 → 空闲断连问题会重现；此时正确答案是把那段也移出 hook，而不是继续加保活。
- 前提失效条件（3）：`git push` 的执行顺序若在上游被改成「先跑 hook 后连接」（目前不是），D2 的保活可以退化为可选优化。

## 后果

- 正向：一次推送从数十分钟回到分钟级；`SIGPIPE(141)` 这类「hook 全绿但推送静默失败」的现象消失，失败原因重新变得可读。
- 代价 / 已知限制：本地推送不再自动给出模块 e2e 信号，必须记住 `PI_PREPUSH_E2E=1`（hook 输出会提示，不依赖记忆）；CI 排队时间成为回归发现下限。
- 验证方式：
    - `sh -n .husky/pre-push`——语法可执行；
    - `git push` 后 hook 输出含「交给 CI 分片矩阵」，且不含 `→ Testing extension:`；
    - `PI_PREPUSH_E2E=1 git push` 时输出含 `e2e（PI_PREPUSH_E2E=1，按受影响模块）`，并按受影响模块逐条打印；
    - `git config --get core.sshCommand` 含 `ServerAliveInterval`；
    - 复现性验证（本次定因所用的对照）：假 hook 只 `sleep` 超过对端空闲阈值 → 141 且日志出现 `closed by remote host.`；同条件加 `ServerAliveInterval=20` → 推送成功。仅「无报错 / 退出码 0」不算，必须看到上面这些行是否出现。
- 人判项：换一个执行者/agent 后，这条仍靠 hook 自己打印的两行提示成立（「交给 CI」/「PI_PREPUSH_E2E=1 才跑」），不依赖任何人的记忆或团队口头约定。
