# spin-guard 工具空转检测

**一句话**：识别重复工具结果和低效读取，在命中阈值时拦截并留痕。
**解决什么**：减少模型重复执行同一失败命令或反复小步读取的消耗。
**别用它**：它不会回退会话、改写工具参数或自动换模型恢复任务。

## 安装

用仓库同步工具安装到项目级 `project` profile，或从离线产物取件并按说明登记到 `settings.json`。

## 接口

| 类型 | 名称          | 说明                                               |
| ---- | ------------- | -------------------------------------------------- |
| 命令 | `/spin-guard` | 用 `/spin-guard status` 查看生效阈值和最近一次拦截 |

## 配置

项目覆盖写到 `.pi/extensions-data/spin-guard/config.json`；用户级覆盖写到 agent 配置目录下的 `extensions-data/spin-guard/config.json`。可设 `enabled: false` 停用，或分别调整 `repeat`、`coverage`、`stall` 下的阈值。

## 可观测性

通过 `/journal` 查看 `hold` 事实，通过 `spin-guard_*.log` 检查判据、计数和阈值。会话事实记录关闭时不拦截。

## 已知边界

- 信号不足时放行；不阻止纯文本复述本身。
- 工具重复和低效读取可结束当前 run；无工具进展判据只拦单次调用。

## 依赖与版本

随包共享库：`@zenone/pi-config`、`@zenone/pi-journal`、`@zenone/pi-logger`。版本见 `package.json`。

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
- [ADR-0138 工具空转检测](../../../docs/adr/0138-spin-guard-stall-detection.md)
