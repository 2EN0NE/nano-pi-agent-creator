#!/usr/bin/env bash
#
# 离线包端到端仿真（源机执行）
#
#   bash scripts/offline/e2e.sh [--bundle PATH] [--keep] [--docker]
#
# 沙箱默认在 $TMPDIR（空间不足时用环境变量指到大盘；脚本会 rm -rf 该目录）：
#   PI_OFFLINE_E2E_WORK=/data/e2e bash scripts/offline/e2e.sh
#
# 默认用 --arch local 打一个"本机自测包"，在全新的 HOME 沙箱里跑完整安装流程，
# 覆盖：全新安装 → 断言 → 篡改配置 → 升级安装 → 断言继承/备份/剪枝 → 回填配置。
#
# 说明（为什么本机也能测）：
#   - 安装器 90% 的逻辑与平台无关（解包、落位、链接、备份、剪枝、PATH、探针调度）；
#   - local 模式跳过 rg/fd 与原生包换血（那两项只能在 Linux 上验证）；
#   - 因此本脚本证明"流程正确"，不证明"Linux 二进制可加载"——后者由目标机探针兜底。
#
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUNDLE=""
KEEP=0
TRY_DOCKER=0

while [ $# -gt 0 ]; do
	case "$1" in
	--bundle)
		BUNDLE="$2"
		shift 2
		;;
	--keep)
		KEEP=1
		shift
		;;
	--docker)
		TRY_DOCKER=1
		shift
		;;
	-h | --help)
		# 只印文件头注释：第 18 行是 `set -uo pipefail`，不能进帮助
		sed -n '2,17p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
		exit 0
		;;
	*)
		echo "未知参数：$1" >&2
		exit 1
		;;
	esac
done

# 沙箱必须放在仓库**之外**：Node 解析裸模块会逐级上溯，沙箱若在仓库内，
# 缺失的链接会被 $REPO_ROOT/node_modules 掩盖（曾让 '@zenone/pi-state 未打包' 一路 PASS）。
# 覆盖入口：TMPDIR 在 Linux 上常是容量有限的 tmpfs，空间不足时用 PI_OFFLINE_E2E_WORK 指到大盘。
if [ -n "${PI_OFFLINE_E2E_WORK:-}" ]; then
	WORK="$PI_OFFLINE_E2E_WORK"
	# 末尾斜杠会让下面的前缀判定失真（/Users 与 /Users/ 在 case 里并不等价）
	while [ "$WORK" != "/" ] && [ "${WORK%/}" != "$WORK" ]; do WORK="${WORK%/}"; done
	case "$WORK" in
	/*) ;;
	*)
		echo "PI_OFFLINE_E2E_WORK 必须是绝对路径（收到：${WORK}）" >&2
		exit 1
		;;
	esac
	case "$WORK" in
	/ | "$HOME" | "$HOME/")
		echo "PI_OFFLINE_E2E_WORK 不能是 ${WORK}（脚本会 rm -rf 它）" >&2
		exit 1
		;;
	"$REPO_ROOT" | "$REPO_ROOT"/*)
		echo "PI_OFFLINE_E2E_WORK 必须在仓库之外：${WORK}（Node 上溯会掩盖缺失的链接，且脚本会 rm -rf 它）" >&2
		exit 1
		;;
	esac
	# 祖先判定：$HOME 或仓库根位于 $WORK 之下时，rm -rf "$WORK" 会连带删掉它们
	# （上面只挡了「WORK 恰是它们本身 / 落在其子树内」这一半）。
	case "$HOME/" in
	"$WORK"/*)
		echo "PI_OFFLINE_E2E_WORK 不能是 \$HOME 的祖先目录：${WORK}（脚本会 rm -rf 它）" >&2
		exit 1
		;;
	esac
	case "$REPO_ROOT/" in
	"$WORK"/*)
		echo "PI_OFFLINE_E2E_WORK 不能是仓库根的祖先目录：${WORK}（脚本会 rm -rf 它）" >&2
		exit 1
		;;
	esac
	mkdir -p "$WORK" || {
		echo "无法创建 e2e 沙箱目录：$WORK" >&2
		exit 1
	}
else
	# mktemp 失败时 WORK 为空：脚本没有 set -e，空 WORK 会让 HOME_DIR 变成 /home，
	# 安装器随后以 HOME=/home 落位并覆盖真实配置 —— 必须在这里 fail-fast。
	WORK="$(mktemp -d "${TMPDIR:-/tmp}/pi-offline-e2e.XXXXXX")"
	if [ -z "$WORK" ] || [ ! -d "$WORK" ]; then
		echo "无法创建 e2e 沙箱目录（TMPDIR=${TMPDIR:-/tmp}）：需要 ~3GB 可用空间，可用 PI_OFFLINE_E2E_WORK 指定" >&2
		exit 1
	fi
fi
PASS=0
FAIL=0
FAILED_NAMES=""

ok() {
	PASS=$((PASS + 1))
	printf '  \033[32mPASS\033[0m %s\n' "$1"
}
bad() {
	FAIL=$((FAIL + 1))
	FAILED_NAMES="$FAILED_NAMES\n  - $1"
	printf '  \033[31mFAIL\033[0m %s\n' "$1"
	[ -n "${2:-}" ] && printf '       %s\n' "$2"
}
assert_eq() {
	if [ "$1" = "$2" ]; then ok "$3"; else bad "$3" "期望 [$2] 实际 [$1]"; fi
}
assert_file() {
	if [ -f "$1" ]; then ok "$2"; else bad "$2" "缺少文件 $1"; fi
}
assert_no_file() {
	if [ ! -e "$1" ]; then ok "$2"; else bad "$2" "不应存在 $1"; fi
}
sha_of() {
	if [ -f "$1" ]; then
		# 管道退出码取最后一个命令，`sha256sum ... | awk` 恒为 0 → 回退必须用 command -v 判定
		if command -v sha256sum >/dev/null 2>&1; then
			sha256sum "$1" | awk '{print $1}'
		else
			shasum -a 256 "$1" | awk '{print $1}'
		fi
	else
		echo "MISSING"
	fi
}

step() { printf '\n\033[1m== %s ==\033[0m\n' "$*"; }

# 覆盖入口可能指向"上次没清干净"的目录：清空前明确告知，避免用户以为东西被凭空删掉
if [ -n "$(ls -A "$WORK" 2>/dev/null)" ]; then
	echo "PI_OFFLINE_E2E_WORK 目录非空，将先清空：$WORK"
fi
rm -rf "$WORK"
mkdir -p "$WORK"

# ── 0. 准备 bundle ──────────────────────────────────────────────────
if [ -z "$BUNDLE" ]; then
	step "打包（--arch local，本机自测）"
	PACK_LOG="$WORK/pack.log"
	PACK_OUT="$WORK/bundle-out"
	mkdir -p "$PACK_OUT"
	# 产物落沙箱（仓库外）：仓库内的临时目录会撞上受限沙箱对 .env*/.git* 的保护规则
	bash "$REPO_ROOT/scripts/offline.sh" pack --arch local -o "$PACK_OUT" >"$PACK_LOG" 2>&1 ||
		{
			tail -20 "$PACK_LOG"
			echo "打包失败" >&2
			exit 1
		}
	BUNDLE="$(ls -t "$PACK_OUT"/pi-offline-*-local.tar.gz | head -1)"
	if grep -q "门禁通过" "$PACK_LOG"; then ok "打包侧门禁在 pack 关键路径跑过"; else bad "打包侧门禁在 pack 关键路径跑过" "见 $PACK_LOG"; fi
