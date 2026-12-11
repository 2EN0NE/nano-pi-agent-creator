# plannotator-tui 在 TUI 里打开 plannotator 评审面板

**一句话**：在 TUI 里打开 plannotator 评审面板（文档、变更差异、agent 回复）。
**解决什么**：想把计划/文档/变更差异交给人在面板里批注，又不想离开终端手敲命令。
**别用它**：它不是编辑器：批注结果要人主动提交才会回到会话；也不替代 `/review`（后者把变更交给模型）。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`、`@zenone/pi-tui-helpers`
- 外部二进制：`plannotator-tui`（由 Herdr 的 annotate 插件自带，或自行 `cargo` / `brew` 安装）
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/plannotator-tui`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称                                           | 说明                                                                                                                         |
| ---- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 命令 | `/plannotator-tui`                             | 一屏目标选择：差异评审（可挑选范围）/ 未提交的文件 / 某个提交的文件 / 全部文件 / 文件夹 / agent 回复 / 终端输出              |
| 参数 | `diff …`                                       | 差异评审：`diff`、`diff staged`、`diff unstaged`、`diff pick`、`diff --base <ref>`、`diff --commit <sha>`（均可加 `--gate`） |
| 参数 | `open \| last \| newest \| terminal \| <路径>` | 打开目录（文件夹模式）、agent 最近/最新回复、本 pane 终端输出、单个文件或文件夹                                              |

「评审变更差异」与「未提交的文件」是两件事：前者直接打开 **diff 视图**（`plannotator-tui` 0.11+ 的原生
`herdr review`；有未提交改动就直接进 diff，没有时上游自己弹挑选器；`diff pick` 才是显式挑选），后者是**候选集过滤**——选一个文件后，二级菜单
默认「查看差异（该范围整仓）」，也可切换为「打开源文件全文」（候选集过滤语义见 ADR-0064 D1，默认落点见 ADR-0148 D7）。

> 上游 Herdr 模式的 diff 评审不接受文件/目录范围（`herdr review takes no folder`），所以「只看某个文件的
> diff」不可得：默认打开的是**该范围的整仓差异**，面板里按 `/` 输入文件名即可过滤到刚选的那个文件。

## 配置

本插件不读 `extensions-data` 配置；唯一的设置项「评审面板打开位置」直接读写
`plannotator-tui` 自己的 `~/.config/plannotator-tui/config.toml`（`PLANNOTATOR_TUI_CONFIG` /
`XDG_CONFIG_HOME` 优先，与上游同序）：

| 菜单选项     | 写入                                                | herdr TUI            | herdr app                      |
| ------------ | --------------------------------------------------- | -------------------- | ------------------------------ |
| 当前面板展开 | `placement = "overlay"`                             | 真 pane 放大罩住 tab | `terminal.peek`（浮在 tab 上） |
| 右侧新面板   | `placement = "split"` + `split_direction = "right"` | 右侧新 pane          | `terminal.keep --place right`  |
| 下侧新面板   | `placement = "split"` + `split_direction = "down"`  | 下侧新 pane          | `terminal.keep --place down`   |

**为什么不是插件自己的配置**：上游没有 `--direction`（0.18 ~ 0.21 均无），方向只读这份 TOML，
且 `hc` 读的是**同一个 `[herdr]` 段**。插件另存一份就会让手敲 `plannotator-tui herdr open`
与 `/plannotator-tui` 走成两个位置。写文件只改 `placement` / `split_direction` 两行，其余段与
注释原样保留（上游对未知键是报错，多写一个键会让人下次启动失败）。

## 两个宿主

| 宿主      | 判据（官方文档）                | 子命令族                             | 反馈回话              |
| --------- | ------------------------------- | ------------------------------------ | --------------------- |
| herdr TUI | `HERDR_ENV=1` + `HERDR_PANE_ID` | `herdr open\|last\|terminal\|review` | `--deliver-to <pane>` |
| herdr app | `HC_TERMINAL_ID`                | `hc open\|last\|review`              | `--terminal <t>`      |

两者同时存在时按 herdr TUI（TUI 里的子进程可能继承 `HC_*`，反向不会）。

## 可观测性

| 想确认什么 | 看哪里                                      |
| ---------- | ------------------------------------------- |
| 关键动作   | `~/.pi/logs/plannotator-tui_<YYYYMMDD>.log` |

日志里每次评审都会记 `host=`（`herdr` / `hc`）与完整 argv；差异评审另记 `scope`、`gate`
与二进制来源（`env` / `path` / `herdr-plugin`）；设置项记写入路径与前后值。

## 已知边界

- 需要本机有 plannotator 可用；没有时降级为打印路径。
- **herdr app 侧没有「本 pane 终端输出」**：上游 hc 家族只有 `open | last | review`（0.11 ~ 0.21
  一致）。菜单里选了会给出提示，不会拼一条必然失败的 argv。
- **差异评审要求 `plannotator-tui` ≥ 0.11**（提供 `herdr review`），**挑选器要求 ≥ 0.11.7**（`--pick`）。
  Herdr 的 annotate 插件自带的二进制可能更旧：插件按**能力**在 `PLANNOTATOR_TUI_BIN` → PATH →
  Herdr 插件目录里挑第一个支持的；都不支持时通知里直接给出升级命令。
- 升级二选一：`herdr plugin update annotate --yes`（插件自带那份）或
  `cargo install plannotator-tui --force`（PATH 那份）。
- 评审开着时不要并发改同一份文件，否则批注锚点会漂。
- `--gate` 会给面板加一个「批准」动作，适合 agent 在等签字；人自己评审时不需要。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0064 变更作为候选集过滤](../../../docs/adr/0064-plannotator-tui-change-as-candidate-filter.md)（部分被 ADR-0148 修订）
- [ADR-0148 差异评审走上游原生 review](../../../docs/adr/0140-plannotator-tui-native-diff-review.md)
- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
