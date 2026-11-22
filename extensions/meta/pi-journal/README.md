# pi-journal

会话事实流水（journal）：记录「这次动作不是我要求的」所依赖的事实层。

## 埋点要求（自动推进/注入必须留痕）

任何**自动推进或注入**的扩展（自己发消息、自己续跑、自己重试、替人做决定的守卫）**必须埋点**：用
`@zenone/pi-journal` 的 `makeFact()` 记一条事实，让「这次动作不是我要求的」在事后可辨。

- **触发型**（有 `custom_message`）：事实放进该消息的 `details`（`factDetails(fact)`），零额外节点。
- **非触发型**（`sendUserMessage` 或纯状态转移）：`appendFact(pi, fact)`，落一条隐形 `eventlog:fact` 条目。
- **不要**写 `initiator` / `executor`：事实层只记 `kind` + `writer` + `channel` + `mode`，「谁发起 / 谁执行」是消费端派生（允许 `unknown`）。见 ADR-0107。
- **不要**重记 journal 已有痕迹的东西（压缩触发者、重试的 `context_edit` 链、模型工具调用）——单一真相见 ADR-0107 `D4` 的普查表。
- **隐形 marker 不自己过滤**：`content: []` + `display: false` 的 marker 由 `pi-journal` 的中央 `context` handler 统一摘除，不要在插件里再挂一个（ADR-0108）。
- 测试沙箱默认 `PI_JOURNAL=off`（`pi-home-guard.sh` / `sandbox.ts` / `tui-runner.ts` 已注入）；要验证埋点的用例显式 `PI_JOURNAL=on`。

> **已知欠账**：没有静态门禁校验「新增自动化是否埋点」（静态判断不可靠）。靠 code review 与 `/journal` 里
> 出现的 `unknown` 占比发现缺口。