fi
[ -f "$BUNDLE" ] || {
	echo "找不到 bundle：$BUNDLE" >&2
	exit 1
}
case "$BUNDLE" in
/*) ;;
*) BUNDLE="$(cd "$(dirname "$BUNDLE")" && pwd)/$(basename "$BUNDLE")" ;;
esac
INSTALL_SH="$(dirname "$BUNDLE")/install.sh"
[ -f "$INSTALL_SH" ] || INSTALL_SH="$REPO_ROOT/scripts/offline/install.sh"

HOME_DIR="$WORK/home"
mkdir -p "$HOME_DIR"

if ! tar -tzf "$BUNDLE" > "$WORK/archive-entries.txt"; then
	echo "无法读取离线包清单：$BUNDLE" >&2
	exit 1
fi
if grep -Eq '(^|/)nano-pi-agent-creator/ui-decision/package\.json$' "$WORK/archive-entries.txt"; then
	ok "ui-decision（user-install）以物化包形态在离线载荷中"
else
	bad "ui-decision（user-install）以物化包形态在离线载荷中"
fi
if grep -Eq '(^|/)source/extensions(/|$)' "$WORK/archive-entries.txt"; then
	bad "离线载荷不再含平铺扩展源码"
else
	ok "离线载荷不再含平铺扩展源码"
fi
if grep -Eq 'config/extensions-data/.*/[0-9a-f]{8}-[0-9a-f]{4}-' "$WORK/archive-entries.txt"; then
	bad "离线载荷不含会话级配置覆盖文件"
else
	ok "离线载荷不含会话级配置覆盖文件"
fi
if tar -xzOf "$BUNDLE" ./config/settings.json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s||"{}");const bad=[];const walk=(v,p)=>{if(Array.isArray(v))v.forEach((x,i)=>walk(x,p+"["+i+"]"));else if(v&&typeof v==="object")for(const[k,x]of Object.entries(v)){if(/^(api[_-]?key|apikey|token|secret|password)$/i.test(k)&&typeof x==="string"&&x.trim())bad.push(p+"."+k);walk(x,p+"."+k)}};walk(j,"");const locals=(j.packages||[]).filter(e=>{const src=typeof e==="string"?e:e&&e.source;return typeof src==="string"&&/^(npm|git|github|https?|ssh|builtin):/.test(src)===false});const ok=bad.length===0&&locals.length===0;process.stdout.write(ok?"ok":"bad:"+bad.join(",")+"|"+locals.length);process.exitCode=ok?0:1})'; then
	ok "bundle settings 无内嵌密钥、无本地路径包声明"
else
	bad "bundle settings 无内嵌密钥、无本地路径包声明"
fi

NSS="nano-pi-agent-creator"
manifest_field() {
	node -p "const m=JSON.parse(require('child_process').execFileSync('tar',['-xzOf','$BUNDLE','./manifest.json'],{encoding:'utf8'}));String(m.$1)" 2>/dev/null
}
manifest_node() {
	node -e 'const cp=require("child_process");const m=JSON.parse(cp.execFileSync("tar",["-xzOf",process.argv[1],"./manifest.json"],{encoding:"utf8"}));process.stdout.write(String(eval(process.argv[2])))' "$BUNDLE" "$1" 2>/dev/null
}
# bundle 里实际携带的插件配置种子（源机存在的 config.json）；源机没有任何插件配置时为空
CFG_SEED="$(tar -tzf "$BUNDLE" | sed -n 's#^\./config/extensions-data/\([^/]*/config\.json\)$#\1#p' | head -1)"
PI_VERSION="$(manifest_field piVersion)"
EXT_COUNT="$(manifest_node 'm.managedExtensions.length')"
PKG_COUNT="$(manifest_node 'm.packages.length')"
LOADED_COUNT="$(manifest_node 'm.packages.filter(p=>p.loaded).length')"
printf 'bundle   : %s\n' "$(basename "$BUNDLE")"
printf 'pi 版本  : %s\n' "$PI_VERSION"
printf '扩展数量 : %s（物化单元 %s）\n' "$EXT_COUNT" "$PKG_COUNT"
printf '沙箱 HOME: %s\n' "$HOME_DIR"

run_install() {
	local log="$1"
	shift
	(cd "$WORK" && HOME="$HOME_DIR" bash "$INSTALL_SH" "$BUNDLE" "$@") >"$log" 2>&1
}

run_install_home() {
	# run_install_home <home> <log> [args...]
	local home="$1" log="$2"
	shift 2
	(cd "$WORK" && HOME="$home" bash "$INSTALL_SH" "$BUNDLE" "$@") >"$log" 2>&1
}

IS_LOCAL="$(manifest_field localDev)"
if [ "$IS_LOCAL" != "true" ]; then
	step "本地流程"
	printf '  跳过：这是 arch=%s 的目标包，在 macOS 上只做结构验证（第 5 步）\n' "$(manifest_field arch)"
fi
if [ "$IS_LOCAL" = "true" ]; then
# ── 1. 全新安装 ─────────────────────────────────────────────────────
step "全新安装"
if run_install "$WORK/install-1.log"; then ok "安装退出码 0"; else
	bad "安装退出码 0" "见 $WORK/install-1.log"
	tail -30 "$WORK/install-1.log"
	exit 1
fi
AGENT="$HOME_DIR/.pi/agent"
NSDIR="$AGENT/$NSS"

assert_file "$AGENT/installed-bundle.json" "installed-bundle.json 已写入"
assert_file "$AGENT/load-report.json" "load-report.json 已写入"
assert_file "$AGENT/models.json" "models.json 占位已写入"
assert_file "$AGENT/auth.json" "auth.json 已写入"
assert_eq "$(HOME="$HOME_DIR" "$HOME_DIR/.local/bin/pi" --version 2>&1 | head -1)" "$PI_VERSION" "pi --version 输出期望版本"
assert_file "$NSDIR/catalog.json" "物化包 catalog.json 已安装到命名空间目录"
assert_eq "$(node -p "require('$AGENT/installed-bundle.json').schemaVersion")" "2" "安装身份 schemaVersion 2"
assert_eq "$(node -p "require('$AGENT/installed-bundle.json').namespace")" "$NSS" "安装身份记录 namespace"
assert_eq "$(node -p "require('$AGENT/installed-bundle.json').packages.length")" "$PKG_COUNT" "安装身份记录单元数 == manifest"
assert_eq "$(node -p "require('$AGENT/installed-bundle.json').catalogSha256.length")" "64" "安装身份记录 catalog 哈希"
assert_eq "$(node -p "require('$AGENT/installed-bundle.json').bundleVersion")" "$(manifest_field bundleVersion)" "包身份清单版本一致"
assert_eq "$(node -e "const r=require('$AGENT/load-report.json');process.stdout.write(String(r.extensionCount))")" "$EXT_COUNT" "探针加载扩展数 == manifest"
assert_eq "$(node -e "const r=require('$AGENT/load-report.json');process.stdout.write(String(r.extensionFailures.length))")" "0" "探针：扩展加载失败 0 个"
assert_eq "$(node -e "const r=require('$AGENT/load-report.json');process.stdout.write(String((r.disabled||[]).length))")" "0" "探针：隔离列表为空"
assert_eq "$(node -e "const r=require('$AGENT/load-report.json');process.stdout.write(String((r.packageIssues||[]).length))")" "0" "探针：包声明一致（悬空/缺失 0）"
assert_eq "$(node -e "const r=require('$AGENT/load-report.json');process.stdout.write(String((r.staticResourceFailures||[]).length))")" "0" "探针：私有资源目录 + 本地依赖断言 0 失败"
assert_eq "$(grep -c '# >>> pi-offline >>>' "$HOME_DIR/.bashrc")" "1" "~/.bashrc 标记块出现 1 次"

