# pi-tui-helpers TUI 共享件

**一句话**：扩展界面的公共零件：纯横线边框（`TitleBar`/`topBorder`/`bottomBorder`）、列布局、主题色、统一选择面板。
**解决什么**：每个 TUI 扩展都自己算宽度、自己拼边框，结果是行宽超限、对齐错位、暗色主题下颜色乱飞。
**别用它**：它不提供交互框架（焦点、键位、状态机仍由扩展自己管）；也不需要「更花哨的组件库」，本仓的规范只要求纯横线范式（ADR-0084）。

## 安装

- 依赖（运行时）：无（纯库）
- pi 版本下限：跟随本仓基线
- 这是供扩展 `import` 的纯库，不要用 `pi install` 安装。导出使用它的扩展（如 `quit`）时，物化器会将库拷入该扩展的 `node_modules/@zenone/pi-tui-helpers`；只需安装消费者扩展。

## 接口

> 本插件不注册工具/命令/快捷键/flag（纯库：`@zenone/pi-tui-helpers`）。

| 类型 | 名称                                                                        | 说明                                                                                                                                                                                                                                                                                                |
| ---- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 库   | `@zenone/pi-tui-helpers`                                                    | 边框、列布局、主题色、`selectPanel`                                                                                                                                                                                                                                                                 |
| API  | `TitleBar` / `topBorder` / `bottomBorder` / `PanelTheme` / `makePanelTheme` | 纯横线边框（ADR-0084）与面板主题窄化（只暴露 accent/dim/muted + bold）                                                                                                                                                                                                                              |
| API  | `withPluginHelp`                                                            | 面板 `?` / `F1` 帮助接线；`input: true` 时必须显式传 `inputHelpAvailable: f1HelpAvailable(keybindings)`（传面板拿到的会话键位），**未表态视为不可用**（显示静态替代路径）。footer 放不下提示时**先裁提示、必要时整条丢弃**（`…`；余量不足 8 列直接不画），面板自己的键位行（`Esc 关闭` 等）永远完整 |
| API  | `f1HelpAvailable` / `HELP_UNAVAILABLE_HINT`                                 | 按传入的会话键位判定 F1 是否被其他动作占用（缺参才回落到进程全局表）；不可用时给用户的静态替代提示（SPEC-0003 C6）                                                                                                                                                                                  |
| API  | `renderHelpText`                                                            | 命令表 → 文本帮助，与面板 `?` 同源（ADR-0139 D6）                                                                                                                                                                                                                                                   |
| API  | `footerAboveBottomBorder` / `footerLastLine`                                | 帮助提示注入用的 footer 行号口径（有底框 / 无底框）                                                                                                                                                                                                                                                 |
| API  | `renderLabeledRow` / `padCell` / `statusWord` / `LabeledRow`                | 手绘面板的行形态（名字 / 类别 / 状态词 + `>` 光标）与状态词口径（已启用 / 已停用 / 不可用，迁移档固定动作 2/3）；名字/类别列按列宽裁断（`…`）后再补空格，状态词不会被挤出可见区                                                                                                                     |
| API  | `modelTakeoverLabel` / `watchModelTakeover` / `animateModelTakeover`        | 判定模型接管标签、可用性轮询与流动彩色动效（ADR-0140 D4）                                                                                                                                                                                                                                           |
| API  | `listThemeWithoutEnglishHint`                                               | 包一层 `getSettingsListTheme()`：让空 pi-tui 内置的英文键位提示行（改由插件自己的中文 footer 承担），并把 `No settings available` / `No matching settings` 改写成中文。`base` 可注入（headless / 上游替身）                                                                                         |
| API  | `selectPanel` / `promptPath` / `resolvePathInput`                           | 统一选择面板与路径输入                                                                                                                                                                                                                                                                              |

## 配置

不读配置；主题色来自 pi 的当前主题。

## 可观测性

| 想确认什么   | 看哪里                                   |
| ------------ | ---------------------------------------- |
| 行宽是否超限 | `npm run lint:tui`（机检，不依赖肉眼看） |

## 已知边界

- **共享 `SettingsList` 例外（显式登记）**：pi-tui 的 `SettingsList` 让 `Enter` 与 `Space` 都 `activateItem`；当前使用它的布尔配置行（`pi-rate-limiter`、`preset /tools /skills`）必须在 footer 同时写出 `Enter/Space`，不得只写一个键。后续若要彻底改成 `Enter` 编辑/进入、`Space` 切换，需替换控件并另开改造票。
- 渲染必须由调用方 `truncateToWidth` 兜底；本库不对内容做最终截断（见 `docs/ui/template-ui/AGENTS.md` §7）。
- 禁用双宽 emoji（宽度不确定会撑爆行宽）。

## 依赖与版本

- 运行时依赖：无
- 随包共享库：无
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0084 TUI 视觉规范](../../../docs/adr/0084-tui-visual-spec-completion.md)
