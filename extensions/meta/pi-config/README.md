# pi-config 所有扩展共用的配置读取层：多层合并 + 缓存 + 原子写 + `/config` 检视

**一句话**：所有扩展共用的配置读取层：多层合并 + 缓存 + 原子写 + `/config` 检视。
**解决什么**：每个插件自己拼路径、自己 deepMerge，结果是同一份配置在三个插件里读出三种结果。
**别用它**：不是通用设置面板：只读 `extensions-data/` 下的插件配置；pi 自己的 `settings.json` 归 pi 管，不经过这里。

pi-config
==========

Unified configuration store for pi extensions.

Multi-layer config (default → user → project → session), generic deep merge, atomic writes.

Usage
-----

```typescript
import { createConfigStore } from '@zenone/pi-config';

interface MyConfig {
	enabled: boolean;
	retries: number;
}

const store = createConfigStore<MyConfig>({
	pluginName: 'my-extension',
	defaults: { enabled: true, retries: 3 },
});

const cfg = store.get(); // merged from all available layers
store.reload(); // force re-read from disk
store.save(cfg, 'user'); // write to user scope
```

Config layers (highest precedence last)
----------------------------------------

1. **Defaults** — embedded in plugin source code
2. **User** — `~/.pi/agent/extensions-data/<plugin>/config.json`
3. **Project** — `<cwd>/.pi/extensions-data/<plugin>/config.json`
4. **Session** (optional) — `~/.pi/agent/extensions-data/<plugin>/<sessionId>.json`

Each layer deep-merges into the previous (plain-object recursive, array replacement). Interactive UI changes save to the session layer.

Commands
--------

| Command             | Description                                    |
| ------------------- | ---------------------------------------------- |
| `/config`           | List all plugins and their config file status  |
| `/config pi-config` | Show detailed layer information for one plugin |

## 项目级配置的解析锚点：仓库级 vs 目录级

`@zenone/pi-config` 的项目级层默认锚在**会话 cwd**（`<cwd>/.pi/extensions-data/<plugin>/config.json`）。

**判断规则**：配置描述的是**仓库**还是**当前目录**？

| 配置描述的对象                      | 锚点                     | 写法                                        |
| ----------------------------------- | ------------------------ | ------------------------------------------- |
| 仓库（worktree 花名册、仓库级策略） | **git 仓库根**（强制）   | `createConfigStore({ cwd: repoRoot, ... })` |
| 当前目录（目录作用域策略）          | 会话 cwd（默认，不要动） | `createConfigStore({ ... })`（见 ADR-0059） |

`repoRoot` 用 `git rev-parse --path-format=absolute --git-common-dir` 推导（其父目录即主仓库根，**在 worktree 内也有效**；pi-worktree 的 `getRepoRoot()` 即此实现）。**不要**用 `--show-toplevel`：它在 worktree 内返回的是 worktree 自身。

**为什么必须锚到仓库根**：`.pi/` 通常被 gitignore，git worktree **各自持有独立 `.pi/`**——主仓库的项目级配置在成员 worktree 里**不可见**。锚在 `ctx.cwd` 会导致：① 在 worktree / 子目录里读不到仓库级配置；② 同一份声明要在每个 worktree 各配一遍。

**副作用（需知情接受）**：该 `config.json` 变成主仓库与所有 worktree **共享**——偏好类字段（如「上次选择的策略」）从「每个 cwd 各存各的」变为「全仓库一致」。

**门禁（自动化，别只靠人记）**：`npm run lint:config:anchor`（`scripts/check-config-compliance.ts --anchor --error`）检查下列**仓库级配置消费者**白名单里的每个配置解析点：

| 要求                                     | 写法                                                        |
| ---------------------------------------- | ----------------------------------------------------------- |
| 显式锚仓库根                             | `{ cwd: repoRoot }`（值不得是 `process.cwd()` / `ctx.cwd`） |
| 或显式声明目录作用域（偏好类配置才允许） | 调用点上方写 `// config-scope: session-cwd`                 |

该门禁在 CI `config-compliance` job 与 pre-push 中**阻塞**。新增仓库级配置消费者时，把扩展路径加进 `scripts/check-config-compliance.ts` 的 `REPO_SCOPED_CONFIG_CONSUMERS` 白名单。

**门禁的实际判定口径（踩过）**：它只看**调用点可见的 `cwd:` 实参**——先把锚点抽成变量再传
（`const anchored = …; resolveConfigPaths(p, withHome(anchored))`）会让门禁**看不见锚点**，于是
「加进白名单」和「真的被保护」不是一回事。写法应是
`const anchor = opts?.cwd ?? repoRootFor() ?? process.cwd();` 然后
`resolveConfigPaths(p, withHome({ ...opts, cwd: anchor }))`；直接写 `{ cwd: ctx.cwd }` 会被判成会话级（正确拦截）。

> 首个采用者：pi-worktree 的「Worktree 组」声明（2026-09，`GLOSSARY.md` 术语 `Worktree 组`）。
> 后续采用者：pi-time-journal 的仓库级配置层与 `projects.json` 登记表覆盖（ADR-0113 `D5`）。

> ⚠️ **pi-logger 例外**：pi-logger 是其他扩展依赖的基础设施，为避免循环依赖，保留自身配置加载机制，但搜索路径已对齐到标准 `extensions-data/pi-logger/config.json`。

> 机检：`npm run lint:config:anchor`（CI `config-compliance` job 与 pre-push 阻塞）。

## 安装

- 依赖（运行时）：`@zenone/pi-logger`、`@zenone/pi-state`

## 接口

| 类型 | 名称      | 说明                             |
| ---- | --------- | -------------------------------- |
| 命令 | `/config` | 检视各插件当前生效配置与来源层级 |

## 配置

- 不由本插件自身读取；`/config` 读取的是**其他插件**在 `extensions-data/<plugin>/` 下的配置。

## 可观测性

| 想确认什么   | 看哪里                                                                           |
| ------------ | -------------------------------------------------------------------------------- |
| 读到了哪一层 | `~/.pi/logs/pi-config_<YYYYMMDD>.log`、`~/.pi/logs/pi-config_ext_<YYYYMMDD>.log` |

## 已知边界

- 缓存是**每实例**一份，但按源文件 `mtimeMs+size` 失效（ADR-0137 D13 可副本化）：任一实例写入或外部改动后，**其它实例下一次 `get()` 就能读到新值**，不需要 `reload()`。代价是每次 `get()` 有 2–3 次 `statSync`（微秒级）；如果你需要同一对象引用稳定，注意文件变化时返回的引用会变。
- 不做配置校验（JSON 合法即可），错误值由消费方兜底。

## 依赖与版本

- 运行时依赖：见「安装」
- 随包共享库：同上
- 版本：见 `package.json` 的 `version`；独立升版本（ADR-0137 D5）

## 相关 ADR

- [ADR-0137 自包含插件包](../../../docs/adr/0137-self-contained-plugin-packages.md)
