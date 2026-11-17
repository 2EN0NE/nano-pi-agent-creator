# ADR-0073: 离线升级把既有依赖目录移入 deps-backup，而不是直接删除

- 状态：**accepted**（2026-11-02 grilling 收敛）
- 相关组件：`scripts/offline/install.sh`（`replace_dir` / `installed-bundle.json`）
- 相关 ADR：ADR-0069（D7 代码类整体替换、D8 配置备份式替换）
- 术语：见 `GLOSSARY.md`「离线部署（offline bundle）」节（**依赖备份（deps backup）**、**目标机改写（target-side patch）**、**包内建（in-bundle fix）**）

## 背景

`install.sh` 的 `replace_dir` 把包内依赖快照搬到目标机时，对既有目录执行 `mv "$dst" "$dst.old"` → `rm -rf "$dst.old"`：

```sh
replace_dir "$PAYLOAD/deps/node_modules" "$AGENT_DIR/node_modules" "共享依赖 node_modules"
replace_dir "$PAYLOAD/deps/npm"          "$AGENT_DIR/npm"          "第三方插件 npm"
replace_dir "$PAYLOAD/deps/git"          "$AGENT_DIR/git"          "第三方插件 git"
```

而被 `CONFIG_ITEMS`（`settings.json extensions-data skills themes prompts`）备份的只有**配置类**，`npm/` 与 `git/` 不在其中，`--restore-config` 也捞不回。

实测（`/tmp/offsim3` 仿真「目标机此前用官方 pi 装过第三方插件」）：安装完成后目标机原有的 `MARKER-official.txt`（node_modules）、`MARKER-plugin.txt`（npm）、`MARKER-git.txt`（git）全部消失，且配置备份里只有 `settings.json` / `extensions-data` / `manifest.json`。源机上这两个目录实测 543M + 176M。

后果：一台装过官方 pi 的机器首次切换到我方离线包，**它此前安装的第三方插件会静默永久丢失**，用户无法从任何备份回填。

## 决策

`replace_dir` 不再删除旧目录，而是 `mv` 到 `$AGENT_DIR/.deps-backup-<ts>/<basename>/`，并在安装日志与 `installed-bundle.json` 中记录：

1. 被替换的目录清单及其字节大小；
2. `npm/` 与 `git/` 里的顶层包名（迁移清单，便于人工回装）；
3. 备份目录的绝对路径与清理提示（备份不自动删除、不自动清理）。

语义边界：这仍然**不是**「保留目标机依赖」——新会话、新扩展一律以 bundle 快照为准；备份只是可回滚证据，不参与运行。

## 考虑过的选项

- **(b) 把 `npm`/`git` 纳入 `CONFIG_ITEMS` 备份后替换**：能回填，但把「代码类」塞进「配置类」通道，体积成本高（几百 M 复制），且 `--restore-config` 的语义会变成「可以回滚代码版本」，与 ADR-0069 D7 冲突。
- **(c) 定义为「继承类文件」（不读不写）**：会形成「目标机旧插件 + 包内新插件」混合态。`GLOSSARY.md` 已明确 bundle 与源机第三方插件版本强绑定，混合态不可复现、不可观测。
- **(d) 检测到既有 `npm`/`git` 就 fail-fast，要求 `--adopt-from-existing`**：拦截过重。迁移安装本来就意味着一次接管，多数用户不会预先准备该 flag。
- **(a) 同盘 `mv` 到 `.deps-backup-<ts>/`**：零拷贝成本（同文件系统 rename），把「永久删除」降级为「可回滚」，且事实被打印出来。

## 后果

- 目标机不会因为一次升级丢失既有第三方插件；代价是 `.deps-backup-*` 目录会随升级累积（每次一个时间戳目录），需要在 `docs/offline-deployment.md` 的排障/清理章节给出指引。
- 升级路径的 e2e（`scripts/offline/e2e.sh`）必须新增断言：预置 `npm`/`git` 标记文件 → 安装 → 断言标记文件出现在 `.deps-backup-<ts>/` 且 `installed-bundle.json` 记录了插件清单。缺这条断言，本 ADR 的语义无回归保护。
