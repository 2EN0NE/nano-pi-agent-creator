# ADR-0172: pi-model-router 的能力边界：全量承接、v1/v2 收敛与运行态归属

- 状态：accepted
- 日期：2026-12-14
- 关系：延伸 [ADR-0170](0170-pi-bifrost-vendor-internalization.md)、[ADR-0171](0171-model-router-authority-boundary.md)；评测形态见 [ADR-0166](0166-model-router-evaluation-form.md)（不在本条）
- ⚠️ **部分被修订**（2026-12-15，ADR-0168）：D4 补充用户级 `model-profiles.json` 画像文件，并把上游命令的配置写入统一到双层 `config.json`。
- ⚠️ **部分被修订**（2026-12-20，ADR-0177）：D6 的 hidden 可调用集合追加 `decisions`，可见 10 条不变。
- 涉及路径：`extensions/auto/pi-model-router/`、`extensions/meta/pi-config/`、`eslint.config.js`

## 背景

内化上游（ADR-0170）之后，还剩三个必须同时定、否则互相打脸的问题：

1. **能力面留多少。** 上游不只做路由，还带可靠性熔断（v1 与 v2 并存）、经济学/额度、亲和、分类器、AI 改配置。
   裁剪会丢掉「用起来才知道缺」的能力；全留则继承它最长的一条技术债：v1 与 v2 两套可靠性并存，
   分支散落，读代码的人无法判断哪套在生效。
2. **配置与运行态放哪。** 上游走单文件 `.pi/bifrost.json`，运行态写 `cwd/.pi/bifrost-*.json`（多个文件）。
   这同时违反本仓两条规矩：插件配置必须走 `pi-config` 双层；运行态产物进 cwd 会污染仓库，
   并被 pi-rewind 当作可回滚的会话产物。
3. **命令面留多少。** 上游约 30 条子命令（registry 派生）。它的 registry 机制值得留，但全量暴露会让
   面板与帮助不可读。

术语：本条的「全量**承接**」指承接上游能力面（见 `GLOSSARY.md`「全量承接」），方向与「接管」（router 向
preset 让权，ADR-0171 D1）相反。

## 考虑过的选项

- **选项 A（采纳）：能力全量承接 + 内部收敛（v1 删净）+ 配置运行态归位 + 命令可见集收敛。**
- **选项 B：能力面裁剪成「路由 + 健康 + 成本」三件套。** 否决（用户裁决）：会丢掉额度与亲和这些
  已经在上游验证过的能力，且与「用上游做非劣对照臂」（ADR-0166 D1）冲突——裁剪后无法解释差异来自哪。
- **选项 C：全量承接且不做 v1/v2 收敛。** 否决：这是本次改造的**主要动机之一**；
  两套可靠性并存会让「熔断为什么没生效」长期无法回答。
- **选项 D：运行态继续放 `cwd/.pi/`（只为少改代码）。** 否决：会把本仓变成「作者本地的状态容器」；
  bench 沙箱与多 worktree 并行时互相污染。

## 决策

### D1 能力边界：全量承接上游，不裁剪能力面

可靠性（v2）、经济学/额度、亲和、分类器、配置助手（config-agent）全部保留。**唯一被删的是 v1 可靠性**
（见 D2）与纯遗留别名层（见 D3）。

判据：上游任何一条 `/bifrost <cmd>` 的能力，在插件里都有对应的可达入口（可见或 hidden）；
删功能必须由本 ADR 的修订记录点名，不能在某次重构里悄悄消失。

### D2 可靠性收敛：v1 删净，只留 v2 + 一次性迁移

删除 v1 的存储/判定路径，只保留 v2（admission → lease → settlement 事务）。旧 v1 store（位于
`cwd/.pi/bifrost-reliability.json`）由一次性迁移读取一次，写入迁移标记后**不再读**。

判据：`rg` 不到 v1 store 的写入路径；旧文件存在时启动走迁移并留下标记，二次启动不再读（日志可证）；
迁移失败必须 `log.warn` 点名文件，不许静默丢弃。

### D3 别名层收敛：删透传文件，合并重叠模块

删除纯别名/透传文件（如 `routing-legacy.ts`、`classification-host.ts`），把重叠的执行模式模块合并为一个入口
（虚拟模型派发与物理预切换共用同一决策结果）。构建产物与 `dist` 别名 exports 的处置见 ADR-0170 D6。

判据：任一决策（tier 判定、池选择、派发）在源码中只有一个实现入口；`exports` 不再出现指向构建产物的别名。

### D4 配置归属：`pi-config` 双层，池在用户级

用 `createConfigStore<T>()` 双层合并（用户级 + 项目级），**不做**目录策略链（那是 preset 的
`.agents/preset.jsonc`）。tier 池是「本机环境事实」（这台机器上有哪些 provider/模型），归用户级；
项目级只覆盖偏好类字段（默认 tier、策略、开关、可见性）。

