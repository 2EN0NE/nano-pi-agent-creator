#!/usr/bin/env node
/**
 * 插件安装设计门禁（SPEC-0002 C15 / ADR-0137 D1·D6·D13）
 *
 * 判「一个分发单元能不能被单独取走并在离线机上自证依赖」，全部在**源侧**判定，
 * 不需要产物、不需要目标机。六组判据：
 *
 *   1. 身份  — manifest 完整（name / semver version / pi.extensions），不是 private，
 *              入口不指向不存在的 dist/（历史残留），宿主提供的包不得写进 `dependencies`
 *              （pi 会告警、且物化器会把它当普通依赖拷进单元 `node_modules` 造出重复运行时
 *              模块；应写 `peerDependencies`，devDependencies 供类型检查不受限）。
 *   2. 边界  — 源码 import 不得逃出单元目录（跨扩展共享只能走 `@zenone/*` 包名）。
 *   3. 闭包  — 源码引用的每个 `@zenone/*` 都必须在本仓解析到（防幽灵依赖）。
 *   4. 可副本化 — 会被拷进宿主 `node_modules` 的库必须显式声明 `piCopySafe`（D13）。
 *   5. 资源声明 — 插件自带的 skills / prompts 必须声明在 `pi.skills` / `pi.prompts`
 *              （ADR-0164），且目录、frontmatter、命名与撞名合规；否则包以字符串源
 *              安装时资源静默不加载。运行期贡献式（`resources_discover`，ADR-0042 D4）
 *              同样必须显式写 `[]`——门禁不做任何字符串豁免。
 *   6. 命令面撞名 — prompt 模板（`/<stem>`）与扩展 `registerCommand`、内建 `/` 命令
 *              共用同一个命名面（pi 不互检，同名时展开顺序决定生效者）；动态拼接
 *              的命令名静态判不了，只 warn。
 *   7. 多命令同前缀 — 同一扩展注册 ≥2 条顶层命令时，须存在主命令 P（P 本身是该扩展注册
 *              的命令之一），其余命令必须是 P 或 P-*（ADR-0191）；存量异前缀扩展按
 *              `(扩展标识, 命令名)` 逐条精确登记白名单，新增未登记异前缀命令仍报 error。
 *
 * 单元发现与闭包计算复用物化器（D11：闭包只有一份实现），本文件不另写扫描。
 *
 * 用法：
 *   node scripts/check-plugin-design.mjs              # 报告模式（exit 0）
 *   node scripts/check-plugin-design.mjs --error      # 阻塞模式（有 error 即 exit 1）
 *   node scripts/check-plugin-design.mjs --strict     # 连 warn 一起阻塞
 *   node scripts/check-plugin-design.mjs --root=<dir> # 换个仓根（门禁自测用）
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parseFrontmatter } from '@earendil-works/pi-coding-agent';
import {
	listBundledPrompts,
	listBundledSkills,
	readBundledDeclarations,
} from './lib/bundled-resources.mjs';
import { discoverUnits, isVersion, libraryClosure } from './lib/materialize.mjs';

const rootArg = process.argv.find((a) => a.startsWith('--root='));
const REPO_ROOT = rootArg
	? rootArg.slice('--root='.length)
	: fileURLToPath(new URL('../', import.meta.url));
const SOURCE_RE = /\.(?:ts|tsx|js|mjs|cjs)$/;
// 宿主（pi）自己装载的包：扩展 loader 会把它们别名到宿主那一份，扩展包里再带一份副本就是
// 同一进程里的重复运行时模块。与 pi 的 HOST_PROVIDED_EXTENSION_PACKAGES 同源（1.12.0）。
const HOST_PROVIDED_PACKAGES = new Set([
	'@earendil-works/pi-agent-core',
	'@earendil-works/pi-ai',
	'@earendil-works/pi-coding-agent',
	'@earendil-works/pi-tui',
	'@mariozechner/pi-agent-core',
	'@mariozechner/pi-ai',
	'@mariozechner/pi-coding-agent',
	'@mariozechner/pi-tui',
	'@sinclair/typebox',
	'typebox',
]);
const IMPORT_RE = /(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g;
const SKIP_DIRS = new Set(['node_modules', '.git']);
// 逐字节外部快照（ADR-0170 D1）：上游自带的测试夹具里含**反例字符串**（如模拟跨层 import
// 的夹具文本），用本仓的边界正则判会恒假红；改写快照又会破坏 `diff -r` 同步通道。
// 想排除一棵子树时登记在这里（与 scripts/lib/doc-scan.ts 的 SCAN_EXCLUDED_PREFIXES 同型）。
const VENDORED_EXCLUDED_PREFIXES = [
	resolve(REPO_ROOT, 'extensions/auto/pi-model-router/upstream') + sep,
];

const findings = [];
const add = (tier, unit, rule, message) => findings.push({ tier, unit, rule, message });

function walk(dir, out = []) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
		const path = resolve(dir, entry.name);
		if (entry.isDirectory()) walk(path, out);
		else if (SOURCE_RE.test(entry.name)) out.push(path);
	}
	return out;
}

const escapesUnit = (unitDir, file, spec) => {
	const target = resolve(dirname(file), spec);
	const rel = relative(unitDir, target);
	return rel === '..' || rel.startsWith(`..${sep}`);
};

const units = discoverUnits(REPO_ROOT);

for (const unit of units) {
	const unitDir = unit.dir;
	const manifestPath = resolve(unitDir, 'package.json');
	const hasManifest = (() => {
		try {
			return statSync(manifestPath).isFile();
		} catch {
			return false;
		}
	})();

	// ── 1. 身份 ──────────────────────────────────────────────
	if (unit.kind === 'extension') {
		if (!hasManifest) {
			add('error', unit.id, 'manifest-missing', '扩展目录没有 package.json');
			continue;
		}
		const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'));
		if (typeof pkg.name !== 'string' || !pkg.name)
			add('error', unit.id, 'manifest-name', '缺 name');
		if (!isVersion(pkg.version))
			add(
				'error',
				unit.id,
				'manifest-version',
				`version 必须是 semver（收到 ${JSON.stringify(pkg.version)}）`,
			);
		if (pkg.private === true)
			add('error', unit.id, 'manifest-private', 'private: true 的包不可分发');
		const entries = pkg.pi?.extensions;
		if (!Array.isArray(entries))
			add('error', unit.id, 'manifest-pi', 'pi.extensions 必须是数组（纯库用空数组）');
		else if (entries.some((e) => typeof e !== 'string'))
			add('error', unit.id, 'manifest-pi', 'pi.extensions 的元素必须是字符串路径');
		else if (entries.some((e) => /(?:^|\/)dist\//.test(e)))
			add(
				'error',
				unit.id,
				'manifest-dist',
				'入口指向 dist/（本仓不产出编译产物，jiti 直接加载源码）',
			);

		for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
			for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
				if (typeof spec === 'string' && spec.startsWith('file:'))
					add(
						'error',
						unit.id,
						'manifest-file-dep',
						`${field}.${name} 用了 file:（跨机必然断链）`,
					);
			}
		}

		// 宿主包进 dependencies/optionalDependencies → 物化器会把它拷进单元 node_modules，
		// 与宿主那份并存（pi 启动时也会对这份 package.json 报 Extension issues 告警）。
		for (const field of ['dependencies', 'optionalDependencies']) {
			for (const name of Object.keys(pkg[field] ?? {}).sort()) {
				if (!HOST_PROVIDED_PACKAGES.has(name)) continue;
				add(
					'error',
					unit.id,
					'manifest-host-dep',
					`${field}.${name} 是宿主提供的包（改用 peerDependencies，要类型就放 devDependencies）`,
				);
			}
		}
	}

	// ── 2. 边界 + 4. 观察面提示 ───────────────────────────────
	const files = (() => {
		try {
			return walk(unitDir);
		} catch {
			return [];
		}
	})();
	for (const file of files) {
		if (VENDORED_EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix))) continue;
		const text = readFileSync(file, 'utf8');
		const rel = relative(REPO_ROOT, file);
		for (const match of text.matchAll(IMPORT_RE)) {
			const spec = match[1];
			if (spec.startsWith('.') && escapesUnit(unitDir, file, spec))
				add(
					'error',
					unit.id,
					'boundary-relative',
					`${rel} 以相对路径逃出单元目录：${spec}`,
				);
		}
		if (/readdirSync\([^)]*extensions['"`]/.test(text) && !text.includes('packages'))
			add(
				'warn',
				unit.id,
				'observer-single-source',
				`${rel} 直接扫 extensions/ 目录但不覆盖 settings.packages（迁移到包布局后会少报）`,
			);
	}

	// ── 3. 闭包 ──────────────────────────────────────────────
	const { missing } = libraryClosure(units, [unit]);
	for (const item of missing)
		add('error', unit.id, 'closure-unresolved', `引用了本仓不存在的包：${item}`);
}

// ── 4. 可副本化：会被拷进宿主 node_modules 的库必须显式声明 ──
// 幽灵依赖由上面的 closure-unresolved 报出（libraryClosure 只在解析成功时才收集），
// 这里不需要再判一次「本仓没有对应包」——那会是永远不触发的死代码。
const libraries = new Map();
for (const unit of units)
	for (const [name, lib] of libraryClosure(units, [unit]).libraries) libraries.set(name, lib);
for (const [name, unit] of libraries) {
	const manifestPath = resolve(unit.dir, 'package.json');
	let pkg = {};
	try {
		pkg = JSON.parse(readFileSync(manifestPath, 'utf8'));
	} catch {
		/* 已在身份组报过 */
	}
	if (pkg.piCopySafe !== true)
		add(
			'error',
			unit.id,
			'copy-unsafe',
			`${name} 会被拷进宿主 node_modules，但未声明 piCopySafe: true（ADR-0137 D13）`,
		);
}