# settings：只声明本命名空间受管包 + 第三方包，且每个本地条目都真实存在
LOCAL_COUNT="$(node -e 'const s=require(process.argv[1]);const p=(s.packages||[]).map(e=>typeof e==="string"?e:e.source).filter(x=>typeof x==="string"&&x.startsWith("./nano-pi-agent-creator/"));console.log(p.length)' "$AGENT/settings.json")"
assert_eq "$LOCAL_COUNT" "$LOADED_COUNT" "settings 本地包声明数 == catalog loaded 单元数"
BAD_SRC="$(node -e '
const fs=require("fs"),path=require("path");
const agent=process.argv[1];
const s=require(path.join(agent,"settings.json"));
const bad=[];
for(const e of s.packages||[]){
  const src=typeof e==="string"?e:e&&e.source;
  if(typeof src!=="string"||src.startsWith("npm:")) continue;
  const full=path.resolve(agent,src);
  if(!fs.existsSync(full)||!fs.statSync(full).isDirectory()) bad.push(src);
}
process.stdout.write(bad.join(" | "));
' "$AGENT")"
assert_eq "$BAD_SRC" "" "settings 的每个本地包声明都指向真实目录（无悬空条目）"
assert_file "$NSDIR/todos/package.json" "受管扩展以物化包落位（todos）"
assert_no_file "$AGENT/extensions/todos" "受管扩展不再平铺到 extensions/（不双加载）"
assert_file "$NSDIR/uv/shims/pip" "uv 的私有 shim 随物化包安装"
assert_file "$NSDIR/pi-config/node_modules/@zenone/pi-state/package.json" "纯库包 @zenone/pi-state 随单元依赖副本落位"
assert_file "$NSDIR/pi-logger/skills/pi-logger/SKILL.md" "扩展内嵌技能随宿主包交付（pi-logger）"
assert_file "$NSDIR/skill-commit/skills/commit/SKILL.md" "顶层技能以 skill-* 包交付（commit）"
assert_no_file "$AGENT/node_modules/@zenone" "旧的顶层 @zenone 软链通道已不存在"
assert_eq "$(node -e 'const fs=require("fs"),path=require("path");const root=process.argv[1];let n=0;const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);if(e.isSymbolicLink())n++;else if(e.isDirectory())walk(p)}};walk(root);console.log(n)' "$NSDIR")" "0" "物化包内无软链（自包含）"
assert_eq "$(ls -A "$AGENT/extensions" 2>/dev/null | wc -l | tr -d ' ')" "0" "fresh 安装后 extensions/ 无受管平铺条目"
assert_file "$AGENT/themes/dayowl.json" "主题已安装（dayowl）"
assert_eq "$(ls "$AGENT/themes"/*.json | wc -l | tr -d ' ')" "4" "主题安装 4 个"

# ── 1b. 探针必须能发现「私有资源缺失」（修复前是静默的）──────────
step "探针负例：私有资源缺失必须报失败"
PREFIX_INSTALL="$HOME_DIR/.local/share/pi-offline"
UV_SHIMS="$AGENT/$NSS/uv/shims"
mv "$UV_SHIMS" "$UV_SHIMS.bak"
node "$PREFIX_INSTALL/probe.mjs" --agent-dir "$AGENT" --runtime "$PREFIX_INSTALL/runtime" \
	--report "$WORK/probe-neg.json" --skip-tools >/dev/null 2>&1 || true
assert_eq "$(node -e "const r=require('$WORK/probe-neg.json');process.stdout.write(String((r.extensionFailures||[]).some(f=>f.name==='uv')&&/(shims|私有资源)/.test(JSON.stringify(r.extensionFailures))))" 2>/dev/null)" "true" "探针：删掉 uv/shims 后判定 uv 资源缺失（而非静默通过）"
mv "$UV_SHIMS.bak" "$UV_SHIMS"

# ── 1c. 探针必须能发现「源码遍历失败」（修复前是 continue，静默通过）──
step "探针负例：源码遍历失败必须报失败"
UV_INDEX="$AGENT/$NSS/uv/index.ts"
mv "$UV_INDEX" "$WORK/uv-index.ts.bak"
# 入口变成目录 → 探针进入 walkSourceFiles；里面放一个悬空软链 → statSync 失败
mkdir -p "$UV_INDEX"
ln -s "$WORK/never-created.ts" "$UV_INDEX/zz-dangling.ts"
node "$PREFIX_INSTALL/probe.mjs" --agent-dir "$AGENT" --runtime "$PREFIX_INSTALL/runtime" \
	--report "$WORK/probe-walk.json" --skip-tools >/dev/null 2>&1 || true
assert_eq "$(node -e "const r=require('$WORK/probe-walk.json');const f=(r.extensionFailures||[]).filter(x=>x.name==='uv');process.stdout.write(String(f.some(x=>/遍历源码失败/.test(x.error||''))))" 2>/dev/null)" "true" "探针：扩展源码读不到时报失败（不静默跳过）"
rm -rf "$UV_INDEX"
mv "$WORK/uv-index.ts.bak" "$UV_INDEX"

# ── 1c2. 探针负例：包声明与 catalog 不一致必须被篡改用例点名（ADR-0174 D5 判据）──
step "探针负例：包声明不一致必须点名"
cp "$AGENT/settings.json" "$WORK/settings.json.bak"
node -e "
const fs=require('fs');const p='$AGENT/settings.json';const s=JSON.parse(fs.readFileSync(p,'utf8'));
s.packages=(s.packages||[]).filter(e=>{const src=typeof e==='string'?e:e&&e.source;return src!=='./$NSS/todos'});
s.packages.push({source:'./$NSS/ghost-pkg'});
fs.writeFileSync(p,JSON.stringify(s,null,2)+'\n');"
node "$PREFIX_INSTALL/probe.mjs" --agent-dir "$AGENT" --namespace "$NSS" \
	--runtime "$PREFIX_INSTALL/runtime" --report "$WORK/probe-tamper.json" --skip-tools >/dev/null 2>&1 || true
assert_eq "$(node -e "const r=require('$WORK/probe-tamper.json');const ids=(r.packageIssues||[]).map(i=>i.id);process.stdout.write(String(ids.includes('todos')&&ids.includes('ghost-pkg')))" 2>/dev/null)" "true" "探针：缺失声明（todos）与悬空声明（ghost-pkg）都被点名"
assert_eq "$(node -e "const r=require('$WORK/probe-tamper.json');process.stdout.write(String(r.ok))" 2>/dev/null)" "false" "探针：packageIssues 非空时 ok=false"
cp "$WORK/settings.json.bak" "$AGENT/settings.json"

# ── 1c3. 探针负例：指定命名空间却缺 catalog 必须点名，不得静默回落 flat ──
step "探针负例：缺 catalog 不得静默回落 flat"
mv "$AGENT/$NSS/catalog.json" "$WORK/catalog.json.bak"
node "$PREFIX_INSTALL/probe.mjs" --agent-dir "$AGENT" --namespace "$NSS" \
	--runtime "$PREFIX_INSTALL/runtime" --report "$WORK/probe-nocatalog.json" --skip-tools >/dev/null 2>&1 || true
