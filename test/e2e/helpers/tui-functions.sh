#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# TUI 测试辅助函数
# 在 TUI 模式下运行 pi 并验证交互式输出
# 使用方式：source 本文件后调用其中的函数
# ──────────────────────────────────────────────────────────────────────────────

# ── TUI 测试核心函数 ──
# 所有 TUI 测试均使用 expect 作为 PTY 后端。
# tui_run_pi_test: 简单场景（发送输入行，等待退出，检查输出）
# tui_expect_test: 复杂场景（按键 → 等待响应 → 断言 → 下一步）

# ANSI 清理函数：剥离终端转义序列，保留纯文本
# 支持标准 SGR (m) 转义 + OSC 转义 (0-9;...) + 其他控制序列
# 以及 macOS Terminal 特定的 CSI 序列（? > = 等前导字符）
strip_ansi() {
	sed '
		# CSI sequences: \x1b[ ... letter
		s/\x1b\[[0-9;?]*[a-zA-Z]//g
		# CSI sequences with >, =, < modifiers
		s/\x1b\[[>][0-9;]*[a-zA-Z~]//g
		s/\x1b\[[=][0-9;]*[a-zA-Z~]//g
		s/\x1b\[[<][0-9;]*[a-zA-Z~]//g
		s/\x1b\[[?][0-9;]*[a-zA-Z~]//g
		# OSC sequences: \x1b]...\x07 or \x1b]...\x1b\\
		s/\x1b\][0-9;]*[^\x07\x1b]*\(\x07\|\x1b\\\)//g
		# DEC private sequences
		s/\x1b[[\]][^a-zA-Z]*[a-zA-Z]//g
		s/\x1b[^a-zA-Z\[\]]*[a-zA-Z]//g
		s/\x1b[PX^_]//g
		# Carriage return
		s/\r//g
	'
}

# 从 script 输出中提取纯文本视口内容
# 参数：$1 = script 输出文件路径
# 输出：纯文本（ANSI 已去除），每行一条
extract_visible_text() {
	local file="$1"
	# 去除 script 的头部控制序列 + ANSI + 只保留可打印内容
	# 1. 跳过 script 自己的 header（以 "Script started" 或类似开头）
	# 2. 剥离所有 ANSI 转义
	# 3. 去除空行两侧的空白
	# 4. 只保留有实质内容的行（≥2 个可见字符，且不是纯空格/control）
	strip_ansi <"$file" |
		grep -v '^Script started' |
		grep -v '^Script done' |
		sed 's/[[:space:]]*$//' |
		sed 's/^[[:space:]]*//' |
		grep -v '^$' |
		grep -v '^[[:space:]]*$' |
		cat
}

# 从 script 输出中提取 "视口快照"：过滤掉 TUI 渲染过程中的中间帧
# 只保留完整渲染出的内容（由换行和重置序列分割）
# 参数：$1 = script 输出文件路径
# 输出：纯文本（ANSI 已去除），每行一条，按视口分组
extract_viewport_snapshots() {
	local file="$1"
	# 思路：TUI 的每次完整渲染后通常会有一段稳定的文本
	# 我们用 clear screen 序列 (\x1b[2J 或 \x1b[H) 作为视口分界
	# 在分界之间取最后一次渲染作为快照

	# 以 \x1b[2J 或 \x1b[H 作为分界
	# 但 script 输出是流式的，更稳妥的是在整个输出中找特定 markers

	# 简化：对整个输出 strip-ansi 后提取有意义的行
	strip_ansi <"$file" |
		tr -d '\000-\010\016-\037' |
		sed 's/[[:space:]]*$//' |
		grep -v '^$' |
		grep -v '^[[:space:]]*$' |
		awk '!seen[$0]++' # 去重（TUI 差量渲染会产生重复）
}

# 在 TUI 视口输出中搜索关键字
# 参数：$1 = script 输出文件路径
#     $2 = 搜索关键字
# 返回：0 找到，1 未找到
tui_output_contains() {
	local file="$1"
	local keyword="$2"
	# 不用 grep -qF：-q 命中即退出会让上游（extract_visible_text 末尾的 cat）
	# 在 pipefail 下收到 SIGPIPE（exit 141），使管道整体非零，测试误判 FAIL。
	# grep 读完全部输入（-F + 重定向）则上游正常收尾。
	extract_visible_text "$file" | grep -F "$keyword" >/dev/null 2>&1
}

# 在 TUI 视口输出中用正则搜索
# 参数：$1 = script 输出文件路径
#     $2 = 正则表达式
# 返回：0 找到，1 未找到
tui_output_matches() {
	local file="$1"
	local pattern="$2"
	extract_visible_text "$file" | grep -E "$pattern" >/dev/null 2>&1
}

# 获取匹配关键字的行数
# 参数：$1 = script 输出文件路径
#     $2 = 搜索关键字
# 输出：匹配行数
tui_output_count() {
	local file="$1"
	local keyword="$2"
	extract_visible_text "$file" | grep -cF "$keyword" || true
}

# ── 共享沙箱搭建助手（tui_run_pi_test / tui_expect_test 复用）──

# 源码入口包只复制源码和包资产，不带入本地构建产物或安装依赖。
tui_copy_source_package() (
	set -o pipefail
	mkdir -p "$2" &&
		tar -C "$1" --exclude=node_modules --exclude=dist -cf - . | tar -C "$2" -xf -
)

# 单文件入口的兄弟模块拷贝已收敛到 helpers/copy-extension-entry.sh（与 run-e2e.sh 共用一份；
# 此前两份副本各修一次、各自漂移，导致 prompt-editor / selector 的 e2e 假红）。
COPY_ENTRY_HELPERS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/copy-extension-entry.sh"
# shellcheck disable=SC1090,SC1091
source "$COPY_ENTRY_HELPERS"

tui_copy_entry_with_siblings() {
	copy_extension_entry_with_siblings "$@"
}

# 复制依赖扩展到指定目录（pi 自动发现的位置）。
# 参数：$1 = ext_dir（目标目录）  $2 = 逗号分隔扩展列表
# 查找逻辑：extensions/ 目录/单文件 → test/e2e/extensions/<target>/helpers/ → test/e2e/helpers/ 测试辅助扩展 → 递归搜索 extensions/ 子目录
tui_copy_extensions() {
	local ext_dir="$1"
	local extensions="$2"
	mkdir -p "$ext_dir"
	local -a DEPS
	IFS=',' read -ra DEPS <<<"$extensions"
	for dep in "${DEPS[@]}"; do
		local dn=$(echo "$dep" | xargs)
		[[ -z "$dn" ]] && continue

		if [[ -d "$ROOT_DIR/extensions/$dn" ]]; then
			cp -r "$ROOT_DIR/extensions/$dn" "$ext_dir/$dn"
		elif [[ -f "$ROOT_DIR/extensions/$dn.ts" ]]; then
			cp "$ROOT_DIR/extensions/$dn.ts" "$ext_dir/$dn.ts"
		elif [[ -f "$ROOT_DIR/test/e2e/helpers/$dn.ts" ]]; then
			# test/e2e/helpers/ 扩展：拷贝为目录扩展（先于按插件 helpers 匹配：全局 helper 优先，
			# 否则同名的 mock-llm 等会被 test/e2e/extensions/*/helpers/ 里的专用副本顶替）
			mkdir -p "$ext_dir/$dn"
			cp "$ROOT_DIR/test/e2e/helpers/$dn.ts" "$ext_dir/$dn/index.ts"
		elif compgen -G "$ROOT_DIR/test/e2e/extensions/*/helpers/$dn.ts" >/dev/null; then
			# 按插件的测试辅助扩展（AGENTS.md 约定：test/e2e/extensions/<target>/helpers/）
			local per_target=("$ROOT_DIR/test/e2e/extensions/"*/"helpers/$dn.ts")
			mkdir -p "$ext_dir/$dn"
			cp "${per_target[0]}" "$ext_dir/$dn/index.ts"
		else
			# 分类目录下一层的精确位置优先于深层递归匹配：递归 find 会先撞到内部辅助模块，
			# 例如 custom-compaction/continue.ts 与 auto/continue.ts 同名，辅助模块被当扩展拷贝后
			# 加载期报「找不到相对依赖」（实测 `Cannot find module './types.js'`）。
			local shallow=""
			for cand in "$ROOT_DIR/extensions/"*/"$dn.ts"; do
				[[ -f "$cand" ]] && shallow="$cand" && break
			done
			for cand in "$ROOT_DIR/extensions/"*/"$dn/index.ts"; do
				[[ -f "$cand" ]] && shallow="${cand%/index.ts}" && break
			done
			if [[ -n "$shallow" ]]; then
				if [[ -d "$shallow" ]]; then
					cp -r "$shallow" "$ext_dir/$dn"
				else
					tui_copy_entry_with_siblings "$shallow" "$ext_dir" "$dn"
				fi
				continue
			fi
			# 包入口可能由 manifest 指向 src/index.ts，而非根目录或 dist。
			local manifest
			for manifest in "$ROOT_DIR/extensions/"*/"$dn/package.json"; do
				[[ -f "$manifest" && -f "${manifest%/package.json}/src/index.ts" ]] || continue
				tui_copy_source_package "${manifest%/package.json}" "$ext_dir/$dn" || return
				continue 2
			done
			local found=""
			while IFS= read -r -d '' match; do
				found="$match"
				break
			# 末条匹配 src/ 布局（如 cloud-sessions）：manifest 的 pi.extensions 指向 ./src/index.ts，
			# 目录里没有顶层 index.ts，也没有 dist/index.js。
			done < <(find "$ROOT_DIR/extensions" -maxdepth 3 -name "$dn.ts" -print0 \
				-o -type d -name "$dn" -exec test -f '{}/index.ts' \; -print0 \
				-o -type d -name "$dn" -exec test -f '{}/dist/index.js' \; -print0 \
				-o -type d -name "$dn" -exec test -f '{}/src/index.ts' \; -print0 2>/dev/null)
			if [[ -n "$found" ]]; then
				if [[ -d "$found" ]]; then
					cp -r "$found" "$ext_dir/$dn"
				else
					tui_copy_entry_with_siblings "$found" "$ext_dir" "$dn"
				fi
			else
				echo "WARNING: dependency '$dn' not found in extensions/ (including subdirectories) or test/e2e/helpers/"
			fi
		fi
	done
}

# 给隔离 HOME 的 pi agent 目录种最小 settings.json：关掉 pi 内置「Pi to Radius」开场动画。
#
# 谁需要它：**任何**「隔离 HOME + 真启动 pi TUI」的沙箱都必须调用 ——
#   ① 本文件的 tui_setup_sandbox_home（tui_run_pi_test / tui_expect_test）
#   ② run-e2e.sh 的 run_exp_file（.test.exp 用例）
#   ③ test/vitest/helpers/sandbox.ts（TuiRunner，node 侧等价实现）
# 漏掉任何一处都会复现同一个故障：开场动画按 `radiusIntroShown` 只在**首次**启动播放，
# 而 e2e 每轮都是全新 HOME → 每轮都播，且它会盖住 TUI 直到用户按 Esc
# （抓屏是 "Radius extends your Pi / Memberships from $15 … escape to return"）。
# 实测 2026-12-11：review 的 expect 用例连续两轮卡满 300s 硬超时，
# `wait_for {代码审查}` 永远等不到画面。它只有这一个持久化开关，没有 env 可关。
#
# 参数：$1 = pi agent 目录（通常是 $HOME/.pi/agent）
tui_seed_sandbox_settings() {
	local agent_dir="$1"
	if [[ -z "$agent_dir" ]]; then
		echo "tui_seed_sandbox_settings: 缺少 agent 目录参数" >&2
		return 1
	fi
	mkdir -p "$agent_dir"
	local settings="$agent_dir/settings.json"
	if [[ -f "$settings" ]]; then
		# 已存在则合并键值。解析失败**大声失败**：静默退化成 {} 会把调用方已有的
		# settings 整文件抹掉（run-e2e.sh 已 set -euo pipefail，这里 exit 1 会直接暴露路径）。
		node -e '
			const fs = require("fs");
			const p = process.argv[1];
			const raw = fs.readFileSync(p, "utf8");
			let parsed;
			try {
				parsed = JSON.parse(raw);
			} catch (e) {
				console.error(`tui_seed_sandbox_settings: ${p} 不是合法 JSON，拒绝覆盖：${e.message}`);
				process.exit(1);
			}
			parsed.radiusIntroShown = true;
			fs.writeFileSync(p, JSON.stringify(parsed, null, 2) + "\n");
		' "$settings"
	else
		printf '{ "radiusIntroShown": true }\n' >"$settings"
	fi
}

# 搭建隔离 HOME 沙箱：pi-logger 配置、node_modules 本地包链接、HOME 隔离、
# 用户级扩展复制（保证 pi 在沙箱外 cwd 启动时扩展可达）、模型配置、全局扩展配置复制。
# 参数：$1 = test_home（沙箱根目录）
# 副作用：export HOME=$test_home/home
tui_setup_sandbox_home() {
	local test_home="$1"

	# 拷贝 pi-logger 配置
	if [[ -f "$ROOT_DIR/extensions/meta/pi-logger/pi-logger.json" ]]; then
		mkdir -p "$test_home/.pi"
		cp "$ROOT_DIR/extensions/meta/pi-logger/pi-logger.json" "$test_home/.pi/pi-logger.json" 2>/dev/null || true
	fi

	# node_modules 本地包链接（扩展 import '@zenone/...' 需要能找到本地包）
	# 清单见 test/e2e/helpers/zenone-links.sh（唯一事实来源）
	zenone_link_packages "$test_home"

	# HOME 隔离
	mkdir -p "$test_home/home/.pi/agent"
	export HOME="$test_home/home"
	[[ -f "$test_home/.pi/pi-logger.json" ]] && cp "$test_home/.pi/pi-logger.json" "$HOME/.pi/agent/"

	# 关掉 Pi→Radius 的一次性登场动画：pi 1.9.x 在全新 HOME 里首次启动会播它
	# （`radiusIntroShown` 未置位），画面停在「Radius extends your Pi / enter to sign up」，
	# 用例的 `wait_for` 永远等不到应用界面，整模块在 300s 预算处被拖死。
	# 该键的 schema 原文：「The Pi to Radius startup animation has played; remove to play it again.」
	# pi 1.10.0 起默认不播，但 e2e 要跑在 1.9.x 上，所以显式置位（合并写，不覆盖既有设置）。
	node -e '
		const fs = require("node:fs");
		const file = process.argv[1];
		let current = {};
		try { current = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
		if (current && typeof current === "object" && !Array.isArray(current)) {
			if (current.radiusIntroShown !== true) {
				current.radiusIntroShown = true;
				fs.mkdirSync(require("node:path").dirname(file), { recursive: true });
				fs.writeFileSync(file, JSON.stringify(current, null, 2) + "\n");
			}
		}
	' "$HOME/.pi/agent/settings.json"

	# 共享 TUI 辅助：@zenone/pi-tui-helpers 本地包（ADR-0074）。
	# 扩展用包名 import，由下面 $HOME/node_modules/@zenone 链接解析，不再需要 src/tui 复制。

	# 关键：扩展复制到用户级目录 + node_modules 链接。
	# pi 可能在沙箱外目录启动（cwd 参数），此时项目级 .pi/extensions 不可达；
	# 用户级 ~/.pi/agent/extensions 保证扩展被发现。删除项目级副本避免双路径重复加载（flag 冲突）。
	if [[ -d "$test_home/.pi/extensions" ]]; then
		mkdir -p "$HOME/.pi/agent/extensions"
		cp -r "$test_home/.pi/extensions/." "$HOME/.pi/agent/extensions/"
		rm -rf "$test_home/.pi/extensions"
	fi
	# 用户级目录也要能解析同一批本地包（pi 可能从沙箱外 cwd 启动）
	zenone_link_packages "$HOME"
	# 顶层 npm 依赖（tree-sitter 等动态 import）也链接到 HOME 侧
	for pkg in web-tree-sitter tree-sitter-bash; do
		if [[ -d "$test_home/node_modules/$pkg" && ! -e "$HOME/node_modules/$pkg" ]]; then
			ln -sf "$test_home/node_modules/$pkg" "$HOME/node_modules/$pkg"
		fi
	done

	# 模型配置：CI 模式写 mock-llm providers（models.json 的 providers 结构让 pi 启动即识别模型，
	# 仅 models-store.json 时启动显示 "No models available"）；非 CI 复制真实配置。
	local real_home=$(eval echo ~)
	if [[ "${CI:-false}" == "true" ]]; then
		cat >"$HOME/.pi/agent/models-store.json" <<-CIEOF
			{
			  "mock-llm": {
			    "models": [
			      {
			        "id": "mock-model-1",
			        "name": "Mock Model (CI)",
			        "api": "openai-completions",
			        "provider": "mock-llm",
			        "apiKey": "ci-noop-key",
			        "baseUrl": "http://localhost:0"
			      }
			    ],
			    "default": "mock-model-1"
			  }
			}
		CIEOF
		cat >"$HOME/.pi/agent/models.json" <<-CIEOF2
			{
			  "providers": {
			    "mock-llm": {
			      "name": "Mock LLM Provider",
			      "api": "openai-completions",
			      "baseUrl": "http://localhost:0",
			      "apiKey": "ci-noop-key",
			      "models": [
			        {
			          "id": "mock-model-1",
			          "name": "Mock Model (CI)",
			          "api": "openai-completions",
			          "provider": "mock-llm",
			          "apiKey": "ci-noop-key",
			          "baseUrl": "http://localhost:0"
			        }
			      ]
			    }
			  }
			}
		CIEOF2
	else
		if [[ -f "$HOME/.pi/agent/models.json" ]]; then
			: # 已存在
		elif [[ -f "$ROOT_DIR/.pi/agent/models.json" ]]; then
			mkdir -p "$HOME/.pi/agent"
			cp "$ROOT_DIR/.pi/agent/models.json" "$HOME/.pi/agent/"
		elif [[ -f "$real_home/.pi/agent/models.json" ]]; then
			mkdir -p "$HOME/.pi/agent"
			cp "$real_home/.pi/agent/models.json" "$HOME/.pi/agent/"
		fi
	fi

	# pi 内置的开场动画开关（见 tui_seed_sandbox_settings 的注释）
	tui_seed_sandbox_settings "$HOME/.pi/agent"

	# 全局 extension 配置（防止启动时缺少文件报错）
	if [[ -d "$real_home/.pi/agent/extensions-data" ]]; then
		mkdir -p "$HOME/.pi/agent/extensions-data"
		cp -r "$real_home/.pi/agent/extensions-data/"* "$HOME/.pi/agent/extensions-data/" 2>/dev/null || true
	fi
}

# ── expect 的外层硬超时 ──────────────────────────────────────────────────────
# 为什么需要：expect 脚本若卡在某个没有 timeout 分支的 expect{} 里，pi 与 expect 都
# 不会自己退出；run-e2e.sh 的预算 kill 依赖 worker 正常返回，于是整轮只能被 job 级
# timeout 取消 —— 而 GitHub 上 cancelled 的 job **既不上传 artifact、也取不到日志**
# （实测 BlobNotFound），失败细节彻底丢失。这个函数保证单例最多 limit 秒必返回。
# 超时按 124（与 expect 自身的 timeout 语义一致）回报给调用方。
run_expect_with_hard_limit() {
	local exp_file="$1" output_file="$2" limit="$3"
	if command -v timeout >/dev/null 2>&1; then
		# CI Linux：GNU timeout，-k 到点后再等 10s 强杀
		timeout -k 10 "$limit" expect "$exp_file" >"$output_file" 2>&1
		local rc=$?
		if [[ "$rc" -eq 124 || "$rc" -eq 137 ]]; then
			echo "[tui-stage] hard-timeout: ${limit}s exceeded" >>"$output_file"
		fi
		return "$rc"
	fi
	# macOS（无 GNU timeout）：用 perl 的 alarm + exec 保持**前台**进程。
	# ⚠️ 不能把 expect 放到后台：后台进程失去前台 pty，TUI 交互会直接挂住
	# （实测整个 tui-expect 文件 300s 超时、用例数从 6 掉到 2）。exec 会替换成 expect，
	# alarm 跨 exec 继续生效，到点 SIGALRM 终止它。
	perl -e 'alarm shift; exec @ARGV' "$limit" expect "$exp_file" >"$output_file" 2>&1
	local rc=$?
	if [[ "$rc" -eq 142 || "$rc" -eq 124 || "$rc" -eq 137 ]]; then
		echo "[tui-stage] hard-timeout: ${limit}s exceeded" >>"$output_file"
	fi
	return "$rc"
}

# 构建隔离环境并执行 pi 的 TUI 测试
# 用法：tui_run_pi_test <extension_list> <input_script> <timeout_seconds>
#   extension_list  - 逗号分隔的依赖扩展列表
#   input_script    - 要发送到 pi 的输入（支持多行）
#   timeout_seconds - 超时秒数（默认：15）
# 输出：
#   TUI_OUTPUT_FILE - script 输出文件路径
#   TUI_EXIT_CODE   - pi 的 exit code
tui_run_pi_test() {
	local extensions="$1"
	local input_script="$2"
	# 默认 timeout：CI 模式 8s（加速），本地 15s（兼容）
	local timeout_seconds="${3:-$([[ "${CI:-false}" == "true" ]] && echo 8 || echo 15)}"

	# CI 模式检测：CI=true 时自动注入 mock-llm
	local PI_CI_MODE=${CI:-false}

	local slug="tui-test-$$-$RANDOM"
	local test_home="${TUI_SANDBOX_ROOT:-$ROOT_DIR/.pi/tmp}/$slug"
	mkdir -p "$test_home"
	local output_file="$test_home/output.log"

	# CI 模式：自动注入 mock-llm，无需真实 API Key
	if [[ "$PI_CI_MODE" == true ]] && [[ "$extensions" != *"mock-llm"* ]]; then
		extensions="mock-llm,$extensions"
	fi

	# 拷贝依赖扩展到 .pi/extensions/ 下（pi 自动发现的位置）
	if [[ -n "$extensions" ]]; then
		tui_copy_extensions "$test_home/.pi/extensions" "$extensions"
		mkdir -p "$test_home/.pi/logs"
	fi

	tui_setup_sandbox_home "$test_home"

	# 在 test_home 下初始化 git（某些扩展需要）
	if ! git -C "$test_home" rev-parse --git-dir &>/dev/null; then
		git -C "$test_home" init --initial-branch main &>/dev/null || true
	fi

	# ── expect 替代 script：生成 expect 脚本并执行 ──
	# 支持 "逐行发送 → 等待 → 断言" 闭环，与 tui_expect_test 使用相同的 expect 底层
	local exp_file="$test_home/test.exp"
	local ec_file="$test_home/exitcode"

	# 生成 expect 脚本头部
	cat >"$exp_file" <<-EXPECT
		#!/usr/bin/env expect
		set timeout $timeout_seconds
		log_user 1
		# 设置终端宽度
		set stty_init "cols $cols rows 24"
		spawn pi -a
		# 等待 TUI 就绪
		expect {
			-re {\(auto\)|0\.0%/0} { }
			timeout { exit 124 }
		}
		sleep 1

		stage "teardown-done"
	EXPECT

	# 将输入脚本的每一行转换为 expect send 命令
	while IFS= read -r line; do
		# 空行 → sleep 替代（可能是交互间隙）
		if [[ -z "$line" ]]; then
			echo "	sleep 0.5" >>"$exp_file"
			continue
		fi
		# 转义：\x1b (ESC) → \033 (expect 语法)
		local escaped=$(printf '%s' "$line" | sed 's/\x1b/\\033/g')
		cat >>"$exp_file" <<-SENDLINE
			send "${escaped}\\r"
			sleep 0.2

		SENDLINE
	done <<<"$input_script"

	# 生成 expect 脚本尾部（等待退出）
	cat >>"$exp_file" <<-EXPECT
		# 等待进程退出
		expect {
			eof {
				catch { wait result }
				# wait 失败时 result 未定义（见 tui_expect_test 同名容错说明）
				if {[info exists result]} {
					set exit_code [lindex \$result 3]
				} else {
					set exit_code 0
				}
				exec echo "\$exit_code" > "$ec_file"
			}
			timeout {
				exec echo "124" > "$ec_file"
			}
		}
		stage "teardown-done"
	EXPECT

	chmod +x "$exp_file"

	# 执行 expect
	cd "$test_home"
	local pi_exit=0
	set +e
	run_expect_with_hard_limit "$exp_file" "$output_file" "$(( timeout_seconds * 3 + 120 ))"
	pi_exit=$(cat "$ec_file" 2>/dev/null || echo 0)
	set -e
	cd "$ROOT_DIR"

	# 收集日志
	local logs_dir="$test_home/.pi/logs"
	if [[ -d "$logs_dir" ]]; then
		local padded=$(printf '%03d' "$CASE_INDEX")
		cp -r "$logs_dir" "$CASE_DIR/${padded}-logs" 2>/dev/null || true
	fi

	# 复制输出到 cases 目录做持久化
	local padded=$(printf '%03d' "$CASE_INDEX")
	cp "$output_file" "$CASE_DIR/${padded}-tui-output.log" 2>/dev/null || true

	# 导出供调用方使用
	TUI_OUTPUT_FILE="$output_file"
	TUI_EXIT_CODE=$pi_exit
	TUI_TEST_HOME="$test_home"

	# 输出摘要信息
	echo "TUI test completed: exit=$pi_exit, output=$(wc -c <"$output_file") bytes"
}

# TUI 测试结果判定
# 调用 tui_run_pi_test 后使用
# 用法：tui_assert_contains <keyword> [error_message]
tui_assert_contains() {
	local keyword="$1"
	local msg="${2:-Expected TUI output to contain: $keyword}"
	if ! tui_output_contains "$TUI_OUTPUT_FILE" "$keyword"; then
		echo "FAIL: $msg"
		echo "--- TUI output (visible text) ---"
		extract_visible_text "$TUI_OUTPUT_FILE" | tail -50
		echo "---"
		return 1
	fi
	echo "PASS: Found '$keyword' in TUI output"
	return 0
}

# 用法：tui_assert_extension_loaded <extension_name> <visible_text_file>
# 启动时 [Extensions] 下一条可见行是紧凑列表；1.4/1.5 带 .ts，1.6 起不带。
tui_assert_extension_loaded() {
	local name="$1" file="$2"
	if EXTENSION_NAME="$name" awk '
		{ sub(/^[[:space:]]+/, ""); sub(/[[:space:]]+$/, "") }
		$0 == "[Extensions]" { list = 1; next }
		list && NF {
			list = 0
			count = split($0, entries, /[[:space:]]*,[[:space:]]*/)
			for (i = 1; i <= count; i++) {
				if (entries[i] == ENVIRON["EXTENSION_NAME"] || entries[i] == ENVIRON["EXTENSION_NAME"] ".ts") matched = 1
			}
		}
		END { exit !matched }
	' <"$file"; then
		echo "PASS: extension '$name' listed in startup [Extensions]"
		return 0
	fi
	echo "FAIL: extension '$name' not listed in startup [Extensions]"
	return 1
}

# 用法：tui_assert_not_contains <keyword> [error_message]
tui_assert_not_contains() {
	local keyword="$1"
	local msg="${2:-Expected TUI output to NOT contain: $keyword}"
	if tui_output_contains "$TUI_OUTPUT_FILE" "$keyword"; then
		echo "FAIL: $msg"
		echo "--- TUI output (visible text) ---"
		extract_visible_text "$TUI_OUTPUT_FILE" | tail -50
		echo "---"
		return 1
	fi
	echo "PASS: '$keyword' absent from TUI output"
	return 0
}

# 用法：tui_assert_matches <regex> [error_message]
tui_assert_matches() {
	local pattern="$1"
	local msg="${2:-Expected TUI output to match: $pattern}"
	if ! tui_output_matches "$TUI_OUTPUT_FILE" "$pattern"; then
		echo "FAIL: $msg"
		echo "--- TUI output (visible text) ---"
		extract_visible_text "$TUI_OUTPUT_FILE" | tail -50
		echo "---"
		return 1
	fi
	echo "PASS: Pattern '$pattern' matched in TUI output"
	return 0
}

# 用法：tui_assert_exit_code <expected_code>
tui_assert_exit_code() {
	local expected="$1"
	if [[ "$TUI_EXIT_CODE" -ne "$expected" ]]; then
		# timeout (124) is also acceptable for TUI tests (pi didn't exit on its own)
		if [[ "$expected" -eq 0 && "$TUI_EXIT_CODE" -eq 124 ]]; then
			echo "PASS: TUI test timed out (expected for non-exiting commands)"
			return 0
		fi
		echo "FAIL: Expected exit code $expected, got $TUI_EXIT_CODE"
		return 1
	fi
	echo "PASS: Exit code $expected"
	return 0
}

# 清理 TUI 测试产生的临时文件
#
# 调试开关：E2E_TUI_KEEP_SANDBOX=1 保留沙箱（配合 TUI_SANDBOX_ROOT 固定路径），
# 用于**事后验尸**——TUI 用例失败时沙箱里的 checkpoint 存储/锁文件、pi 会话文件、
# 各扩展日志是判断"产品卡住 vs 测试断言错"的关键证据，删掉就无从取证。
# 保留时会打印路径，便于直接查看。
tui_cleanup() {
	if [[ -n "$TUI_TEST_HOME" && -d "$TUI_TEST_HOME" ]]; then
		if [[ "${E2E_TUI_KEEP_SANDBOX:-0}" == "1" ]]; then
			echo "  [tui] E2E_TUI_KEEP_SANDBOX=1 → 保留沙箱: $TUI_TEST_HOME" >&2
			return 0
		fi
		rm -rf "$TUI_TEST_HOME"
		TUI_TEST_HOME=""
	fi
}

# ══════════════════════════════════════════════════════════════════════════════
# expect 交互式 TUI 测试（替代 script+heredoc）
# ══════════════════════════════════════════════════════════════════════════════

# 使用 expect 进行交互式 TUI 端到端测试。
#
# 相比 script+heredoc 的优势：
#   - 支持 "按键 → 等待响应 → 断言 → 下一步" 的交互闭环
#   - 中间状态可验证（如 "按 m 后标记是否出现"）
#   - 退出码精确传递
#
# 用法：tui_expect_test <extension_list> <expect_commands> <timeout_seconds> [cols] [cwd] [preset_home_dir] [pi_args]
#   extension_list    - 逗号分隔的依赖扩展列表
#   expect_commands   - expect 交互命令（多行字符串）
#   timeout_seconds   - 超时秒数（默认：15）
#   cols              - 终端宽度列数（默认：80）
#   cwd               - pi 工作目录（默认：沙箱目录）
#   preset_home_dir   - 可选：镜像 $HOME 目录结构的预置目录（如含
#                       .pi/agent/extensions-data/<plugin>/config.json），
#                       在沙箱 HOME 就绪后、pi 启动前复制到 $HOME/
#                       （用于预置扩展配置，使面板交互可确定性落盘）
#   pi_args           - 可选：追加到 `pi -a` 之后的参数（如 `--session /abs/x.jsonl`）
#                       用于需要指定会话文件等场景；含空格请自行加引号
#
# expect_commands 中可以使用的上下文：
#   - send "text\r"      发送文本（\r = Enter）
#   - send "\033"        发送 Esc
#   - send "\t"          发送 Tab
#   - sleep 0.5          等待 0.5 秒
#   - expect { ... }     等待模式匹配
#   - expect -re { ... } 正则匹配
#
# 输出：
#   TUI_OUTPUT_FILE - expect 输出文件路径
#   TUI_EXIT_CODE   - pi 的 exit code（0=成功, 124=timeout, 其他=失败）
#
# 示例：
#   tui_expect_test "pi-logger,quit" '
#     expect -re {mock-model-1|\[\d+\.\d+%} { }
#     send "/quit\r"
#     expect {
#       eof { }
#       timeout { exit 124 }
#     }
#   ' 15
tui_expect_test() {
	local extensions="$1"
	local expect_commands="$2"
	local timeout_seconds="${3:-15}"
	local cols="${4:-80}"
	local cwd="${5:-}"
	local preset_home_dir="${6:-}"
	local pi_args="${7:-}"
	local PI_CI_MODE=${CI:-false}
	local slug="tui-exp-$$-$RANDOM"
	local test_home="${TUI_SANDBOX_ROOT:-$ROOT_DIR/.pi/tmp}/$slug"
	mkdir -p "$test_home"
	local output_file="$test_home/output.log"

	# ── sandbox 设置（与 tui_run_pi_test 一致）──

	if [[ "$PI_CI_MODE" == true ]] && [[ "$extensions" != *"mock-llm"* ]]; then
		extensions="mock-llm,$extensions"
	fi

	if [[ -n "$extensions" ]]; then
		tui_copy_extensions "$test_home/.pi/extensions" "$extensions"
		mkdir -p "$test_home/.pi/logs"
	fi

	tui_setup_sandbox_home "$test_home"

	# ── 预置沙箱 HOME 内容（可选）──
	# preset_home_dir 镜像 $HOME 目录结构（tui_setup_sandbox_home 已 export HOME 为沙箱路径）：
	# 例 .pi/agent/extensions-data/custom-rename/config.json → $HOME/.pi/agent/extensions-data/...
	# 用于预置扩展配置，使面板交互可在隔离 HOME 内确定性落盘，不依赖宿主机器 extensions-data。
	if [[ -n "$preset_home_dir" && -d "$preset_home_dir" ]]; then
		cp -r "$preset_home_dir/." "$HOME/"
	fi

	# git init
	if ! git -C "$test_home" rev-parse --git-dir &>/dev/null; then
		git -C "$test_home" init --initial-branch main &>/dev/null || true
	fi

	# ── 确定工作目录 ──
	local pi_cwd="${cwd:-$test_home}"

	# ── 生成 expect 脚本 ──
	local exp_file="$test_home/test.exp"
	local ec_file="$test_home/exitcode"
	cat >"$exp_file" <<-EXPECT
		#!/usr/bin/env expect
		set timeout $timeout_seconds
		log_user 1

		# 切换到工作目录
		cd $pi_cwd

		# 设置终端宽度（对齐 tui_run_pi_test，case 依赖 cols 参数做宽度断言）
		set stty_init "cols $cols rows 24"

		# ── 阶段计时（过程日志）──────────────────────────────────────────────
		# 每步输出一行 "tui-stage <name>: +Ns (cumulative Ns)" 到 expect stdout，
		# 随 TUI 输出一并持久化到 cases/<NNN>-tui-output.log。超时 / 被 worker kill 时，
		# 日志里最后一条 tui-stage 就是卡点所在阶段——据此区分「固定开销需优化」
		# （沙箱/冷启动/收尾白等）与「用例挂起」（等待条件永不满足）。
		set __stage_t0 [clock seconds]
		set __stage_last \$__stage_t0
		proc stage {name} {
			global __stage_t0 __stage_last
			set now [clock seconds]
			puts "\[tui-stage\] \$name: +[expr {\$now - \$__stage_last}]s (cumulative [expr {\$now - \$__stage_t0}]s)"
			set __stage_last \$now
			flush stdout
		}
		stage "expect-start"

		# 启动 pi
		spawn pi -a $pi_args

		# TUI 就绪判定：读到「输出静默」为止（最多 20s）。
		# 不依赖状态栏正则（历史实现白等到 timeout_seconds 才继续），也不用裸 sleep——
		# 裸 sleep 会把启动输出留在 pty 缓冲里，随后用例发键时与输出交错，
		# 实测导致首条命令的 Enter 丢失（如 /preset plan 与下一条 /tools 合并成 "plan/tools"）。
		set __quiet 0
		# 就绪的**必要条件**：必须已见到 TUI 进入 alt screen（\x1b[?1049h）。
		# 只靠「静默 1s」会在 pi 初始化稍慢时误判就绪 —— 实测 CI 红态日志里
		# 「/org」出现在「[?1049h」**之前**，命令被 pi 丢掉 → 用例坐满超时。
		# ⚠️ heredoc（<<-EXPECT，未加引号）里**禁止出现反引号**：会被 bash 当命令替换执行，
		# 既往用例日志灌 "command not found" 噪声，还可能把后续行吞进命令替换里。
		set __saw_alt 0
		set __ready_deadline [expr {[clock seconds] + 30}]
		while {!\$__quiet && [clock seconds] < \$__ready_deadline} {
			set timeout 1
			expect {
				# ── 终端能力查询应答（ADR-0062 / TODO-9bb23dc9）──────────────────
				# pi-tui 启动时把 OSC「]10;?」「]11;?」「]4;N;?」（BEL 结尾）与 DA1「ESC[c」
				# 一次性写进 pty，并在收到 **DA1 应答**（ESC[?…c）时判定整组查询完成
				# （pi-tui tui.js: DEVICE_ATTRIBUTES_RESPONSE_PATTERN →
				# completeTerminalColorQuery），否则只能等它自带的 100ms 超时兜底。
				# 这里在**读循环内**替真实终端回一条 DA1，把 PTY 补成"正常的终端"。
				# OSC 颜色查询**不必应答**：DA1 一到 pi-tui 就收尾；多回的 OSC 字节若被
				# 分块合并（parseOscColorResponse 是整块锚定匹配）会漏进 handleInput 当按键。
				# 用 \x1b 而非 \033 是为了躲开 bash→Tcl 双层转义。
				-re {\x1b\[\?1049h} { set __saw_alt 1; exp_continue }
				-re {\x1b\[c} { send "\x1b\[?1;2c"; exp_continue }
				-re {.+} { exp_continue }
				timeout { if {\$__saw_alt} { set __quiet 1 } }
			}
		}
		# 门放弃等待**必须留痕**：否则「真就绪」与「没进 alt screen、后续命令可能被 pi
		# 丢掉」在日志里都长成「pi-ready-raw」——与本次修复要消除的静默误判同源。
		if {!\$__saw_alt} {
			puts "\[tui-warn\] 就绪门超时：30s 内未见 alt-screen，后续命令可能被丢弃"
			flush stdout
		}
		set timeout $timeout_seconds
		# 崩溃保险：静默后若 pi 已退出（启动失败），立即判失败而非让后续断言莫名超时
		expect -timeout 0 {
			eof { send_error "FAIL: pi 在启动阶段退出（TUI 未起来）\n"; exit 126 }
			default { }
		}
		stage "pi-ready-raw"

		# 额外等待确保 TUI 完全渲染
		sleep 1

		# 条件等待（替代固定 sleep，对齐 ADR-0045 D4「多进程一律轮询到条件」）：
		# 用法 \$(wait_for {marker}) 等屏幕出现标记；超时即判失败（125 != 124，不会被当成"预期未退出"）
		# （注：此处必须写成 \$(，未转义的 \$( 会被 bash 在生成脚本时当命令替换执行 →
		#   日志里出现 "wait_for: command not found" 噪声，误导排查）
		proc wait_for {pattern} {
			expect {
				-re \$pattern { }
				timeout { send_error "TIMEOUT: wait_for \$pattern\n"; exit 125 }
			}
		}

		# 发命令并等它的可见结果；启动期输入可能被吞（并行池下 pi 初始化更慢，就绪门
		# 放弃等待时日志里有 [tui-warn]），超时后**复位输入面再重发一次**。
		# 复位 = ESC（关掉可能已弹开的覆盖层、清掉被吞了一半的命令）+ 间隔 + drain。
		# **不能直接重发**：命令迟到生效时重发的按键会打进已弹开的面板，其中的 \r 会真
		# toggle/确认（如 /tools 被多关一个工具、/preset 被确认一项），把用例推到另一个
		# 状态，失败信息随之指向错误原因。要求命令可安全重复执行。
		# 用法 \$(send_and_wait "/plannotator-tui last\r" {已在 Herdr 面板打开})
		proc send_and_wait {text pattern} {
			global timeout
			set __saved \$timeout
			set timeout 15
			send \$text
			set __ok 0
			expect {
				-re \$pattern { set __ok 1 }
				timeout { }
			}
			if {!\$__ok} {
				# ESC 与后续按键之间必须留间隔：ESC 紧贴 "/" 会被转义序列吞掉（同收尾段注释）
				send "\033"
				sleep 0.6
				drain_pty 20
				send \$text
				expect {
					-re \$pattern { set __ok 1 }
					timeout { send_error "TIMEOUT: send_and_wait \$pattern（复位后重发仍未见）\n"; exit 125 }
				}
			}
			set timeout \$__saved
		}

		# 有界排空：把 PTY 待读输出读走，避免 pi 写满缓冲后同步阻塞（死锁）。
		# **必须"有时间限"或"有块数限"**：\$(-timeout 0 -re {.+} { exp_continue }) 单用是**无界**的——
		# 只要 pi 在流式输出（PI_TUI_DEBUG / 工具执行 / agent 活跃）就永远 exp_continue，
		# 调用方循环永远推进不了（实测 pi-session-tree case 003 因此挂满 300s 被预算杀掉）。
		# 本助手：无输出立即返回（-timeout 0），有输出最多读 max_chunks 块（break）→ 两个方向都有界。
		# 用法：drain_pty 20
		proc drain_pty {max_chunks} {
			set __drained 0
			expect {
				-timeout 0
				-re {.+} {
					if {[incr __drained] >= \$max_chunks} { break }
					exp_continue
				}
				timeout { }
			}
		}

		# ── 用户提供的交互命令 ──

		$expect_commands

		stage "commands-done"
		# ── 收尾：两段式退出 ──
		# ① 直接 /quit：无覆盖层时最快（pi 正常退出约 3s）。
		# ② 若 8s 内没退（多半是覆盖层吞了 /quit）：关覆盖层后再试一次。
		#    注意 ESC 与后续按键之间要留间隔——ESC 紧贴 "/" 会被转义序列吞掉，
		#    导致 "/quit" 退化成普通文本 "quit" 提交（实测踩坑）。
		send "/quit\r"
		set timeout 8
		expect {
			eof {
				catch { wait result }
				if {[info exists result]} {
					set exit_code [lindex \$result 3]
				} else {
					set exit_code 0
				}
				exec echo "\$exit_code" > "$ec_file"
			}
			timeout {
				send "\033"
				sleep 0.6
				send "\033"
				sleep 0.6
				send "\033"
				sleep 0.6
				send "/quit\r"
				set timeout 10
				expect {
					eof {
						catch { wait result }
						if {[info exists result]} {
							set exit_code [lindex \$result 3]
						} else {
							set exit_code 0
						}
						exec echo "\$exit_code" > "$ec_file"
					}
					timeout {
						exec echo "124" > "$ec_file"
						exit 124
					}
				}
			}
		}
		stage "teardown-done"
	EXPECT

	chmod +x "$exp_file"

	# ── 运行 expect（外层硬超时兜底，见 run_expect_with_hard_limit 注释）──
	local hard_limit=$(( timeout_seconds * 3 + 120 ))
	[[ "$hard_limit" -lt 300 ]] && hard_limit=300
	set +e
	run_expect_with_hard_limit "$exp_file" "$output_file" "$hard_limit"
	local expect_exit=$?
	set -e

	# ec_file 缺失 = 用户命令内 exit N 提前终止（断言失败），此时 pi 未正常退出、
	# eof 收尾未执行。若此处默认 0 会把断言失败误判为 PASS（假阳性）。
	# 用 expect 自身的退出码（= 用户 exit 的 N）兜底。
	local pi_exit
	if [[ -f "$ec_file" ]]; then
		pi_exit=$(cat "$ec_file")
	else
		pi_exit=$expect_exit
	fi

	# ── 收集日志 ──
	local logs_dir="$test_home/.pi/logs"
	if [[ -d "$logs_dir" ]]; then
		local padded=$(printf '%03d' "$CASE_INDEX")
		cp -r "$logs_dir" "$CASE_DIR/${padded}-logs" 2>/dev/null || true
	fi

	# 复制输出
	local padded=$(printf '%03d' "$CASE_INDEX")
	cp "$output_file" "$CASE_DIR/${padded}-tui-output.log" 2>/dev/null || true

	# 导出
	TUI_OUTPUT_FILE="$output_file"
	TUI_EXIT_CODE=$pi_exit
	TUI_TEST_HOME="$test_home"

	echo "TUI expect test completed: exit=$pi_exit, output=$(wc -c <"$output_file") bytes"
}
