#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# 单文件扩展入口的拷贝助手（e2e 沙箱共用）
# ──────────────────────────────────────────────────────────────────────────────
# 背景：ADR-0137 之后，很多扩展是**目录型**分发单元，README/manifest 之外还有内部模块。
# e2e 沙箱为了只加载被测的那一个扩展，会从目录里抽出单个入口文件；而入口若以
# `./xxx.js` 引用同目录的内部模块（例：`preset/skills.ts` → `./command-help.js`），
# 只拷入口会在加载期报 `Cannot find module './command-help.js'`。
#
# 反面做法（已实测失败）：把兄弟模块平铺到扩展目录**顶层**——pi 会把
# `extensions/command-help.ts` 当成一个独立扩展来加载，报
# `Extension does not export a valid factory function`。
#
# 正确做法：有同目录依赖时，把入口拷成**目录型扩展**（`<name>/index.ts` + 兄弟模块），
# 让相对 import 在子目录内解析，pi 只加载 `<name>/index.ts` 这一个入口。
#
# 这份逻辑此前在 tui-functions.sh 与 run-e2e.sh 各有一份副本，已因漂移导致
# prompt-editor / selector 两个模块的 e2e 假红，故收敛到这里共用。

# 用法：copy_extension_entry_with_siblings <入口源文件> <目标扩展根目录> <目标名>
copy_extension_entry_with_siblings() {
	local src="$1" dest_root="$2" name="$3"
	local src_dir="${src%/*}"
	local first_refs
	first_refs=$(sed -n "s/.*from '\.\/\([^']*\)\.js'.*/\1/p" "$src" | sort -u)
	if [[ -z "$first_refs" ]]; then
		cp "$src" "$dest_root/$name.ts"
		return 0
	fi
	mkdir -p "$dest_root/$name"
	cp "$src" "$dest_root/$name/index.ts"
	# 依赖可能传递（如 preset/skills.ts → locked-toggle.ts → panel.ts）：按队列递归拷贝
	# 每个相对模块及其子目录，避免沙箱里只拷到第一层后报 Cannot find module。
	local -a queue=("$src")
	local seen=$'\n'"$src"$'\n'
	local file refs ref cand rel dest
	while [[ ${#queue[@]} -gt 0 ]]; do
		file="${queue[0]}"
		queue=("${queue[@]:1}")
		refs=$(sed -n "s/.*from '\.\/\([^']*\)\.js'.*/\1/p" "$file" | sort -u)
		for ref in $refs; do
			cand="${file%/*}/$ref.ts"
			[[ -f "$cand" ]] || continue
			case "$seen" in
				*$'\n'"$cand"$'\n'*) continue ;;
			esac
			seen+="$cand"$'\n'
			rel="${cand#"$src_dir"/}"
			dest="$dest_root/$name/$rel"
			mkdir -p "$(dirname "$dest")"
			cp "$cand" "$dest"
			queue+=("$cand")
		done
	done
	return 0
}