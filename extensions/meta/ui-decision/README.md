# ui-decision

**一句话**：集中允许或禁用已接入的判定模型能力。
**解决什么**：不用逐个打开插件设置，即可暂停对应模型调用与尚未采纳的结果。
**别用它**：不编辑插件业务配置、不授权自动裁决，也不替代人工确认。

## 安装

随 `user-install` 同步到 `~/.pi/agent/`，所有项目共用；`project` profile 排除它，避免两个 profile 重复注册。离线整包与 `export:plugins --all` 均包含本插件。仅在隔离环境单独验收时，才需要用 `npm run export:plugins -- --ext ui-decision -o <目录>` 或 `npx tsx scripts/sync-to-local-pi.ts --layout package --ext ui-decision --target <目录>` 点名取件，并加载需要验收的消费插件；独立加载不要求两个消费插件同时存在。

## 接口

| 类型 | 名称           | 说明                                                                             |
| ---- | -------------- | -------------------------------------------------------------------------------- |
| 命令 | `/ui-decision` | 按插件查看能力；`Enter` 进入，`Space` 切换，`Esc` 返回。`?` 查命令，回车只回填。 |

- 事件 `ui-decision:discover` 收集能力；`ui-decision:query` 先调用 `begin` 确认总控已接收，再用 `reply` 同步返回允许代际或 `null`。已接收但没收到结果时，不允许调用模型。`ui-decision:changed` 只通知本进程中已确认保存成功的变更。

## 配置

`~/.pi/agent/extensions-data/ui-decision/config.json` 是唯一配置来源。项目文件不参与读取或写入。文件不存在表示未配置限制；首次允许模型请求前会保存配置代际，删除配置会使旧请求失效。无法保存代际或配置损坏时不调用模型，也不覆盖损坏的文件。若提示配置不可读取，先查日志定位原因，再恢复有效配置。

若重试仍提示写锁未释放，先退出共用该用户配置的所有 Pi 进程，再删除同目录的 `config.json.lock`，保留 `config.json`，重开 Pi 后重试。不要在其他 Pi 仍可能写入时移除锁。

## 可观测性

`ui-decision_<日期>.log` 记录能力标识、开关前后值和保存结果。实际模型回退查相应插件的日志或审计；日志不记录模型请求正文。

## 已知边界

允许只表示总控不阻断。各插件仍负责开启验证、授权和回退。当前接入 org 成员路由与 permission-gate 模型裁决；不影响 org 标签划分。

## 依赖与版本

依赖 Pi 扩展事件与原生 TUI、`@zenone/pi-config`、`@zenone/pi-logger`、`@zenone/pi-tui-helpers`；支持版本与仓库 Pi 测试基线一致。

## 相关 ADR

- [ADR-0140 判定模型能力总控](../../../docs/adr/0140-ui-decision-model-capability-gates.md)
- [ADR-0139 Pi 插件统一设计语言](../../../docs/adr/0139-pi-extension-design-language.md)
