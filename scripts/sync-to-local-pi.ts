#!/usr/bin/env node

/**
 * sync-to-local-pi.ts — Profile-driven sync tool for pi.dev resources.
 *
 * Reads a YAML config (sync-profiles.yaml), selects a profile, and syncs
 * the specified extensions/skills/themes/prompts from the project source
 * directories to a target directory (e.g. .pi/ or ~/.pi/agent/).
 *
 * Features:
 *  - Config-driven profiles (YAML, project + global merge)
 *  - Selective include with per-type exclude support
 *  - Incremental sync (mtime + size comparison)
 *  - Automatic npm install detection for packages with dependencies
 *  - Append log with timestamps
 *  - Dry-run mode
 *
 * Usage:
 *   npx tsx scripts/sync-to-local-pi.ts [options]
 *
 * Options:
 *   --profile <name>   Sync only the named profile
 *   --all              Sync all defined profiles
 *   --dry-run          Preview only, no writes
 *   --config <path>    Path to YAML config (default: ./scripts/sync-profiles.yaml)
 *   -h, --help         Show help
 */

import {
	readFileSync,
	existsSync,
	mkdirSync,
	lstatSync,
	statSync,
	cpSync,
	rmSync,
	appendFileSync,
	readdirSync,
	realpathSync,
	mkdtempSync,
	renameSync,
	type Dirent,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename, resolve, isAbsolute, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';
import { isNpmPackageDir } from './lib/utils.js';
import {
	findPairwiseOverlaps,
	selectFromInventory,
	scanExtensionsRecursively,
} from './lib/sync-scan.js';
import { PackageManager } from './lib/package-manager.js';
import type { LinkReconcileSummary } from './lib/package-manager.js';
import { BridgeBuilder } from './lib/bridge-builder.js';
import { listBundledPrompts, listBundledSkills } from './lib/bundled-resources.mjs';
import {
	distributionScopeNote,
	distributionScopes,
	extensionInstallId,
	flatPackageConflicts,
	explicitAssetReferences,
	legacyDisableRules,
	materialize,
	readJson,
} from './lib/materialize.mjs';
import {
	classifyDeletionCandidates,
	computeDeletionDecision,
	collectConfigResetCandidates,
	interactiveMultiSelect,
	resetConfigProfiles,
	findExtensionFormConflicts,
	type ConfigResetCandidate,
} from './lib/sync-prune.js';

// ══════════════════════════════════════════════════════════════════════════════
// Constants
// ══════════════════════════════════════════════════════════════════════════════

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(SCRIPT_DIR, '..');
const DEFAULT_CONFIG_PATH = join(SCRIPT_DIR, 'sync-profiles.yaml');
const GLOBAL_CONFIG_PATH = join(homedir(), '.pi', 'agent', 'sync-profiles.yaml');
const LOG_FILE = join(SCRIPT_DIR, 'sync-to-local-pi.log');

// Supported resource types (matching pi.dev resource directory names)
const RESOURCE_TYPES = ['extensions', 'skills', 'themes', 'prompts'] as const;
type ResourceType = (typeof RESOURCE_TYPES)[number];

/** 每种资源类型对应的 CLI 名称过滤参数（只用于报错信息，让用户知道该改哪个参数）。 */
const TYPE_FLAG: Record<ResourceType, string> = {
	extensions: '--ext',
	skills: '--skill',
	themes: '--theme',
	prompts: '--prompt',
};

/**
 * 用户配置/用法错误：main 捕获后按 `Error: <msg>` + exit 1 处理，不打堆栈。
 * 与真正的内部异常（`Fatal error` + 堆栈）区分开，避免把「配置写错了」显示成崩溃。
 */
class SyncConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'SyncConfigError';
	}
}

// ── 外部资源保护名单 ──
// 目标目录中可能存在由第三方工具（如 herdr）直接安装的文件，不属于本仓库
// sync 源。--purge 清理 stale 时须跳过这些文件，避免误删用户手动安装的集成。
// key = 资源类型，value = 资源名（不带扩展名）。
const PROTECTED_EXTERNAL: Partial<Record<ResourceType, Set<string>>> = {
	extensions: new Set([
		'herdr-agent-state', // herdr 集成（herdr integration install pi）
	]),
};

// ══════════════════════════════════════════════════════════════════════════════
// Types
// ══════════════════════════════════════════════════════════════════════════════

interface ProfileConfig {
	description?: string;
	target: string; // target directory (relative to project root or absolute)
	// 四个资源类型均可省略：**省略 = 本 profile 不接管这类资产**（既不新增也不剪枝）。
	// 显式 `[]` = 有效集合为空（严格剪枝会删除目标里本仓管理的该类资产）；`'*'` = 全量。
	// 这是不可逆操作的边界，故省略与 `[]` 语义必须分开，且 `null` / 非数组一律快速失败。
	extensions?: string[] | '*';
	skills?: string[] | '*';
	themes?: string[] | '*';
	prompts?: string[] | '*';
	exclude?: Partial<Record<ResourceType, string[]>>;
	// Extensions listed in npmBuild are treated as npm-style packages:
	// they get npm install + npm run build, and an index.ts bridge is
	// created pointing to dist/index.js for Pi auto-discovery.
	npmBuild?: string[];
}

interface SyncProfilesConfig {
	profiles: Record<string, ProfileConfig>;
	/**
	 * 墓碑清单：本仓库曾管理、现已下架/内嵌（名字从源清单消失）的资产名，按资源类型分组。
	 * 目标里残留的同名副本会被当作「受管资产」纳入严格剪枝删除，否则按「第三方资产」永久保留
	 * → 与内嵌后重新注册的同名资产重复（扩展：`tools:1`/`tools:2` 重名；技能：pi 启动的
	 * name collision 警告）。
	 * 成因与逐项理由见 sync-profiles.yaml 末尾的 `retiredAssets` 注释。
	 */
	retiredAssets?: Partial<Record<ResourceType, string[]>>;
	/** @deprecated 等价于 `retiredAssets.extensions`；读入时自动映射并告警一次。 */
	retired?: string[];
}

interface ResolvedResource {
	type: ResourceType;
	name: string;
	sourcePath: string; // absolute path in source project
	targetPath: string; // absolute path in target directory
	isDirectory: boolean; // true for dir-based extensions, skills, etc.
	/** 来自扩展声明的内嵌资源（ADR-0164）：包布局下随包落盘，不得再平铺到 <target>/ */
	embedded?: boolean;
}

type SyncAction = 'NEW' | 'UPDATE' | 'SKIP';

// (SyncLogEntry type removed — unused; log entries are written directly)

// ══════════════════════════════════════════════════════════════════════════════
// CLI Argument Parsing
// ══════════════════════════════════════════════════════════════════════════════

interface CLIOptions {
	profile: string | null;
	all: boolean;
	dryRun: boolean;
	config: string;
	// Inline mode args
	inline: boolean;
	inlineExtensions: string[];
	inlineSkills: string[];
	inlineThemes: string[];
	inlinePrompts: string[];
	inlineTarget: string | null;
	purge: boolean;
	/** 落盘形态：flat（旧，平铺拷贝）| package（自包含包 + catalog，ADR-0137） */
	layout: 'flat' | 'package';
}

function parseArgs(): CLIOptions {
	const args = process.argv.slice(2);
	const opts: CLIOptions = {
		profile: null,
		all: false,
		dryRun: false,
		config: DEFAULT_CONFIG_PATH,
		inline: false,
		inlineExtensions: [],
		inlineSkills: [],
		inlineThemes: [],
		inlinePrompts: [],
		inlineTarget: null,
		purge: false,
		layout: 'package',
	};

	for (let i = 0; i < args.length; i++) {
		switch (args[i]) {
			case '--profile':
			case '-p':
				opts.profile = args[++i] ?? null;
				break;
			case '--all':
			case '-a':
				opts.all = true;
				break;
			case '--dry-run':
			case '-n':
				opts.dryRun = true;
				break;
			case '--config':
			case '-c':
				opts.config = args[++i] ?? DEFAULT_CONFIG_PATH;
				break;
			case '--ext':
			case '--extension':
				opts.inlineExtensions.push(args[++i] ?? '');
				break;
			case '--skill':
				opts.inlineSkills.push(args[++i] ?? '');
				break;
			case '--theme':
				opts.inlineThemes.push(args[++i] ?? '');
				break;
			case '--prompt':
				opts.inlinePrompts.push(args[++i] ?? '');
				break;
			case '--target':
			case '-t':
				opts.inlineTarget = args[++i] ?? null;
				if (opts.inlineTarget) opts.inline = true;
				break;
			case '--layout':
			case '-l': {
				const v = args[++i] ?? '';
				if (v !== 'flat' && v !== 'package') {
					console.error(`✖ --layout 只接受 flat | package（收到 ${JSON.stringify(v)}）`);
					process.exit(1);
				}
				opts.layout = v;
				break;
			}
			case '--purge':
				opts.purge = true;
				break;
			case '-h':
			case '--help':
				printHelp();
				process.exit(0);
				break;
			default:
				console.error(`Unknown argument: ${args[i]}`);
				printHelp();
				process.exit(1);
		}
	}

	return opts;
}

/**
 * 从 CLI 收集的「名称过滤」（--ext/--skill/--theme/--prompt）：
 * - 同时给了 `--target` → inline 模式，这组名字就是**要同步的清单**；
 * - 只给 `--profile` → profile 模式，这组名字是**该 profile 内的白名单过滤**。
 */
function buildNameFilter(opts: CLIOptions): Partial<Record<ResourceType, string[]>> {
	return {
		extensions: opts.inlineExtensions,
		skills: opts.inlineSkills,
		themes: opts.inlineThemes,
		prompts: opts.inlinePrompts,
	};
}

/** 是否指定了名称过滤（任一类型非空）。 */
function hasNameFilter(opts: CLIOptions): boolean {
	return Object.values(buildNameFilter(opts)).some((v) => v.length > 0);
}

