#!/usr/bin/env node
/** Shared, offline materializer for package sync and export (ADR-0137). */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
	cpSync,
	globSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from '@earendil-works/pi-coding-agent';

import { listBundledSkills } from './bundled-resources.mjs';

const SOURCE_EXCLUDES = new Set([
	'node_modules',
	'dist',
	'.git',
	'test',
	'tmp',
	'temp',
	'package-lock.json',
	'pnpm-lock.yaml',
	'yarn.lock',
	'tsconfig.json',
]);
export const CATALOG_SCHEMA = 3;
export const CATALOG_FILE = 'catalog.json';
export const DEPENDENCY_FIELDS = [
	'dependencies',
	'devDependencies',
	'optionalDependencies',
	'peerDependencies',
];
export const isVersion = (value) =>
	typeof value === 'string' &&
	/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(
		value,
	);

function stat(path, follow = false) {
	try {
		return (follow ? statSync : lstatSync)(path);
	} catch (error) {
		if (error.code === 'ENOENT') return undefined;
		throw error;
	}
}

export function readJson(path, optional = false) {
	let text;
	try {
		text = readFileSync(path, 'utf8');
	} catch (error) {
		if (optional && error.code === 'ENOENT') return undefined;
		throw error;
	}
	try {
		const value = JSON.parse(text);
		if (!value || typeof value !== 'object' || Array.isArray(value))
			throw new Error('需要 JSON 对象');
		return value;
	} catch (error) {
		throw new Error(`${path}: ${error.message}`, { cause: error });
	}
}

function rejectSymlink(path) {
	if (stat(path)?.isSymbolicLink()) throw new Error(`拒绝改写符号链接：${path}`);
}

export function writeJsonAtomic(path, value) {
	rejectSymlink(path);
	mkdirSync(dirname(path), { recursive: true });
	const file = join(dirname(path), `.json-${randomUUID()}`);
	try {
		writeFileSync(file, JSON.stringify(value, null, '\t') + '\n', {
			flag: 'wx',
			mode: stat(path)?.mode ?? 0o600,
		});
		renameSync(file, path);
	} catch (cause) {
		// Write or rename failed; the live JSON has not been replaced.
		if (cause.code !== 'EEXIST') rmSync(file, { force: true });
		throw new Error(`无法写入 ${path}: ${cause.message}`, { cause });
	}
}

const unitDirs = (root) =>
	(stat(root)?.isDirectory() ? readdirSync(root).sort() : [])
		.flatMap((cat) => {
			const dir = join(root, cat);
			return stat(dir)?.isDirectory()
				? readdirSync(dir)
						.sort()
						.map((name) => join(dir, name))
				: [];
		})
		.filter((dir) => stat(dir)?.isDirectory());

export function discoverExtensionUnits(repoRoot) {
	return unitDirs(join(repoRoot, 'extensions')).flatMap((dir) => {
		const manifest = join(dir, 'package.json');
		const pkg = readJson(manifest, true);
		if (!pkg) {
			if (
				['index.ts', 'index.js', 'src/index.ts', 'src/index.js'].some((entry) =>
					stat(join(dir, entry), true)?.isFile(),
				)
			)
				throw new Error(`${dir}: 扩展入口缺 package.json`);
			return [];
		}
		return [
			{
				id: dir.split(sep).at(-1),
				kind: 'extension',
				dir,
				sourceName: pkg.name,
				version: pkg.version,
				versionSource: 'package',
				entry: manifestEntry(pkg, join(dir, 'package.json')),
				requires: pkg.pi?.requires ?? [],
				requiresOptional: pkg.pi?.requiresOptional ?? [],
				dependencies: pkg.dependencies ?? {},
			},
		];
	});
}

export function skillMetadata(path, key) {
	const text = readFileSync(path, 'utf8');
	let frontmatter;
	try {
		({ frontmatter } = parseFrontmatter(text));
	} catch (cause) {
		throw new Error(`${path}: 无法解析技能 frontmatter：${cause.message}`, { cause });
	}
	if (typeof frontmatter !== 'object' || Array.isArray(frontmatter))
		throw new Error(`${path}: 技能 frontmatter 必须为映射`);
	return Object.hasOwn(frontmatter, key) ? frontmatter[key] : undefined;
}

export function discoverSkillUnits(repoRoot) {
	return unitDirs(join(repoRoot, 'skills')).flatMap((dir) => {
		const skillMd = join(dir, 'SKILL.md');
		if (!stat(skillMd)?.isFile()) return [];
		const id = dir.split(sep).at(-1);
		const version = skillMetadata(skillMd, 'version');
		if (!isVersion(version)) throw new Error(`${skillMd}: frontmatter version 缺失或非 semver`);
		return [
			{
				id,
				kind: 'skill',
				dir,
				sourceName: null,
				version,
				versionSource: 'frontmatter',
				entry: `skills/${id}/SKILL.md`,
				requires: [],
				requiresOptional: [],
				dependencies: {},
			},
		];
	});
}

export const discoverUnits = (repoRoot) => [
	...discoverExtensionUnits(repoRoot),
	...discoverSkillUnits(repoRoot),
];
const unitKey = ({ kind, id }) => `${kind}:${id}`;
/**
 * 分发单元 id → 落盘安装名。
 *
 * `DEMO:` 前缀是**历史遗留垫片**（ADR-0151）：旧版本用冒号作演示标记，而冒号是
 * NTFS 保留字符（克隆/检出即失败），源目录已统一改为 `demo-*`。保留该归一化是为了
 * 让旧目标目录（`<target>/extensions/DEMO:*`）与旧 profile 条目仍能被识别，否则它们
 * 会被当成第三方资产永久保留，并与新副本双装。
 */
export const extensionInstallId = (id) => id.replace(/^DEMO:/, 'demo-');
const installId = (unit) =>
	unit.kind === 'skill' ? `skill-${unit.id}` : extensionInstallId(unit.id);
const localId = (id) =>
	typeof id === 'string' &&
	/^[\w][\w.-]*$/.test(id) &&
	!id.endsWith('.') &&
	!/^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(id);

const LEGACY_PACKAGE_NAMES = {
	org: 'pi-extension-org',
	preset: 'pi-extension-preset',
	review: 'pi-extension-review',
	sandbox: 'pi-extension-sandbox',
	worktree: 'pi-worktree',
	'custom-compaction': '@zenone/custom-compaction',
	'custom-rename': '@zenone/custom-rename',
	'demo-catch-the-fox': '@zenone/pi-catch-the-fox',
};

export function extensionPackageNames({ id, sourceName }) {
	const legacy = Object.hasOwn(LEGACY_PACKAGE_NAMES, id) ? LEGACY_PACKAGE_NAMES[id] : undefined;
	return [sourceName, legacy].filter(Boolean);
}

// Pi discovers a directory's own entry first, otherwise one level of file/directory extensions.
function explicitExtensionEntries(path) {
	const info = stat(path, true);
	if (info?.isFile()) return [path];
	if (!info?.isDirectory()) return [];
	const ownEntries = (dir) => {
		const manifest = readJson(join(dir, 'package.json'), true)?.pi?.extensions;
		const entries = (manifest ?? [])
			.map((entry) => resolve(dir, entry))
			.filter((entry) => stat(entry, true)?.isFile());
		if (entries.length) return entries;
		const index = ['index.ts', 'index.js']
			.map((entry) => join(dir, entry))
			.find((entry) => stat(entry, true)?.isFile());
		return index ? [index] : [];
	};
	const own = ownEntries(path);
	if (own.length) return own;
	const makeIgnore = createRequire(import.meta.resolve('@earendil-works/pi-coding-agent'))(
		'ignore',
	);
	const ignore = makeIgnore();
	for (const name of ['.gitignore', '.ignore', '.fdignore']) {
		const file = join(path, name);
		if (stat(file, true)) ignore.add(readFileSync(file, 'utf8'));
	}
	return readdirSync(path).flatMap((name) => {
		if (name.startsWith('.') || name === 'node_modules') return [];
		const child = join(path, name);
		const info = stat(child, true);
		if (ignore.ignores(info?.isDirectory() ? `${name}/` : name)) return [];
		if (info?.isDirectory()) return ownEntries(child);
		return info?.isFile() && /\.[jt]s$/.test(name) ? [child] : [];
	});
}