assert_eq "$(node -e "const r=require('$WORK/probe-nocatalog.json');const ids=(r.packageIssues||[]).map(i=>i.id);process.stdout.write(String(ids.includes('(catalog)')&&r.ok===false))" 2>/dev/null)" "true" "探针：缺 catalog 时点名 (catalog) 且 ok=false"
mv "$WORK/catalog.json.bak" "$AGENT/$NSS/catalog.json"

# ── 1c4. 隔离路径：必须同步摘掉 settings.packages 与 catalog.json 条目 ──
step "隔离路径：同步 settings/catalog（否则后续探针永久报 packageIssues）"
cp "$AGENT/settings.json" "$WORK/settings.json.bak"
cp "$AGENT/$NSS/catalog.json" "$WORK/catalog.json.bak"
mkdir -p "$AGENT/$NSS/acme-iso"
printf 'export default () => {};\n' >"$AGENT/$NSS/acme-iso/index.ts"
AGENT="$AGENT" NSS="$NSS" ISO_REPORT="$WORK/iso-report.json" node <<'JS'
const fs = require('fs');
const agent = process.env.AGENT;
const nss = process.env.NSS;
const catPath = `${agent}/${nss}/catalog.json`;
const catalog = JSON.parse(fs.readFileSync(catPath, 'utf8'));
catalog.items.push({ id: 'acme-iso', kind: 'extension', loaded: true, version: '1.0.0', entry: './index.ts' });
fs.writeFileSync(catPath, JSON.stringify(catalog, null, 2) + '\n');
const sPath = `${agent}/settings.json`;
const s = JSON.parse(fs.readFileSync(sPath, 'utf8'));
s.packages = [...(s.packages || []), { source: `./${nss}/acme-iso` }];
fs.writeFileSync(sPath, JSON.stringify(s, null, 2) + '\n');
fs.writeFileSync(
	process.env.ISO_REPORT,
	JSON.stringify({ extensionFailures: [{ name: 'acme-iso', error: 'boom' }] }),
);
JS
if node "$PREFIX_INSTALL/config-policy.mjs" isolate-units --agent-dir "$AGENT" --namespace "$NSS" \
	--ts e2e --report "$WORK/iso-report.json" >"$WORK/iso-out.json"; then
	ok "隔离（isolate-units）退出码 0"
else
	bad "隔离（isolate-units）退出码 0" "见上方错误"
fi
assert_file "$AGENT/extensions-disabled/acme-iso.e2e/index.ts" "被隔离单元移出加载路径（不删除）"
assert_eq "$(node -e "const c=require('$AGENT/$NSS/catalog.json');process.stdout.write(String(c.items.some(i=>i.id==='acme-iso')))")" "false" "隔离后 catalog.json 摘掉该单元"
assert_eq "$(node -e "const s=require('$AGENT/settings.json');const p=(s.packages||[]).map(e=>typeof e==='string'?e:e.source);process.stdout.write(String(p.includes('./$NSS/acme-iso')))")" "false" "隔离后 settings.packages 摘掉该声明"
assert_eq "$(node -e "const r=require('$WORK/iso-report.json');process.stdout.write(String((r.disabled||[]).length))")" "1" "隔离结果落进 load-report.disabled"
node "$PREFIX_INSTALL/probe.mjs" --agent-dir "$AGENT" --namespace "$NSS" \
	--runtime "$PREFIX_INSTALL/runtime" --report "$WORK/probe-isolated.json" --skip-tools >/dev/null 2>&1 || true
assert_eq "$(node -e "const r=require('$WORK/probe-isolated.json');process.stdout.write(String((r.packageIssues||[]).length))" 2>/dev/null)" "0" "隔离后探针：packageIssues 为空（无自相矛盾的悬空/缺失）"
cp "$WORK/settings.json.bak" "$AGENT/settings.json"
cp "$WORK/catalog.json.bak" "$AGENT/$NSS/catalog.json"
rm -rf "$AGENT/extensions-disabled/acme-iso.e2e"

# ── 1d. 依赖备份清单记录失败必须中止安装（修复前静默写空清单）──
step "安装负例：deps-backup 记录失败必须中止"
FAKEBIN="$WORK/fakebin"
mkdir -p "$FAKEBIN"
cat >"$FAKEBIN/du" <<'SH'
#!/bin/sh
# 模拟 du 不可用/损坏：任何参数都失败
echo "du: simulated failure" >&2
exit 1
SH
chmod 755 "$FAKEBIN/du"
NEG_HOME="$WORK/neg-home"
# 既要重建依赖目录（触发 replace_dir），又要在记录清单时让 du 失败
mkdir -p "$NEG_HOME/.pi/agent/node_modules/legacy-pkg"
printf '{"name":"legacy-pkg"}\n' >"$NEG_HOME/.pi/agent/node_modules/legacy-pkg/package.json"
if (cd "$WORK" && HOME="$NEG_HOME" PATH="$FAKEBIN:$PATH" bash "$INSTALL_SH" "$BUNDLE") >"$WORK/install-neg.log" 2>&1; then
	bad "du 失败时安装中止（非零退出）" "安装竟然成功：见 $WORK/install-neg.log"
else
	ok "du 失败时安装中止（非零退出）"
fi
if grep -q "du -sk 失败" "$WORK/install-neg.log"; then
	ok "中止信息带上下文（du -sk 失败）"
else
	bad "中止信息带上下文（du -sk 失败）" "见 $WORK/install-neg.log"
fi

# ── 1e. 依赖树完整性自检：装进前缀、安装期跑过、能发现截断 ──────
step "依赖树完整性自检（verify-offline）"
assert_file "$PREFIX_INSTALL/verify-offline.mjs" "verify-offline.mjs 已装到前缀（可随时复查）"
assert_file "$AGENT/offline-verify.json" "offline-verify.json 已写入（安装期跑过）"
if grep -q "=== 依赖树完整性（verify-offline） ===" "$WORK/install-1.log"; then
	ok "安装日志有依赖树完整性段"
else
	bad "安装日志有依赖树完整性段" "见 $WORK/install-1.log"
fi
# 负例：在 npm 树里塞一个尾部截断的打包型 UI，装好的自检必须退 1 并点名
VUI="$AGENT/npm/node_modules/acme-e2e/ui"
mkdir -p "$VUI"
VERIFY_FIXTURE="$VUI/plannotator.html" node <<'JS'
const fs = require('fs');
const marker = '<plaintext hidden><!--plannotator:packed-assets-->';
const page =
	'<!doctype html><html><head><link rel="stylesheet" href="/assets/style-AA.css"></head><body></body></html>';
const css = 'body{margin:0}'.repeat(100);
const index = JSON.stringify({ '/assets/style-AA.css': { type: 'text/css', start: 0, end: css.length } });
const full = `${page}${marker}${index}\n${css}`;
fs.writeFileSync(process.env.VERIFY_FIXTURE, full.slice(0, full.length - 50));
JS
VRC=0
node "$PREFIX_INSTALL/verify-offline.mjs" --agent-dir "$AGENT" \
	--report "$WORK/verify-neg.json" >"$WORK/verify-neg.log" 2>&1 || VRC=$?
assert_eq "$VRC" "1" "自检：注入截断后退出码 1（不是 0/2/3）"
if grep -q "被截断" "$WORK/verify-neg.log"; then
	ok "自检：点名被截断的资源"
