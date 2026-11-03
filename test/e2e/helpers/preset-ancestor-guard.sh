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
# 用法：chain_require_clean_ancestors "<起点目录>"（只检查**祖先**：起点自身那层通常是用例
# 自己要施加的策略，不能算作污染；smoke 的链用例在写自己那层之前调用它）
# ──────────────────────────────────────────────────────────────────────────────
chain_require_clean_ancestors() {
	local dir
	dir="$(dirname "$1")"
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

# ──────────────────────────────────────────────────────────────────────────────
# 沙箱根护栏：`PI_E2E_CHAIN_WORK` 覆写链用例沙箱的**父目录**，其下会执行
# `rm -rf "$root/mitsupi-e2e-preset-chain/<slug>"`。与 `scripts/offline/e2e.sh` 的同类
# 护栏同口径（AGENTS「离线部署」第 20 条）：危险根 fail-fast，不回退、不兜底。
#
# 在 **source 期**执行：链用例的 `preset_chain_sandbox` 是在 `$( )` 里被调用的，
# 那里的 `exit 1` 只退子 shell（沙箱路径变成空串，后续 rm -rf 反而更危险）。
# 此处在模块被 source 时同步校验并 `exit 1`，能让整个模块确定性地判死。
#
# 累积行为：链用例结束**不删**沙箱（`$TMPDIR/mitsupi-e2e-preset-chain/*`），只在下次
# 运行同名 slug 时重建；需要清理时手工删这个目录，或用 `PI_E2E_CHAIN_WORK` 换根。
# ──────────────────────────────────────────────────────────────────────────────
chain_guard_work_root() {
	local raw="${PI_E2E_CHAIN_WORK:-${TMPDIR:-/tmp}}"
	local work="${raw%/}"

	# ① 必须绝对路径。相对路径按**用例 cwd**（仓库根）解析，而规范化用的是 runner 的
	#    cwd —— 校验的目录与 `rm -rf` 的目录不是同一个，等于守了个空
	#    （实测 `PI_E2E_CHAIN_WORK=tmp/chain-work` 四个分支全不命中、守卫放行）。
	if [[ -z "$work" ]]; then
		echo "FAIL: PI_E2E_CHAIN_WORK=${raw} 不安全：不得是 / 或空串——该目录下会执行 rm -rf" >&2
		exit 1
	fi
	if [[ "$work" != /* ]]; then
		echo "FAIL: PI_E2E_CHAIN_WORK=${raw} 不安全：必须是绝对路径（相对路径会按用例 cwd 解析，校验与使用错位）——该目录下会执行 rm -rf" >&2
		exit 1
	fi

	# ② 不接受 `.` / `..` 段：守卫是 fail-fast 的，宁可直接拒绝，也不靠字符串拼回去猜
	#    它最终解析到哪（`/tmp/foo/../repo` 之类会让比对与实际 rm -rf 目标错位）。
	case "/${work}/" in
	*"/./"* | *"/../"*)
		echo "FAIL: PI_E2E_CHAIN_WORK=${raw} 不安全：不得含 . 或 .. 段（请给规范化绝对路径）——该目录下会执行 rm -rf" >&2
		exit 1
		;;
	esac

	# ③ 一律取**物理路径**（pwd -P）：`pwd` 是逻辑路径、保留软链名，
	#    指向仓库 / $HOME 的软链会绕过下面的字符串比对（实测可通过）。
	#    目录尚不存在是首次运行的正常情况 → 从**最深的已存在祖先**取物理路径，再把
	#    不存在的尾段原样拼回（上面已排除 . / .. 段，故拼接结果就是最终解析结果）。
	#    刻意不在这里 mkdir：校验阶段不该对（可能非法的）目标产生副作用。
	local probe="$work" tail=""
	while [[ "$probe" != "/" && ! -e "$probe" ]]; do
		tail="/$(basename "$probe")$tail"
		probe="$(dirname "$probe")"
	done
	local resolved="$(cd "$probe" && pwd -P)$tail"

	local repo=""
	if [[ -n "${ROOT_DIR:-}" && -d "${ROOT_DIR:-}" ]]; then
		repo="$(cd "$ROOT_DIR" && pwd -P)"
	elif [[ -n "${ROOT_DIR:-}" ]]; then
		repo="${ROOT_DIR%/}"
	fi
	local home=""
	if [[ -n "${HOME:-}" && -d "${HOME:-}" ]]; then
		home="$(cd "$HOME" && pwd -P)"
	elif [[ -n "${HOME:-}" ]]; then
		home="${HOME%/}"
	fi
	local why=""
	if [[ -z "$resolved" || "$resolved" == "/" ]]; then
		why="不得是 / 或空串"
	elif [[ -n "$home" && "$resolved" == "${home%/}" ]]; then
		why="不得是 \$HOME"
	elif [[ -n "$repo" && ("$resolved" == "${repo%/}" || "${repo%/}" == "$resolved"/*) ]]; then
		why="不得是仓库根或其祖先"
	elif [[ -n "$repo" && "$resolved" == "${repo%/}"/* ]]; then
		# 沙箱必须在仓库之外：Node 解析裸模块会逐级上溯，仓库内沙箱会被
		# `$ROOT_DIR/node_modules` 掩盖（AGENTS「离线部署」第 20 条同源问题）。
		why="不得在仓库内，否则模块解析会被仓库 node_modules 掩盖"
	fi
	if [[ -n "$why" ]]; then
		echo "FAIL: PI_E2E_CHAIN_WORK=${raw} 不安全：${why}（物理路径 ${resolved}）——该目录下会执行 rm -rf" >&2
		exit 1
	fi
}

chain_guard_work_root

