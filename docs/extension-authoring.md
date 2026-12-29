# 扩展编写约定

扩展目录、内嵌技能 / prompt、快捷键等「写扩展时才需要」的约定。

## 扩展的内嵌 skill / prompt 约定

扩展可以自带 agent 技能（skill）与 prompt 模板（`/` 命令），使「技能/命令跟着插件走」（ADR-0022 / ADR-0164）。约定：

- **位置**：技能放扩展目录的 `skills/<skillName>/SKILL.md`；prompt 模板放 `prompts/<command>.md`（文件名去 `.md` 即命令名，须为 kebab-case `^[a-z0-9][a-z0-9-]*$`，frontmatter 写 `description`，可选 `argument-hint`）。
- **声明**：扩展根 `package.json` 必须有 `pi` manifest，声明 `pi.extensions`（扩展入口）与自带资源。**有 `skills/` 或 `prompts/` 目录就必须在 `pi.skills` / `pi.prompts` 里声明**（没有资源就声明 `[]`，显式表示「不提供」）——`npm run lint:plugin` 强制。技能/命令有两种分发方式：
    - **默认（安装式）**：用 `pi.skills` / `pi.prompts` 声明目录，由 sync 工具装进目标 `skills/`、`prompts/`，所有 pi 会话可见（适合「基础能力/普遍适用」的，如 `pi-logger`、`preset`）。
    - **运行期贡献式（例外）**：声明 `"skills": []`（关闭 pi 的目录约定加载）但**不**声明实际路径，由扩展在 `resources_discover` 事件里按条件贡献路径（`skillPaths` / `promptPaths`），仅特定进程可见。适用场景：资源**不应全局可见**、且需按上下文/角色门控（如 `org` 的在岗技能，见 ADR-0042 D4）。此方式下技能目录必须与扩展入口同目录下的 `skills/`，扩展用 `import.meta.url` 定位。

> ⚠️ 运行期贡献式必须显式写 `"skills": []`：pi 对**对象源**（settings 里 `{ "source": "./..." }`）的 package 在缺该字段时会回退目录约定，把 `skills/` 全局加载；只有显式空数组才关闭这条回退。

默认（安装式，大多数扩展适用）：

```json
{
	"name": "my-extension",
	"type": "module",
	"pi": {
		"extensions": ["./index.ts"],
		"skills": ["./skills"],
		"prompts": ["./prompts"]
	}
}
```

运行期贡献式（例外；`"skills": []` 关闭目录约定，技能仅在 `resources_discover` 被贡献时可见，如 `extensions/auto/org`）。

- **发现**：sync 工具同步扩展时只读 `pi.skills` / `pi.prompts` 声明（**不**回退目录约定），把命中项随扩展一起同步到目标 `skills/<name>/`、`prompts/<name>.md`——**无需在 sync-profiles.yaml 的 skills/prompts 列表中再列一遍**（扩展属于哪个 profile，资源就同步到哪个 profile）。包布局（`--layout package`）下资源随包目录原样落盘，catalog 的 `skills` 清单也由同一份声明产出（`scripts/lib/bundled-resources.mjs`）。
- **命名**：内嵌技能名 = 目录名（走 `/skill:<name>` 命名空间，不与 `/` 命令撞名）；内嵌 prompt 名 = 文件名（含 `.md`），**命令名与扩展 `registerCommand` 或内建 `/` 命令共用同一命名面**，撞名时 pi 不互检、由展开顺序决定生效者——门禁静态拦。与顶层 `skills/` / `prompts/` 或另一扩展的内嵌资源同名时，sync 工具与 `lint:plugin` 都 fail-fast 报错，不静默覆盖、不自动加命名空间前缀。
- **受众**：内嵌技能 / prompt 面向 agent（模型），教 agent 何时/如何使用该扩展，而非面向终端用户的安装/配置说明。
- **门禁**（`npm run lint:plugin` 第 5、6 组，ADR-0164 D4/D6）：有目录未声明（error；运行期贡献式同样要写 `[]`，门禁不做 `resources_discover` 源码豁免）、声明无命中（error；显式 `[]` 合法）、`SKILL.md` 缺 `name`/`description` 或 frontmatter 解析失败（error）、prompt 文件名不合 kebab-case（error）/ 缺 `description` 或解析失败（warn）、内嵌资源撞名（error）、命令名与扩展命令或内建命令撞名（error；动态拼接的命令名只 warn，读不到内建命令名时同样 warn `builtin-commands-unavailable`）。

> 现状：`pi-logger` 已迁移为内嵌技能；`e2e-test` 是纯技能（无对应扩展），留在 `skills/tooling/` 不变；`org` 走运行期贡献式（`"skills": []` + `resources_discover`）。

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

## 扩展的命令命名规范（同前缀，ADR-0191）

- **默认形态**：单插件优先用 `/<主命令> <子命令>`（如 `/review setting`、`/review doc`）。
- **多个顶层命令必须共享主命令前缀**：若确需拆多个顶层 `/` 命令，必须存在一个主命令 `P`（`P` 本身是该扩展注册的命令），所有命令 `c` 均满足 `c === P` 或 `c` 以 `P-` 开头（如 `/review` 与 `/review-end`）。
- **门禁**：`npm run lint:plugin`（`scripts/check-plugin-design.mjs` 第 7 组，规则 `command-prefix-mismatch`）拦住新增的异前缀多命令；`test/`、`tests/`、`fixtures/` 目录与 `*.test.*` 跳过扫描。
- **存量白名单**：5 个存量异前缀扩展（`files`、`custom-compaction`、`pi-rewind`、`preset`、`pi-session-tree`）按 `(扩展标识, 命令名)` 精确登记在脚本的 `MULTI_COMMAND_PREFIX_LEGACY`；向存量扩展新增命令须挂在该扩展已登记主命令的 `P-*` 下，否则同样报错；新增白名单条目须修订 [ADR-0191](adr/0191-plugin-command-prefix-convention.md)。