else
	bad "自检：点名被截断的资源" "见 $WORK/verify-neg.log"
fi
rm -rf "$VUI"
# 负例：物化包树里的截断同样必须被点名（verify-offline 自动纳入带 catalog.json 的命名空间目录）
VUI2="$AGENT/$NSS/acme-e2e/ui"
mkdir -p "$VUI2"
VERIFY_FIXTURE="$VUI2/plannotator.html" node <<'JS'
const fs = require('fs');
const marker = '<plaintext hidden><!--plannotator:packed-assets-->';
const page =
	'<!doctype html><html><head><link rel="stylesheet" href="/assets/style-AA.css"></head><body></body></html>';
const css = 'body{margin:0}'.repeat(100);
const index = JSON.stringify({ '/assets/style-AA.css': { type: 'text/css', start: 0, end: css.length } });
const full = `${page}${marker}${index}\n${css}`;
fs.writeFileSync(process.env.VERIFY_FIXTURE, full.slice(0, full.length - 50));
JS
VRC2=0
node "$PREFIX_INSTALL/verify-offline.mjs" --agent-dir "$AGENT" \
	--report "$WORK/verify-neg2.json" >"$WORK/verify-neg2.log" 2>&1 || VRC2=$?
assert_eq "$VRC2" "1" "自检：物化包树里的截断也会退 1"
grep -q "nano-pi-agent-creator/acme-e2e" "$WORK/verify-neg2.log" && ok "自检：点名物化包树里的截断文件" || bad "自检：点名物化包树里的截断文件" "见 $WORK/verify-neg2.log"
rm -rf "$AGENT/$NSS/acme-e2e"

# ── 1f. 自检崩溃/环境错误不得报「通过」，且不得复用陈旧报告 ──────────
step "安装负例：自检失败不得报通过"
STUBBIN="$WORK/stubbin"
mkdir -p "$STUBBIN"
REAL_NODE="$(command -v node)"
# 只让 verify-offline.mjs 退 2（参数/环境错误），其余调用透传真 node
cat >"$STUBBIN/node" <<SH
#!/bin/sh
case "\$1" in */verify-offline.mjs) echo "simulated verify failure" >&2; exit 2 ;; esac
exec "$REAL_NODE" "\$@"
SH
chmod 755 "$STUBBIN/node"
VNEG_HOME="$WORK/verify-neg-home"
mkdir -p "$VNEG_HOME/.pi/agent"
printf '{"stale":true}\n' >"$VNEG_HOME/.pi/agent/offline-verify.json"
if (cd "$WORK" && HOME="$VNEG_HOME" PATH="$STUBBIN:$PATH" bash "$INSTALL_SH" "$BUNDLE") >"$WORK/install-verify-neg.log" 2>&1; then
	ok "自检失败不阻断安装（退出码 0）"
else
	bad "自检失败不阻断安装（退出码 0）" "见 $WORK/install-verify-neg.log"
fi
if grep -q "自检未完成（退出码 2）" "$WORK/install-verify-neg.log"; then
	ok "自检异常时报「未完成」，而非「发现截断」"
else
	bad "自检异常时报「未完成」，而非「发现截断」" "见 $WORK/install-verify-neg.log"
fi
if grep -q "通过（报告" "$WORK/install-verify-neg.log"; then
	bad "自检异常时不得报「通过」" "见 $WORK/install-verify-neg.log"
else
	ok "自检异常时不得报「通过」"
fi
assert_no_file "$VNEG_HOME/.pi/agent/offline-verify.json" "陈旧 offline-verify.json 未被留下来冒充本次结果"
rm -rf "$VNEG_HOME"

# ── 2. 模拟离线机被使用过：改配置 / 写历史 ─────────────────────────
step "模拟离线机使用痕迹"
printf '{"providers":{"my-local":{}}}\n' >"$AGENT/models.json"
printf '{"my-key":"secret"}\n' >"$AGENT/auth.json"
node -e "
const fs=require('fs');const p='$AGENT/settings.json';const s=JSON.parse(fs.readFileSync(p,'utf8'));
s.__e2e_marker='user-edit'; s.defaultProvider='my-local-provider'; s.theme='my-theme';
s.packages=[...(s.packages||[]), 'npm:my-third-party', {source:'./$NSS/ghost-pkg'}];
fs.writeFileSync(p,JSON.stringify(s,null,2)+'\n');"
echo 'user-config' >"$AGENT/extensions-data/e2e-marker.txt"
# bundle 配置种子补缺：删掉目标机已有种子，升级后应被 bundle 补回
if [ -n "$CFG_SEED" ]; then rm -f "$AGENT/extensions-data/$CFG_SEED"; fi
mkdir -p "$AGENT/sessions" && echo "history" >"$AGENT/sessions/sentinel.jsonl"
mkdir -p "$AGENT/extensions/ghost-ext" && echo 'export default () => {}' >"$AGENT/extensions/ghost-ext/index.ts"
node -e "
const fs=require('fs');const p='$AGENT/installed-bundle.json';const r=JSON.parse(fs.readFileSync(p,'utf8'));
r.managedExtensions=[...new Set([...(r.managedExtensions||[]),'ghost-ext'])];
fs.writeFileSync(p,JSON.stringify(r,null,2)+'\n');"
MODELS_SHA="$(sha_of "$AGENT/models.json")"
AUTH_SHA="$(sha_of "$AGENT/auth.json")"
SESSIONS_SHA="$(sha_of "$AGENT/sessions/sentinel.jsonl")"
ok "已写入离线期痕迹（models/auth/settings/extensions-data/sessions/ghost-ext）"

# ── 3. 升级安装 ─────────────────────────────────────────────────────
step "升级安装（同一 bundle，验证合并/继承语义）"
sleep 1 # 备份目录名带秒级时间戳，避免同秒互相覆盖
if run_install "$WORK/install-2.log"; then ok "升级安装退出码 0"; else
	bad "升级安装退出码 0" "见 $WORK/install-2.log"
	tail -30 "$WORK/install-2.log"
	exit 1
fi
assert_eq "$(sha_of "$AGENT/models.json")" "$MODELS_SHA" "models.json 升级前后字节不变"
assert_eq "$(sha_of "$AGENT/auth.json")" "$AUTH_SHA" "auth.json 升级前后字节不变"
assert_eq "$(sha_of "$AGENT/sessions/sentinel.jsonl")" "$SESSIONS_SHA" "sessions 历史未被触碰"
BACKUP_DIR="$(ls -d "$AGENT"/.config-backup-* 2>/dev/null | sort | tail -1)"
if [ -n "$BACKUP_DIR" ]; then ok "配置备份目录已创建"; else bad "配置备份目录已创建"; fi
assert_file "$BACKUP_DIR/settings.json" "备份内含 settings.json"
assert_file "$BACKUP_DIR/manifest.json" "备份内含 manifest.json（可追溯）"
assert_eq "$(node -p "(require('$AGENT/settings.json').__e2e_marker)||''")" "user-edit" "settings 合并：目标机用户键保留"
assert_eq "$(node -p "require('$AGENT/settings.json').defaultProvider||''")" "my-local-provider" "settings 合并：目标机默认 provider 保留（不被源机偏好覆盖）"
assert_eq "$(node -p "require('$AGENT/settings.json').theme")" "my-theme" "settings 合并：目标机主题偏好保留"
assert_eq "$(node -p "JSON.stringify(require('$AGENT/settings.json').packages).includes('npm:my-third-party')")" "true" "settings 合并：目标机第三方 npm 包声明保留"
assert_eq "$(node -p "JSON.stringify(require('$AGENT/settings.json').packages).includes('ghost-pkg')")" "false" "settings 合并：陈旧/悬空的命名空间条目被清掉"
STALE_LOCAL="$(node -e 'const s=require(process.argv[1]);const p=(s.packages||[]).map(e=>typeof e==="string"?e:e.source).filter(x=>typeof x==="string"&&x.startsWith("./nano-pi-agent-creator/"));const ids=new Set(p);console.log(p.length-ids.size)' "$AGENT/settings.json")"
assert_eq "$STALE_LOCAL" "0" "settings 合并：命名空间条目无重复声明"
assert_file "$AGENT/extensions-data/e2e-marker.txt" "extensions-data 合并：目标机用户文件保留"
if [ -n "$CFG_SEED" ]; then
	assert_file "$AGENT/extensions-data/$CFG_SEED" "extensions-data 合并：bundle 只补缺失的插件配置种子"