判据：`config.json` 的路径由 `pi-config` 产出（不手写路径拼接）；项目级只写偏好字段；
`npm run lint:config:anchor` 对本插件绿。

### D5 运行态归属：与 cwd 解耦，收进 extensions-data

可靠性 store、分类缓存、运行状态、probe 报告统一落到
`~/.pi/agent/extensions-data/pi-model-router/runtime/`，与 `cwd` 无关。

**唯一例外**：D2 的一次性 v1 迁移会**读取** `cwd/.pi/bifrost-reliability.json`（不写、不更新它）。
除此之外，`cwd/.pi/bifrost-*.json` 一律 `log.warn` 点名一次后忽略，不做长期兼容读取——迁移与忽略的
分界线是「是否已写迁移标记」，同一文件不会同时走两条路。

判据：在任意目录跑一次路由，`cwd/.pi/` 下不产生新文件；运行态目录内的文件名稳定、可被 bench 采集；
预置一个**非 v1 store** 的 `cwd/.pi/bifrost-state.json` 时有 warn 且不被读；预置 v1 store 时只被迁移读一次。
理由：健康度是 provider 事实、分类缓存是 prompt→tier 映射，两者都与项目无关；而 cwd 内的状态会被
pi-rewind 与多 worktree 并行污染。

### D6 命令可见集：保留 registry 机制，收敛到 10 条可见

可见 10 条：`/model-router`（面板）、`on|off`、`pin|unpin`、`preview`、`probe`、`validate`、`reliability`、
`cost`、`classifier`、`reload`。其余（`status`、`config reconcile|migrate`、`cache stats|clear`、`debug`、
`benchmark`、`providers`）保留可调用但不出现在 dashboard 常用区。

`/model-router status` 是面板状态视图的**非交互投影**（hidden 可调用），供非 TUI 与验收脚本使用；
它不占 dashboard 行，因此与「可见 ≤ 10」不冲突。

判据：dashboard 可见行数 ≤ 10；每个 hidden 命令用完整名执行成功而非「未知命令」。

## 权衡

「全量承接」让首版面积很大：约 2.9 万行源码、多套侧车子系统、一个会写配置的 AI 助手。换来的是
不用重走上游踩过的坑，以及差异可归因（改造 vs 功能）。真正的风险不在能力多，而在**默认开启**与
**运行态污染**——默认开启由 [ADR-0166](0166-model-router-evaluation-form.md) D5 收口，运行态污染由 D5 收口。

D2 的收敛不可逆（v1 代码删了就没了），代价有限：v1 只服务「升级前的旧状态」，一次性迁移已覆盖。
前提失效条件：若发现旧状态格式无法迁移而必须长期双读，须新开 ADR，不能在迁移函数里偷偷长期保留双读。

## 后果

- 正向：能力面对齐上游且没有「哪套可靠性在生效」的歧义；配置与状态位置符合本仓惯例，多 worktree / bench
  沙箱不再互相污染。
- 代价 / 已知限制：首版仍背着上游的宿主适配层巨石（部分文件数千行），本条只收敛双轨与别名，
  **没有**承诺拆文件；config-agent（AI 改配置）会写配置文件，属 B 类主动命令，必须声明 `noAgentDefault`
  并走 ADR-0068 的弹框分类，否则免确认期会表现为「点了没反应」。
- 验证方式：① `npm run lint:config:anchor` 绿；② 任意目录跑路由后 cwd 无新文件；③ v1 store 只被迁移读一次、
  其余旧文件 warn 后忽略；④ dashboard 可见行 ≤ 10 且 hidden 命令可执行。
- 人判项：判断「某能力算不算被裁剪」的依据是 D1 的判据（上游命令是否仍有可达入口），
  而不是「面板上看不到」——面板可见性是 D6 的展示决策，不是能力决策。

## 修订记录

- 2026-12-14 整合（首次提交前）：本日多轮追加的修正已并入正文——标题与 D1 由「全量接管」改为
  「全量承接」（术语方向修正，见 `GLOSSARY.md`）；D4 路径笔误 `/agents/preset.jsonc` → `.agents/preset.jsonc`；
  **消解 D2 ↔ D5 的已登记矛盾**：v1 迁移读取是 D5 的唯一例外，且以「迁移标记」划界（原两条对同一批
  `cwd/.pi/bifrost-*.json` 给出相反处置）；D7（评测形态）移出为由 [ADR-0166](0166-model-router-evaluation-form.md)
  承载，本条只留能力边界；D6 明确 `status` 归 hidden 可调用集合。
- 2026-12-20 部分修订（ADR-0177 D6）：D6 的 hidden 可调用集合追加 `decisions`，可见 10 条不变。
