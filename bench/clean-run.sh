#!/usr/bin/env bash
# run 目录清理协议（T17 第 6 项）：只删「可再生成」的大件，保留可复算证据。
#
# 为什么需要脚本而不是手删：run 目录里混着三类东西，肉眼分不清哪些是证据。
#   ① 证据（必须留）：`result.json` / `session/*.jsonl` / `logs/*` / `artifacts/model.patch` /
#      `manifest.json` / `progress.json` / `verify-out/`；
#   ② 可再生成的大件（可删）：`workdir/`（git clone + 改动）、`session-store/`（pi 会话库副本）；
#   ③ 一次性产物：`.cache` 下的仓库镜像（`bench/.cache`）。
#
# 判据只用**目录名白名单**，不用"看起来像缓存"这种主观标准——手删最容易删掉一整个
# `artifacts/` 然后发现 patch 没了、事情不可复算。
#
# 用法：
#   bash bench/clean-run.sh --dry-run bench/results/run-XXXX       # 先看会删什么（默认）
#   bash bench/clean-run.sh --apply bench/results/run-XXXX         # 真删
#   bash bench/clean-run.sh --apply --all                          # 清全部 run 的大件
#   bash bench/clean-run.sh --apply --cache                         # 顺带清 bench/.cache 镜像
#
# 安全：--apply 前必须先 --dry-run 看过清单；脚本不接受仓库根以外的路径。
set -uo pipefail

BENCH="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$BENCH/.." && pwd)"

APPLY=false
ALL=false
CACHE=false
TARGETS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
  --apply) APPLY=true ;;
  --dry-run) APPLY=false ;;
  --all) ALL=true ;;
  --cache) CACHE=true ;;
  -*) echo "unknown arg: $1" >&2; exit 2 ;;
  *) TARGETS+=("$1") ;;
  esac
  shift
done

if $ALL; then
  TARGETS=()
  for d in "$BENCH"/results/run-*; do
    [[ -d "$d" ]] && TARGETS+=("$d")
  done
fi

if [[ "${#TARGETS[@]}" -eq 0 ]] && ! $CACHE; then
  echo "用法：bench/clean-run.sh [--apply] [--all|--cache] <run-dir>..." >&2
  exit 2
fi

# 可删目录（相对 run 根，任意深度匹配这些名字）
REMOVABLE=(workdir session-store)
# 必须保留（存在却缺失时报警：说明上一次清理或某次崩溃已经吃掉证据）
KEEP=(result.json manifest.json progress.json)

total_saved=0
for run in ${TARGETS[@]+"${TARGETS[@]}"}; do
  run_abs="$(cd "$run" 2>/dev/null && pwd)" || {
    echo "skip（不存在）：$run" >&2
    continue
  }
  case "$run_abs" in
  "$BENCH"/results/*) ;;
  *)
    echo "拒绝：$run_abs 不在 bench/results/ 下（本脚本只清 run 目录）" >&2
    exit 2
    ;;
  esac

  echo "── $run_abs"
  for name in "${REMOVABLE[@]}"; do
    while IFS= read -r -d '' dir; do
      size=$(du -sh "$dir" 2>/dev/null | awk '{print $1}')
      echo "   [$name] $size  ${dir#"$run_abs"/}"
      if $APPLY; then
        rm -rf "$dir" || echo "   删除失败：$dir" >&2
      fi
    done < <(find "$run_abs" -type d -name "$name" -prune -print0 2>/dev/null)
  done

  # 证据自检：被清过一轮后仍应存在（缺了就要人来看，不要假装干净）
  missing=0
  for keep in "${KEEP[@]}"; do
    if [[ ! -f "$run_abs/$keep" ]] && ! find "$run_abs" -name "$keep" -print -quit 2>/dev/null | grep -q .; then
      echo "   WARN 缺证据文件：$keep" >&2
      missing=$((missing + 1))
    fi
  done
  [[ "$missing" -eq 0 ]] && echo "   证据自检：OK（${KEEP[*]}）"
done

if $CACHE; then
  cache="$BENCH/.cache"
  if [[ -d "$cache" ]]; then
    size=$(du -sh "$cache" 2>/dev/null | awk '{print $1}')
    echo "── bench/.cache（仓库镜像，可重克隆）：$size"
    $APPLY && rm -rf "$cache"
  else
    echo "── bench/.cache：不存在"
  fi
fi

if ! $APPLY; then
  echo
  echo "（dry-run：未删除任何东西。确认后加 --apply）"
fi