else
	ok "extensions-data 合并：源机无插件配置时 bundle 不带种子（目标配置保持）"
fi
assert_eq "$(node -p "require('$AGENT/installed-bundle.json').backupDir!==null")" "true" "installed-bundle.json 记录了备份目录"
if [ -d "$AGENT/extensions/ghost-ext" ]; then bad "ghost-ext 已从 extensions 移出"; else ok "ghost-ext 已从 extensions 移出"; fi
if ls "$AGENT/extensions-disabled" 2>/dev/null | grep -q '^ghost-ext.removed-'; then ok "ghost-ext 进入 extensions-disabled（未删除）"; else bad "ghost-ext 进入 extensions-disabled（未删除）"; fi
if [ -d "$AGENT/$NSS/pi-logger" ] && [ ! -e "$AGENT/extensions/pi-logger" ]; then ok "升级后受管扩展仍只由物化包加载"; else bad "升级后受管扩展仍只由物化包加载"; fi

# 下架的技能也要剪枝，且必须能从备份捞回
node -e "
const fs=require('fs');const p='$AGENT/installed-bundle.json';const r=JSON.parse(fs.readFileSync(p,'utf8'));
r.managedSkills=[...new Set([...(r.managedSkills||[]),'ghost-skill'])];
fs.writeFileSync(p,JSON.stringify(r,null,2)+'\n');"
mkdir -p "$AGENT/skills/ghost-skill" && echo "# ghost" >"$AGENT/skills/ghost-skill/SKILL.md"
sleep 1
if run_install "$WORK/install-3.log"; then ok "第三次安装（技能剪枝）退出码 0"; else
	bad "第三次安装（技能剪枝）退出码 0" "见 $WORK/install-3.log"
fi
if [ -d "$AGENT/skills/ghost-skill" ]; then bad "下架技能已从 skills/ 剪枝"; else ok "下架技能已从 skills/ 剪枝"; fi
LATEST_BACKUP="$(ls -d "$AGENT"/.config-backup-* 2>/dev/null | sort | tail -1)"
assert_file "$LATEST_BACKUP/skills/ghost-skill/SKILL.md" "被剪枝的技能在备份目录里可捞回"

# ── 3b. 陈旧 load-report 不得驱动本次隔离 ──────────────────────────
step "陈旧 load-report 不被复用"
node -e "
const fs=require('fs');
fs.writeFileSync('$AGENT/load-report.json',JSON.stringify({generatedAt:'2000-01-01T00:00:00Z',
  extensionCount:1,extensionFailures:[{name:'pi-logger',error:'stale failure from previous run'}],
  nativeFailures:[],toolFailures:[]},null,2)+'\n');"
sleep 1
if run_install "$WORK/install-4.log"; then ok "第四次安装（陈旧报告）退出码 0"; else
	bad "第四次安装（陈旧报告）退出码 0" "见 $WORK/install-4.log"
fi
assert_eq "$(node -e "const r=require('$AGENT/load-report.json');process.stdout.write(String(r.extensionFailures.length))")" "0" "load-report 是本次结果（失败 0 个）"
if [ -d "$AGENT/$NSS/pi-logger" ] && [ ! -e "$AGENT/extensions/pi-logger" ]; then ok "陈旧报告里的失败扩展未被隔离（且无平铺副本）"; else bad "陈旧报告里的失败扩展未被隔离（且无平铺副本）"; fi

# ── 3c. --dry-run 不做任何改动 ──────────────────────────────────────
step "dry-run"
DRY_HOME="$WORK/dry-home"
rm -rf "$DRY_HOME"
mkdir -p "$DRY_HOME"
if run_install_home "$DRY_HOME" "$WORK/dry.log" --dry-run; then ok "dry-run 退出码 0"; else
	bad "dry-run 退出码 0" "见 $WORK/dry.log"
fi
assert_no_file "$DRY_HOME/.pi/agent/settings.json" "dry-run 未写 settings.json"
assert_no_file "$DRY_HOME/.local/bin/pi" "dry-run 未写启动器"
if grep -q "dry-run 结束" "$WORK/dry.log"; then ok "dry-run 打印了计划"; else bad "dry-run 打印了计划"; fi

# ── 3d. sha256 不匹配必须拒绝安装 ───────────────────────────────────
step "sha256 不匹配拒绝安装"
TAMPER_DIR="$WORK/tamper"
rm -rf "$TAMPER_DIR"
mkdir -p "$TAMPER_DIR"
cp "$BUNDLE" "$TAMPER_DIR/"
printf 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef  %s\n' "$(basename "$BUNDLE")" \
	>"$TAMPER_DIR/$(basename "$BUNDLE").sha256"
TAMPER_HOME="$WORK/tamper-home"
mkdir -p "$TAMPER_HOME"
if (cd "$TAMPER_DIR" && HOME="$TAMPER_HOME" bash "$INSTALL_SH" "$(basename "$BUNDLE")") >"$WORK/tamper.log" 2>&1; then
	bad "sha256 不匹配时安装失败" "安装竟然成功了"
else
	ok "sha256 不匹配时安装失败"
fi
if grep -q "sha256 不匹配" "$WORK/tamper.log"; then ok "失败原因是 sha256 不匹配"; else bad "失败原因是 sha256 不匹配"; fi
assert_no_file "$TAMPER_HOME/.local/bin/pi" "sha256 不匹配时没有写启动器"

# ── 3f. deps-backup 与形态冲突清理（升级路径，ADR-0073 / ADR-0074 D4）──
step "依赖备份与形态冲突清理"
SHAPE_HOME="$WORK/shape-home"
rm -rf "$SHAPE_HOME"
mkdir -p "$SHAPE_HOME/.pi/agent/extensions" "$SHAPE_HOME/.pi/agent/node_modules" \
	"$SHAPE_HOME/.pi/agent/npm/node_modules" "$SHAPE_HOME/.pi/agent/git"
echo "old-nm" >"$SHAPE_HOME/.pi/agent/node_modules/legacy-nm-marker.txt"
echo "old-plugin" >"$SHAPE_HOME/.pi/agent/npm/node_modules/legacy-plugin-marker.txt"
echo "old-git" >"$SHAPE_HOME/.pi/agent/git/legacy-git-marker.txt"
# 旧的单文件型 uv（本包已改为目录型）：形态冲突样本
echo 'export default () => {}' >"$SHAPE_HOME/.pi/agent/extensions/uv.ts"
if run_install_home "$SHAPE_HOME" "$WORK/shape-install.log"; then ok "形态/备份安装退出码 0"; else
	bad "形态/备份安装退出码 0" "见 $WORK/shape-install.log"
