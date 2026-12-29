#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# @zenone/* 本地包链接 —— e2e 沙箱的唯一事实来源
#
# 为什么必须有这一份：
#   Node 解析裸模块会逐级上溯。e2e 沙箱建在仓库内（$ROOT_DIR/.pi/tmp/<slug>），
#   沙箱里漏配的链接会被 $ROOT_DIR/node_modules 悄悄兜住 —— 测试照样绿，缺包不可见
#   （AGENTS.md 第 20 条记录的正是这个反例，曾让「@zenone/pi-state 未打包」一路 PASS）。
#
#   2026-11 审计结果：通用 run_pi_and_check 沙箱漏 pi-state；lab 沙箱漏 pi-selector
#   与 pi-state；另有 5 个模块 smoke 各自手写清单、缺 1~3 个包。手写清单必然漂移，
#   所以统一收在这里，并加断言：链接缺失 = 沙箱初始化失败，而不是"能借到就算过"。
#
# 用法：
#   zenone_link_packages <沙箱根>    # 幂等：链全部本地包到 <根>/node_modules/@zenone
#   zenone_assert_links <沙箱根>     # 断言清单里的链接都在（缺一个就返回非零）
#
# 清单与根 package.json 的 file: 依赖由
# test/vitest/scripts/e2e-zenone-links.test.ts 对账（新增包忘登记会直接红）。
# ──────────────────────────────────────────────────────────────────────────────

# 目录名:包名 —— selector 目录导出 @zenone/pi-selector（目录名≠包名），所以必须显式映射。
ZENONE_LOCAL_PACKAGES=(
	"pi-analytics-export:pi-analytics-export"
	"pi-config:pi-config"
	"pi-journal:pi-journal"
	"pi-logger:pi-logger"
	"pi-schedule:pi-schedule"
	"pi-session-tree:pi-session-tree"
	"pi-state:pi-state"
	"pi-tui-helpers:pi-tui-helpers"
	"selector:pi-selector"
)

zenone_link_packages() {
	local sandbox="${1:?zenone_link_packages 需要沙箱根目录}"
	local entry dir name src dst
	mkdir -p "$sandbox/node_modules/@zenone"
	for entry in "${ZENONE_LOCAL_PACKAGES[@]}"; do
		dir="${entry%%:*}"
		name="${entry##*:}"
		src="$ROOT_DIR/extensions/meta/$dir"
		dst="$sandbox/node_modules/@zenone/$name"
		if [ ! -d "$src" ]; then
			echo "FAIL: 清单里的本地包目录不存在：${src}（zenone-links.sh 与仓库不一致）" >&2
			return 1
		fi
		[ -e "$dst" ] || ln -sf "$src" "$dst"
	done
	zenone_assert_links "$sandbox"
}

zenone_assert_links() {
	local sandbox="${1:?zenone_assert_links 需要沙箱根目录}"
	local entry name missing=""
	for entry in "${ZENONE_LOCAL_PACKAGES[@]}"; do
		name="${entry##*:}"
		if [ ! -e "$sandbox/node_modules/@zenone/$name" ]; then
			missing="$missing $name"
		fi
	done
	if [ -n "$missing" ]; then
		echo "FAIL: 沙箱缺少 @zenone 链接：$missing" >&2
		echo "      缺链接时 Node 会向上解析到仓库根 node_modules，测试会假绿 —— 不要删掉这条断言。" >&2
		return 1
	fi
	return 0
}