// ── 5. 资源声明（ADR-0164）：插件自带 skills / prompts ──────
const PROMPT_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const isDir = (path) => {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
};
const frontmatterOf = (file) => {
	try {
		const { frontmatter } = parseFrontmatter(readFileSync(file, 'utf8'));
		return frontmatter && typeof frontmatter === 'object' ? frontmatter : {};
	} catch (cause) {
		return { __error: cause.message };
	}
};
const owners = { skills: new Map(), prompts: new Map() };
const claim = (kind, name, owner) => {
	const previous = owners[kind].get(name);
	if (previous === undefined) owners[kind].set(name, owner);
	else if (previous === owner)
		add(
			'error',
			owner,
			'resource-name-conflict',
			`${kind} '${name}' 在 ${owner} 内有多个不同路径同名（发现实现已按路径去重，这里是真实重名）`,
		);
	else add('error', owner, 'resource-name-conflict', `${kind} '${name}' 与 ${previous} 重名`);
};
// 顶层 skills/（已由 discoverSkillUnits 产出）与 prompts/
for (const unit of units) if (unit.kind === 'skill') claim('skills', unit.id, '顶层 skills/');
const promptsDir = resolve(REPO_ROOT, 'prompts');
if (existsSync(promptsDir))
	for (const entry of readdirSync(promptsDir)) claim('prompts', entry, '顶层 prompts/');