function printHelp(): void {
	console.log(`Usage: npx tsx scripts/sync-to-local-pi.ts [options]

Profile-driven sync tool for pi.dev resources.

MODES (choose one):
  Profile mode:             --profile <name>  (single)  or  default (all profiles)
  Inline mode:              --ext <name> --target <dir>  (and/or --skill, --theme, --prompt)

Options:
  --profile <name>   -p   Sync only the named profile
  --all              -a   Sync all defined profiles (default when no --profile)
  --dry-run          -n   Preview only, no writes
  --config <path>    -c   Path to YAML config (default: scripts/sync-profiles.yaml)
  --layout <layout>  -l   package (default; self-contained) or flat (legacy; no --purge)

Resource selection:
  --ext <name>            Extension name (repeatable)
  --skill <name>          Skill name (repeatable)
  --theme <name>          Theme name (repeatable)
  --prompt <name>         Prompt name (repeatable)
  --target <dir>     -t   Target directory (switches to inline mode)

  These selectors mean two different things depending on whether --target is given:
    * with --target   → inline mode: only the named items are synced to <dir>
    * with --profile  → profile mode: WHITELIST filter inside that profile — only the
                        named items sync, other resource types are skipped entirely,
                        and stale pruning is disabled (never delete unnamed assets)
  --purge                DELETE target files not covered by this sync (mirror mode)

  -h, --help              Show this help

NOTE:
  Deletion by mode (ADR-0037):
    - profile mode    default prune: deletes "managed" assets (names known to this
                      repo, incl. "retired" tombstone residue in sync-profiles.yaml)
                      that are absent from the profile's effective set; third-party
                      assets are kept.
    - inline mode     never deletes (incremental copy only).
    - --purge         full mirror: also deletes third-party assets (WARN).

  Syncing to the real user dir (~/.pi/agent) is allowed in all three forms:
    * whole profile:  --profile user-install
    * single plugin:  --profile user-install --ext <name>   (no stale pruning)
    * single plugin:  --ext <name> --target ~/.pi/agent     (inline, no deletion)
  --purge is still hard-blocked against ~/.pi and ~/.pi/agent: it recursively
  deletes everything not in the current sync, which would destroy the real
  user dir.

  Prefer --profile over --target when syncing to ~/.pi/agent, and use an
  isolated dir like ./.pi/test for inline tests.

Examples:
  npx tsx scripts/sync-to-local-pi.ts                     # all profiles (default)
  npx tsx scripts/sync-to-local-pi.ts --profile user-install  # single profile
  npx tsx scripts/sync-to-local-pi.ts --profile user-install --ext permission-gate  # 只同步一个插件到用户级
  npx tsx scripts/sync-to-local-pi.ts --dry-run               # preview all profiles
  npx tsx scripts/sync-to-local-pi.ts --ext sandbox --target ./.pi/test
  npx tsx scripts/sync-to-local-pi.ts --ext sandbox --ext pi-logger --target ./.pi/test --purge
`);
}

// ══════════════════════════════════════════════════════════════════════════════
// Logging
// ══════════════════════════════════════════════════════════════════════════════

