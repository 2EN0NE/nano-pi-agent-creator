# sandbox 命令沙箱

**一句话**：用 `@anthropic-ai/sandbox-runtime` 接管内置 bash 的 operations，把命令限制在沙箱内执行。
**解决什么**：agent 跑 `bash` 时拥有与用户相同的权限，一次越界写入就穿透到宿主机。
**别用它**：它与任何**也用 operations 替换**的插件互斥（同一条路径只能一个人接管）；只想限制超时/拦截危险命令时用 `bash-timeout` / `permission-gate` 更轻。

## 安装

- 依赖（运行时）：`@anthropic-ai/sandbox-runtime`（取件产物已附带）。
- Linux 另需 `bubblewrap`（`bwrap`）、`socat` 和 `ripgrep`（`rg`）；在断网部署前准备好这些系统工具。
- 启动后先用 `/sandbox` 确认沙箱已初始化。扩展加载成功不代表隔离生效：初始化失败或沙箱禁用时，`bash` 会在沙箱外执行。
- pi 版本下限：跟随本仓基线
- 三种落点：
    - 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/sandbox`。
    - 项目级：先复制到项目的 `.pi/`，再在该目录的 `settings.json` 登记同一相对路径。
    - 离线：按取件说明复制并登记，不直接引用导出目录（依赖副本随之到场）。

## 接口

| 类型 | 名称           | 说明                                        |
| ---- | -------------- | ------------------------------------------- |
| 工具 | `bash`         | 以沙箱包装内置 `bash`（启用且初始化成功时） |
| 命令 | `/sandbox`     | 查看当前沙箱配置或禁用状态，不切换策略      |
| flag | `--no-sandbox` | 本次启动禁用沙箱（调试用）                  |

## 配置

- 文件：`~/.pi/agent/extensions-data/sandbox/config.json`（用户级）/ `<cwd>/.pi/extensions-data/sandbox/config.json`（项目级）
- 键：见 `/sandbox` 输出的当前有效值；键名与默认值由 `index.ts` 定义。

## 可观测性

| 想确认什么   | 看哪里                                                |
| ------------ | ----------------------------------------------------- |
| 沙箱是否生效 | `/sandbox` 输出 + `~/.pi/logs/sandbox_<YYYYMMDD>.log` |
| 命令被拦     | 同日志中的 deny 记录                                  |

## 已知边界

- **与其他 operations 替换型插件互斥**：同时启用会互相覆盖，被覆盖的一方静默失效。
- 依赖原生包，跨平台可用性受 `@anthropic-ai/sandbox-runtime` 支持范围限制。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：`@zenone/pi-config`、`@zenone/pi-logger`（及其传递依赖）
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0050 活动工具集所有权](../../../docs/adr/0050-active-toolset-ownership-and-restriction-authority.md)