function localPackageExtensionEntries(ref) {
	const { path, entry } = ref;
	const manifest = readJson(join(path, 'package.json'), true)?.pi;
	const declared = manifest?.extensions;
	const filtered = typeof entry === 'object';
	const patterns = filtered ? entry.extensions : undefined;
	if (
		declared !== undefined &&
		(!Array.isArray(declared) || declared.some((item) => typeof item !== 'string'))
	)
		throw new Error(`${path}/package.json: pi.extensions 必须是字符串数组`);
	const relativeEntry = (file) => relative(path, file);
	if (declared?.length) {
		const overrides = declared.filter((item) => /^[+!-]/.test(item));
		const files = declared
			.filter((item) => !/^[+!-]/.test(item))
			.flatMap((item) =>
				/[*?]/.test(item)
					? globSync(item, { cwd: path })
							.filter((match) =>
								match
									.split(sep)
									.every((part) => part === '..' || !part.startsWith('.')),
							)
							.map((match) => resolve(path, match))
					: [resolve(path, item)],
			)
			.flatMap(explicitExtensionEntries);
		return files.filter((file) => {
			const rel = relativeEntry(file);
			return (
				(!overrides.length ||
					entryEnabled({ entry: { extensions: overrides } }, rel, file)) &&
				entryEnabled(ref, rel, file)
			);
		});
	}
	const dir = join(path, 'extensions');
	const otherResources = ['skills', 'themes', 'prompts'].some(
		(key) => manifest?.[key] !== undefined,
	);
	if (patterns !== undefined || (declared === undefined && (filtered || !otherResources))) {
		if (stat(dir, true)?.isDirectory())
			return explicitExtensionEntries(dir).filter((file) =>
				entryEnabled(ref, relativeEntry(file), file),
			);
		if (
			declared === undefined &&
			!otherResources &&
			patterns === undefined &&
			entry?.autoload !== false
		)
			return explicitExtensionEntries(path).filter((file) => dirname(file) === path);
	}
	return [];
}

export function legacyExtensions(
	target,
	ids,
	sourceNames = [],
	referenceUnits = [],
	explicit = [],
	includeAuto = true,
) {
	const dir = join(target, 'extensions');
	const fingerprints = new Set(
		referenceUnits.flatMap(({ dir, entry }) => {
			if (!entry || !stat(join(dir, entry), true)?.isFile()) return [];
			return [sha256(readFileSync(join(dir, entry)))];
		}),
	);
	const matchesEntry = (path) =>
		fingerprints.size > 0 && fingerprints.has(sha256(readFileSync(path)));
	const hasEntry = (path) => {
		const manifest = readJson(join(path, 'package.json'), true);
		const known = !ids || sourceNames.includes(manifest?.name);
		const declared = manifest?.pi?.extensions;
		const entries = Array.isArray(declared) ? declared : [];
		return [...entries, 'index.ts', 'index.js'].some((entry) => {
			if (typeof entry !== 'string') return false;
			const candidate = resolve(path, entry);
			return stat(candidate, true)?.isFile() && (known || matchesEntry(candidate));
		});
	};
	const auto = includeAuto && stat(dir, true)?.isDirectory() ? readdirSync(dir) : [];
	const matches = auto.filter((name) => {
		if (ids?.includes(name.replace(/\.[jt]s$/, ''))) return true;
		if (name.startsWith('.') || name === 'node_modules') return false;
		const path = join(dir, name);
		const info = stat(path, true);
		return info?.isDirectory()
			? hasEntry(path)
			: info?.isFile() && /\.[jt]s$/.test(name) && (!ids || matchesEntry(path));
	});
	const matchesPath = (path) => {
		const name = readJson(join(dirname(path), 'package.json'), true)?.name;
		return (
			!ids ||
			sourceNames.includes(name) ||
			ids.includes(basename(path).replace(/\.[jt]s$/, '')) ||
			matchesEntry(path)
		);
	};
	return [
		...matches,
		...explicit.flatMap((ref) => {
			const path = typeof ref === 'string' ? ref : ref.path;
			const info = stat(path, true);
			if (info?.isFile()) return matchesPath(path) ? [path] : [];
			if (!info?.isDirectory()) return [];
			if (typeof ref === 'string')
				return hasEntry(path) ? [path] : explicitExtensionEntries(path).filter(matchesPath);
			return localPackageExtensionEntries(ref).filter(
				(entry) =>
					matchesPath(entry) ||
					sourceNames.includes(readJson(join(path, 'package.json'), true)?.name),
			);
		}),
	];
}

