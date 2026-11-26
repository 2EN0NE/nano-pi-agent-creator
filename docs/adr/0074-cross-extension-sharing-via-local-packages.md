# ADR-0074: 跨扩展共享一律走本地包（包名引用通则）

- 状态：**accepted**（2026-11-02 grilling 收敛）
- 相关组件：`extensions/meta/pi-tui-helpers/`（新）、`extensions/accuracy/uv/`（目录化）、31 处扩展 import、`scripts/offline/{collect.mjs,offline.sh,install.sh}`、`scripts/offline/e2e.sh`
- 相关 ADR：ADR-0084（TUI 纯横线范式与口径统一）、ADR-0069（离线包源码安装）、ADR-0073（deps backup）
- 术语：见 `GLOSSARY.md`「本地包与跨扩展共享（local packages）」节（**共享单元**、**本地包**、**包名引用通则**、**扩展私有代码**）
- 补充（2026-11-25，路径迁移）：后果中提到的三份 TUI 文档现见 [设计规范](../ui/template-ui/AGENTS.md)、[辅助模块](../ui/template-ui/tui-helpers.md)、[合规清单](../ui/template-ui/tui-compliance-checklist.md)。

## 背景

三类事实，同一根因：**共享代码/资源通过「路径巧合」而不是「有名字的包」被引用**。

1. **`src/tui` 相对引用**：31 个文件（21 个扩展）写 `import ... from '../../src/tui/helpers.js'` 或 `'select-panel.js'`。成立条件是「源树 `extensions/<cat>/<name>` 与安装树 `agent/extensions/<name>` 深度恰好相等」且「`src/tui` 被复制到 `dirname(agentDir)/src/tui`」——一个没有任何文档写明、没有类型约束、没有测试保护的巧合。实测把 `~/.pi/src/tui` 移走，21 个扩展立刻报 `Cannot find module '../../src/tui/helpers.js'`。
2. **uv 的运行时路径拼接**：`extensions/accuracy/uv.ts` 用 `join(dirname(import.meta.url), '..', '..', 'intercepted-commands')` 定位 5 个 shim（pip/pip3/python/python3/poetry）。离线安装后该表达式解析到 `~/.pi/intercepted-commands`（pack 不复制该目录）→ `export PATH="<不存在目录>:$PATH"` → pip/poetry 拦截**静默失效**，而扩展本身加载成功，加载探针发现不了。
3. **零校验**：`manifest.shared` 只有一条硬编码 `src/tui`；`probe.mjs` 不校验 shared 是否可达；`scripts/offline/e2e.sh` 58 条断言里无一条覆盖共享模块。

## 决策

### D1 包名引用通则

扩展**不得引用自身目录之外的任何仓库路径**——`import` 语句与运行时路径拼接（`dirname(import.meta.url)` + `../..`）同等适用。被 ≥2 个扩展使用的代码/资源（**共享单元**）必须升级为本地包（`package.json` + `name` + `exports` 三个显式边界），以 `import '@zenone/<x>'` 引用；扩展私有代码与私有运行时资源继续留相对路径、留在扩展目录内。

### D2 `src/tui` → `@zenone/pi-tui-helpers`

`src/tui/{helpers,select-panel}.ts` 移入 `extensions/meta/pi-tui-helpers/`（`package.json` name=`@zenone/pi-tui-helpers`，`exports: { ".": "./index.ts" }`，`pi` manifest 不含 extensions —— 它是纯库包，被 `collect.mjs` 的 `@zenone/*` import 闭包自动纳入 `library: true`）。31 处 import 改为 `@zenone/pi-tui-helpers`。

随之**删除三条特殊通道**：`manifest.shared`、`scripts/offline.sh` 的 `src/tui` 复制段、`install.sh` 的 shared 安装段。此后共享模块与 `pi-state` / `pi-config` 走完全相同的两条解析通道（开发机 `file:` 依赖 + `npm install`；离线包 collect 闭包 + 链接重建）。

