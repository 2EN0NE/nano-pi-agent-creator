# trust-github-repos 自动信任受信 owner 的仓库

**一句话**：克隆/进入受信 owner 的 GitHub 仓库时自动授予项目信任，免去每次手工确认。
**解决什么**：项目级资源（`.pi/settings.json`、项目 `skills`、项目包）在未信任前不会加载，反复确认很烦。
**别用它**：如果你不愿让源码白名单内的仓库自动获得项目信任，就不要启用此扩展。信任后 Pi 会加载项目级资源。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`（取件产物已附带）
- pi 版本下限：跟随本仓基线
- 用户级：先复制到 Pi 的 agent 目录，再在其 `settings.json` 的 `packages` 登记 `./nano-pi-agent-creator/trust-github-repos`。离线取件也使用此落点，不直接引用导出目录。
- 不要安装到项目 `.pi/`：Pi 判定初次信任时尚未加载项目级扩展。

## 接口

> 本插件不注册工具/命令/快捷键/flag；在项目信任判定时生效。

| 类型 | 名称         | 说明                                  |
| ---- | ------------ | ------------------------------------- |
| 钩子 | 项目信任判定 | 仓库 remote 命中受信 owner 时自动信任 |

## 配置

不读配置文件。受信 owner 固定为 `index.ts` 中 `TRUSTED_GITHUB_OWNERS` 的 `earendil-works` 与 `mitsuhiko`；所有 `origin` URL 都必须匹配。

## 可观测性

| 想确认什么   | 看哪里                                                                                         |
| ------------ | ---------------------------------------------------------------------------------------------- |
| 扩展是否加载 | `~/.pi/logs/trust-github-repos_<YYYYMMDD>.log` 中的 debug 加载消息；此扩展不记录每次信任决定。 |

## 已知边界

- 只按 remote URL 的 owner 匹配，**不校验**仓库内容。
- 远程模式下的确认豁免边界见 ADR-0068；本插件放宽的是项目信任，不是危险命令拦截。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：`@zenone/pi-logger` 及其共享依赖
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0068 弹框分类与远端豁免](../../../docs/adr/0068-remote-mode-confirm-exemption-cwd-scoped.md)
