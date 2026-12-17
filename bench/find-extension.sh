#!/usr/bin/env bash
# 解析插件名 → 扩展入口路径。
#
# 从 run-cell.sh 的 find_extension 抽出（ADR-0057 后果），使 preflight.sh 的臂校验能复用
# 同一份解析规则，而不是各写一份（两份必然漂移）。
#
# 用法：find-extension.sh <name>
#   stdout: 解析到的路径（找不到时为空）
#   exit:   0 找到 / 1 未找到
set -u
BENCH="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$BENCH/.." && pwd)"
NAME="${1:-}"
[[ -n "$NAME" ]] || {
	echo "用法: find-extension.sh <name>" >&2
	exit 1
}
# `~` 展开：arms.json 里不写死某个用户的绝对路径（换机/换 HOME 就断链）。
case "$NAME" in
'~/'*) NAME="$HOME/${NAME#'~/'}" ;;
esac

# 读取包清单里的 pi.extensions[0] 入口（相对包目录解析）；未声明时输出空串。
# 第 1 级（仓库内源码包）与第 5 级（npm 包）同一条规则，只换搜索根。
# 清单读不出（坏 JSON / 缺 python3）时**返回非零**：调用方必须当成硬失败，不能当「未声明」。
pi_extension_entry() {
	local dir="$1"
	python3 -c "
import json, sys
d = json.load(open(sys.argv[1]))
exts = (d.get('pi') or {}).get('extensions') or []
print(exts[0] if exts else '')
" "$dir/package.json"
}

# 0. 绝对路径（外部仓库里未安装的插件，如 pi-bifrost）：
#    评测需要对比"不是本仓库维护的插件"，把名字直接写成路径即可。
#    只接受已存在的路径，避免把打错的绝对路径当成"没找到某个名字"。
if [[ "$NAME" = /* ]]; then
	if [[ -f "$NAME" ]]; then
		echo "$NAME"
		exit 0
	fi
	if [[ -d "$NAME" ]]; then
		if ! entry=$(pi_extension_entry "$NAME"); then
			echo "$NAME/package.json 无法解析（读 pi.extensions 失败）" >&2
			exit 1
		fi
		entry="${entry#./}"
		[[ "$entry" = /* ]] || entry="$NAME/$entry"
		if [[ -f "$entry" ]]; then
			echo "$entry"
			exit 0
		fi
		[[ -f "$NAME/index.ts" ]] && {
			echo "$NAME/index.ts"
			exit 0
		}
	fi
	echo "路径不存在或没有插件入口：$NAME" >&2
	exit 1
fi

# 1. 源码包形式：目录内 package.json 声明 pi.extensions 入口（如 smart-context → ./src/index.ts）。
#    清单声明即权威，故本级排在「目录 + index.ts」之前：同时有根 index.ts 与清单入口时以清单为准。
#    声明了却指向不存在的文件 = 坏包，直接 exit 1——不回落「目录 + index.ts」，
#    那会把坏清单静默当成好包（bench/tasks/repo-extension-resolver 锁住该语义）。
found=$(find "$REPO_ROOT/extensions" -maxdepth 3 -type d -name "$NAME" -print -quit 2>/dev/null)
if [[ -n "$found" && -f "$found/package.json" ]]; then
	if ! entry=$(pi_extension_entry "$found"); then
		echo "$found/package.json 无法解析（读 pi.extensions 失败）" >&2
		exit 1
	fi
	if [[ -n "$entry" ]]; then
		entry="${entry#./}"
		[[ "$entry" = /* ]] || entry="$found/$entry"
		if [[ -f "$entry" ]]; then
			echo "$entry"
			exit 0
		fi
		echo "$found/package.json 的 pi.extensions[0] 指向不存在的文件：$entry" >&2
		exit 1
	fi
fi

# 2. 目录形式 extensions/<分类>/<name>/index.ts
found=$(find "$REPO_ROOT/extensions" -maxdepth 3 -type d -name "$NAME" -exec test -f '{}/index.ts' \; -print -quit 2>/dev/null)
[[ -n "$found" ]] && {
	echo "$found"
	exit 0
}

# 3. 单文件形式 extensions/<分类>/<name>.ts
found=$(find "$REPO_ROOT/extensions" -maxdepth 3 -type f -name "$NAME.ts" -print -quit 2>/dev/null)
[[ -n "$found" ]] && {
	echo "$found"
	exit 0
}

# 4. test helpers（mock-llm 等；唯一位置是 test/e2e/helpers/，旧 test/helpers/ 副本已删除）
helper="$REPO_ROOT/test/e2e/helpers/$NAME.ts"
[[ -f "$helper" ]] && {
	echo "$helper"
	exit 0
}

# 5. npm 安装的插件（~/.pi/agent/npm/node_modules/<包名>，读 package.json 的 pi.extensions 入口）
NPM_NM="${HOME}/.pi/agent/npm/node_modules"
if [[ -f "$NPM_NM/$NAME/package.json" ]]; then
	if ! entry=$(pi_extension_entry "$NPM_NM/$NAME"); then
		echo "$NPM_NM/$NAME/package.json 无法解析（读 pi.extensions 失败）" >&2
		exit 1
	fi
	if [[ -n "$entry" ]]; then
		entry="${entry#./}"
		if [[ "$entry" = /* ]]; then
			echo "$entry"
		else
			echo "$NPM_NM/$NAME/$entry"
		fi
		exit 0
	fi
fi

exit 1