export function legacySkills(
	target,
	ids,
	explicit = [],
	includeAuto = true,
	enabled = () => true,
	mode = 'pi',
) {
	if (!ids.length) return [];
	const matches = [];
	const parents = new Set();
	const inspect = (path, fallback) => {
		if (!enabled(path)) return;
		const name = skillMetadata(path, 'name');
		if (ids.includes(fallback) || (typeof name === 'string' && ids.includes(name)))
			matches.push(relative(target, path));
	};
	const makeIgnore = createRequire(import.meta.resolve('@earendil-works/pi-coding-agent'))(
		'ignore',
	);
	const walk = (dir, root = dir, ignore = makeIgnore()) => {
		if (!stat(dir, true)?.isDirectory()) return;
		const prefix = dir === root ? '' : `${toPosix(relative(root, dir))}/`;
		for (const name of ['.gitignore', '.ignore', '.fdignore']) {
			const file = join(dir, name);
			if (!stat(file, true)?.isFile()) continue;
			for (const rule of readFileSync(file, 'utf8').split(/\r?\n/)) {
				if (!rule.trim() || rule.trimStart().startsWith('#')) continue;
				const negative = rule.startsWith('!');
				const pattern = (negative ? rule.slice(1) : rule).replace(/^\//, '');
				if (pattern) ignore.add(`${negative ? '!' : ''}${prefix}${pattern}`);
			}
		}
		const real = realpathSync(dir);
		if (parents.has(real)) throw new Error(`旧技能目录存在循环链接：${dir}`);
		const declared = join(dir, 'SKILL.md');
		if (stat(declared, true)?.isFile() && !ignore.ignores(`${prefix}SKILL.md`)) {
			inspect(declared, basename(dir));
			return;
		}
		parents.add(real);
		for (const name of readdirSync(dir)) {
			if (name.startsWith('.') || name === 'node_modules') continue;
			const path = join(dir, name);
			const info = stat(path, true);
			if (info?.isDirectory() && !ignore.ignores(`${prefix}${name}/`))
				walk(path, root, ignore);
			else if (
				(mode === 'agents' ? dir !== root : dir === root) &&
				info?.isFile() &&
				name.endsWith('.md') &&
				!ignore.ignores(name)
			)
				inspect(path, name.slice(0, -3));
		}
		parents.delete(real);
	};
	if (includeAuto) walk(join(target, 'skills'));
	for (const path of explicit) {
		const info = stat(path, true);
		if (info?.isDirectory()) walk(path);
		else if (info?.isFile() && path.endsWith('.md')) {
			const fallback =
				basename(path) === 'SKILL.md' ? basename(dirname(path)) : basename(path, '.md');
			inspect(path, fallback);
		}
	}
	return matches;
}

function canonicalPath(path) {
	if (stat(path, true)) return realpathSync(path);
	const parent = dirname(path);
	return parent === path ? path : join(canonicalPath(parent), basename(path));
}

export function normalizePiPath(path) {
	const home = process.env.HOME || homedir();
	if (path === '~') return home;
	if (path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\')))
		return join(home, path.slice(2));
	return path.startsWith('file://') ? fileURLToPath(path) : path;
}
const toPosix = (path) => path.split(sep).join('/');

const nonLocalSource = /^(npm|git|github|https?|ssh|builtin):/;

function localReferences(settings, target, keys) {
	return keys.flatMap((key) => {
		const entries = settings[key] === undefined ? [] : settings[key];
		if (!Array.isArray(entries)) throw new Error(`${target}/settings.json: ${key} 必须是数组`);
		return entries.flatMap((entry) => {
			const source =
				typeof entry === 'string' ? entry : key === 'packages' ? entry?.source : undefined;
			if (typeof source !== 'string' || !source.trim())
				throw new Error(`${target}/settings.json: ${key} 含无效声明`);
			const value = source.trim();
			if (key === 'packages' ? nonLocalSource.test(value) : /^[+!-]/.test(value)) return [];
			return [resolve(target, normalizePiPath(value))];
		});
	});
}

/**
 * 模拟 pi 对**已安装本地包**实际会加载哪些技能（双加载预检用）。
 *
 * ⚠️ 刻意与 `listBundledSkills`（ADR-0164，sync/门禁的「我们装什么」）不同源：
 * 这里问的是「pi 实际加载什么」，所以必须保留对象源的目录约定回退与 settings
 * filter/override 语义（pi 的 `localPackageSkills` 等价物）。要改后者请先确认
 * pi 本体的 `collectPackageResources` 分支语义。
 */
function localPackageSkills(ref, ids) {
	const { path, entry } = ref;
	const pi = readJson(join(path, 'package.json'), true)?.pi;
	const declared = pi?.skills;
	if (
		declared !== undefined &&
		(!Array.isArray(declared) || declared.some((item) => typeof item !== 'string'))
	)
		throw new Error(`${path}/package.json: pi.skills 必须是字符串数组`);
	const filtered = typeof entry === 'object';
	const useConvention =
		!declared?.length &&
		((filtered && (entry.skills !== undefined || entry.autoload === false)) ||
			(declared === undefined &&
				(filtered ||
					!['extensions', 'themes', 'prompts'].some((key) => pi?.[key] !== undefined))));
	const isOverride = (item) => /^[+!-]/.test(item);
	const locations = useConvention
		? [join(path, 'skills')]
		: (declared ?? [])
				.filter((item) => !isOverride(item))
				.flatMap((item) =>
					/[*?]/.test(item)
						? globSync(item, { cwd: path })
								.filter((match) =>
									match
										.split(sep)
										.every((part) => part === '..' || !part.startsWith('.')),
								)
								.map((match) => resolve(path, match))
						: [resolve(path, item)],
				);
	const overrides = (declared ?? []).filter(isOverride);
	return legacySkills(path, ids, locations, false, (file) => {
		const rel = relative(path, file);
		return (
			(!overrides.length ||
				entryEnabled({ path, entry: { skills: overrides } }, rel, file, 'skills')) &&
			entryEnabled(ref, rel, file, 'skills') === true
		);
	}).map((file) => resolve(path, file));
}

function agentsSkillDirs(target) {
	const dirs = new Set([join(process.env.HOME || homedir(), '.agents', 'skills')]);
	const project = distributionScopes(target).find((scope) => basename(scope) === CONFIG_DIR_NAME);
	if (project) {
		for (let dir = dirname(project); ; dir = dirname(dir)) {
			dirs.add(join(dir, '.agents', 'skills'));
			if (stat(join(dir, '.git')) || dir === dirname(dir)) break;
		}
	}
	return [...dirs];
}

/**
 * 技能名口径：`<dir>/SKILL.md` → 目录名；agents 模式下的裸 `<name>.md` → 去后缀文件名。
 * `basename(p, '/SKILL.md')` 不能用（第二个参数是扩展名后缀，不是路径段）。
 */
function skillNameOf(path) {
	const base = basename(path);
	return base === 'SKILL.md' ? basename(dirname(path)) : base.replace(/\.md$/, '');
}

export function distributedLegacySkills(target, ids, root) {
	if (!ids.length) return [];
	const own = root && canonicalPath(resolve(root)) + sep;

	// 同一批收集器，两种口径不能混：
	//  · provided（excludeLegacy=false）：目标自己装了同名技能就算「已提供」，包括本作用域
	//    自己的包目录与包布局安装。否则 `.agents` 同名双加载检测会被静默关掉
	//    （目标装了 uv、`~/.agents/skills` 也有 uv，pi 会加载两次，却不报）。
	//  · 旧布局清单（excludeLegacy=true）：排除本作用域自己的包目录与带 catalog.json 的
	//    包布局安装，否则跨作用域预检会把另一侧合法的包目录误判成 legacy 入口。
	const collect = (excludeLegacy) =>
		distributionScopes(target).flatMap((scope) => {
			const settings = readJson(join(scope, 'settings.json'), true) ?? {};
			const explicit = localReferences(settings, scope, ['skills']).filter(
				(path) => !excludeLegacy || !own || !canonicalPath(path).startsWith(own),
			);
			const packaged = localPackages(settings, scope).flatMap((ref) => {
				// 单文件入口（如 `./<ns>/feat/index.ts`）不是包目录，读不到 `package.json`。
				if (!stat(ref.path)?.isDirectory()) return [];
				if (excludeLegacy && own && canonicalPath(ref.path).startsWith(own)) return [];
				if (excludeLegacy && stat(join(dirname(ref.path), CATALOG_FILE), true)?.isFile())
					return [];
				return localPackageSkills(ref, ids);
			});
			return [...legacySkills(scope, ids, explicit), ...packaged].map((path) =>
				resolve(scope, path),
			);
		});

	const fromScopes = collect(true);
	// `~/.agents/skills` 由 pi 作为 agent-private 加载；只有同名技能**也**由目标提供时才双加载。
	const provided = new Set(collect(false).map(skillNameOf));
	const agentsSkills = agentsSkillDirs(target).flatMap((dir) =>
		legacySkills(dir, ids, [dir], false, undefined, 'agents')
			.map((file) => resolve(dir, file))
			.filter((path) => provided.has(skillNameOf(path))),
	);

	return [...new Set([...agentsSkills, ...fromScopes])];
}

export function distributionScopes(target) {
	const agent = canonicalPath(resolve(getAgentDir()));
	const current = canonicalPath(resolve(target));
	if (current === agent) return [...new Set([current, canonicalPath(resolve(CONFIG_DIR_NAME))])];
	if (basename(resolve(target)) === CONFIG_DIR_NAME) return [current, agent];
	return [current];
}

export const distributionScopeNote = (target) =>
	`双加载预检范围：${[...distributionScopes(target), ...agentsSkillDirs(target)].join('、')}；其他项目及非本地包未核对`;

function localPackages(settings, target) {
	const entries = settings.packages === undefined ? [] : settings.packages;
	if (!Array.isArray(entries)) throw new Error(`${target}/settings.json: packages 必须是数组`);
	return entries.flatMap((entry) => {
		const source = typeof entry === 'string' ? entry : entry?.source;
		if (typeof source !== 'string') throw new Error('settings.json: 包条目缺 source');
		const value = source.trim();
		if (nonLocalSource.test(value)) return [];
		return [{ path: resolve(target, normalizePiPath(value)), entry, source }];
	});
}

export function flatPackageConflicts(target, names, skillIds, repoRoot) {
	const selected = discoverExtensionUnits(repoRoot).filter(({ id }) => names.includes(id));
	const skills = [
		...new Set([
			...skillIds,
			...selected.flatMap(({ dir }) => listEmbeddedSkills(dir).map((path) => basename(path))),
		]),
	];
	const extensions = [];
	const skillConflicts = [];
	for (const scope of distributionScopes(target)) {
		const settings = readJson(join(scope, 'settings.json'), true) ?? {};
		const packages = localPackages(settings, scope);
		if (selected.length)
			extensions.push(
				...legacyExtensions(
					scope,
					names,
					selected.flatMap(extensionPackageNames),
					selected,
					packages,
					false,
				),
			);
		if (skills.length)
			skillConflicts.push(...packages.flatMap((ref) => localPackageSkills(ref, skills)));
	}
	return { extensions, skills: skillConflicts };
}

function referencesPath(reference, path) {
	return (
		reference === path ||
		reference.startsWith(path + sep) ||
		(stat(reference, true)?.isDirectory() && path.startsWith(reference + sep))
	);
}

export function explicitAssetReferences(target, paths) {
	const assets = paths.map((path) => canonicalPath(resolve(path)));
	return distributionScopes(target).flatMap((scope) => {
		const file = join(scope, 'settings.json');
		const settings = readJson(file, true) ?? {};
		return localReferences(settings, scope, ['packages', 'extensions', 'skills'])
			.filter((entry) => assets.some((asset) => referencesPath(canonicalPath(entry), asset)))
			.map((entry) => `${file}: ${entry}`);
	});
}

export function installedPackages(settings, target, namespace) {
	const root = resolve(target, namespace);
	const canonicalRoot = canonicalPath(root);
	return localPackages(settings, target).flatMap(({ path, entry, source }) => {
		const lexicalId = relative(root, path);
		const id = localId(lexicalId) ? lexicalId : relative(canonicalRoot, canonicalPath(path));
		return localId(id) ? [{ id, entry, source, path }] : [];
	});
}

// Match the host's minimatch (rather than Node's glob, which e.g. folds case on macOS).
// Resolve lazily so the verifier does not need Pi for targets without glob filters.
let minimatch;
function matchesPiGlob(value, pattern) {
	if (!minimatch) {
		const host = import.meta.resolve('@earendil-works/pi-coding-agent');
		({ minimatch } = createRequire(host)('minimatch'));
	}
	return minimatch(toPosix(value), pattern);
}

// A negative override attached to the old path cannot safely be replayed at a new path.
export function legacyDisableRules(settings, target, paths) {
	return (settings?.extensions ?? []).filter((rule) => {
		if (!/^[-!]/.test(rule)) return false;
		const pattern = toPosix(normalizePiPath(rule.slice(1)));
		return paths.some((path) => {
			const rel = toPosix(relative(target, path));
			return rule.startsWith('-')
				? rel === pattern.replace(/^\.\//, '') || toPosix(path) === pattern
				: [rel, basename(path), path].some((value) => matchesPiGlob(value, pattern));
		});
	});
}

// Pi applies package-local includes/excludes, then exact forced overrides.
function entryEnabled(declaration, entry, livePath, resource = 'extensions') {
	if (typeof declaration.entry === 'string') return true;
	const { [resource]: patterns, autoload } = declaration.entry;
	if (
		patterns !== undefined &&
		(!Array.isArray(patterns) || patterns.some((p) => typeof p !== 'string'))
	)
		throw new Error(
			`settings.json: ${declaration.id ?? declaration.path}.${resource} 必须是字符串数组`,
		);
	const exactPaths = [entry, livePath];
	if (resource === 'skills' && basename(entry) === 'SKILL.md')
		exactPaths.push(dirname(entry), dirname(livePath));
	const exact = (pattern) =>
		exactPaths.some(
			(value) => toPosix(value) === toPosix(normalizePiPath(pattern.replace(/^\.[/\\]/, ''))),
		);
	const glob = (pattern) => {
		const normalized = toPosix(normalizePiPath(pattern));
		return [...exactPaths, ...exactPaths.map((path) => basename(path))].some((value) =>
			matchesPiGlob(value, normalized),
		);
	};
	if (autoload === false) {
		const match = patterns?.findLast((p) =>
			/^[+-]/.test(p) ? exact(p.slice(1)) : glob(p.replace(/^!/, '')),
		);
		return match === undefined ? undefined : !/^[-!]/.test(match);
	}
	if (!patterns) return true;
	if (!patterns.length || patterns.some((p) => p.startsWith('-') && exact(p.slice(1))))
		return false;
	if (patterns.some((p) => p.startsWith('+') && exact(p.slice(1)))) return true;
	const includes = patterns.filter((p) => !/^[+!-]/.test(p));
	return (
		(!includes.length || includes.some(glob)) &&
		!patterns.some((p) => p.startsWith('!') && glob(p.slice(1)))
	);
}

function explicitExtensionStatus(settings, scope, livePath, liveDir, stagedDir, entry) {
	const entries = settings.extensions ?? [];
	const isPattern = (value) => /^[+!-]/.test(value) || /[*?]/.test(value);
	if (
		!Array.isArray(entries) ||
		entries.some((value) => typeof value !== 'string' || !value.trim())
	)
		throw new Error(`${scope}/settings.json: extensions 必须是有效的字符串数组`);
	const paths = entries
		.filter((value) => !isPattern(value))
		.map((value) => resolve(scope, normalizePiPath(value.trim())));
	const matches = paths.some((path) => {
		if (path === livePath) return true;
		if (path === liveDir)
			return explicitExtensionEntries(stagedDir).includes(join(stagedDir, entry));
		return explicitExtensionEntries(path).includes(livePath);
	});
	if (!matches) return undefined;
	const patterns = entries.filter(isPattern);
	return (
		!patterns.length ||
		entryEnabled({ entry: { extensions: patterns } }, relative(scope, livePath), livePath)
	);
}

export function availableExtensions(items, directoryOf, settings, target, namespace) {
	// Pi resolves project packages ahead of same-path user packages, without following aliases
	// for package identity. A project autoload=false declaration only overrides matched entries.
	const agent = resolve(getAgentDir());
	const targetIsAgent = canonicalPath(resolve(target)) === canonicalPath(agent);
	const scopes = distributionScopes(target);
	const project = targetIsAgent ? resolve(CONFIG_DIR_NAME) : resolve(target);
	const paired = settings && scopes.length > 1;
	const projectSettings = targetIsAgent
		? paired && (readJson(join(project, 'settings.json'), true) ?? {})
		: settings;
	const userSettings = targetIsAgent
		? settings
		: paired && (readJson(join(agent, 'settings.json'), true) ?? {});
	const projectDeclarations = projectSettings ? localPackages(projectSettings, project) : [];
	const userDeclarations = userSettings ? localPackages(userSettings, agent) : [];
	const pathKey = (path) => (process.platform === 'win32' ? path.toLowerCase() : path);
	const projectByPath = new Map(projectDeclarations.map((ref) => [pathKey(ref.path), ref]));
	const effectivePackages = paired
		? [
				...projectDeclarations,
				...userDeclarations.filter((ref) => {
					const override = projectByPath.get(pathKey(ref.path));
					return !override || override.entry.autoload === false;
				}),
			]
		: settings
			? localPackages(settings, target)
			: [];
	const declarations =
		settings &&
		new Map(installedPackages(settings, target, namespace).map((item) => [item.id, item]));
	return new Set(
		items
			.filter((item) => {
				if (item.kind !== 'extension' || !item.entry) return false;
				const dir = directoryOf(item.id);
				const entry = item.entry.replace(/^\.\//, '');
				if (!stat(dir)?.isDirectory() || !stat(join(dir, entry))?.isFile()) return false;
				const manifest = readJson(join(dir, 'package.json'), true);
				if (
					manifest?.name !== item.sourceName ||
					!manifest.pi?.extensions?.includes(item.entry)
				)
					return false;
				if (!declarations) return true;
				const declaration = declarations.get(item.id);
				if (!declaration) return false;
				const realDir = pathKey(canonicalPath(declaration.path));
				const packageEntries = new Map();
				for (const ref of effectivePackages) {
					if (pathKey(canonicalPath(ref.path)) !== realDir) continue;
					const path = join(ref.path, entry);
					const enabled = entryEnabled(ref, entry, path);
					if (enabled !== undefined && !packageEntries.has(path))
						packageEntries.set(path, enabled);
				}
				// Pi records exact package paths first, then explicit project and user paths;
				// an explicit alias survives until the final canonical-path deduplication.
				for (const [scope, scoped] of paired
					? [
							[project, projectSettings],
							[agent, userSettings],
						]
					: [[target, settings]]) {
					for (const ref of [declaration, ...effectivePackages]) {
						if (pathKey(canonicalPath(ref.path)) !== realDir) continue;
						const path = join(ref.path, entry);
						if (packageEntries.has(path)) continue;
						const enabled = explicitExtensionStatus(
							scoped,
							scope,
							path,
							ref.path,
							dir,
							entry,
						);
						if (enabled !== undefined) return enabled;
					}
				}
				return packageEntries.values().next().value ?? false;
			})
			.map((item) => item.sourceName),
	);
}

export function runtimeDependencyProblems(items, directoryOf, settings, target, namespace) {
	const available = availableExtensions(items, directoryOf, settings, target, namespace);
	const problems = [];
	for (const { id, kind, runtimeRequires } of items) {
		if (kind !== 'extension') continue;
		const path = join(directoryOf(id), 'package.json');
		const manifest = readJson(path, true);
		if (!manifest) {
			problems.push(`${id}: 缺少 ${path}`);
			continue;
		}
		const requires = manifest.pi?.requires === undefined ? [] : manifest.pi.requires;
		if (!Array.isArray(requires) || requires.some((name) => typeof name !== 'string'))
			throw new Error(`${path}: pi.requires 必须是字符串数组`);
		const normalize = (names) => JSON.stringify([...new Set(names)].sort());
		if (normalize(requires) !== normalize(runtimeRequires))
			problems.push(`${id}: catalog runtimeRequires 与 package.json 的 pi.requires 不符`);
		for (const name of requires)
			if (!available.has(name))
				problems.push(`${id}: 硬依赖 ${name} 不在本次产物内或未加载（pi.requires）`);
	}
	return { available, problems };
}

export function readCatalog(root, namespace, optional = false) {
	const path = join(root, CATALOG_FILE);
	const catalog = readJson(path, optional);
	if (!catalog) return undefined;
	if (
		catalog.schema !== CATALOG_SCHEMA ||
		catalog.namespace !== namespace ||
		!Array.isArray(catalog.items)
	) {
		throw new Error(`${path}: catalog schema 或命名空间不匹配；请用空目标重新导出或迁移旧产物`);
	}
	const ids = new Set();
	for (const item of catalog.items) {
		if (
			!localId(item?.id) ||
			ids.has(item.id.toLowerCase()) ||
			!['extension', 'skill'].includes(item.kind) ||
			!(
				item.entry === null ||
				(typeof item.entry === 'string' &&
					!isAbsolute(item.entry) &&
					!item.entry.split(/[\\/]/).includes('..'))
			) ||
			!Array.isArray(item.skills) ||
			item.skills.some((skill) => typeof skill !== 'string') ||
			!Array.isArray(item.runtimeRequires) ||
			item.runtimeRequires.some((name) => typeof name !== 'string') ||
			!Array.isArray(item.requiresOptional) ||
			item.requiresOptional.some((name) => typeof name !== 'string') ||
			!item.libraries ||
			typeof item.libraries !== 'object' ||
			!/^[a-f0-9]{64}$/.test(item.sha256)
		) {
			throw new Error(
				`${path}: 无效或重复的 catalog 条目：${item?.id}；请用空目标重新生成产物`,
			);
		}
		ids.add(item.id.toLowerCase());
	}
	return catalog;
}

function files(dir, exclude, base = dir, out = []) {
	for (const name of readdirSync(dir).sort()) {
		if (exclude.has(name)) continue;
		const path = join(dir, name);
		const info = lstatSync(path);
		if (info.isDirectory()) files(path, exclude, base, out);
		else if (info.isFile())
			out.push({
				path,
				rel: relative(base, path).split(sep).join('/'),
				size: info.size,
				executable: info.mode & 0o111,
			});
		else throw new Error(`不能分发或校验非普通文件：${path}`);
	}
	return out;
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
export function dirSha256(dir) {
	if (!stat(dir)?.isDirectory()) throw new Error(`产物缺少真实目录：${dir}`);
	const entries = files(dir, new Set()).sort((a, b) =>
		a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0,
	);
	return {
		sha256: sha256(
			entries
				.map(
					({ path, rel, executable }) =>
						`${rel}\0${executable}\0${sha256(readFileSync(path))}`,
				)
				.join('\n'),
		),
		bytes: entries.reduce((sum, entry) => sum + entry.size, 0),
		files: entries.length,
	};
}

function* zenoneImports(dir) {
	for (const { path } of files(dir, SOURCE_EXCLUDES)) {
		if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
		const text = readFileSync(path, 'utf8');
		for (const [, specifier, name] of text.matchAll(
			/['"]((@zenone\/[a-z0-9][a-z0-9._-]*)(?:\/[^'"\r\n]+)?)['"]/g,
		))
			yield { path, specifier, name };
	}
}

export function directZenoneImports(unit) {
	return [...new Set([...zenoneImports(unit.dir)].map(({ name }) => name))].sort();
}

export function bundledLibraryProblems(dir, sourceName, declared) {
	const problems = [];
	const pending = [{ dir, sourceName }];
	const visited = new Set();
	const tested = new Set();
	const { createJiti } = createRequire(import.meta.resolve('@earendil-works/pi-coding-agent'))(
		'jiti',
	);
	while (pending.length) {
		const unit = pending.pop();
		for (const { name, specifier, path } of zenoneImports(unit.dir)) {
			if (name === unit.sourceName) continue;
			const key = `${dirname(path)}\0${specifier}`;
			if (tested.has(key)) continue;
			tested.add(key);
			const lib = join(dir, 'node_modules', name);
			const manifest = join(lib, 'package.json');
			// Require a real package in this bundle, never let resolution fall through to the source checkout.
			if (!stat(manifest)?.isFile()) {
				problems.push(
					`缺少包内共享库 ${name}（导入方：${relative(dir, unit.dir) || '.'}）`,
				);
				continue;
			}
			// The runtime resolver's non-throwing probe is converted into a verification failure below.
			const resolved = createJiti(path).esmResolve(specifier, { try: true });
			const resolvedPath = resolved?.startsWith('file:')
				? fileURLToPath(resolved)
				: undefined;
			if (
				!resolvedPath ||
				!canonicalPath(resolvedPath).startsWith(`${canonicalPath(lib)}${sep}`) ||
				!stat(resolvedPath, true)?.isFile()
			)
				problems.push(
					`${specifier} 未解析到包内共享库 ${name}（导入方：${relative(dir, path)}）`,
				);
			if (!visited.has(name)) {
				visited.add(name);
				if (!Object.hasOwn(declared, name))
					problems.push(`catalog 未记录源码导入的共享库 ${name}`);
				pending.push({ dir: lib, sourceName: readJson(manifest).name });
			}
		}
	}
	return problems;
}

export function libraryClosure(units, roots) {
	const byName = new Map(units.filter((u) => u.sourceName).map((u) => [u.sourceName, u]));
	const libraries = new Map();
	const missing = [];
	const queue = [...roots];
	for (const from of queue) {
		for (const name of directZenoneImports(from)) {
			if (name === from.sourceName || libraries.has(name)) continue;
			const unit = byName.get(name);
			if (!unit) missing.push(`${from.id} → ${name}`);
			else {
				libraries.set(name, unit);
				queue.push(unit);
			}
		}
	}
	return { libraries, missing };
}

function copyFiles(from, to, exclude) {
	mkdirSync(to, { recursive: true });
	for (const { path, rel } of files(from, exclude)) {
		const dest = join(to, rel);
		mkdirSync(dirname(dest), { recursive: true });
		cpSync(path, dest);
	}
}

// Resolve installed dependencies from the source package, respecting nested npm installs.
// A flat bundle cannot safely represent two conflicting resolutions: fail before publication.
const validDependencyName = (name) => /^(?:@[\w][\w.-]*\/)?[\w][\w.-]*$/.test(name);

function vendorDependencies(roots, dest, owner) {
	const resolved = new Map();
	const queue = roots.map((unit) => [unit.dir, unit.dependencies]);
	for (const [from, deps] of queue) {
		for (const name of Object.keys(deps).sort()) {
			if (!validDependencyName(name)) throw new Error(`${owner}: 非法依赖名 ${name}`);
			if (name.startsWith('@zenone/')) continue; // handled by the source closure
			let dir = from;
			let path;
			for (;;) {
				const candidate = join(dir, 'node_modules', name);
				if (stat(join(candidate, 'package.json'))) {
					path = realpathSync(candidate);
					break;
				}
				if (dir === dirname(dir)) break;
				dir = dirname(dir);
			}
			if (!path) throw new Error(`${owner}: 本机未安装运行时依赖 ${name}（来源：${from}）`);
			if (resolved.has(name)) {
				if (resolved.get(name) !== path)
					throw new Error(`${owner}: 运行时依赖 ${name} 有冲突的安装路径`);
				continue;
			}
			const pkg = readJson(join(path, 'package.json'));
			resolved.set(name, path);
			queue.push([path, pkg.dependencies ?? {}]);
			// Unlike our sources, registry packages may run from dist/.
			copyFiles(path, join(dest, 'node_modules', name), new Set(['node_modules', '.git']));
		}
	}
}

function skillDependencyRoots(dir) {
	return files(dir, SOURCE_EXCLUDES)
		.filter(({ rel }) => basename(rel) === 'package.json')
		.map(({ path, rel }) => {
			const { dependencies = {} } = readJson(path);
			if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies))
				throw new Error(`${path}: dependencies 必须是对象`);
			return { dir: dirname(path), rel: dirname(rel), dependencies };
		});
}

export function assertBundledSkillDependencies(dir) {
	for (const { dir: source, dependencies } of skillDependencyRoots(dir)) {
		for (const name of Object.keys(dependencies)) {
			if (
				!validDependencyName(name) ||
				!stat(join(source, 'node_modules', name, 'package.json'))?.isFile()
			)
				throw new Error(`${source}: 缺少有效的包内技能依赖 ${name}`);
		}
	}
}

export function sourceSkillNames(repoRoot, extensions = discoverExtensionUnits(repoRoot)) {
	return [
		...new Set([
			...discoverSkillUnits(repoRoot).map(({ id }) => id),
			...extensions.flatMap(({ dir }) =>
				listEmbeddedSkills(dir).map((skill) => basename(skill)),
			),
		]),
	];
}

// 内嵌技能的发现与 sync/门禁共用一份实现（ADR-0164）：只认 `pi.skills` 声明，
// 未声明 = 不提供内嵌技能（不回退 `skills/` 目录约定）。返回单元内相对路径
//（`skills/<name>` 形态）。
function listEmbeddedSkills(dir) {
	return listBundledSkills(dir)
		.map(({ path }) => relative(dir, path).split(sep).join('/'))
		.sort();
}

function manifestEntry(pkg, path) {
	const entries = pkg.pi?.extensions;
	if (entries === undefined) return null;
	if (
		!Array.isArray(entries) ||
		entries.length > 1 ||
		entries.some(
			(entry) =>
				typeof entry !== 'string' ||
				!entry ||
				isAbsolute(entry) ||
				/^[+!-]/.test(entry) ||
				entry.split(/[\\/]/).includes('..'),
		)
	)
		throw new Error(`${path}: pi.extensions 必须为空或包含一个相对入口文件`);
	return entries[0] ?? null;
}

export function packageMetadata(dir, kind, id) {
	const extension = kind === 'extension';
	const manifestPath = extension
		? join(dir, 'package.json')
		: join(dir, 'skills', id.slice('skill-'.length), 'SKILL.md');
	const pkg = extension ? readJson(manifestPath) : undefined;
	const version = extension ? pkg.version : skillMetadata(manifestPath, 'version');
	if (!isVersion(version)) throw new Error(`${manifestPath}: version 缺失或非 semver`);
	if (extension && (typeof pkg.name !== 'string' || !pkg.name.trim()))
		throw new Error(`${manifestPath}: 缺有效的 name`);
	const entry = extension
		? manifestEntry(pkg, manifestPath)
		: `skills/${id.slice('skill-'.length)}/SKILL.md`;
	if (entry !== null && !stat(join(dir, entry))?.isFile())
		throw new Error(`${id}: 无效分发入口：${entry}`);
	return {
		entry,
		loaded: entry !== null,
		version,
		versionSource: extension ? 'package' : 'frontmatter',
		sourceName: extension ? pkg.name : null,
		// 顶层技能单元自身没有 package.json（不能走 pi.skills 声明发现）；catalog 沿用
		// 目录约定把自身技能计入 skills，双加载预检/分发体检靠它拿技能名。
		skills:
			kind === 'skill' ? [`skills/${id.slice('skill-'.length)}`] : listEmbeddedSkills(dir),
	};
}

function stageUnit(unit, all, stage, source) {
	const id = installId(unit);
	const dest = join(stage, id);
	const libraries = {};
	if (unit.kind === 'skill') {
		const skillDir = dirname(join(dest, unit.entry));
		copyFiles(unit.dir, skillDir, SOURCE_EXCLUDES);
		for (const root of skillDependencyRoots(unit.dir))
			vendorDependencies([root], join(skillDir, root.rel), `${id}/${root.rel}`);
		assertBundledSkillDependencies(skillDir);
	} else {
		copyFiles(unit.dir, dest, SOURCE_EXCLUDES);
		if (!unit.entry) {
			// A local string declaration falls back to loading the directory without a resource field.
			const manifest = join(dest, 'package.json');
			const pkg = readJson(manifest);
			pkg.pi = { ...pkg.pi, extensions: [] };
			writeFileSync(manifest, JSON.stringify(pkg, null, '\t') + '\n');
		}
		const closure = libraryClosure(all, [unit]);
		if (closure.missing.length) throw new Error(`缺少共享库：${closure.missing.join(', ')}`);
		for (const [name, lib] of closure.libraries) {
			const output = join(dest, 'node_modules', name);
			copyFiles(lib.dir, output, SOURCE_EXCLUDES);
			const manifest = join(output, 'package.json');
			const pkg = readJson(manifest);
			if (!isVersion(pkg.version)) throw new Error(`${manifest}: version 缺失或非 semver`);
			// ADR-0137 D13：副本会与其它宿主的副本在同一进程并存，库必须显式声明可副本化
			// （无进程级可变单例 / 不长期持句柄 / 不独占 globalThis）。未声明 = 拒绝拷贝。
			if (pkg.piCopySafe !== true)
				throw new Error(
					`${name}: 未声明 piCopySafe: true，拒绝作为副本拷入 ${id}（ADR-0137 D13）`,
				);
			delete pkg.pi;
			writeFileSync(manifest, JSON.stringify(pkg, null, '\t') + '\n');
			libraries[name] = lib.version;
		}
		vendorDependencies([unit, ...closure.libraries.values()], dest, id);
	}
	const metadata = packageMetadata(dest, unit.kind, id);
	if (unit.kind === 'extension') {
		for (const skill of metadata.skills) {
			const path = join(dest, skill, 'SKILL.md');
			if (skillMetadata(path, 'version') !== undefined)
				throw new Error(`${id}/${skill}/SKILL.md: 内嵌技能不得单独设版本`);
		}
	}
	const { sha256, bytes } = dirSha256(dest);
	return {
		id,
		kind: unit.kind,
		...metadata,
		source,
		runtimeRequires: unit.requires,
		requiresOptional: unit.requiresOptional,
		libraries,
		sha256,
		bytes,
	};
}

function readGit(repoRoot) {
	const run = (...args) => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
	// An unpacked source archive has no repository metadata and no explicit Git override.
	if (!stat(join(repoRoot, '.git')) && process.env.GIT_DIR === undefined)
		return { commit: 'unknown', dirty: null };
	const checked = (...args) => {
		const result = run(...args);
		if (result.status !== 0)
			throw new Error(
				`无法读取分发来源的 Git 状态（git ${args[0]}）：${result.error?.message ?? (result.stderr.trim() || result.signal || result.status)}`,
				{ cause: result.error },
			);
		return result;
	};
	const head = checked('rev-parse', '--short=8', 'HEAD');
	const status = checked('status', '--porcelain');
	return { commit: head.stdout.trim(), dirty: Boolean(status.stdout.trim()) };
}

function publish(root, stage, picked, removed, catalog, settingsFile, settingsChange) {
	mkdirSync(root, { recursive: true });
	const backup = mkdtempSync(join(dirname(root), '.materialize-backup-'));
	const undo = [];
	try {
		for (const id of [...picked, ...removed, CATALOG_FILE]) {
			const dest = join(root, id);
			if (stat(dest)) {
				const saved = join(backup, id);
				renameSync(dest, saved);
				undo.push(() => renameSync(saved, dest));
			}
			if (picked.has(id)) {
				renameSync(join(stage, id), dest);
				undo.push(() => rmSync(dest, { recursive: true }));
			} else if (id === CATALOG_FILE) {
				undo.push(() => rmSync(dest, { force: true }));
				writeJsonAtomic(dest, catalog);
			}
		}
		// Last commit point: an atomic rename either preserves old settings or publishes new ones.
		if (settingsChange?.changed) writeJsonAtomic(settingsFile, settingsChange.next);
	} catch (cause) {
		// Publication can fail mid-rename/write. Restore everything we moved before reporting failure.
		const failures = [];
		for (const restore of undo.toReversed()) {
			try {
				restore();
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length)
			throw new AggregateError(failures, `发布失败且回滚不完整，备份保留：${backup}`, {
				cause,
			});
		rmSync(backup, { recursive: true, force: true });
		throw new Error(`发布失败，已回滚：${cause.message}`, { cause });
	}
	rmSync(backup, { recursive: true, force: true });
}

// Lock the target (not the staging dir): catalog and settings form one read/modify/write.
export function materialize(options) {
	const { targetRoot, dryRun } = options;
	if (dryRun) return materializeTarget(options);
	const target = dirname(resolve(targetRoot));
	mkdirSync(target, { recursive: true });
	const lock = join(target, '.materialize.lock');
	const deadline = Date.now() + 30_000;
	const wait = new Int32Array(new SharedArrayBuffer(4));
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch (cause) {
			if (cause.code !== 'EEXIST') throw new Error(`无法锁定分发目标：${lock}`, { cause });
			if (Date.now() >= deadline)
				throw new Error(`分发目标仍被锁定：${lock}；确认没有分发进程后再清理锁`, { cause });
			Atomics.wait(wait, 0, 0, 50);
		}
	}
	try {
		return materializeTarget(options);
	} finally {
		rmdirSync(lock);
	}
}

export function distributedLegacyExtensions(target, root, items, units, includeAll = false) {
	const extensions = items.filter(({ kind }) => kind === 'extension');
	const sources = units.filter(
		(unit) => includeAll || extensions.some(({ id }) => id === installId(unit)),
	);
	if (!extensions.length && !sources.length) return [];
	const installed = extensions.map((item) => ({
		...item,
		dir: join(canonicalPath(resolve(root)), item.id),
	}));
	const own = new Set(
		installed.flatMap(({ dir, entry }) => [
			canonicalPath(dir),
			...(entry ? [canonicalPath(join(dir, entry))] : []),
		]),
	);
	return [
		...new Set(
			distributionScopes(target).flatMap((scope) => {
				const settings = readJson(join(scope, 'settings.json'), true) ?? {};
				return legacyExtensions(
					scope,
					[...extensions.map(({ id }) => id), ...sources.map(({ id }) => id)],
					[
						...extensions.flatMap(extensionPackageNames),
						...sources.flatMap(extensionPackageNames),
					],
					[...sources, ...installed],
					[
						...localReferences(settings, scope, ['extensions']).filter(
							(path) => !own.has(canonicalPath(path)),
						),
						...localPackages(settings, scope).filter(({ path }) => {
							if (own.has(canonicalPath(path))) return false;
							// 包布局安装（同命名空间下带 catalog.json）不是「旧布局」：跨作用域预检会把
							// 另一个作用域（如 ~/.pi/agent）的包目录误判成 legacy 入口。
							return !stat(join(dirname(path), CATALOG_FILE), true)?.isFile();
						}),
					],
				).map((path) => resolve(scope, 'extensions', path));
			}),
		),
	];
}

function assertNoLegacyOverlap(target, root, selected, priorItems, units) {
	const oldExtensions = distributedLegacyExtensions(
		target,
		root,
		[...selected.map((unit) => ({ ...unit, id: installId(unit) })), ...priorItems],
		units,
	);
	if (oldExtensions.length)
		throw new Error(`检测到同名旧布局扩展，先迁移再同步：${oldExtensions.join(', ')}`);
	const selectedSkills = selected.flatMap(({ kind, id, dir }) =>
		kind === 'skill' ? [id] : listEmbeddedSkills(dir).map((skill) => basename(skill)),
	);
	const oldSkills = distributedLegacySkills(
		target,
		[
			...new Set([
				...selectedSkills,
				...priorItems.flatMap(({ skills }) => skills.map((skill) => basename(skill))),
			]),
		],
		root,
	);
	if (oldSkills.length)
		throw new Error(
			`检测到同名旧布局技能，请备份并移出 skills/ 后再同步：${oldSkills.join(', ')}`,
		);
}

function assertRetainedPackage(root, { id, sha256, libraries }) {
	const dir = join(root, id);
	if (!stat(dir)?.isDirectory()) throw new Error(`保留包缺少真实目录：${id}；请显式重新同步该包`);
	if (dirSha256(dir).sha256 !== sha256)
		throw new Error(`保留包内容漂移（drift）：${id}；请显式重新同步该包`);
	for (const [name, version] of Object.entries(libraries)) {
		if (!/^@zenone\/[\w][\w.-]*$/.test(name)) throw new Error(`${id}: 非法库名 ${name}`);
		const lib = readJson(join(dir, 'node_modules', name, 'package.json'));
		if (lib.name !== name || lib.version !== version || Object.hasOwn(lib, 'pi'))
			throw new Error(`保留包库副本与 catalog 不符：${id} → ${name}；请显式重新同步该包`);
	}
}

function materializeTarget({
	repoRoot,
	targetRoot,
	namespace,
	selectedIds = [],
	allUnits = false,
	mode = 'sync',
	targetKind = 'user',
	dryRun = false,
	pruneKinds = [],
	onUnknown = 'error',
	settingsFile,
}) {
	if (!localId(namespace)) throw new Error(`非法分发命名空间：${namespace}`);
	if (stat(targetRoot) && !stat(targetRoot).isDirectory())
		throw new Error(`目标不是普通目录：${targetRoot}`);
	const all = discoverUnits(repoRoot);
	const byKey = new Map();
	const ids = new Set();
	for (const unit of all) {
		const id = installId(unit);
		const portableKey = id.toLowerCase();
		if (!localId(id) || ids.has(portableKey)) throw new Error(`非法或重复分发单元：${id}`);
		byKey.set(unitKey(unit), unit);
		ids.add(portableKey);
	}
	const requested = allUnits ? [...byKey.keys()] : [...new Set(selectedIds)];
	const skippedUnknown = requested.filter((key) => !byKey.has(key));
	if (skippedUnknown.length && onUnknown === 'error')
		throw new Error(`未知分发单元：${skippedUnknown.join(', ')}`);
	const selected = requested.flatMap((key) => (byKey.has(key) ? [byKey.get(key)] : []));
	const prior = readCatalog(targetRoot, namespace, true);
	const target = dirname(targetRoot);
	if (settingsFile) rejectSymlink(settingsFile);
	const settings = settingsFile ? (readJson(settingsFile, true) ?? {}) : undefined;
	if (mode === 'sync' && settingsFile)
		assertNoLegacyOverlap(target, targetRoot, selected, prior?.items ?? [], all);
	if (mode === 'export') {
		const live = installedPackages(
			readJson(join(target, 'settings.json'), true) ?? {},
			target,
			namespace,
		);
		if (live.length || prior?.generated?.mode === 'sync')
			throw new Error(`拒绝向已安装目标导出：${target}；请指定独立导出目录`);
		// A different agent or project can register this path without leaving evidence here.
		if (stat(targetRoot))
			throw new Error(`拒绝覆盖已有取件目录：${targetRoot}；请指定新导出目录`);
	}
	const picked = new Set(selected.map(installId));
	const candidates = (prior?.items ?? []).filter(
		(item) => !picked.has(item.id) && pruneKinds.includes(item.kind),
	);
	const pruneWarnings = [];
	const removed = [];
	const references =
		settings && candidates.length
			? distributionScopes(target).flatMap((scope) => {
					const own = scope === canonicalPath(resolve(target));
					const path = own ? settingsFile : join(scope, 'settings.json');
					const scoped = own ? settings : (readJson(path, true) ?? {});
					const managed = own ? installedPackages(scoped, scope, namespace) : [];
					const removable = new Map(managed.map(({ source, id }) => [source, id]));
					return [
						...localReferences(scoped, scope, ['extensions', 'skills']).map(
							(entry) => ({ entry, removedWith: undefined }),
						),
						...localPackages(scoped, scope).map(({ source, path: entry }) => ({
							entry,
							removedWith: removable.get(source),
						})),
					].map(({ entry, removedWith }) => ({
						path,
						entry,
						real: canonicalPath(entry),
						removedWith,
					}));
				})
			: [];
	const declared =
		settings && new Set(installedPackages(settings, target, namespace).map(({ id }) => id));
	for (const item of candidates) {
		const { id, kind } = item;
		const dir = join(targetRoot, id);
		const real = canonicalPath(resolve(dir));
		const refs = references.filter(
			({ real: path, removedWith }) => removedWith !== id && referencesPath(path, real),
		);
		if (refs.length) {
			pruneWarnings.push(
				`保留仍被引用的包：${id} ← ${refs.map(({ path, entry }) => `${path} (${entry})`).join('、')}`,
			);
			continue;
		}
		if (declared) {
			const hasDirectory = Boolean(stat(dir)?.isDirectory());
			if (!hasDirectory || (!declared.has(id) && packageMetadata(dir, kind, id).loaded))
				throw new Error(
					`拒绝剪枝不成对的包：${id}（缺${hasDirectory ? ' settings 声明' : '真实目录'}）；请核对目录、声明与 catalog 后再同步`,
				);
		}
		if (dirSha256(dir).sha256 !== item.sha256)
			throw new Error(`拒绝剪枝内容漂移的包（drift）：${id}；请先备份本地修改`);
		removed.push(id);
	}
	const removedIds = new Set(removed);
	const kept = (prior?.items ?? []).filter(({ id }) => !picked.has(id) && !removedIds.has(id));
	// No name-based adoption/deletion of an untracked target directory.
	const priorById = new Map(prior?.items.map((item) => [item.id, item]));
	for (const id of picked) {
		const dir = join(targetRoot, id);
		if (!stat(dir)) continue;
		const previous = priorById.get(id);
		if (!previous) throw new Error(`拒绝覆盖不在 catalog 中的目录：${id}`);
		if (dirSha256(dir).sha256 !== previous.sha256)
			throw new Error(`拒绝覆盖内容漂移的包（drift）：${dir}；请先备份并恢复已安装版本`);
	}
	if (settings) {
		const unknownDirectories = stat(targetRoot)?.isDirectory()
			? readdirSync(targetRoot, { withFileTypes: true }).filter(
					(entry) => entry.isDirectory() && !priorById.has(entry.name),
				)
			: [];
		if (unknownDirectories.length)
			throw new Error(
				`盘上有目录但 catalog 无条目：${unknownDirectories
					.map(({ name }) => name)
					.sort()
					.join(', ')}；请先移出残留目录`,
			);
		const unknown = installedPackages(settings, target, namespace).filter(
			({ id }) => !priorById.has(id) && !picked.has(id),
		);
		if (unknown.length)
			throw new Error(
				`settings 有声明但 catalog 无条目：${unknown.map(({ id }) => id).join(', ')}`,
			);
	}
	const rootPkg = readJson(join(repoRoot, 'package.json'));
	const source = { ...readGit(repoRoot), packageVersion: rootPkg.version };
	// Stage and validate every replacement before touching the live directories.
	const stage = mkdtempSync(join(dryRun ? tmpdir() : dirname(targetRoot), '.materialize-'));
	try {
		const made = selected.map((unit) => stageUnit(unit, all, stage, source));
		const settingsChange =
			settings &&
			mergeSettingsPackages(settings, {
				namespace,
				target,
				addIds: made.filter(({ loaded }) => loaded).map(({ id }) => id),
				removeIds: removed,
			});
		// Old catalogs only had a bundle-level source that could already be mixed.
		const items = [...kept.map((item) => ({ ...item, source: item.source ?? null })), ...made];
		const log = made.map(({ kind, id, version }) => `copy ${kind} ${id}@${version}`);
		const libraryVersions = new Map();
		items.sort((a, b) => a.id.localeCompare(b.id, 'en'));
		for (const item of items) {
			for (const [name, version] of Object.entries(item.libraries)) {
				if (libraryVersions.has(name) && libraryVersions.get(name) !== version)
					throw new Error(`共享库版本漂移：${item.id} → ${name}；请同步所有受影响的包`);
				libraryVersions.set(name, version);
			}
		}
		const catalog = {
			schema: CATALOG_SCHEMA,
			namespace,
			generated: { tool: 'materialize.mjs', mode },
			source,
			target: { kind: targetKind, path: targetRoot },
			items,
		};
		const { problems } = runtimeDependencyProblems(
			items,
			(id) => join(picked.has(id) ? stage : targetRoot, id),
			settingsChange?.next,
			target,
			namespace,
		);
		if (problems.length) throw new Error(problems.join('\n'));
		if (settingsChange) {
			const declared = new Set(
				installedPackages(settingsChange.next, target, namespace).map(({ id }) => id),
			);
			const undeclared = kept
				.filter(
					({ id, kind }) =>
						!declared.has(id) && packageMetadata(join(targetRoot, id), kind, id).loaded,
				)
				.map(({ id }) => id);
			if (undeclared.length)
				throw new Error(
					`保留包缺少 settings 声明：${undeclared.join(', ')}；请显式同步这些包或用完整 profile 清理`,
				);
		}
		for (const item of kept) assertRetainedPackage(targetRoot, item);
		if (!dryRun)
			publish(targetRoot, stage, picked, removed, catalog, settingsFile, settingsChange);
		return {
			catalog,
			prior,
			log,
			removed,
			pruneWarnings,
			skippedUnknown,
			settingsChange,
			libraries: Object.fromEntries(libraryVersions),
		};
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

export function mergeSettingsPackages(
	settings,
	{ namespace, addIds = [], removeIds = [], target = '.' },
) {
	const ours = installedPackages(settings, target, namespace);
	const present = new Set(ours.map(({ id }) => id));
	if (present.size !== ours.length) throw new Error('settings.json: 同一个受管包被重复声明');
	const added = [...new Set(addIds)]
		.filter((id) => !present.has(id))
		.map((id) => `./${namespace}/${id}`);
	const removed = ours.filter(({ id }) => removeIds.includes(id)).map(({ source }) => source);
	const changed = added.length > 0 || removed.length > 0;
	return {
		next: changed
			? {
					...settings,
					packages: [
						...(settings.packages ?? []).filter(
							(entry) =>
								!removed.includes(typeof entry === 'string' ? entry : entry.source),
						),
						...added.map((source) => ({ source })),
					],
				}
			: settings,
		added,
		removed,
		changed,
	};
}