function writeLog(level: 'INFO' | 'WARN' | 'ERROR', message: string): void {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, '0');
	const offset = -now.getTimezoneOffset();
	const offsetSign = offset >= 0 ? '+' : '-';
	const offsetHours = pad(Math.floor(Math.abs(offset) / 60));
	const offsetMins = pad(Math.abs(offset) % 60);
	const timestamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${String(now.getMilliseconds()).padStart(3, '0')}${offsetSign}${offsetHours}:${offsetMins}`;
	const line = `[${timestamp}] [${level}] ${message}\n`;

	// Always write to log file (create dir if needed)
	try {
		const dir = dirname(LOG_FILE);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
		appendFileSync(LOG_FILE, line, 'utf8');
	} catch (err) {
		console.error(`Failed to write log: ${err}`);
	}

	// Also print to console (with color for dry-run/warn/error)
	if (level === 'ERROR') {
		console.error(`  ${level}: ${message}`);
	} else if (level === 'WARN') {
		console.warn(`  ${level}: ${message}`);
	} else if (level === 'INFO') {
		console.log(`  ${level}: ${message}`);
	}
}

// ══════════════════════════════════════════════════════════════════════════════
// Config Loading (project + global merge, project takes precedence)
// ══════════════════════════════════════════════════════════════════════════════

/**
 * 按资源类型 union 墓碑清单（global + project 两份都要生效，不互相覆盖）。
 * 旧键 `retired: string[]` 只在 extensions 维生效（兼容映射）。
 */
function mergeRetiredAssets(
	base: Partial<Record<ResourceType, string[]>> | undefined,
	overlay: Partial<Record<ResourceType, string[]>> | undefined,
	legacy: { base?: string[]; overlay?: string[] } = {},
): Partial<Record<ResourceType, string[]>> {
	const out: Partial<Record<ResourceType, string[]>> = {};
	for (const t of RESOURCE_TYPES) {
		const names = [
			...(base?.[t] ?? []),
			...(overlay?.[t] ?? []),
			...(t === 'extensions' ? [...(legacy.base ?? []), ...(legacy.overlay ?? [])] : []),
		];
		if (names.length > 0) out[t] = names;
	}
	return out;
}

function loadConfig(configPath: string): SyncProfilesConfig {
	let merged: SyncProfilesConfig = { profiles: {} };

	// 1. Load global config (~/.pi/agent/sync-profiles.yaml)
	if (existsSync(GLOBAL_CONFIG_PATH)) {
		try {
			const raw = readFileSync(GLOBAL_CONFIG_PATH, 'utf8');
			const parsed = yaml.load(raw) as SyncProfilesConfig;
			if (parsed?.profiles) {
				merged = parsed;
			}
		} catch (err) {
			console.warn(`Warning: Failed to load global config ${GLOBAL_CONFIG_PATH}: ${err}`);
		}
	}

	// 2. Load project-local config (overrides global)
	if (existsSync(configPath)) {
		try {
			const raw = readFileSync(configPath, 'utf8');
			const parsed = yaml.load(raw) as SyncProfilesConfig;
			if (parsed?.profiles) {
				// Merge: project-local profiles override global ones with the same name
				if (merged.retired?.length || parsed.retired?.length) {
					console.warn(
						'Warning: config key `retired` is deprecated — use `retiredAssets.extensions` (mapped automatically).',
					);
				}
				merged = {
					profiles: { ...merged.profiles, ...parsed.profiles },
					// 墓碑清单 union（project 追加到 global，不覆盖）；旧键 retired 映射到 extensions
					retiredAssets: mergeRetiredAssets(merged.retiredAssets, parsed.retiredAssets, {
						base: merged.retired,
						overlay: parsed.retired,
					}),
				};
			}
		} catch (err) {
			console.error(`Error: Failed to load project config ${configPath}: ${err}`);
			process.exit(1);
		}
	} else {
		console.error(`Error: Config file not found: ${configPath}`);
		process.exit(1);
	}

	return merged;
}

// ══════════════════════════════════════════════════════════════════════════════
// Profile Selection
// ══════════════════════════════════════════════════════════════════════════════

function selectProfiles(
	config: SyncProfilesConfig,
	opts: CLIOptions,
): Array<{ name: string; profile: ProfileConfig }> {
	const profileNames = Object.keys(config.profiles);

	if (profileNames.length === 0) {
		console.error('Error: No profiles defined in config.');
		process.exit(1);
	}

	if (opts.all) {
		return profileNames.map((name) => ({
			name,
			profile: config.profiles[name],
		}));
	}

	if (opts.profile) {
		if (!config.profiles[opts.profile]) {
			console.error(
				`Error: Profile "${opts.profile}" not found. Available: ${profileNames.join(', ')}`,
			);
			process.exit(1);
		}
		return [{ name: opts.profile, profile: config.profiles[opts.profile] }];
	}

	// Default: run all profiles (equivalent to --all)
	return profileNames.map((name) => ({
		name,
		profile: config.profiles[name],
	}));
}

// ══════════════════════════════════════════════════════════════════════════════
// Resource Resolution
// ══════════════════════════════════════════════════════════════════════════════

function expandTargetPath(target: string, projectRoot: string): string {
	if (target.startsWith('~')) {
		return join(homedir(), target.slice(1));
	}
	if (isAbsolute(target)) {
		return target;
	}
	return resolve(projectRoot, target);
}

/** realpath 解析（展开符号链接），失败返回 null（目标可能尚不存在）。 */
function safeRealpath(p: string): string | null {
	try {
		return realpathSync(p);
	} catch {
		return null;
	}
}

/**
 * Recursively scan the skills directory tree for skill directories (dirs with SKILL.md).
 * Supports category subdirectories (development/, research/, etc.) — similar to
 * scanExtensionsRecursively but for directory-based skills.
 */
function scanSkillsRecursively(dir: string, depth: number): string[] {
	if (depth > 6) return [];
	const results: string[] = [];
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	for (const entry of entries) {
		if (entry.name.startsWith('.')) continue;
		if (entry.name === 'node_modules') continue;

		const fullPath = join(dir, entry.name);
		if (!entry.isDirectory()) continue;

		// If it has SKILL.md, it's a skill directory
		if (existsSync(join(fullPath, 'SKILL.md'))) {
			results.push(entry.name);
		} else {
			// Otherwise recurse into it (it's a category directory like development/, research/, etc.)
			results.push(...scanSkillsRecursively(fullPath, depth + 1));
		}
	}
	return results;
}

/**
 * Recursively find an extension by name in the extensions directory tree.
 * Returns { relativePath, isDirectory } or null if not found.
 */
function findExtensionByName(
	name: string,
	extRoot: string,
): { relativePath: string; isDirectory: boolean } | null {
	function search(
		dir: string,
		depth: number,
	): { relativePath: string; isDirectory: boolean } | null {
		if (depth > 6) return null;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return null;
		}
		for (const entry of entries) {
			if (entry.name.startsWith('.')) continue;
			if (entry.name === 'node_modules') continue;

			const fullPath = join(dir, entry.name);

			// Check if this entry itself is the named extension
			if (entry.isFile() && entry.name === `${name}.ts`) {
				return {
					relativePath: relative(extRoot, fullPath),
					isDirectory: false,
				};
			}
			if (
				entry.isDirectory() &&
				entry.name === name &&
				(existsSync(join(fullPath, 'index.ts')) || isNpmPackageDir(fullPath))
			) {
				return { relativePath: relative(extRoot, fullPath), isDirectory: true };
			}
			// Recurse into subdirectories, but skip directory extensions
			// (directories with index.ts — their internals aren't separate extensions),
			// and skip pure-library packages (package.json without pi.extensions,
			// e.g. @zenone/pi-state) — their internal modules aren't extensions either.
			if (
				entry.isDirectory() &&
				!existsSync(join(fullPath, 'index.ts')) &&
				!isNpmPackageDir(fullPath) &&
				!existsSync(join(fullPath, 'package.json'))
			) {
				const result = search(fullPath, depth + 1);
				if (result) return result;
			}
		}
		return null;
	}
	return search(extRoot, 0);
}

/**
 * Resolve a list of resource names in a source directory.
 * Returns the full paths of matching items.
 */
/**
 * Scan the target directory for existing items per resource type.
 * Returns the list of item names (without extension for files) found in target.
 */
function scanTargetExistingItems(type: ResourceType, targetDir: string): string[] {
	const typeDir = join(targetDir, type);
	if (!lstatSync(typeDir, { throwIfNoEntry: false })) return [];

	const items: string[] = [];
	for (const entry of readdirSync(typeDir, { withFileTypes: true })) {
		const name = entry.name;
		if (name.startsWith('.')) continue;

		if (type === 'extensions') {
			if (entry.isFile() && name.endsWith('.ts')) {
				items.push(name.slice(0, -3));
			} else if (entry.isDirectory() && existsSync(join(typeDir, name, 'index.ts'))) {
				items.push(name);
			}
		} else if (type === 'skills') {
			if (entry.isDirectory() && existsSync(join(typeDir, name, 'SKILL.md'))) {
				items.push(name);
			}
		} else if (type === 'themes') {
			if (entry.isFile() && name.endsWith('.json')) {
				items.push(name.slice(0, -5));
			}
		} else if (type === 'prompts') {
			if (entry.isFile() || entry.isDirectory()) {
				items.push(name);
			}
		}
	}
	return items.sort();
}

/**
 * Build a name-to-path index for all extensions by scanning the tree once.
 * Avoids O(n*m) repeated tree walks in findExtensionByName.
 */
function buildExtensionIndex(
	extRoot: string,
): Map<string, { relativePath: string; isDirectory: boolean }> {
	const index = new Map<string, { relativePath: string; isDirectory: boolean }>();

	function scan(dir: string, depth: number) {
		if (depth > 6) return;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}

		for (const entry of entries) {
			if (entry.name.startsWith('.')) continue;
			if (entry.name === 'node_modules') continue;
			const fullPath = join(dir, entry.name);

			if (entry.isFile() && entry.name.endsWith('.ts')) {
				const name = entry.name.slice(0, -3);
				if (!index.has(name)) {
					index.set(name, {
						relativePath: relative(extRoot, fullPath),
						isDirectory: false,
					});
				}
			} else if (entry.isDirectory()) {
				if (existsSync(join(fullPath, 'index.ts')) || isNpmPackageDir(fullPath)) {
					if (!index.has(entry.name)) {
						index.set(entry.name, {
							relativePath: relative(extRoot, fullPath),
							isDirectory: true,
						});
					}
				} else if (existsSync(join(fullPath, 'package.json'))) {
					// 含 package.json 的非扩展目录 = 纯库/资源包（如 @zenone/pi-state）：
					// 内部模块（api.ts/types.ts）不是独立扩展，跳过不散开（否则 '*' 全量
					// 同步会把它们当单文件扩展拷进目标顶层，被 pi 自动发现加载报错）。
				} else {
					scan(fullPath, depth + 1);
				}
			}
		}
	}

	scan(extRoot, 0);
	return index;
}

/**
 * Build a name-to-path index for all skills by scanning the tree once.
 * Avoids O(n*m) repeated tree walks in buildResource.
 */
function buildSkillIndex(
	skillRoot: string,
): Map<string, { relativePath: string; isDirectory: boolean }> {
	const index = new Map<string, { relativePath: string; isDirectory: boolean }>();

	function scan(dir: string, depth: number) {
		if (depth > 6) return;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}

		for (const entry of entries) {
			if (entry.name.startsWith('.')) continue;
			if (entry.name === 'node_modules') continue;
			const fullPath = join(dir, entry.name);
			if (!entry.isDirectory()) continue;

			if (existsSync(join(fullPath, 'SKILL.md'))) {
				if (!index.has(entry.name)) {
					index.set(entry.name, {
						relativePath: relative(skillRoot, fullPath),
						isDirectory: true,
					});
				}
			} else {
				scan(fullPath, depth + 1);
			}
		}
	}

	scan(skillRoot, 0);
	return index;
}

function resolveSourceItems(
	type: ResourceType,
	names: string[] | '*',
	exclude: string[] | undefined,
	projectRoot: string,
): string[] {
	const sourceDir = join(projectRoot, type);
	if (!existsSync(sourceDir)) {
		return [];
	}

	// Build list of available items
	const available: string[] = [];

	if (type === 'extensions') {
		// Recursively scan all subdirectories (tui/, auto/, etc.)
		available.push(...scanExtensionsRecursively(sourceDir, 0));
	} else if (type === 'skills') {
		// Recursively scan category subdirectories (development/, research/, etc.)
		available.push(...scanSkillsRecursively(sourceDir, 0));
	} else {
		const entries = readdirSync(sourceDir, { withFileTypes: true });

		for (const entry of entries) {
			const name = entry.name;

			if (type === 'themes') {
				if (entry.isFile() && name.endsWith('.json')) {
					available.push(name.slice(0, -5)); // remove .json
				}
			} else if (type === 'prompts') {
				// Any file or directory in prompts/ dir
				if (entry.isFile() || entry.isDirectory()) {
					available.push(name);
				}
			}
		}
	}

	// 有效集合的唯一定义在 lib（profile 互斥门禁复用同一实现）
	if (Array.isArray(names)) {
		for (const m of names.filter((n) => n !== '*' && !available.includes(n))) {
			console.warn(`  Warning: ${type} "${m}" not found in ${sourceDir}`);
		}
	}
	const selected = selectFromInventory(available, names, exclude);

	return selected.sort();
}

/**
 * Build a ResolvedResource with source and target paths.
 */
function buildResource(
	type: ResourceType,
	name: string,
	projectRoot: string,
	targetDir: string,
	extIndex?: Map<string, { relativePath: string; isDirectory: boolean }>,
	skillIndex?: Map<string, { relativePath: string; isDirectory: boolean }>,
): ResolvedResource {
	const sourceDir = join(projectRoot, type);
	const targetSubDir = join(targetDir, type);

	let sourcePath: string;
	let targetPath: string;
	let isDirectory = false;

	if (type === 'extensions') {
		if (extIndex) {
			const found = extIndex.get(name);
			if (found) {
				sourcePath = join(sourceDir, found.relativePath);
				targetPath = found.isDirectory
					? join(targetSubDir, name)
					: join(targetSubDir, `${name}.ts`);
				isDirectory = found.isDirectory;
			} else {
				// Fallback
				sourcePath = join(sourceDir, `${name}.ts`);
				targetPath = join(targetSubDir, `${name}.ts`);
				isDirectory = false;
			}
		} else {
			const found = findExtensionByName(name, sourceDir);
			if (found) {
				sourcePath = join(sourceDir, found.relativePath);
				targetPath = found.isDirectory
					? join(targetSubDir, name)
					: join(targetSubDir, `${name}.ts`);
				isDirectory = found.isDirectory;
			} else {
				sourcePath = join(sourceDir, `${name}.ts`);
				targetPath = join(targetSubDir, `${name}.ts`);
				isDirectory = false;
			}
		}
	} else if (type === 'skills') {
		if (skillIndex) {
			const found = skillIndex.get(name);
			if (found) {
				sourcePath = join(sourceDir, found.relativePath);
				targetPath = join(targetSubDir, name);
				isDirectory = true;
			} else {
				// Fallback: flat directory
				sourcePath = join(sourceDir, name);
				targetPath = join(targetSubDir, name);
				isDirectory = true;
			}
		} else {
			sourcePath = join(sourceDir, name);
			targetPath = join(targetSubDir, name);
			isDirectory = true;
		}
	} else if (type === 'themes') {
		sourcePath = join(sourceDir, `${name}.json`);
		targetPath = join(targetSubDir, `${name}.json`);
		isDirectory = false;
	} else if (type === 'prompts') {
		// prompts can be files or directories
		const filePath = join(sourceDir, name);
		if (existsSync(filePath)) {
			sourcePath = filePath;
			targetPath = join(targetSubDir, name);
			isDirectory = statSync(sourcePath).isDirectory();
		} else {
			// Fallback: treat as file
			sourcePath = join(sourceDir, name);
			targetPath = join(targetSubDir, name);
			isDirectory = false;
		}
	} else {
		throw new Error(`Unknown resource type: ${type}`);
	}

	return { type, name, sourcePath, targetPath, isDirectory };
}

/**
 * Resolve all resources to sync for a given profile.
 */
function resolveResources(
	profile: ProfileConfig,
	projectRoot: string,
	filter?: Partial<Record<ResourceType, string[]>>,
): ResolvedResource[] {
	const targetDir = expandTargetPath(profile.target, projectRoot);
	const resources: ResolvedResource[] = [];

	// Build index once for O(n*m) tree walks
	const extSourceDir = join(projectRoot, 'extensions');
	const extIndex = existsSync(extSourceDir) ? buildExtensionIndex(extSourceDir) : undefined;
	const skillSourceDir = join(projectRoot, 'skills');
	const skillIndex = existsSync(skillSourceDir) ? buildSkillIndex(skillSourceDir) : undefined;

	for (const type of RESOURCE_TYPES) {
		// 省略 = 本 profile 不接管这类资产（既不新增也不剪枝）；`[]` = 显式空集。
		// 两者语义不同（后者会触发严格剪枝），故这里必须区分，不能把 undefined 折成 []。
		const names = declaredResource(profile, type);
		if (names === undefined) continue;
		const exclude = profile.exclude?.[type];
		let selectedNames = resolveSourceItems(type, names, exclude, projectRoot);

		// 名称过滤（--profile X --ext Y）：只同步点名的资产。
		// 点名的资产不在此 profile 清单内时**快速失败**，不静默跳过（避免“没同步却以为同步了”）。
		// 排他：一旦给了名称过滤，**只同步点名的资产**；未点名的资源类型一律清空
		// （例：只给 --ext 时，本次不再同步 skills/themes）。
		const filterActive =
			filter !== undefined && Object.values(filter).some((v) => v.length > 0);
		const wanted = filterActive ? (filter?.[type] ?? []) : undefined;
		if (wanted) {
			const notInProfile = wanted.filter((n) => !selectedNames.includes(n));
			if (notInProfile.length > 0) {
				console.error(
					`Error: profile 清单内找不到 ${type}: ${notInProfile.join(', ')}\n` +
						`       （该 profile 的 ${type} 清单：${selectedNames.join(', ') || '(空)'}）`,
				);
				process.exit(1);
			}
			const wantedSet = new Set(wanted);
			selectedNames = selectedNames.filter((n) => wantedSet.has(n));
		}

		for (const name of selectedNames) {
			resources.push(buildResource(type, name, projectRoot, targetDir, extIndex, skillIndex));
		}
	}

	// 内嵌技能 / prompt 模板（ADR-0022 / ADR-0164）：随扩展一起同步。
	resources.push(...collectEmbeddedResources(resources, targetDir));

	return resources;
}

/**
 * 校验 profile 声明的资源类型取值。
 *
 * 省略（`undefined`）= 本 profile 不接管这类资产；`'*'` = 全量；数组 = 白名单（`[]` = 空集）。
 * `null` / 其它类型一律快速失败：这类配置错误若被静默当成空集，会走进严格剪枝删除目标里的资产（ADR-0037）。
 */
function assertDeclaredResource(type: ResourceType, raw: unknown): string[] | '*' | undefined {
	if (raw === undefined) return undefined;
	if (raw === '*') return '*';
	if (Array.isArray(raw) && raw.every((n) => typeof n === 'string')) return raw as string[];
	throw new SyncConfigError(
		`profile 的 ${type} 取值非法：${JSON.stringify(raw)}（只接受数组、'*' 或省略；显式空集请写 []）`,
	);
}

/**
 * 每种资源类型一条空记录的完整初始化。
 *
 * 禁止用 `{} as Record<ResourceType, string[]>` 伪造：下游（`main()` 的
 * `s.staleRemovedItems.extensions`）会直接按类型键索引，空对象会变成
 * `undefined.map` 崩溃。
 */
function emptyByType(): Record<ResourceType, string[]> {
	return { extensions: [], skills: [], themes: [], prompts: [] };
}

/**
 * 声明 `profile[type]` 的解析值。
 */
function declaredResource(profile: ProfileConfig, type: ResourceType): string[] | '*' | undefined {
	return assertDeclaredResource(type, profile[type]);
}

/**
 * 本 profile **未声明**（因而不接管、也不剪枝）的资源类型集合。
 */
function unmanagedResourceTypes(profile: ProfileConfig): Set<ResourceType> {
	const out = new Set<ResourceType>();
	for (const type of RESOURCE_TYPES) {
		if (declaredResource(profile, type) === undefined) out.add(type);
	}
	return out;
}

/**
 * 配置校验（写盘前对所有选中 profile 跑一遍）。
 *
 * 两件事：
 * 1. 声明值合法（`null` / 非数组 → 抛）；
 * 2. 名称过滤只能点名**已声明**的类型：profile 省略某类型 = 不接管这类资产，
 *    此时 `--theme X` 无从过滤。若不报错而静默跳过，用户会拿到 exit 0 + 「已同步」，
 *    但那个资产根本没同步（tool 自身承诺「点名项不在清单内时快速失败，不静默跳过」）。
 */
function validateProfileDeclaration(name: string, profile: ProfileConfig, opts: CLIOptions): void {
	const filter = buildNameFilter(opts);
	for (const type of RESOURCE_TYPES) {
		const declared = declaredResource(profile, type);
		const wanted = filter[type] ?? [];
		if (wanted.length > 0 && declared === undefined) {
			throw new SyncConfigError(
				`profile "${name}" 未声明 ${type}（省略 = 本 profile 不接管这类资产），` +
					`但命令行点名了 ${TYPE_FLAG[type]} ${wanted.join(', ')}；` +
					`要么在 profile 里声明 ${type}: [...]，要么去掉 ${TYPE_FLAG[type]}`,
			);
		}
	}
}

/**
 * 收集内嵌资源（ADR-0022 / ADR-0164）：目录型扩展根 package.json 的
 * `pi.skills` / `pi.prompts` 声明的技能目录与 prompt 模板（只认声明，
 * 该字段未声明 = 不提供内嵌资源，**不**回退 `skills/`、`prompts/` 目录约定），
 * 随扩展一起同步——无需在 sync-profiles.yaml 的 skills/prompts 列表中再列一遍。
 *
 * 命名：技能名 = 目录名（N1）；prompt 名 = 文件名（含 `.md`，与顶层 prompts/ 一致）。
 * 与顶层目录或另一扩展的内嵌资源同名时 fail-fast 报错，不静默覆盖。
 */
function collectEmbeddedResources(
	resources: ResolvedResource[],
	targetDir: string,
): ResolvedResource[] {
	const embedded: ResolvedResource[] = [];
	const taken: Record<'skills' | 'prompts', Map<string, string>> = {
		skills: new Map(),
		prompts: new Map(),
	};
	for (const r of resources) {
		if (r.type === 'skills' || r.type === 'prompts') taken[r.type].set(r.name, '顶层目录');
	}

	for (const r of resources) {
		if (r.type !== 'extensions' || !r.isDirectory) continue;
		const bundled: Array<'skills' | 'prompts'> = ['skills', 'prompts'];
		for (const type of bundled) {
			const items =
				type === 'skills'
					? listBundledSkills(r.sourcePath)
					: listBundledPrompts(r.sourcePath);
			for (const item of items) {
				const owner = taken[type].get(item.name);
				if (owner !== undefined) {
					console.error(
						`  ERROR: embedded ${type} '${item.name}' (from extension '${r.name}') ` +
							`conflicts with ${owner}${owner === '顶层目录' ? '/' : ''}. Rename the embedded resource or remove the duplicate.`,
					);
					process.exit(1);
				}
				taken[type].set(item.name, `extension '${r.name}'`);
				embedded.push({
					type,
					name: item.name,
					sourcePath: item.path,
					targetPath: join(targetDir, type, item.name),
					isDirectory: type === 'skills',
					embedded: true,
				});
			}
		}
	}

	return embedded;
}

/**
 * 本仓全部扩展自带资源名（skills / prompts）——并入「受管资产」清单（ADR-0037），
 * 否则内嵌资源从目标移出后会按第三方资产永久保留。
 */
function collectBundledInventory(projectRoot: string): Record<'skills' | 'prompts', string[]> {
	const inventory = { skills: [] as string[], prompts: [] as string[] };
	const extDir = join(projectRoot, 'extensions');
	if (!existsSync(extDir)) return inventory;
	for (const info of buildExtensionIndex(extDir).values()) {
		if (!info.isDirectory) continue;
		const dir = join(extDir, info.relativePath);
		inventory.skills.push(...listBundledSkills(dir).map(({ name }) => name));
		inventory.prompts.push(...listBundledPrompts(dir).map(({ name }) => name));
	}
	return inventory;
}

// ══════════════════════════════════════════════════════════════════════════════
// Sync Core — Copy with Incremental Logic
// ══════════════════════════════════════════════════════════════════════════════

interface SyncResult {
	action: SyncAction;
	resource: ResolvedResource;
}

/**
 * Compare a source file to its target by mtime and size.
 * Returns true if the source should be copied (source is newer or different size).
 */
function needsUpdate(sourcePath: string, targetPath: string): boolean {
	if (!existsSync(targetPath)) return true;

	try {
		const srcStat = statSync(sourcePath);
		const tgtStat = statSync(targetPath);

		// Only update if source is newer (mtime) or different size
		const srcMtime = Math.floor(srcStat.mtimeMs / 1000);
		const tgtMtime = Math.floor(tgtStat.mtimeMs / 1000);
		return srcMtime > tgtMtime || srcStat.size !== tgtStat.size;
	} catch (err) {
		console.warn(`Warning: needsUpdate() failed for ${sourcePath}: ${err}`);
		return true;
	}
}

/** Directories to skip when comparing for incremental sync */
const IGNORE_DIRS = new Set(['node_modules', '.git', '.svn', '.hg']);

/**
 * Recursively compare directories for incremental sync.
 * Returns true if any file within differs.
 * Skips node_modules and other generated directories.
 */
function dirNeedsUpdate(sourceDir: string, targetDir: string): boolean {
	if (!existsSync(targetDir)) return true;

	try {
		const srcEntries = readdirSync(sourceDir, { withFileTypes: true });
		for (const entry of srcEntries) {
			// Skip ignored directories (node_modules, .git, etc.)
			if (entry.isDirectory() && IGNORE_DIRS.has(entry.name)) continue;

			const srcPath = join(sourceDir, entry.name);
			const tgtPath = join(targetDir, entry.name);
			if (entry.isDirectory()) {
				if (dirNeedsUpdate(srcPath, tgtPath)) return true;
			} else {
				if (needsUpdate(srcPath, tgtPath)) return true;
			}
		}
		// Also check for files in target that don't exist in source
		const tgtEntries = readdirSync(targetDir, { withFileTypes: true });
		for (const entry of tgtEntries) {
			if (entry.isDirectory() && IGNORE_DIRS.has(entry.name)) continue;
			const srcPath = join(sourceDir, entry.name);
			if (!existsSync(srcPath)) return true; // file deleted from source
		}
	} catch (err) {
		console.warn(`Warning: dirNeedsUpdate() failed for ${sourceDir}: ${err}`);
		return true;
	}

	return false;
}

/**
 * Copy a single file from source to target, creating parent dirs.
 */
function copyFile(sourcePath: string, targetPath: string): void {
	mkdirSync(dirname(targetPath), { recursive: true });
	cpSync(sourcePath, targetPath, { force: true });
}

/**
 * Copy a directory recursively from source to target.
 */
function copyDir(sourceDir: string, targetDir: string): void {
	mkdirSync(targetDir, { recursive: true });

	const entries = readdirSync(sourceDir, { withFileTypes: true });
	for (const entry of entries) {
		// Skip node_modules, .git, etc. to avoid symlink/directory copy errors
		if (entry.isDirectory() && IGNORE_DIRS.has(entry.name)) continue;

		const srcPath = join(sourceDir, entry.name);
		const tgtPath = join(targetDir, entry.name);

		if (entry.isDirectory()) {
			copyDir(srcPath, tgtPath);
		} else {
			copyFile(srcPath, tgtPath);
		}
	}
}

/**
 * Remove target files that no longer exist in the source.
 */
function cleanStaleFiles(sourceDir: string, targetDir: string): string[] {
	const removed: string[] = [];
	if (!existsSync(targetDir)) return removed;

	try {
		const tgtEntries = readdirSync(targetDir, { withFileTypes: true });
		for (const entry of tgtEntries) {
			const srcPath = join(sourceDir, entry.name);
			const tgtPath = join(targetDir, entry.name);

			if (!existsSync(srcPath)) {
				// Stale — remove it
				if (entry.isDirectory()) {
					rmSync(tgtPath, { recursive: true, force: true });
				} else {
					rmSync(tgtPath, { force: true });
				}
				removed.push(tgtPath);
			} else if (entry.isDirectory()) {
				// Recurse into subdirectories
				removed.push(...cleanStaleFiles(srcPath, tgtPath));
			}
		}
	} catch (err) {
		console.warn(`Warning: cleanStaleFiles() failed for ${targetDir}: ${err}`);
	}

	return removed;
}

/**
 * Sync a single resource. Returns the action taken.
 */
function syncResource(
	resource: ResolvedResource,
	dryRun: boolean,
	cleanStale: boolean,
): SyncResult {
	const { sourcePath, targetPath, isDirectory } = resource;

	// Determine if update is needed
	let shouldUpdate: boolean;
	if (isDirectory) {
		shouldUpdate = dirNeedsUpdate(sourcePath, targetPath);
	} else {
		shouldUpdate = needsUpdate(sourcePath, targetPath);
	}

	if (!shouldUpdate && existsSync(targetPath)) {
		return { action: 'SKIP', resource };
	}

	const action: SyncAction = existsSync(targetPath) ? 'UPDATE' : 'NEW';

	if (!dryRun) {
		mkdirSync(dirname(targetPath), { recursive: true });

		if (isDirectory) {
			// Remove old content first to avoid stale files
			if (existsSync(targetPath)) {
				rmSync(targetPath, { recursive: true, force: true });
			}
			copyDir(sourcePath, targetPath);
		} else {
			copyFile(sourcePath, targetPath);
		}

		// Clean stale files in target (for directories)
		if (cleanStale && isDirectory && existsSync(targetPath)) {
			cleanStaleFiles(sourcePath, targetPath);
		}
	}

	return { action, resource };
}

// Profile Processing (shared by config mode and inline mode)
// ══════════════════════════════════════════════════════════════════════════════

interface ProfileSummary {
	name: string;
	target: string;
	resources: number;
	newItems: Record<ResourceType, string[]>;
	updatedItems: Record<ResourceType, string[]>;
	staleItems: Record<ResourceType, string[]>;
	/** 实际删除（或 dry-run 将删）的资产名，按类型 */
	staleRemovedItems: Record<ResourceType, string[]>;
	/** 保留在原地的资产名（第三方 / 内联默认），按类型 */
	staleKeptItems: Record<ResourceType, string[]>;
	/** 形态冲突残留删除（同名单文件 vs 目录）的名字，仅 extensions */
	formConflictsRemoved: string[];
	extensionNames: string[];
	npmCount: number;
	npmSkippedCount: number;
	npmFailCount: number;
	npmBuildCount: number;
	npmBuildFailCount: number;
}

/**
 * 汇报本地包链接的校正结果（死链清理 / 链接修复）。无变更时静默。
 */
function logLinkReconcile(fix: LinkReconcileSummary, targetDir: string, dryRun: boolean): void {
	if (fix.removedDead === 0 && fix.repaired === 0 && fix.skippedNonLink === 0) return;

	const parts: string[] = [];
	if (fix.removedDead > 0) parts.push(`removed ${fix.removedDead} dead link(s)`);
	if (fix.repaired > 0) parts.push(`repaired ${fix.repaired}`);
	if (fix.skippedNonLink > 0) parts.push(`skipped ${fix.skippedNonLink} non-link dir(s)`);

	const dryNote = dryRun ? '[dry-run] ' : '';
	console.log(`      🔗 ${dryNote}Local package links: ${parts.join(', ')}`);
	writeLog('INFO', `Reconciled node_modules/@zenone links at ${targetDir}: ${parts.join(', ')}`);
}

/**
 * Sync a single profile: resolve resources, copy files, run npm install, log results.
 */

/**
 * `--layout=package`：自包含包布局（ADR-0137 D1/D3/D7/D11/D12）
 *
 * 与 flat 布局的区别：不再平铺拷贝到 `<target>/extensions/`、不在目标跑 npm install，
 * 而是把「选中单元 + 依赖闭包」物化成 `<target>/<namespace>/<id>/`（各自带
 * `node_modules/@zenone/*` 副本），写 `catalog.json`，并在 `settings.json` 的
 * `packages[]` 里以相对路径声明。剪枝只发生在本命名空间内。
 */