### D3 uv 的 shim 并入扩展目录

`extensions/accuracy/uv.ts` → `extensions/accuracy/uv/index.ts`，5 个 shim 移入 `extensions/accuracy/uv/shims/`，运行时用 `join(dirname(fileURLToPath(import.meta.url)), 'shims')` 定位。shim 只服务 uv 一个扩展 → 属**扩展私有资源**，按 D1 就该待在扩展目录内。

### D4 `install.sh` 补形态冲突清理

装 dir 型时顺带删除同名 `.ts/.js/.mjs`，装 file 型时顺带删除同名目录，清理动作写入安装日志。`scripts/offline/e2e.sh` 增加「file→dir 形态变更」断言。D3 使 `uv` 从 file 型变 dir 型，没有 D4 会留下 `uv.ts` + `uv/` 双份扩展。

## 考虑过的选项

- **保留相对路径 + 清单化双侧校验**（pack fail-fast、探针断言、e2e 断言）：成本最低，但「深度恰好对齐」这条隐式约定仍在，且每新增一个共享模块都要人工登记——把系统性缺陷降级成流程纪律。
- **内联复制 `helpers`/`select-panel` 到各扩展**：零环境依赖，但 31 处重复、21 个扩展各自维护副本，与 ADR-0084「纯横线范式、口径统一」直接冲突，改一次设计要改 21 处。
- **shim 做成 `@zenone/pi-uv-shims` 包**：把只被一个扩展使用的私有资源抬成公共接口，违反 D1 自己的判据。
- **shim 装到 `~/.pi/agent/bin/`**：与 pi 的工具二进制（`rg`/`fd`）语义混淆，且把某扩展的实现细节塞进安装器。

## 后果

- **新增/修改**：`extensions/meta/pi-tui-helpers/`（新包）；31 处 import；根 `package.json`（`file:extensions/meta/pi-tui-helpers`）与 `tsconfig.json` paths；`collect.mjs`（去掉硬编码 `src/tui`）；`offline.sh`（去 shared 复制段）；`install.sh`（去 shared 段、加形态清理）；`e2e.sh`（形态变更 + 共享模块可达断言）；`uv` 目录化。
- **删除**：`src/tui/`、`manifest.shared`、install.sh 的 shared 段、pack 的 `src/tui` 复制。
- **开发机行为变化**：`@zenone/pi-tui-helpers` 与 `pi-state` 一样走 `file:` 依赖 → symlink 指向**主仓库**（实测 `~/.pi/agent/node_modules/@zenone/pi-state` 即此形态）。因此在 worktree 里改这个包后，必须在**该 worktree** 跑一次 sync 才生效，否则看到的是主仓库版本。
- **文档必须同步**：`AGENTS.md`「共享模块 `src/tui` → `dirname(agentDir)/src/tui`」、`docs/offline-deployment.md` 的 `~/.pi/src/tui/` 行、`docs/sync-tool.md` 的相应约定，三处不改就会有人按旧约定继续写相对路径——本 ADR 的价值一半在这里。TUI 规范文档同理：`docs/tui-design-principles.md`、`docs/tui-helpers.md`、`docs/tui-compliance-checklist.md` 均指导过 `../src/tui/helpers.js` 的写法（已随本 ADR 改为包名）。
- **门禁**：`test/vitest/scripts/extension-import-boundaries.test.ts` 扫描 `extensions/` 下所有相对 import，越出**目录型扩展的自身目录（单文件型放宽为所属分类目录）**即失败——D1 从"约定"变为可回归校验的约束。放宽单文件型是有意为之：`./sibling` 在安装前后深度不变，不会因扁平化而断裂；代价是分类目录内的跨扩展引用不被拦截。
- **不再需要的概念**：「共享模块落点 `dirname(agentDir)/src/tui`」从架构里消失，`~/.pi/src/` 在全新安装中不再被创建。
