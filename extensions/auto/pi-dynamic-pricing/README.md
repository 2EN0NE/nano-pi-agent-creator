# pi-dynamic-pricing

**一句话**：按可编辑的计价规则修正会话成本，让看板与账单对得上。
**解决什么**：官方按量价带时段/促销折扣时，`models.json` 只能登记一档价格，统计会系统性偏差。
**别用它**：它不改上游真实扣费，也不重算单价——只对 pi 本地记的 `usage.cost` 打折。

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-logger`、`@zenone/pi-tui-helpers`、
  `@zenone/pi-selector`（删除确认的 `showConfirmDestructive` + 无人值守闸门）
- pi 版本下限：跟随本仓基线
- 落点：用户级 profile（`user-install`）。它必须与 `~/.pi/agent/models.json` 的价格登记同层，
  否则别的仓库跑 pi 时口径不一致。

## 接口

| 类型 | 名称       | 说明                                                      |
| ---- | ---------- | --------------------------------------------------------- |
| 命令 | `/pricing` | TUI 面板：当前判定 + 本会话计数 + 规则表；非 TUI 回显报告 |

`/pricing` 的带参形式：

- `/pricing help`：列出全部真实带参子命令
- `/pricing toggle <id>`：启用 / 停用规则
- `/pricing edit <id> <field> <value>`：改自定义规则的 factor/model/provider/from/to
- `/pricing add <id> <always|time-window|date-range> <modelRegex> <factor> [from to]`：新增自定义规则
- `/pricing delete <id>`：删除自定义规则（确认闸门，无人值守取消）

带空格的值用引号包住（如 `"2027-01-01 10:00"`）；正则里的 `\b` / `\.` / `\d` 在单引号内按字面保留，双引号与裸词中只需转义引号、空白与反斜杠本身。

面板键位：`↑↓` 选择、`Enter` 编辑、`Space` 启停、`n` 新增、`d` 删除、`Esc` 关闭。`?` 帮助只列真实
`/pricing ...` 命令；不再使用 `t` 作为状态切换别名。
规则多到装不下时列表收成可视窗口（顶部判定/计数始终可见），窗口下方给出「… 第 a-b 条 / 共 N 条」。

## 配置

`@zenone/pi-config` 双层覆盖（默认值 → 用户级 → 项目级）。编辑动作写**用户级**，项目级只用于逐仓库覆盖。
编辑只拿**用户级文件**当基线（不把三层合并结果写回去），且项目级一旦声明了 `rules` / `disabled`
（数组替换会整份遮住用户级），面板会拒绝写入并提示去编辑项目级文件。

| 配置项     | 类型       | 默认值 | 说明                                |
| ---------- | ---------- | ------ | ----------------------------------- |
| `enabled`  | boolean    | `true` | 总开关                              |
| `disabled` | string[]   | `[]`   | 被停用的规则 id（内置与自定义共用） |
| `rules`    | RuleSpec[] | `[]`   | 自定义规则；内置规则在代码里        |

规则三种 `kind`（闭集，新增第四种需新 ADR）：

| kind          | 作用                                                | 关键字段                                                       |
| ------------- | --------------------------------------------------- | -------------------------------------------------------------- |
| `time-window` | 原价窗口内按原价（×1），窗外按 `factor`             | `windows`（分钟区间）、`weekdays`、`holidays`、`timeZone`      |
| `date-range`  | 起止区间（含，可到分钟）内按 `factor`，区间外不表态 | `from`、`to`（`YYYY-MM-DD` 或 `YYYY-MM-DD HH:mm`）、`timeZone` |
| `always`      | 恒按 `factor`（常驻折扣，如 Batch 六折）            | 无                                                             |

- 匹配：`match.model` 必填、大小写不敏感正则；`match.provider` 可选（缺省不限）。
- 优先级：内置（声明顺序）→ 自定义（数组顺序），**第一条命中即止，不叠加**。
- `holidays`：`"cn-fixed"`（公历元旦/劳动节/国庆）或显式 `YYYY-MM-DD` 数组（补农历节日、调休）。
- 环境变量 `PI_DYNAMIC_PRICING=off`（或 `0`/`false`/`no`）整体关闭，只用于 A/B 对照与测试。

**内置规则只能停用、不能改折扣系数**：改法 = `Space` 停用它 + `n` 加一条自己的规则（或 `/pricing toggle <id>`）。

配置文件按**严格 JSON** 解析（`JSON.parse`）：不支持注释与尾随逗号。写错不会报错到屏幕上——
运行时会把整份用户配置当成不存在（自定义规则全部失效），面板编辑则会拒绝写入并报
`Invalid JSON: <路径>`。

`~/.pi/agent/extensions-data/pi-dynamic-pricing/config.json`：

```json
{
	"disabled": ["deepseek-time-of-day"],
	"rules": [
		{
			"id": "my-promo",
			"kind": "date-range",
			"match": { "model": "deepseek" },
			"factor": 0.6,
			"from": "2027-01-01",
			"to": "2027-01-07"
		}
	]
}
```

## 可观测性

| 想确认什么             | 看哪里                                                                                                                        |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 本次请求按哪条规则折算 | `pi-dynamic-pricing_<YYYYMMDD>.log`（pi-logger 的日志目录，默认 `<cwd>/.pi/logs/`），行内 `rule=<id>` + 各分项 `前->后`       |
| 当前时刻的判定与规则表 | `/pricing`（TUI 面板或文本回显）                                                                                              |
| 为什么某个模型没折扣   | `/pricing` 的「未命中」计数会涨；未命中**不落日志**（避免非目标模型刷屏）                                                     |
| 折后值是否真的落盘     | 会话 JSONL 里该条 assistant 消息的 `usage.cost`（e2e 用例钉住这一条）                                                         |
| 哪条消息跨了计价边界   | footer 状态行「跨时段 11:58 ×1 → 12:30 ×0.5（按开始时刻计）」，下一条消息覆盖/清除；`/pricing` 里有「跨时段 K」与最近一条摘要 |

**改写**才记一行（`factor<1`）；高峰（`time-window` 落在窗口内、判定为原价 ×1）按 ADR-0150 D9 属**未命中**，
不落日志、只计内存——高峰的可见性由面板「当前判定」承担，所以北京工作日白天不会刷屏。
`usage.cost` 缺失时按 D8 只告警一次（不是静默跳过）。

**跨时段**（ADR-0150 D13）：判定时点是请求开始时刻，所以一条 11:58 发出、12:30 结束的消息会整条按
开始时刻计价。插件在起止两端各判一次，**两端生效系数不同**时在 footer 写一行 `| 跨时段 …`（下一条消息
覆盖/清除，不累积），并把这条计进 `/pricing` 的「跨时段 K」（面板与文本回显同口径）。`durationMs` 缺失
的历史消息**不判定**（不造摘要），但状态行仍由这条消息清除——不判定不等于不清除。

## 已知边界

- **农历节日与调休不识别**：内置只有公历固定假日，其余用 `holidays` 显式日期数组补（少补 = 少折 = 高估花费）。
- **跨时段请求按开始时刻归属**（`message.timestamp` 是请求发出时刻），不看完成时刻。
- **只影响 pi 本地统计**，不影响上游真实扣费；价值在让看板与账单对得上。
- **不做折扣叠加**：拿不到"这条是不是走了 Batch"的信号，叠加只会造出无法核对的数字。
- **同一时刻只允许一个成本改写者**：旧单文件扩展已退役；同时装两个会折两次（静默）。
- **`/reload` 后本会话计数归零**：`改写 / 未命中` 与 ADR-0150 D7 的去重签名表都只存在扩展实例内存里，
  reload 后从 0 重新开始——同一会话跨越 reload 时，面板上的计数只覆盖 reload 之后的部分。
- **零价目不算改写**：`usage.cost.total === 0`（目录里没有价格的模型、faux provider）×factor 前后都是 0，
  只计入「未命中」，不落日志——否则"改写"计数与日志会被这些消息刷满。
- **折后 total 不再声称「服务商实报」**：`usage.cost.totalFromProvider` 是布尔标志，`total` 重算后
  它是估算值，插件会清掉该标志（否则会话总账会把折后估算报成账单实报）。

## 依赖与版本

| 依赖                     | 用途                                                  |
| ------------------------ | ----------------------------------------------------- |
| `@zenone/pi-config`      | 双层配置合并 + 原子写                                 |
| `@zenone/pi-logger`      | 判定日志（不裸 console）                              |
| `@zenone/pi-tui-helpers` | 纯横线边框与 `?` 帮助（ADR-0084 / ADR-0139）          |
| `@zenone/pi-selector`    | 删除确认走 `showConfirmDestructive`（无人值守即取消） |

## 相关 ADR

- [ADR-0150](../../../docs/adr/0150-dynamic-pricing-cost-adjustment.md)：挂点、规则模型、单一价格源、TUI 与退役
- [ADR-0084](../../../docs/adr/0084-tui-visual-spec-completion.md)：TUI 视觉范式
- [ADR-0104](../../../docs/adr/0104-analytics-export-artifacts.md)：本插件属 `auto/`，**不**适用四件套导出
- [ADR-0139](../../../docs/adr/0139-pi-extension-design-language.md)：命令与关键操作的设计语言（编辑动作的例外注记在其头部）