async function processProfilePackageLayout(
	name: string,
	profile: ProfileConfig,
	resources: ResolvedResource[],
	opts: CLIOptions,
	targetDir: string,
	filterActive: boolean,
): Promise<ProfileSummary> {
	const rootPkg = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8')) as {
		version?: string;
		piBundle?: { namespace?: string };
	};
	const namespace = rootPkg.piBundle?.namespace;
	if (!namespace || !/^[\w][\w.-]*$/.test(namespace))
		throw new Error('缺少有效的 piBundle.namespace');
	const targetRoot = join(targetDir, namespace);

	const ids = resources.flatMap((r) =>
		r.type === 'extensions'
			? [`extension:${r.name}`]
			: r.type === 'skills'
				? [`skill:${r.name}`]
				: [],
	);
	const settingsPath = join(targetDir, 'settings.json');
	const pruneKinds: Array<'extension' | 'skill'> = [];
	const prune = !filterActive && !opts.inline;
	if (prune) {
		if (profile.extensions !== undefined) pruneKinds.push('extension');
		if (profile.skills !== undefined) pruneKinds.push('skill');
	}

	// 内嵌资源已随包目录落盘（ADR-0164 D3）：平铺一份到 <target>/prompts/ 会让 pi 双加载
	// （同 /命令 报 "name collision"），且落在命名空间外无法被包布局剪枝回收。
	const assets = resources.filter(
		(r) => r.type === 'themes' || (r.type === 'prompts' && !r.embedded),
	);

	console.log(`  📦 [${name}] layout=package → ${namespace}/ (${ids.length} 个单元)`);
	writeLog('INFO', distributionScopeNote(targetDir));

	let result: ReturnType<typeof materialize>;
	try {
		result = materialize({
			repoRoot: PROJECT_ROOT,
			targetRoot,
			namespace,
			selectedIds: ids,
			mode: 'sync',
			targetKind: name === 'user-install' ? 'user' : 'project',
			dryRun: opts.dryRun,
			pruneKinds,
			settingsFile: settingsPath,
			// 同步场景里 resources 可能含内嵌技能（随扩展走）与第三方技能，不是独立分发单元 → 跳过并点名
			onUnknown: 'skip',
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		writeLog('ERROR', `materialize failed for profile "${name}": ${message}`);
		throw error;
	}

	// settings.json：只碰本命名空间条目，第三方 npm: 包原样保留（ADR-0137 D3）
	const { prior, settingsChange: merged } = result;
	for (const warning of result.pruneWarnings) {
		console.warn(`      ${warning}`);
		writeLog('WARN', warning);
	}
	if (merged?.changed) {
		console.log(
			`      📝 settings.json ${opts.dryRun ? '将更新' : '已更新'}：+${merged.added.length} / -${merged.removed.length}`,
		);
		for (const path of merged.added) console.log(`        + ${path}`);
		for (const path of merged.removed) console.log(`        - ${path}`);
	}
	if (result.skippedUnknown.length) {
		console.log(
			`      ⏭️  非独立分发单元（内嵌技能 / 第三方），随宿主或另行管理：${result.skippedUnknown.join(', ')}`,
		);
	}
	if (result.removed.length) {
		console.log(
			`      🗑️  ${opts.dryRun ? '将删除' : '已删除'} ${result.removed.length} 个本命名空间内的旧单元：${result.removed.join(', ')}`,
		);
	}
	console.log(
		`      🧾 catalog: ${join(targetRoot, 'catalog.json')}（${result.catalog.items.length} 条目）`,
	);
	writeLog(
		'INFO',
		`Profile "${name}" (layout=package): ${ids.length} units, ${result.removed.length} pruned`,
	);

	const newItems = emptyByType();
	const updatedItems = emptyByType();
	const requested = new Map(
		resources.flatMap(({ type, name }) =>
			type === 'extensions'
				? [[extensionInstallId(name), name] as const]
				: type === 'skills'
					? [[`skill-${name}`, name] as const]
					: [],
		),
	);
	for (const item of result.catalog.items) {
		const isSkill = item.kind === 'skill';
		const id = requested.get(item.id);
		if (!id) continue;
		const previous = prior?.items.find((entry) => entry.id === item.id);
		if (!previous) newItems[isSkill ? 'skills' : 'extensions'].push(id);
		else if (previous.sha256 !== item.sha256) {
			updatedItems[isSkill ? 'skills' : 'extensions'].push(id);
			const line = `${isSkill ? 'skill' : 'ext'} ${id} ${previous.version} → ${item.version}`;
			console.log(`      ${line}`);
			writeLog('INFO', line);
		}
	}
	for (const resource of assets) {
		const { action } = syncResource(resource, opts.dryRun, false);
		if (action === 'SKIP') continue;
		(action === 'NEW' ? newItems : updatedItems)[resource.type].push(resource.name);
		writeLog('INFO', `[${action}] ${resource.type}/${resource.name} → ${resource.targetPath}`);
	}
	const empty = emptyByType();
	const stale = emptyByType();
	const removed = new Set(result.removed);
	for (const item of prior?.items ?? []) {
		if (!removed.has(item.id)) continue;
		if (item.kind === 'skill') stale.skills.push(item.id.slice('skill-'.length));
		else stale.extensions.push(item.id);
	}
	return {
		name,
		target: profile.target,
		resources: ids.length - result.skippedUnknown.length + assets.length,
		newItems,
		updatedItems,
		staleItems: stale,
		staleRemovedItems: stale,
		staleKeptItems: empty,
		formConflictsRemoved: [],
		extensionNames: result.catalog.items.filter((i) => i.kind === 'extension').map((i) => i.id),
		npmCount: 0,
		npmSkippedCount: 0,
		npmFailCount: 0,
		npmBuildCount: 0,
		npmBuildFailCount: 0,
	};
}

async function processProfile(
	name: string,
	profile: ProfileConfig,
	opts: CLIOptions,
	retiredAssets: Partial<Record<ResourceType, string[]>>,
): Promise<ProfileSummary> {
	writeLog('INFO', `Profile "${name}" started`);

	const targetDir = expandTargetPath(profile.target, PROJECT_ROOT);
	// 名称过滤（profile 模式下的 --ext/--skill/--theme/--prompt）：只同步点名的资产。
	// ⚠ 过滤生效时**必须禁用 stale 剪枝**：sourceNames 只含被点名的资产，若仍按 profile
	// 的严格剪枝语义跑，会把目标里其他既有资产（包括用户手动装的）判为“已过时”而删除
	// （不可逆）。实现上复用 inline 的“默认不删”语义，见下方 isInline。
	const nameFilter = buildNameFilter(opts);
	const filterActive = hasNameFilter(opts);
	const resources = resolveResources(profile, PROJECT_ROOT, nameFilter);
	if (filterActive) {
		const picked = Object.entries(nameFilter)
			.filter(([, v]) => v.length > 0)
			.map(([k, v]) => `${k}=${v.join(',')}`)
			.join(' ');
		console.warn(`  ⚠️  名称过滤生效（${picked}）：只同步点名的资产，已跳过 stale 剪枝。`);
		writeLog('WARN', `名称过滤生效（${picked}）：只同步点名资产，跳过 stale 剪枝`);
	}

	if (opts.layout === 'package' && opts.purge)
		throw new Error('--layout package 不支持 --purge；只剪除 catalog 记录的包');

	const selectedExtensions = resources.filter((item) => item.type === 'extensions');
	const selectedSkills = new Set(
		resources.filter((item) => item.type === 'skills').map((item) => item.name),
	);
	if (opts.layout === 'flat' && (selectedExtensions.length || selectedSkills.size)) {
		const clashes = flatPackageConflicts(
			targetDir,
			selectedExtensions.map(({ name }) => name),
			[...selectedSkills],
			PROJECT_ROOT,
		);
		if (clashes.extensions.length)
			throw new Error(
				`检测到同名 package 布局扩展，请先撤销包声明：${clashes.extensions.join(', ')}`,
			);
		if (clashes.skills.length)
			throw new Error(
				`检测到同名 package 布局技能，请先撤销包声明：${clashes.skills.join(', ')}`,
			);
	}
	const managesPackages =
		!filterActive &&
		!opts.inline &&
		(profile.extensions !== undefined || profile.skills !== undefined);
	// 反方向的同一冲突（ADR-0137 D3 / SPEC-0002 C12）：包布局写入前，平铺副本必须先撤离。
	// pi 按**路径**去重，两种形态并存 = 同一插件加载两次（`/cmd:1`、`/cmd:2`）。
	if (opts.layout === 'package' && selectedExtensions.length) {
		const stale = selectedExtensions
			.map(({ name }) => name)
			.filter((name) => existsSync(join(targetDir, 'extensions', name)));
		if (stale.length)
			throw new Error(`${targetDir} 检测到同名旧布局扩展，先迁移再同步：${stale.join(', ')}`);
	}
	if (opts.layout === 'package' && selectedSkills.size) {
		const stale = [...selectedSkills].filter((name) =>
			existsSync(join(targetDir, 'skills', name)),
		);
		if (stale.length)
			throw new Error(
				`${targetDir} 检测到同名旧布局技能，请备份并移出 skills/ 后再同步：${stale.join(', ')}`,
			);
	}
	if (opts.layout === 'package' && (resources.length > 0 || managesPackages)) {
		return await processProfilePackageLayout(
			name,
			profile,
			resources,
			opts,
			targetDir,
			filterActive,
		);
	}

	if (resources.length === 0) {
		console.log(`  📦 [${name}] No resources to sync.`);
		writeLog('INFO', `Profile "${name}" completed (0 resources)`);
		// 零资源时下面整段扫描/剪枝都不执行：显式 `[]` 的「要求为空」因此**不会**生效
		// （严格剪枝与 --purge 都被跳过）。不报错但要显式说清，避免"跑了但什么都没删"的假成功。
		const declaredEmpty = RESOURCE_TYPES.filter((t) => {
			const declared = declaredResource(profile, t);
			return declared !== undefined && (declared === '*' || declared.length === 0);
		});
		if (declaredEmpty.length > 0) {
			console.warn(
				`  ⚠️  本 profile 没有任何要同步的资源；声明为空的 ${declaredEmpty.join('/')} 不做剪枝` +
					`（零资源 profile 不执行删除）。要清理请至少声明一个要同步的资产。`,
			);
			writeLog(
				'WARN',
				`Profile "${name}" has 0 resources；declared-empty types not pruned: ${declaredEmpty.join(',')}`,
			);
		}
		return {
			name,
			target: expandTargetPath(profile.target, PROJECT_ROOT),
			resources: 0,
			newItems: emptyByType(),
			updatedItems: emptyByType(),
			staleItems: emptyByType(),
			staleRemovedItems: emptyByType(),
			staleKeptItems: emptyByType(),
			formConflictsRemoved: [],
			extensionNames: [],
			npmCount: 0,
			npmSkippedCount: 0,
			npmFailCount: 0,
			npmBuildCount: 0,
			npmBuildFailCount: 0,
		};
	}

	console.log(`  📦 [${name}] ${profile.description || ''}`);
	console.log(`      Target: ${targetDir}`);
	console.log(`      Resources: ${resources.length} total`);
	console.log();

	// Group by type for display
	const byType: Record<string, ResolvedResource[]> = {};
	for (const r of resources) {
		if (!byType[r.type]) byType[r.type] = [];
		byType[r.type].push(r);
	}
	for (const [type, items] of Object.entries(byType)) {
		console.log(`      ${type}/ (${items.length}): ${items.map((i) => i.name).join(', ')}`);
	}
	console.log();

	// ── Scan target for existing items (to detect stale/deletion candidates) ──
	const targetExistingNames: Record<ResourceType, string[]> = {
		extensions: [],
		skills: [],
		themes: [],
		prompts: [],
	};
	for (const t of RESOURCE_TYPES) {
		targetExistingNames[t] = scanTargetExistingItems(t, targetDir);
	}
	const sourceNames: Record<ResourceType, Set<string>> = {
		extensions: new Set(),
		skills: new Set(),
		themes: new Set(),
		prompts: new Set(),
	};
	for (const r of resources) {
		sourceNames[r.type].add(r.name);
	}

	// 完整源清单（本仓库所有可用资产名）——用于区分「受管资产」与「第三方资产」（ADR-0037）。
	// 并入墓碑清单（retired）：已下架/内嵌的扩展名仍视为受管，目标残留会被严格剪枝
	// 删除，否则被误判为第三方永久保留 → 与内嵌后重新注册的同名扩展重名（tools:1/tools:2）。
	const sourceInventory: Record<ResourceType, Set<string>> = {
		extensions: new Set(),
		skills: new Set(),
		themes: new Set(),
		prompts: new Set(),
	};
	for (const t of RESOURCE_TYPES) {
		sourceInventory[t] = new Set([
			...resolveSourceItems(t, '*', [], PROJECT_ROOT),
			...(retiredAssets[t] ?? []),
		]);
	}
	const bundledInventory = collectBundledInventory(PROJECT_ROOT);
	for (const t of ['skills', 'prompts'] as const)
		for (const name of bundledInventory[t]) sourceInventory[t].add(name);

	// 源扩展形态索引（name -> isDirectory）——用于识别「同名单文件 vs 目录」残留（形态冲突）
	const extSourceForm = new Map<string, boolean>();
	for (const [name, info] of buildExtensionIndex(join(PROJECT_ROOT, 'extensions'))) {
		extSourceForm.set(name, info.isDirectory);
	}

	// Sync each resource
	const newItems: Record<ResourceType, string[]> = {
		extensions: [],
		skills: [],
		themes: [],
		prompts: [],
	};
	const updatedItems: Record<ResourceType, string[]> = {
		extensions: [],
		skills: [],
		themes: [],
		prompts: [],
	};
	const skipByType: Record<ResourceType, number> = {
		extensions: 0,
		skills: 0,
		themes: 0,
		prompts: 0,
	};
	const removedItems: Record<ResourceType, string[]> = {
		extensions: [],
		skills: [],
		themes: [],
		prompts: [],
	};
	const keptItems: Record<ResourceType, string[]> = {
		extensions: [],
		skills: [],
		themes: [],
		prompts: [],
	};
	// Move conflicts out of Pi's discovery directory before copying or pruning. A matching
	// name proves a conflict, not that the deployed copy is safe to discard.
	const formConflictsRemoved: string[] = [];
	const conflicts = findExtensionFormConflicts(
		join(targetDir, 'extensions'),
		extSourceForm,
	).filter(({ name }) => !(opts.inline || filterActive) || sourceNames.extensions.has(name));
	if (conflicts.length && !unmanagedResourceTypes(profile).has('extensions')) {
		const oldEntries = conflicts.flatMap(({ path, targetIsDir }) => {
			const entry =
				targetIsDir && !existsSync(join(path, 'index.ts'))
					? join(path, 'index.js')
					: targetIsDir
						? join(path, 'index.ts')
						: path;
			return [entry, realpathSync(entry)];
		});
		const disableRules = distributionScopes(targetDir).flatMap((scope) => {
			const file = join(scope, 'settings.json');
			return legacyDisableRules(readJson(file, true), scope, oldEntries).map(
				(rule) => `${file}: ${rule}`,
			);
		});
		if (disableRules.length)
			throw new Error(
				`拒绝更换平铺入口：请先迁移旧入口的禁用规则 ${disableRules.join('、')}`,
			);
		const references = explicitAssetReferences(
			targetDir,
			conflicts.map(({ path }) => path),
		);
		if (references.length)
			throw new Error(`拒绝更换平铺入口：请先迁移显式引用 ${references.join('、')}`);
		const backup = opts.dryRun
			? undefined
			: mkdtempSync(join(targetDir, '.flat-layout-backup-'));
		for (const conflict of conflicts) {
			const destination = backup && join(backup, basename(conflict.path));
			if (destination) renameSync(conflict.path, destination);
			const message = destination
				? `[BACKUP form-conflict] ${conflict.path} → ${destination}`
				: `[would back up form-conflict] ${conflict.path} → ${join(targetDir, '.flat-layout-backup-*')}`;
			console.log(`      ${message}`);
			writeLog('WARN', message);
			formConflictsRemoved.push(conflict.name);
		}
		if (!opts.dryRun)
			targetExistingNames.extensions = scanTargetExistingItems('extensions', targetDir);
	}

	for (const resource of resources) {
		const result = syncResource(resource, opts.dryRun, true);

		const label = `${resource.type}:${resource.name}`;
		const targetRel = relative(PROJECT_ROOT, resource.targetPath);

		switch (result.action) {
			case 'NEW':
				console.log(`    ✅ [NEW] ${label} → ${targetRel}`);
				writeLog('INFO', `[NEW] ${label} → ${resource.targetPath}`);
				newItems[resource.type].push(resource.name);
				break;
			case 'UPDATE':
				console.log(`    🔄 [UPDATE] ${label} → ${targetRel}`);
				writeLog('INFO', `[UPDATE] ${label} → ${resource.targetPath}`);
				updatedItems[resource.type].push(resource.name);
				break;
			case 'SKIP':
				skipByType[resource.type]++;
				break;
		}
	}

	// ── npm 编排：包依赖管理 + 安装 + 桥接 ──
	const pm = new PackageManager({
		targetDir,
		projectRoot: PROJECT_ROOT,
		dryRun: opts.dryRun,
	});
	const bb = new BridgeBuilder({ dryRun: opts.dryRun });

	let npmCount = 0;
	let npmFailCount = 0;
	let npmSkippedCount = 0;
	let npmBuildCount = 0;
	let npmBuildFailCount = 0;

	// ── Root-level local package resolution (link @zenone/* packages) ──
	// MUST run BEFORE per-extension npm install so that npm-style extensions
	// (e.g. ci-watch) can resolve @zenone/* peer/dev deps from root node_modules.
	const localPackages = pm.scanLocalPackages();
	if (localPackages.size > 0) {
		// 链接漂移修复：npm install 的 mtime 缓存看不出这类问题——分支切换后源码目录
		// 改名/消失，node_modules/@zenone 里留下死链、新包名链接缺失，而 package.json
		// 无变化 → 每次都被判定 up-to-date 跳过。这里用纯 symlink 操作幂等修好。
		logLinkReconcile(
			pm.reconcileLocalPackageLinks(localPackages),
			targetDir,
			Boolean(opts.dryRun),
		);

		const depChange = pm.writeRootPackageJson(localPackages);

		if (depChange.added > 0 || depChange.removed > 0) {
			const parts: string[] = [];
			if (depChange.added > 0) parts.push(`added ${depChange.added}`);
			if (depChange.removed > 0) parts.push(`removed ${depChange.removed}`);
			console.log(
				`      📝 Updated root package.json (${parts.join(', ')}) — ${localPackages.size} local package(s)`,
			);
			writeLog(
				'INFO',
				`Updated root package.json at ${join(targetDir, 'package.json')} (${parts.join(', ')})`,
			);

			// 依赖变更，强制重新安装
			if (!opts.dryRun) {
				console.log(
					`      ⚙️  Running npm install in ${relative(PROJECT_ROOT, targetDir)}...`,
				);
				writeLog('INFO', `Running npm install in ${targetDir}`);
				const result = await pm.installRoot(true);
				if (result.success) {
					console.log(
						`      ✅ npm install completed in ${relative(PROJECT_ROOT, targetDir)}`,
					);
					writeLog('INFO', `npm install completed successfully in ${targetDir}`);
					npmCount++;
				} else {
					console.error(
						`      ❌ npm install failed in ${relative(PROJECT_ROOT, targetDir)}`,
					);
					console.error(`         ${result.output.slice(0, 200)}`);
					writeLog(
						'ERROR',
						`npm install failed in ${targetDir}: ${result.output.slice(0, 200)}`,
					);
					npmFailCount++;
				}
			} else {
				console.log(
					`      ⚙️  [dry-run] npm install would run in ${relative(PROJECT_ROOT, targetDir)}`,
				);
			}
		} else if (existsSync(join(targetDir, 'package.json'))) {
			console.log(
				`      ⏭️  Root package.json up-to-date (${localPackages.size} local package(s))`,
			);

			// 依赖未变，检查 node_modules 缓存
			if (!opts.dryRun) {
				const result = await pm.installRoot(false);
				if (result.output.includes('skipped')) {
					console.log(`      ⏭️  Root node_modules up-to-date, skipping`);
					npmSkippedCount++;
				} else if (result.success) {
					console.log(
						`      ✅ npm install completed in ${relative(PROJECT_ROOT, targetDir)}`,
					);
					writeLog('INFO', `npm install completed successfully in ${targetDir}`);
					npmCount++;
				} else {
					console.error(
						`      ❌ npm install failed in ${relative(PROJECT_ROOT, targetDir)}`,
					);
					console.error(`         ${result.output.slice(0, 200)}`);
					writeLog(
						'ERROR',
						`npm install failed in ${targetDir}: ${result.output.slice(0, 200)}`,
					);
					npmFailCount++;
				}
			} else {
				console.log(
					`      ⚙️  [dry-run] npm install would run in ${relative(PROJECT_ROOT, targetDir)}`,
				);
			}
		}
	} else {
		console.log(`      ⏭️  No local @zenone/* packages found — skipping root npm install`);
	}

	// ── Per-extension npm install (sequential) ──
	if (!opts.dryRun) {
		const extResult = await pm.installExtensions(resources);
		npmCount += extResult.count;
		npmFailCount += extResult.failed;

		for (const r of extResult.results) {
			// 找到对应的资源名称用于日志
			const matched = resources.find(
				(res) => (res.isDirectory ? res.targetPath : dirname(res.targetPath)) === r.path,
			);
			const name = matched?.name ?? r.path;
			if (r.success) {
				console.log(`      ✅ [npm:${name}] completed`);
				writeLog('INFO', `npm install completed in ${r.path}`);
			} else {
				console.error(`      ❌ [npm:${name}] FAILED`);
				console.error(`         ${r.output.slice(0, 200)}`);
				writeLog('ERROR', `npm install failed in ${r.path}: ${r.output.slice(0, 200)}`);
			}
		}
	} else {
		// 在 dry-run 模式下找出需要安装的扩展
		let found = 0;
		for (const resource of resources) {
			const checkPath = resource.isDirectory
				? resource.targetPath
				: dirname(resource.targetPath);
			const pkgPath = join(checkPath, 'package.json');
			if (existsSync(pkgPath)) {
				console.log(
					`      ⚙️  [dry-run] npm install would run in ${relative(PROJECT_ROOT, checkPath)}`,
				);
				found++;
			}
		}
		if (found === 0) console.log(`      ⏭️  [dry-run] No extension npm installs needed`);
	}

	// -- npm package extension: bridge creation --
	// 自动检测：package.json 含 "pi" 字段的扩展
	// 显式配置：profile.npmBuild 中的扩展名列表
	const bridgeResult = bb.ensureBridges(resources, profile.npmBuild);

	for (const d of bridgeResult.details) {
		switch (d.status) {
			case 'created':
				console.log(`      🌉  [npm:${d.name}] Created bridge: index.ts → src/index.ts`);
				writeLog('INFO', `Bridge index.ts created for ${d.name}`);
				npmBuildCount++;
				break;
			case 'skipped':
				if (d.reason) console.log(`      ⏭️  [npm:${d.name}] ${d.reason}`);
				break;
			case 'failed':
				console.error(`      ❌ [npm:${d.name}] Bridge failed: ${d.reason}`);
				writeLog('ERROR', `Bridge failed for ${d.name}: ${d.reason}`);
				npmBuildFailCount++;
				break;
		}
	}
	// ── Summary for this profile ──
	const skipTotal = Object.values(skipByType).reduce((a, b) => a + b, 0);
	const newTotal = Object.values(newItems).reduce((a, b) => a + b.length, 0);
	const updatedTotal = Object.values(updatedItems).reduce((a, b) => a + b.length, 0);
	const summaryParts: string[] = [];
	if (newTotal > 0) summaryParts.push(`${newTotal} new`);
	if (updatedTotal > 0) summaryParts.push(`${updatedTotal} updated`);
	if (skipTotal > 0 && opts.dryRun) summaryParts.push(`${skipTotal} would-be-skipped`);
	else if (skipTotal > 0) {
		const byTypeStr = Object.entries(skipByType)
			.filter(([_, c]) => c > 0)
			.map(([t, c]) => `${c} ${t}`)
			.join(', ');
		summaryParts.push(`${skipTotal} skipped (${byTypeStr})`);
	}
	if (npmCount > 0) summaryParts.push(`${npmCount} npm installs`);
	if (npmSkippedCount > 0) summaryParts.push(`${npmSkippedCount} npm installs cached`);
	if (npmFailCount > 0) summaryParts.push(`${npmFailCount} npm installs FAILED`);
	if (npmBuildCount > 0) summaryParts.push(`${npmBuildCount} npm builds`);
	if (npmBuildFailCount > 0) summaryParts.push(`${npmBuildFailCount} npm builds FAILED`);

	const summary = summaryParts.length > 0 ? summaryParts.join(', ') : 'no changes';
	console.log(`\n  ✅ [${name}] Done — ${summary}`);

	// ── Per-category breakdown (NEW / UPDATED / removed / kept) ──
	const absTarget = expandTargetPath(profile.target, PROJECT_ROOT);
	// filterActive 时复用 inline 的“默认不删”语义（见 processProfile 顶部说明）
	const isInline = opts.inline || filterActive;
	let hasStale = false;

	console.log(`\n  🗂️  "${name}" — per-category breakdown:\n`);
	// 未声明的资源类型：本 profile 不接管 → **不参与剪枝**（否则省略一个键就会删掉目标里的资产）。
	const unmanaged = unmanagedResourceTypes(profile);
	if (unmanaged.size > 0) {
		const list = [...unmanaged].join(', ');
		console.log(`    ⚠️  未声明的资源类型（不接管、不剪枝）：${list}`);
		if (opts.purge) {
			console.warn(`    ⚠️  --purge 已忽略上述未声明类型：要镜像为空请显式写 []`);
		}
	}
	for (const t of RESOURCE_TYPES) {
		if (unmanaged.has(t)) {
			console.log(`    ${t}/ [not declared — skipped]`);
			continue;
		}
		const n = newItems[t].length;
		const u = updatedItems[t].length;
		const s = skipByType[t];
		const protectedSet = PROTECTED_EXTERNAL[t];
		const { managed, thirdParty } = classifyDeletionCandidates(
			targetExistingNames[t],
			sourceNames[t],
			sourceInventory[t],
			protectedSet,
		);
		// 删除决策（ADR-0037）：--purge 全量镜像 / profile 默认严格剪枝 / inline 默认不删
		const { toDelete, toKeep } = computeDeletionDecision(
			managed,
			thirdParty,
			opts.purge,
			isInline,
		);
		const d = toDelete.length;
		const k = toKeep.length;

		const parts: string[] = [];
		if (n > 0) parts.push(`${n} NEW`);
		if (u > 0) parts.push(`${u} UPDATED`);
		if (s > 0) parts.push(`${s} skipped`);
		if (d > 0) parts.push(`${d} removed`);
		if (k > 0) parts.push(`${k} kept`);
		const status = parts.length > 0 ? ` [${parts.join(' | ')}]` : ' [no changes]';

		console.log(`    ${t}/${status}`);

		for (const c of toDelete) {
			hasStale = true;
			let delPath: string;
			if (t === 'extensions') {
				const tsPath = join(absTarget, t, c + '.ts');
				delPath = existsSync(tsPath) ? tsPath : join(absTarget, t, c);
			} else if (t === 'themes') {
				delPath = join(absTarget, t, c + '.json');
			} else {
				delPath = join(absTarget, t, c);
			}

			if (opts.dryRun) {
				console.log(`      🗑️  [would delete] ${delPath}`);
				removedItems[t].push(c);
			} else {
				try {
					if (existsSync(delPath)) {
						const isDir = statSync(delPath).isDirectory();
						if (isDir) {
							rmSync(delPath, { recursive: true, force: true });
						} else {
							rmSync(delPath, { force: true });
						}
						removedItems[t].push(c);
						writeLog('WARN', `[DELETE] ${t}:${c} → ${delPath}`);
					}
				} catch (err) {
					console.error(`      ❌ Failed to delete ${delPath}: ${err}`);
					writeLog('ERROR', `Failed to delete ${delPath}: ${err}`);
				}
			}
		}

		if (k > 0) {
			hasStale = true;
			for (const c of toKeep) {
				keptItems[t].push(c);
			}
			const why = isInline
				? ' (inline mode does not delete by default)'
				: ' (third-party asset, not managed by this repo)';
			console.warn(`      ⚠️  ${t}: ${k} stale item(s) kept in place${why}`);
			writeLog('WARN', `Profile "${name}" kept ${k} ${t} item(s) in place${why}`);
		}
	}

	if (!hasStale) {
		console.log(`      (no stale items — nothing to clean up)`);
	}
	console.log();

	writeLog('INFO', `Profile "${name}" completed (${resources.length} resources, ${summary})`);

	// 收集 stale 汇总：staleItems = removed ∪ kept（最终汇总表计数用）
	const staleItems: Record<ResourceType, string[]> = {} as Record<ResourceType, string[]>;
	for (const t of RESOURCE_TYPES) {
		staleItems[t] = [...removedItems[t], ...keptItems[t]];
	}

	// Collect extension names for overlap analysis
	const extensionNames: string[] = [];
	for (const r of resources) {
		if (r.type === 'extensions') {
			extensionNames.push(r.name);
		}
	}

	return {
		name,
		target: expandTargetPath(profile.target, PROJECT_ROOT),
		resources: resources.length,
		newItems,
		updatedItems,
		staleItems,
		staleRemovedItems: removedItems,
		staleKeptItems: keptItems,
		formConflictsRemoved,
		extensionNames,
		npmCount,
		npmSkippedCount,
		npmFailCount,
		npmBuildCount,
		npmBuildFailCount,
	};
}

// ══════════════════════════════════════════════════════════════════════════════
/**
 * Print a final aggregation table across all profiles, including extension overlap analysis.
 */
function printFinalSummaryTable(
	summaries: ProfileSummary[],
	_profileDescriptors: Array<{ name: string; target: string }>,
): void {
	const mode =
		process.argv.includes('--dry-run') || process.argv.includes('-n') ? ' (dry-run)' : '';
	console.log();
	console.log(`  ${'─'.repeat(58)}`);
	console.log(`   Final Summary${mode}`);
	console.log(`  ${'─'.repeat(58)}`);

	// Table header
	const sep = `  ${'─'.repeat(18)} ${'─'.repeat(9)} ${'─'.repeat(5)} ${'─'.repeat(7)} ${'─'.repeat(7)} ${'─'.repeat(5)}`;
	console.log(
		`  ${'Profile'.padEnd(18)} ${'Resources'.padStart(9)} ${'New'.padStart(5)} ${'Updated'.padStart(7)} ${'Stale'.padStart(7)} ${'npm'.padStart(5)}`,
	);
	console.log(sep);

	let totalResources = 0;
	let totalNew = 0;
	let totalUpdated = 0;
	let totalStale = 0;
	let totalNpm = 0;

	for (const s of summaries) {
		const n = Object.values(s.newItems).reduce((a, b) => a + b.length, 0);
		const u = Object.values(s.updatedItems).reduce((a, b) => a + b.length, 0);
		const st = Object.values(s.staleItems).reduce((a, b) => a + b.length, 0);
		const npm = s.npmCount + s.npmSkippedCount;

		console.log(
			`  ${s.name.padEnd(18)} ${String(s.resources).padStart(9)} ${String(n).padStart(5)} ${String(u).padStart(7)} ${String(st).padStart(7)} ${String(npm).padStart(5)}`,
		);

		totalResources += s.resources;
		totalNew += n;
		totalUpdated += u;
		totalStale += st;
		totalNpm += npm;
	}

	console.log(sep);
	console.log(
		`  ${'TOTAL'.padEnd(18)} ${String(totalResources).padStart(9)} ${String(totalNew).padStart(5)} ${String(totalUpdated).padStart(7)} ${String(totalStale).padStart(7)} ${String(totalNpm).padStart(5)}`,
	);

	// Extension overlap detection（两两配对，不是「所有 profile 的交集」）
	const overlaps = findPairwiseOverlaps(summaries);
	if (summaries.length >= 2) {
		console.log();
		if (overlaps.length > 0) {
			console.log(
				`  ⚠  Extension overlap: ${overlaps.length} extension(s) synced to multiple profiles`,
			);
			for (const { name, profiles: owners } of overlaps.slice(0, 8)) {
				console.log(`      ${name} → ${owners.join(', ')}`);
			}
			if (overlaps.length > 8) {
				console.log(`      ... and ${overlaps.length - 8} more`);
			}
		} else {
			console.log(`  OK  No extension overlap between profiles`);
		}
	}

	// Stale items summary — 分「已删除」与「保留」两类展示（ADR-0037）
	const removedStale: Array<{ profile: string; type: string; item: string }> = [];
	const keptStale: Array<{ profile: string; type: string; item: string }> = [];
	for (const s of summaries) {
		for (const t of ['extensions', 'skills', 'themes', 'prompts'] as const) {
			for (const item of s.staleRemovedItems[t]) {
				removedStale.push({ profile: s.name, type: t, item });
			}
			for (const item of s.staleKeptItems[t]) {
				keptStale.push({ profile: s.name, type: t, item });
			}
		}
	}

	if (removedStale.length > 0) {
		console.log();
		console.log('  🗑️  Stale items removed:');
		for (const { profile, type, item } of removedStale.slice(0, 10)) {
			console.log(`      ${profile}/${type}/${item}`);
		}
		if (removedStale.length > 10) {
			console.log(`      ... and ${removedStale.length - 10} more`);
		}
	}
	if (keptStale.length > 0) {
		console.log();
		console.log('  ⚠️  Stale items kept (not deleted):');
		for (const { profile, type, item } of keptStale.slice(0, 10)) {
			console.log(`      ${profile}/${type}/${item}`);
		}
		if (keptStale.length > 10) {
			console.log(`      ... and ${keptStale.length - 10} more`);
		}
	}

	// 形态冲突残留删除（同名单文件 vs 目录）
	const formConflicts: Array<{ profile: string; item: string }> = [];
	for (const s of summaries) {
		for (const item of s.formConflictsRemoved) {
			formConflicts.push({ profile: s.name, item });
		}
	}
	if (formConflicts.length > 0) {
		console.log();
		console.log('  🔄  Form conflicts backed up (single-file vs directory residue):');
		for (const { profile, item } of formConflicts.slice(0, 10)) {
			console.log(`      ${profile}/${item}`);
		}
		if (formConflicts.length > 10) {
			console.log(`      ... and ${formConflicts.length - 10} more`);
		}
	}

	console.log();
}

/**
 * Extract profile name+target descriptors for the summary table.
 */
function descriptors(
	profiles: Array<{ name: string; profile: ProfileConfig }>,
): Array<{ name: string; target: string }> {
	return profiles.map((p) => ({
		name: p.name,
		target: expandTargetPath(p.profile.target, PROJECT_ROOT),
	}));
}

// Main Execution
// ══════════════════════════════════════════════════════════════════════════════

async function main(): Promise<void> {
	const opts = parseArgs();

	console.log(`\n🔧 Pi Sync Tool — Profile-Driven Resource Sync\n`);

	if (opts.dryRun) {
		console.log('  ⚠️  DRY RUN MODE — no files will be written\n');
	}

	// `--target`（inline）与 `--profile`/`--all` 互斥：同时给出时 inline 会静默胜出、profile 被丢弃，
	// 属静默降级，直接报错（否则用户以为“按 profile 同步了”，实际去了别的目录）。
	if (opts.inline && (opts.profile || opts.all)) {
		const which = opts.profile ? `--profile ${opts.profile}` : '--all';
		console.error(
			`Error: --target 与 ${which} 互斥（不能同时使用）\n` +
				`       给了 --target ${opts.inlineTarget} 就进入 inline 模式，${which} 会被忽略。\n` +
				'       单插件到用户目录：--profile user-install --ext <name>\n' +
				'       指定目录：--ext <name> --target <dir>',
		);
		process.exit(1);
	}

	// 名称过滤 + profile 模式：必须显式指定 --profile。
	// 否则会按默认的“所有 profile”跑，把同名资产往多个 target 重复同步。
	if (!opts.inline && hasNameFilter(opts) && !opts.profile) {
		console.error(
			'Error: 在 profile 模式下用 --ext/--skill/--theme/--prompt 过滤时必须显式指定 --profile <name>\n' +
				'       （例：--profile user-install --ext permission-gate）\n' +
				'       若要同步到指定目录，请用 inline 模式：--ext <name> --target <dir>',
		);
		process.exit(1);
	}

	// ── Inline mode: build ad-hoc profile from CLI args ─────────────
	if (opts.inline) {
		if (!opts.inlineTarget) {
			console.error('Error: --target is required in inline mode');
			process.exit(1);
		}
		if (
			opts.inlineExtensions.length === 0 &&
			opts.inlineSkills.length === 0 &&
			opts.inlineThemes.length === 0 &&
			opts.inlinePrompts.length === 0
		) {
			console.error(
				'Error: At least one of --ext, --skill, --theme, or --prompt is required in inline mode',
			);
			process.exit(1);
		}

		// 安全护栏（AGENTS.md「本地同步」约束）：内联 --target 只允许指向隔离测试目录，
		// 禁止指向 ~/.pi/agent 等真实用户目录。--purge 下会递归删除目标中非本次同步的
		// 资源，误指向真实用户目录将造成不可逆数据丢失，故带 --purge 时强制阻断。
		if (opts.purge) {
			const resolvedTarget = expandTargetPath(opts.inlineTarget, PROJECT_ROOT);
			// realpath 解析符号链接：防止 --target 指向 ~/.pi/agent 的软链绕过护栏。
			// 目标可能尚不存在（首次同步），realpath 失败时回退到 resolve 后的路径。
			const canonicalTarget = safeRealpath(resolvedTarget) ?? resolvedTarget;
			// 同时阻断 ~/.pi 与 ~/.pi/agent：~/.pi 是后者父级，--purge 清空 ~/.pi 同样危险。
			const forbiddenRoots = [join(homedir(), '.pi'), join(homedir(), '.pi', 'agent')].map(
				(p) => safeRealpath(p) ?? p,
			);
			const isForbidden = forbiddenRoots.some((root) => {
				const rel = relative(root, canonicalTarget);
				return (
					canonicalTarget === root ||
					(rel !== '' && !rel.startsWith('..') && !isAbsolute(rel))
				);
			});
			if (isForbidden) {
				console.error(
					`  ❌ Refusing --purge against user agent directory: ${resolvedTarget}\n` +
						`     Inline --target must point to an isolated test dir (e.g. ./.pi/test),\n` +
						`     never ~/.pi/agent or ~/.pi. Use --profile user-install to sync the real user dir.`,
				);
				process.exit(1);
			}
		}

		const inlineProfile: ProfileConfig = {
			description: `Inline sync (${opts.inlineExtensions.length} ext, ${opts.inlineSkills.length} skill, ${opts.inlineThemes.length} theme, ${opts.inlinePrompts.length} prompt)`,
			target: opts.inlineTarget,
			extensions: opts.inlineExtensions.length > 0 ? opts.inlineExtensions : [],
			skills: opts.inlineSkills.length > 0 ? opts.inlineSkills : [],
			themes: opts.inlineThemes.length > 0 ? opts.inlineThemes : [],
			prompts: opts.inlinePrompts.length > 0 ? opts.inlinePrompts : [],
		};

		console.warn(
			`  ⚠️  Inline mode: syncing to "${opts.inlineTarget}" — does NOT delete anything in target${opts.purge ? '' : ' (use --purge to also clean non-synced files)'}.`,
		);
		writeLog(
			'WARN',
			`Inline sync to ${opts.inlineTarget}${opts.purge ? ' with --purge (cleanup enabled)' : ' (no deletion)'}`,
		);
		if (opts.purge) {
			console.warn(
				'  ⚠️  --purge enabled: target directory will be cleaned of resources NOT covered by this sync!',
			);
			writeLog('WARN', `--purge enabled for inline sync to ${opts.inlineTarget}`);
		}

		await processProfile('(inline)', inlineProfile, opts, {});
		writeLog('INFO', `Inline sync completed (target: ${inlineProfile.target})`);
		console.log(`  ✨ Inline sync done!`);
		console.log(`     Log: ${LOG_FILE}`);
		console.log();
		return;
	}

	// ── Config mode: load profiles from YAML ──────────────────────
	const config = loadConfig(opts.config);
	const profiles = selectProfiles(config, opts);

	if (opts.purge) {
		console.warn(
			'  ⚠️  --purge enabled: target directories will be cleaned of resources NOT covered by the synced profiles!',
		);
		writeLog('WARN', '--purge enabled for profile sync');
	}

	console.log(`  Config: ${opts.config}`);

	if (opts.all) {
		console.log(`  Profiles: ALL (${profiles.length} total)`);
	} else {
		console.log(`  Profile: "${profiles[0].name}"`);
	}
	console.log();

	// 配置校验前置（ADR-0037「不可逆操作边界」）：先把**所有选中 profile** 校验一遍。
	// 校验必须发生在**任何写入/删除之前**——否则 --all（默认行为）时前序 profile 已经剪枝删过文件，
	// 才因为后序 profile 写错而中断，目标停在中间状态（实测：first 已写入且已删掉旧资产）。
	for (const { name, profile } of profiles) {
		validateProfileDeclaration(name, profile, opts);
	}

	const summaries: ProfileSummary[] = [];
	for (const { name, profile } of profiles) {
		const s = await processProfile(name, profile, opts, config.retiredAssets ?? {});
		summaries.push(s);
	}

	// ── 配置重置交互（ADR-0037 修订） ──────────────────────────
	// 仅收集「被删除、且目标下已保存过 pi-config profile」的插件（更新不再提示重置）。
	// dry-run 仅预览 [would reset]，不交互、不落盘；非 TTY 由 interactiveMultiSelect 自动降级为全保留。
	const resetCandidates: ConfigResetCandidate[] = [];
	for (const s of summaries) {
		resetCandidates.push(
			...collectConfigResetCandidates(s.target, s.staleRemovedItems.extensions),
		);
	}
	if (resetCandidates.length > 0) {
		if (opts.dryRun) {
			for (const c of resetCandidates) {
				console.log(`  🔄  [would reset] ${c.plugin} (${c.reason})`);
			}
		} else {
			const items = resetCandidates.map((c) => `${c.plugin} [${c.reason}]`);
			const selected = await interactiveMultiSelect(
				'配置重置：以下插件已被删除。勾选要重置为默认 profile 的项（未勾选 = 保留现有配置；重置前自动备份）',
				items,
			);
			const resetNames = resetConfigProfiles(resetCandidates, selected, writeLog);
			if (resetNames.length > 0) {
				console.log(`  🔄  Config profiles reset: ${resetNames.join(', ')}`);
			} else {
				console.log('  (config profiles kept — nothing reset)');
			}
		}
	}

	printFinalSummaryTable(summaries, descriptors(profiles));

	const totalProfiles = profiles.length;
	const mode = opts.dryRun ? ' (dry run)' : '';
	console.log(`  ✨ All done! ${totalProfiles} profile(s) synced${mode}`);
	console.log(`     Log: ${LOG_FILE}`);
	console.log();
}

main().catch((err) => {
	// 用户配置/用法错误：给一行可执行的提示，不打堆栈（它不是崩溃）。
	if (err instanceof SyncConfigError) {
		console.error(`Error: ${err.message}`);
		writeLog('ERROR', `Error: ${err.message}`);
		process.exit(1);
	}
	console.error('Fatal error:', err);
	writeLog('ERROR', `Fatal error: ${err}`);
	process.exit(1);
});
