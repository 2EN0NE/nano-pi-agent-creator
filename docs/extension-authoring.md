# 扩展编写约定

扩展目录、内嵌技能、快捷键等「写扩展时才需要」的约定。

## 扩展的内嵌 skill 约定

扩展可以自带 agent 技能（skill），使"技能跟着插件走"（ADR-0022）。约定：

- **位置**：技能放在扩展目录的 `skills/<skillName>/SKILL.md` 子目录下。
- **声明**：扩展根 `package.json` 必须有 `pi` manifest，声明 `pi.extensions`（扩展入口）与内嵌技能目录（为将来 npm 包化分发做准备）。技能有**两种分发方式**：
    - **默认（安装式）**：用 `pi.skills` 声明内嵌技能目录，由 sync 工具装进目标 `skills/`，所有 pi 会话可见（适合“基础能力/普遍适用”的技能，如 `pi-logger`）。
    - **运行期贡献式（例外）**：**不声明 `pi.skills`**，技能随扩展目录一起分发，由扩展在 `resources_discover` 事件里按条件贡献路径（`skillPaths`），仅特定进程可见。适用场景：技能**不应全局可见**、且需按上下文/角色门控（如 `org` 的在岗技能，见 ADR-0042 D4）。此方式下技能目录必须与扩展入口同目录下的 `skills/`，扩展用 `import.meta.url` 定位。

默认（安装式，大多数扩展适用）：

```json
{
	"name": "my-extension",
	"type": "module",
	"pi": {
		"extensions": ["./index.ts"],
		"skills": ["./skills"]
	}
}
```

运行期贡献式（例外；省略 `skills` 字段，技能仅在 `resources_discover` 被贡献时可见，如 `extensions/auto/org`）。

- **发现**：sync 工具同步扩展时，自动读取 `pi.skills`，把声明目录下每个含 `SKILL.md` 的子目录作为内嵌技能同步到目标 `skills/` 目录——**无需在 sync-profiles.yaml 的 skills 列表中再列一遍**（内嵌技能随扩展走：扩展属于哪个 profile，技能就同步到哪个 profile）。未声明 `pi.skills`（运行期贡献式）的扩展，其 `skills/` 不装进目标 `skills/`，但依旧随扩展目录整体拷贝，由扩展运行期 `resources_discover` 自行贡献。
- **命名**：内嵌技能名 = 目录名（与官方 package 语义一致）。若与 `skills/` 顶层的同名技能冲突，sync 工具 fail-fast 报错，不静默覆盖。
- **受众**：内嵌技能面向 agent（模型），教 agent 何时/如何使用该扩展，而非面向终端用户的安装/配置说明。

> 现状：`pi-logger` 已迁移为内嵌技能；`e2e-test` 是纯技能（无对应扩展），留在 `skills/tooling/` 不变。

## 版本口径：扩展取 manifest、顶层技能取 frontmatter、内嵌技能无版本

ADR-0137 D5 定死三种分发单元的版本来源，**不得有第二处真相**：

| 单元类型                            | 版本载体                            | 门禁                            |
| ----------------------------------- | ----------------------------------- | ------------------------------- |
| 扩展（`extensions/<cat>/<name>/`）  | `package.json` 的 `version`         | `npm run lint:version-sources`  |
| 顶层技能（`skills/<cat>/<name>/`）  | `SKILL.md` frontmatter 的 `version` | 同上                            |
| 内嵌技能（`extensions/**/skills/`） | **不设版本**，跟随宿主扩展          | 同上（带了 `version` 反而报错） |

要点：

- **顶层技能必须有 `version`**：它会被单独取件（离线导出、vendor 进别人仓库），脱离原目录后要能自证版本。
- **内嵌技能不得有 `version`**：它永远随宿主扩展目录走，单独设版本会产生「扩展 1.2.0 里装着技能 0.3.0」的双真相。
- **pi 侧不消费该键**：skill frontmatter 只读 `description` / `name` / `disable-model-invocation`，未知键静默忽略，所以 `version` 只为本仓工具链（物化器、catalog、门禁）服务。
- **升级口径**：breaking＝步骤或契约变（老用法会错）、minor＝新增能力、patch＝措辞/修错/补例。改技能或扩展的同一轮工作里顺手升版本。

## 扩展的快捷键设计

建议以alt（option)+插件英文首字母或关联字母为插件相关快捷键，一个插件不应占用太多快捷键，建议一个插件有众多功能都需要分配快捷键时，采用二级组合按键的形式进行设计。
