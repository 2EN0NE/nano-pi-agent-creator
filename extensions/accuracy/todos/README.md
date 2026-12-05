# todos 文件式待办管理：工具读写 + TUI 列表 + 状态栏 widget

**一句话**：文件式待办管理：工具读写 + TUI 列表 + 状态栏 widget。
**解决什么**：长任务里“做到哪一步”只存在于对话里，压缩后就丢了。
**别用它**：它不是项目管理工具：只维护本会话相关的待办文件，不做跨会话排期。

## 安装

- 依赖（运行时）：`@zenone/pi-config`、`@zenone/pi-journal`、`@zenone/pi-logger`、`@zenone/pi-selector`、`@zenone/pi-tui-helpers`
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/todos`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录。

## 接口

| 类型 | 名称     | 说明                                                          |
| ---- | -------- | ------------------------------------------------------------- |
| 工具 | `todo`   | 增删改查待办条目（list/get/create/update/claim…）             |
| 命令 | `/todos` | 打开待办面板（会话/项目/全局/设置）                           |
| 帮助 | `?`      | 面板内列出 `/todos`；`Enter` 只回填，不执行（搜索输入态让位） |

## 面板交互

`←→` 切标签、`↑↓` 选择、`Enter` 操作、`/` 进入搜索（搜索态里 `?` 是文字，`Esc` 退出搜索并保留关键词）、
`alt+s`/`alt+d` 切排序。详情是**面板内二级页**（`Esc` 返回，`Enter` 处理待办，`↑↓`/`←→` 滚动），
不再另开覆盖层。footer 里的 `Enter 操作`、`/ 搜索` 是命令等价动作，固定用 accent + 文字。

## 配置

- 文件：`<cwd>/.pi/extensions-data/todos/config.json`——**两个消费面共用这一份**：
    - 待办设置（`gc` / `gcDays`）只读**项目级**，用户级同路径的这两个键不生效；
    - 面板偏好（`widgetShow` / `widgetScope` / `widgetDisplay` / `sortField` / `sortDirection` / `compactView`）由 `/todos` 设置面板写入**用户级** `~/.pi/agent/extensions-data/todos/config.json`，两层合并。

| 键              | 类型    | 默认           | 作用                             |
| --------------- | ------- | -------------- | -------------------------------- |
| `gc`            | boolean | `true`         | 是否自动清理已完成待办（项目级） |
| `gcDays`        | number  | `7`            | 已完成条目保留天数（项目级）     |
| `widgetShow`    | boolean | `true`         | 状态栏 widget 是否显示           |
| `widgetScope`   | string  | `'session'`    | widget 统计范围：会话/项目/全局  |
| `widgetDisplay` | string  | `'summary'`    | widget 展示：摘要/详情           |
| `sortField`     | string  | `'created-at'` | 列表排序字段                     |
| `sortDirection` | string  | `'desc'`       | 列表排序方向                     |
| `compactView`   | boolean | `true`         | 紧凑视图                         |

- 旧路径 `<todosDir>/settings.json`（`todosDir` = 项目级 `.pi/todos/` 或全局 `~/.pi/todos/`）存在时，首次读取会自动迁移到上面这份并删除旧文件

## 可观测性

| 想确认什么 | 看哪里                                       |
| ---------- | -------------------------------------------- |
| 关键动作   | `~/.pi/logs/todos_completion_<YYYYMMDD>.log` |

## 已知边界

- 待办存放在 `.pi/todos/`（已被 `.gitignore` 忽略），不进版本库。
- 完成状态由 agent 主动更新；未更新的条目不会自动过期。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