// ── 6. 命令面撞名（ADR-0164 D6）：`/` 命名面共享，pi 不互检 ──
// 内建命令名从 pi 自身模块读（从脚本所在仓的 node_modules 解析，夹具仓也能拿到）。
const SCRIPT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const BUILTIN_COMMANDS_MODULE = resolve(
	SCRIPT_ROOT,
	'node_modules/@earendil-works/pi-coding-agent/dist/core/slash-commands.js',
);
const commandOwners = new Map();
try {
	const { BUILTIN_SLASH_COMMANDS } = await import(pathToFileURL(BUILTIN_COMMANDS_MODULE).href);
	if (!Array.isArray(BUILTIN_SLASH_COMMANDS))
		throw new Error('模块未导出 BUILTIN_SLASH_COMMANDS 数组');
	for (const cmd of BUILTIN_SLASH_COMMANDS) commandOwners.set(cmd.name, '内建命令');
} catch (error) {
	// ADR-0164 D6 允许降级为「只比扩展命令」，但降级必须可观测：pi 是内部 dist 路径，
	// 升级改名时整条「与内建命令撞名」判据会消失，不打印 warn 就等于静默失效。
	add(
		'warn',
		'全局',
		'builtin-commands-unavailable',
		`读不到内建命令名（${BUILTIN_COMMANDS_MODULE}: ${error.message}），本次只比扩展 registerCommand 的命令名`,
	);
}
const COMMAND_CALL_RE = /registerCommand\(/g;
/**
 * 取一次 `registerCommand(...)` 调用的命令名：只认选项对象**顶层**的字面 `name:`
 *（或首位字符串字面量），嵌套对象（handler 里的 `{ name: 'x' }` 之类）不算——
 * 否则会在 commandOwners 里制造假命令名，导致误报 command-name-conflict。
 * 判不了返回 undefined（调用方计入 unresolved）。
 */
function commandNameAt(text, start) {
	let i = start + 'registerCommand('.length;
	while (i < text.length && /\s/.test(text[i])) i++;
	if (text[i] === "'" || text[i] === '"') {
		const literal = /^(['"])([^'"]+)\1/.exec(text.slice(i, i + 200));
		return literal?.[2];
	}
	if (text[i] !== '{') return undefined;
	let depth = 0;
	let quote;
	let flat = '';
	for (; i < text.length; i++) {
		const ch = text[i];
		if (quote !== undefined) {
			if (ch === '\\') i++;
			else if (ch === quote) quote = undefined;
			if (depth === 1) flat += ch;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === '`') {
			quote = ch;
			if (depth === 1) flat += ch;
		} else if (ch === '{') {
			depth++;
			if (depth === 1) flat += ch;
		} else if (ch === '}') {
			if (--depth === 0) break;
		} else if (depth === 1) {
			flat += ch;
		}
	}
	if (depth !== 0) return undefined; // 对象字面量没闭合：交给 unresolved
	return /(?:^|[,{\s])name\s*:\s*['"]([^'"]+)['"]/.exec(flat)?.[1];
}
const unitCommands = new Map();
for (const unit of units) {
	if (unit.kind !== 'extension') continue;
	for (const file of walk(unit.dir)) {
		// 测试/fixtures 里的 registerCommand 是夹具/桩，不算真实命令面
		const rel = relative(unit.dir, file).split(sep).join('/');
		if (/(^|\/)(test|tests|fixtures)\//.test(rel) || /\.test\./.test(rel)) continue;
		const text = readFileSync(file, 'utf8');
		let unresolved = 0;
		for (const call of text.matchAll(COMMAND_CALL_RE)) {
			const name = commandNameAt(text, call.index);
			if (name === undefined) {
				unresolved++;
				continue;
			}
			const commandsOfUnit = unitCommands.get(unit.id) ?? new Set();
			commandsOfUnit.add(name);
			unitCommands.set(unit.id, commandsOfUnit);
			const previous = commandOwners.get(name);
			if (previous === undefined) commandOwners.set(name, unit.id);
			else if (previous !== unit.id)
				add(
					'error',
					unit.id,
					'command-name-conflict',
					`命令 '${name}' 与 ${previous} 重名（共用 / 命名面）`,
				);
		}
		if (unresolved > 0)
			add(
				'warn',
				unit.id,
				'command-name-unresolved',
				`${relative(REPO_ROOT, file)} 有 ${unresolved} 个动态命令名，静态判定跳过`,
			);
	}
}

// ── 7. 多顶层命令同前缀（ADR-0191）：≥2 条命令须共享主命令 P（P 或 P-*） ──
// 存量异前缀扩展按 (扩展标识, 命令名) 逐条精确登记；白名单只豁免已登记命名的存量条目，
// 向存量扩展新增未登记异前缀命令仍被 error 拦住（只允许挂到已登记主命令的 'P-*' 下）。
const MULTI_COMMAND_PREFIX_LEGACY = {
	files: new Set(['changes', 'diff', 'files']),
	'custom-compaction': new Set([
		'custom-compact',
		'custom-compaction-rule',
		'custom-compaction-setting',
	]),
	'pi-rewind': new Set(['checkpoint', 'rewind']),
	preset: new Set(['commands', 'mode', 'preset', 'prompt', 'skills', 'tools']),
	'pi-session-tree': new Set(['custom-session-tree', 'label', 'tree-stats']),
};
const sharesMainPrefix = (name, prefix) => name === prefix || name.startsWith(`${prefix}-`);

for (const [unitId, names] of unitCommands) {
	const list = [...names].sort();
	if (list.length < 2) continue;
	const legacy = MULTI_COMMAND_PREFIX_LEGACY[unitId];
	if (legacy) {
		const allowedPrefixes = list.filter((name) => legacy.has(name));
		for (const name of list) {
			if (legacy.has(name)) continue;
			const extendsLegacy = allowedPrefixes.some((prefix) => name.startsWith(`${prefix}-`));
			if (!extendsLegacy) {
				add(
					'error',
					unitId,
					'command-prefix-mismatch',
					`命令 '${name}' 未登记在存量白名单，且不以任何已登记命令的 '<主命令>-' 前缀开头（新增命令须共享同前缀，或另立 ADR 修订白名单）`,
				);
			}
		}
		continue;
	}
	const hasValidMain = list.some((prefix) =>
		list.every((name) => sharesMainPrefix(name, prefix)),
	);
	if (!hasValidMain) {
		add(
			'error',
			unitId,
			'command-prefix-mismatch',
			`多顶层命令须共享同一主命令前缀（形如 /main 与 /main-end）：当前命令 [${list.join(', ')}] 找不到满足全部命令的主命令 P（c === P 或 c 以 'P-' 开头）；合并为 /main <子命令> 或统一改名为同前缀`,
		);
	}
}

for (const unit of units) {
	if (unit.kind !== 'extension') continue;
	let declared;
	try {
		declared = readBundledDeclarations(unit.dir);
	} catch (error) {
		add('error', unit.id, 'resources-declaration', error.message);
		continue;
	}
	// 声明是唯一形态：有目录就必须声明，运行期贡献式（ADR-0042 D4，如 org）
	// 写 `"pi.<kind>": []` 显式关闭。不设 `resources_discover` 字符串豁免——
	// 子串匹配会被注释/日志绕过，判不出真实形态。
	for (const kind of ['skills', 'prompts']) {
		if (declared[kind] === undefined && isDir(resolve(unit.dir, kind))) {
			add(
				'error',
				unit.id,
				'resources-undeclared',
				`存在 ${kind}/ 目录但未声明 pi.${kind}（字符串源包会静默不加载；运行期贡献式请显式写 "${kind}": []）`,
			);
			continue;
		}
		const items =
			kind === 'skills' ? listBundledSkills(unit.dir) : listBundledPrompts(unit.dir);
		if (declared[kind]?.length && items.length === 0)
			add(
				'error',
				unit.id,
				'resources-declared-empty',
				`pi.${kind} 声明了 ${JSON.stringify(declared[kind])} 但找不到任何${kind === 'skills' ? '含 SKILL.md 的目录' : ' .md 文件'}`,
			);
		for (const item of items) {
			claim(kind, item.name, unit.id);
			if (kind === 'skills') {
				const fm = frontmatterOf(join(item.path, 'SKILL.md'));
				if (fm.__error)
					add(
						'error',
						unit.id,
						'skill-frontmatter',
						`${item.name}/SKILL.md frontmatter 解析失败：${fm.__error}`,
					);
				else if (!fm.name || !fm.description)
					add(
						'error',
						unit.id,
						'skill-frontmatter',
						`${item.name}/SKILL.md frontmatter 缺 name 或 description`,
					);
			} else {
				const stem = item.name.slice(0, -3);
				if (!PROMPT_NAME_RE.test(stem))
					add(
						'error',
						unit.id,
						'prompt-filename',
						`${item.name} 命令名必须是 kebab-case（^[a-z0-9][a-z0-9-]*$）`,
					);
				const commandOwner = commandOwners.get(stem);
				if (commandOwner !== undefined)
					add(
						'error',
						unit.id,
						'prompt-command-collision',
						`prompt 命令 /${stem} 与 ${commandOwner} 撞名（共用 / 命名面，pi 不互检）`,
					);
				const fm = frontmatterOf(item.path);
				if (fm.__error)
					add(
						'warn',
						unit.id,
						'prompt-description',
						`${item.name} frontmatter 解析失败：${fm.__error}`,
					);
				else if (!fm.description)
					add(
						'warn',
						unit.id,
						'prompt-description',
						`${item.name} 缺 frontmatter description`,
					);
			}
		}
	}
}

// ── 输出 ────────────────────────────────────────────────────
const errors = findings.filter((f) => f.tier === 'error');
const warns = findings.filter((f) => f.tier === 'warn');
const strict = process.argv.includes('--strict');
const blocking = process.argv.includes('--error') || strict;

console.log(
	`插件安装设计：${units.length} 个单元（扩展 ${units.filter((u) => u.kind === 'extension').length} / 技能 ${units.filter((u) => u.kind === 'skill').length}），被拷贝的库 ${libraries.size} 个`,
);
for (const f of findings)
	console.log(`  ${f.tier === 'error' ? '✖' : '⚠'} [${f.rule}] ${f.unit}: ${f.message}`);
if (!findings.length) console.log('  ✓ 无违规');

if (errors.length || (strict && warns.length)) {
	if (blocking) process.exit(1);
	console.log(
		`\n报告模式：${errors.length} 个 error / ${warns.length} 个 warn 未阻塞（加 --error 阻塞）`,
	);
} else if (warns.length) {
	console.log(`\n仅 ${warns.length} 个 warn`);
}