fi
SAGENT="$SHAPE_HOME/.pi/agent"
DEPS_BACKUP="$(ls -d "$SAGENT"/.deps-backup-* 2>/dev/null | sort | tail -1)"
if [ -n "$DEPS_BACKUP" ]; then ok "既有依赖目录已进 deps-backup"; else bad "既有依赖目录已进 deps-backup" "未找到 .deps-backup-*"; fi
assert_file "$DEPS_BACKUP/node_modules/legacy-nm-marker.txt" "既有 node_modules 被保留在 deps-backup（未删除）"
assert_file "$DEPS_BACKUP/npm/node_modules/legacy-plugin-marker.txt" "既有 npm 插件被保留在 deps-backup（未删除）"
assert_file "$DEPS_BACKUP/git/legacy-git-marker.txt" "既有 git 插件被保留在 deps-backup（未删除）"
assert_file "$DEPS_BACKUP/manifest.json" "deps-backup 内含清单（含字节数与包名，可追溯）"
assert_eq "$(node -p "require('$SAGENT/installed-bundle.json').depsBackup.entries.length" 2>/dev/null)" "3" "installed-bundle.json 记录 3 个被替换的依赖目录"
assert_no_file "$SAGENT/extensions/uv.ts" "旧单文件 uv.ts 已被迁移移出（防双加载）"
if ls "$SAGENT/extensions-disabled" 2>/dev/null | grep -q '^uv.migrated-'; then ok "旧平铺 uv 进入 extensions-disabled（可回滚）"; else bad "旧平铺 uv 进入 extensions-disabled（可回滚）"; fi
assert_file "$SAGENT/$NSS/uv/index.ts" "uv 以物化包落位（shims 随之就位）"
rm -rf "$SHAPE_HOME"

# ── 3e. 迁移：旧 restore 布局（0.7x 老机器）────────────────────────
step "迁移安装（旧 restore 布局）"
LEGACY_HOME="$WORK/legacy-home"
rm -rf "$LEGACY_HOME"
mkdir -p "$LEGACY_HOME/.local/share/pi-runtime/node/bin" "$LEGACY_HOME/.local/bin" \
	"$LEGACY_HOME/.pi/agent/extensions/legacy-0.7-ext" "$LEGACY_HOME/.pi/agent/extensions-data"
echo '{"old":"runtime"}' >"$LEGACY_HOME/.local/share/pi-runtime/node/bin/node-marker"
printf '{"__legacy_marker":"keep-me"}\n' >"$LEGACY_HOME/.pi/agent/settings.json"
echo "legacy-config" >"$LEGACY_HOME/.pi/agent/extensions-data/legacy.txt"
echo 'export default () => {}' >"$LEGACY_HOME/.pi/agent/extensions/legacy-0.7-ext/index.ts"
# 旧布局的启动器是软链（旧 restore 的 node/npm 也是软链）：直接写会写穿
ln -s "$LEGACY_HOME/.local/share/pi-runtime/pi" "$LEGACY_HOME/.local/bin/pi"
ln -s "$LEGACY_HOME/.local/share/pi-runtime/node/bin/node" "$LEGACY_HOME/.local/bin/node"
if run_install_home "$LEGACY_HOME" "$WORK/legacy-install.log"; then ok "迁移安装退出码 0"; else
	bad "迁移安装退出码 0" "见 $WORK/legacy-install.log"
fi
LAGENT="$LEGACY_HOME/.pi/agent"
LEGACY_BACKUP="$(ls -d "$LAGENT"/.config-backup-* 2>/dev/null | sort | tail -1)"
if [ -n "$LEGACY_BACKUP" ]; then ok "迁移时配置已备份（无 installed-bundle.json 也备份）"; else bad "迁移时配置已备份（无 installed-bundle.json 也备份）"; fi
assert_eq "$(node -p "(require('$LEGACY_BACKUP/settings.json').__legacy_marker)||''")" "keep-me" "备份里有旧 settings.json"
assert_file "$LEGACY_BACKUP/extensions-data/legacy.txt" "备份里有旧 extensions-data"
LEGACY_MARKER="$(node -p "(require('$LAGENT/settings.json').__legacy_marker)||''")"
LEGACY_RC=$?
# node 崩了（settings.json 缺失/不可解析）时 stdout 也是空串，会假 PASS
[ "$LEGACY_RC" -eq 0 ] || LEGACY_MARKER="node 无法解析 settings.json（exit=${LEGACY_RC}）"
assert_eq "$LEGACY_MARKER" "keep-me" "settings 合并：旧机器用户键保留（bundle 只补缺）"
assert_eq "$(node -p "require('$LAGENT/installed-bundle.json').migratedFrom||''")" "legacy/manual" "installed-bundle 记录 migratedFrom"
assert_eq "$(node -p "require('$LAGENT/installed-bundle.json').sha256||''")" "$(awk '{print $1}' "$BUNDLE.sha256")" "installed-bundle 记录的是实测 bundle sha256"
if [ -L "$LEGACY_HOME/.local/bin/pi" ]; then bad "启动器已从软链换成普通文件"; else ok "启动器已从软链换成普通文件"; fi
if grep -q "旧运行时目录" "$WORK/legacy-install.log"; then ok "迁移日志提示了旧运行时目录"; else bad "迁移日志提示了旧运行时目录"; fi
if grep -q "不属本包提供" "$WORK/legacy-install.log"; then ok "迁移日志列出了非本包扩展"; else bad "迁移日志列出了非本包扩展"; fi
if [ -d "$LAGENT/extensions/legacy-0.7-ext" ]; then ok "默认保留旧扩展（不删）"; else bad "默认保留旧扩展（不删）"; fi

# 再次迁移：--prune-unknown-extensions + --remove-legacy-runtime
if run_install_home "$LEGACY_HOME" "$WORK/legacy-install-2.log" \
	--prune-unknown-extensions --remove-legacy-runtime; then ok "迁移重跑（剪枝+清理旧运行时）退出码 0"; else
	bad "迁移重跑（剪枝+清理旧运行时）退出码 0" "见 $WORK/legacy-install-2.log"
fi
if [ -d "$LAGENT/extensions/legacy-0.7-ext" ]; then bad "非本包扩展已移出 extensions/"; else ok "非本包扩展已移出 extensions/"; fi
if ls "$LAGENT/extensions-disabled" 2>/dev/null | grep -q '^legacy-0.7-ext.unknown-'; then ok "非本包扩展移入 extensions-disabled（未删除）"; else bad "非本包扩展移入 extensions-disabled（未删除）"; fi
assert_no_file "$LEGACY_HOME/.local/share/pi-runtime" "旧运行时已删除"
if [ -L "$LEGACY_HOME/.local/bin/node" ]; then bad "指向旧运行时的 node 软链已摘掉"; else ok "指向旧运行时的 node 软链已摘掉"; fi
rm -rf "$LEGACY_HOME"
# ── 3g. 迁移：已有旧包布局的目标机（防双加载 / 旧代码让位）──────
step "迁移安装（已有旧包布局 + 平铺残留）"
PKG_HOME="$WORK/pkg-home"
rm -rf "$PKG_HOME"
mkdir -p "$PKG_HOME/.pi/agent/$NSS/todos" "$PKG_HOME/.pi/agent/extensions/todos" "$PKG_HOME/.pi/agent/skills/commit"
printf '{"name":"stale-old-todos","version":"0.0.1"}\n' >"$PKG_HOME/.pi/agent/$NSS/todos/package.json"
echo "old-code" >"$PKG_HOME/.pi/agent/$NSS/todos/old-marker.txt"
echo 'export default () => {}' >"$PKG_HOME/.pi/agent/extensions/todos/index.ts"
echo "# old-commit" >"$PKG_HOME/.pi/agent/skills/commit/SKILL.md"
printf '{"theme":"mine","packages":["npm:my-third-party",{"source":"./%s/todos"}]}\n' "$NSS" >"$PKG_HOME/.pi/agent/settings.json"
if run_install_home "$PKG_HOME" "$WORK/pkg-install.log"; then ok "旧包布局目标机迁移退出码 0"; else
	bad "旧包布局目标机迁移退出码 0" "见 $WORK/pkg-install.log"
