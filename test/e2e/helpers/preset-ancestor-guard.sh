#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# preset 策略链：祖先目录洁净性守卫（用例可见跳过，而非假红）
#
# 策略链会扫到 `/`：开发机 home、`~/Projects`、仓库自身若真有 `.agents/preset.jsonc`
# （正是该特性的推荐用法），沙箱启动时就会被祖先层施加策略，于是：
#   · 「工具集只受本用例的链影响」的绝对断言不再可控；
#   · 具名 preset 的会话记忆会被链压过（ADR-0072 D4）；
#   · `/tools` 的「无锁定」基线不再成立。
# 命中即**可见地** SKIP（与 offline e2e 的「沙箱必须在仓库外」同一类环境耦合）。
#
# 用法：chain_require_clean_ancestors "<起点目录>"（起点自身也检查）
# ──────────────────────────────────────────────────────────────────────────────
chain_require_clean_ancestors() {
	local dir="$1"
	local found=()
	while :; do
		if [[ -f "$dir/.agents/preset.jsonc" ]]; then
			found+=("$dir/.agents/preset.jsonc")
		fi
		[[ "$dir" == "/" ]] && break
		dir="$(dirname "$dir")"
	done
	if [[ ${#found[@]} -gt 0 ]]; then
		echo "SKIP: 祖先目录存在策略文件，本用例的链/工具现场不可控: ${found[*]}"
		exit 0
	fi
}