fi
PAGENT="$PKG_HOME/.pi/agent"
DEPS_BACKUP_P="$(ls -d "$PAGENT"/.deps-backup-* 2>/dev/null | sort | tail -1)"
assert_file "$DEPS_BACKUP_P/nano-pi-agent-creator/todos/old-marker.txt" "旧包布局目录整体进入 deps-backup（可回滚）"
assert_no_file "$DEPS_BACKUP_P/nano-pi-agent-creator/todos/old-marker.txt.bak" "旧包布局备份未被污染"
assert_file "$PAGENT/$NSS/todos/index.ts" "新包布局已落位（旧代码不运行）"
if [ -e "$PAGENT/extensions/todos" ]; then bad "旧平铺扩展被移出 extensions/（防双加载）"; else ok "旧平铺扩展被移出 extensions/（防双加载）"; fi
if ls "$PAGENT/extensions-disabled" 2>/dev/null | grep -q '^todos.migrated-'; then ok "旧平铺扩展进入 extensions-disabled（不删除）"; else bad "旧平铺扩展进入 extensions-disabled（不删除）"; fi
if [ -d "$PAGENT/skills/commit" ]; then bad "旧平铺技能被移出 skills/（防双加载）"; else ok "旧平铺技能被移出 skills/（防双加载）"; fi
LAYOUT_BACKUP="$(ls -d "$PAGENT"/.layout-backup-* 2>/dev/null | sort | tail -1)"
assert_file "$LAYOUT_BACKUP/skills/commit/SKILL.md" "旧平铺技能进入布局备份（可回滚）"
assert_eq "$(node -p "require('$PAGENT/settings.json').theme")" "mine" "settings 合并：旧包布局目标机主题保留"
TODOS_DECL="$(node -e 'const s=require(process.argv[1]);const p=(s.packages||[]).map(e=>typeof e==="string"?e:e.source).filter(x=>x==="./nano-pi-agent-creator/todos");console.log(p.length)' "$PAGENT/settings.json")"
assert_eq "$TODOS_DECL" "1" "settings 中 todos 只声明一次（不双加载）"
assert_eq "$(node -e "const r=require('$PAGENT/load-report.json');process.stdout.write(String((r.packageIssues||[]).length))")" "0" "探针：迁移后包声明一致（无悬空）"
rm -rf "$PKG_HOME"

# ── 4. 回填配置 ─────────────────────────────────────────────────────
step "回填配置（--restore-config）"
BACKUP_TS="$(basename "$BACKUP_DIR" | sed 's/^\.config-backup-//')"
if (cd "$WORK" && HOME="$HOME_DIR" bash "$INSTALL_SH" --restore-config "$BACKUP_TS") >"$WORK/restore.log" 2>&1; then
	ok "回填命令退出码 0"
else
	bad "回填命令退出码 0" "见 $WORK/restore.log"
fi
assert_eq "$(node -p "(require('$AGENT/settings.json').__e2e_marker)||''")" "user-edit" "回填后 settings.json 恢复用户改动"
assert_file "$AGENT/extensions-data/e2e-marker.txt" "回填后 extensions-data 用户文件恢复"

fi # IS_LOCAL
# ── 5. 结构验证：真实 linux bundle 的落位（不执行 ELF） ─────────────
step "结构验证（linux bundle）"
BUNDLE_ARCH="$(manifest_field arch)"
if [ "$BUNDLE_ARCH" = "local" ]; then
	printf '  跳过：当前是 --arch local 自测包（原生换血/rg-fd 只在 linux 包里存在）\n'
else
	STRUCT_HOME="$WORK/structural-home"
	rm -rf "$STRUCT_HOME"
	mkdir -p "$STRUCT_HOME"
	# 在 macOS 上装 linux 包：跳过探针（ELF 无法在 macOS 执行），只看落位与清理
	if (cd "$WORK" && HOME="$STRUCT_HOME" bash "$INSTALL_SH" "$BUNDLE" \
		--allow-arch-mismatch --no-probe) >"$WORK/install-structural.log" 2>&1; then
		ok "linux bundle 结构安装退出码 0"
	else
		bad "linux bundle 结构安装退出码 0" "见 $WORK/install-structural.log"
	fi
	SAGENT="$STRUCT_HOME/.pi/agent"
	assert_eq "$(find "$SAGENT" -type d -name '*-darwin-*' 2>/dev/null | wc -l | tr -d ' ')" "0" "目标机不再残留任何 *-darwin-* 目录"
	assert_eq "$(ls "$SAGENT/node_modules/@typescript" 2>/dev/null | grep -c 'typescript-linux-x64')" "1" "typescript 已换成 linux 变体（静态链接）"
	assert_file "$SAGENT/npm/node_modules/@img/sharp-linux-x64/package.json" "sharp linux 变体已落位"
	assert_file "$SAGENT/bin/rg" "rg 已安装"
	assert_file "$SAGENT/bin/fd" "fd 已安装"
	assert_eq "$(head -c 4 "$SAGENT/bin/rg" | od -An -tx1 | tr -d ' \n')" "7f454c46" "rg 是 Linux ELF（不是 macOS 二进制）"
	if grep -q "glibc" "$WORK/install-structural.log"; then
		ok "安装日志包含 glibc 兼容性预检"
	else
		bad "安装日志包含 glibc 兼容性预检"
	fi
fi

# ── 6. 真实容器（可选，需要本地已有镜像） ──────────────────────────
step "真实 Linux 容器（可选）"
if [ "$TRY_DOCKER" -eq 0 ]; then
	printf '  跳过：未加 --docker\n'
elif ! command -v docker >/dev/null 2>&1; then
	printf '  跳过：没有 docker\n'
elif ! docker image inspect node:22-bullseye >/dev/null 2>&1; then
	printf '  跳过：本地没有 node:22-bullseye 镜像（拉取需要能连上 registry）\n'
else
	printf '  提示：真实容器验证请执行 docs/offline-deployment.md「目标机仿真」一节\n'
fi

# ── 汇总 ────────────────────────────────────────────────────────────
step "汇总"
printf '  PASS %s / FAIL %s\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] || printf '  失败项：%b\n' "$FAILED_NAMES"
if [ "$KEEP" -eq 0 ] && [ "$FAIL" -eq 0 ]; then
	rm -rf "$WORK"
	printf '  沙箱已清理（--keep 可保留）\n'
else
	printf '  沙箱保留：%s\n' "$WORK"
	printf '  清理：rm -rf %s\n' "$WORK"
fi
[ "$FAIL" -eq 0 ] || exit 1
