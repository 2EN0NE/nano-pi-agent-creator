#!/usr/bin/env node
/** Report legacy assets; --yes removes only assets whose repository ownership can be established. */
import {
	existsSync,
	lstatSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
	DEPENDENCY_FIELDS,
	discoverExtensionUnits,
	distributionScopes,
	extensionPackageNames,
	normalizePiPath,
	legacyDisableRules,
	legacyExtensions,
	legacySkills,
	readJson,
	sourceSkillNames,
	writeJsonAtomic,
} from './lib/materialize.mjs';

const argv = process.argv.slice(2);
let requestedTarget;
let apply = false;
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i];
	if (arg === '--target') {
		if (requestedTarget !== undefined) throw new Error('--target 只能指定一次');
		requestedTarget = argv[++i];
		if (!requestedTarget?.trim() || requestedTarget.startsWith('-'))
			throw new Error('--target 缺参数');
	} else if (arg === '--yes') apply = true;
	else throw new Error(`未知参数：${arg}`);
}
if (apply && !requestedTarget) throw new Error('--yes 必须显式指定 --target DIR');
const requested = resolve(
	(requestedTarget ?? join(homedir(), '.pi', 'agent')).replace(/^~(?=\/|$)/, homedir()),
);
if (!existsSync(requested)) throw new Error(`迁移目标不存在：${requested}`);
const target = realpathSync(requested);
const repoRoot = realpathSync(process.cwd());
const repo = readJson(join(repoRoot, 'package.json'));
if ([repoRoot, realpathSync(homedir()), resolve(homedir(), '.pi'), '/'].includes(target)) {
	throw new Error(`拒绝在 ${target} 上执行迁移`);
}
const units = discoverExtensionUnits(repoRoot);
const unitsById = new Map(units.map((unit) => [unit.id, unit]));
const unitsByName = new Map(
	units.flatMap((unit) => extensionPackageNames(unit).map((name) => [name, unit])),
);
const unresolved = [];
const retainedReferences = [];

function sameEntry(path, unit) {
	return (
		existsSync(path) &&
		lstatSync(path).isFile() &&
		readFileSync(path).equals(readFileSync(join(unit.dir, unit.entry)))
	);
}
const paths = new Set();
const ownedCopies = new Map();
const extDir = join(target, 'extensions');
if (existsSync(extDir) && lstatSync(extDir).isSymbolicLink())
	throw new Error(`拒绝迁移符号链接目录：${extDir}`);

for (const entry of legacyExtensions(target, [...unitsById.keys()])) {
	const unit = unitsById.get(entry.replace(/\.[jt]s$/, ''));
	const path = join(extDir, entry);
	const info = lstatSync(path);
	let owned = false;
	if (info.isDirectory()) {
		const pathManifest = join(path, 'package.json');
		const manifest =
			lstatSync(path).isDirectory() &&
			existsSync(pathManifest) &&
			!lstatSync(pathManifest).isSymbolicLink()
				? readJson(pathManifest)
				: undefined;
		const source = readJson(join(unit.dir, 'package.json'));
		// The repository identity and directory survive edits to the deployed copy.
		owned = Boolean(
			manifest?.name === unit.sourceName &&
			source.repository?.url &&
			source.repository?.directory &&
			manifest.repository?.url === source.repository.url &&
			manifest.repository?.directory === source.repository.directory,
		);
		if (!owned && unit.entry && unitsByName.get(manifest?.name) === unit)
			owned = sameEntry(join(path, unit.entry), unit);
	} else if (info.isFile() && unit.entry) {
		owned = sameEntry(path, unit);
	}
	if (owned) {
		paths.add(path);
		ownedCopies.set(path, unit.id);
	} else {
		unresolved.push(path);
		console.warn(
			`  ! 保留无法确认归属的旧路径：${path}；请备份并人工移出 extensions/ 后再同步`,
		);
	}
}

// Leave skill entries (including links) for explicit human review; a name is not proof of ownership.
for (const entry of legacySkills(target, sourceSkillNames(repoRoot, units))) {
	const path = join(target, entry);
	unresolved.push(path);
	console.warn(`  ! 保留旧技能：${path}；请核对归属、备份并移出 skills/ 后再同步`);
}

function ownedTarget(name, raw, base) {
	const unit = unitsByName.get(name);
	if (!unit) return false;
	const path = resolve(base, raw);
	// Lexical match is insufficient: a directory entry could resolve outside the repo.
	if (!existsSync(path)) return false;
	const real = realpathSync(path);
	return real === realpathSync(unit.dir) || ownedCopies.get(real) === unit.id;
}

const pkgPath = join(target, 'package.json');
if (existsSync(pkgPath) && lstatSync(pkgPath).isSymbolicLink())
	throw new Error(`拒绝改写符号链接：${pkgPath}`);
const pkg = readJson(pkgPath, true);
const fileDeps = [];
for (const field of DEPENDENCY_FIELDS) {
	for (const [name, spec] of Object.entries(pkg?.[field] ?? {})) {
		if (typeof spec !== 'string') continue;
		const path = spec.replace(/^file:/, '');
		if (!(spec.startsWith('file:') || /^(?:\.{1,2}\/|\/)/.test(spec))) continue;
		if (
			['dependencies', 'devDependencies'].includes(field) &&
			ownedTarget(name, path, target)
		) {
			fileDeps.push([field, name]);
		} else {
			const label = `${pkgPath}: ${field}.${name} → ${spec}`;
			retainedReferences.push({ path: resolve(target, normalizePiPath(path)), label });
			if (spec.startsWith('file:')) unresolved.push(label);
		}
	}
}

const modulesDir = join(target, 'node_modules');
const linksDir = join(modulesDir, '@zenone');
function inspectLinks(dir) {
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		const info = lstatSync(path);
		if (dir === modulesDir && name.startsWith('@') && info.isDirectory()) {
			inspectLinks(path);
		}
		if (!info.isSymbolicLink()) continue;
		const link = readlinkSync(path);
		if (dir === linksDir && ownedTarget(`@zenone/${name}`, link, dir)) paths.add(path);
		else {
			const label = `${path} → ${link}`;
			retainedReferences.push({ path: resolve(dir, link), label });
			if (dir === linksDir) unresolved.push(label);
		}
	}
}
if (
	lstatSync(linksDir, { throwIfNoEntry: false })?.isSymbolicLink() ||
	(existsSync(linksDir) && realpathSync(linksDir) !== linksDir)
)
	throw new Error(`拒绝迁移符号链接目录：${linksDir}`);
if (existsSync(modulesDir)) inspectLinks(modulesDir);
if (existsSync(extDir)) inspectLinks(extDir);

const scopes = distributionScopes(target).map((scope) => {
	const file = join(scope, 'settings.json');
	return { scope, file, settings: readJson(file, true) };
});
const declarations = scopes.flatMap(({ scope, file, settings }) =>
	['packages', 'extensions', 'skills'].flatMap((key) => {
		const entries = settings?.[key];
		if (entries === undefined) return [];
		if (!Array.isArray(entries)) throw new Error(`${file}: ${key} 必须是数组`);
		return entries.map((entry) => {
			const source =
				typeof entry === 'string' ? entry : key === 'packages' ? entry?.source : undefined;
			if (typeof source !== 'string' || !source.trim())
				throw new Error(`${file}: ${key} 含无效声明`);
			return { scope, file, key, source: source.trim() };
		});
	}),
);
const contains = (parent, child) => {
	const rel = relative(parent, child);
	return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
};
const oldEntries = [...ownedCopies].flatMap(([path, id]) => {
	if (lstatSync(path).isFile()) return [path];
	const entries = readJson(join(path, 'package.json'), true)?.pi?.extensions ?? [];
	if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== 'string'))
		throw new Error(`${path}/package.json: pi.extensions 必须是字符串数组`);
	return [...new Set([...entries, unitsById.get(id)?.entry, 'index.ts', 'index.js'])]
		.filter((entry) => entry && !/^[+!-]/.test(entry))
		.map((entry) => resolve(path, entry));
});
const disableRules = scopes.flatMap(({ scope, file, settings }) =>
	legacyDisableRules(settings, scope, oldEntries).map((rule) => `${file}: ${rule}`),
);
if (disableRules.length)
	throw new Error(
		`拒绝迁移：settings.json 有禁用旧入口的规则 ${disableRules.join('、')}；请先制定包过滤规则再迁移`,
	);

for (const { path, label } of retainedReferences) {
	const candidates = existsSync(path) ? [path, realpathSync(path)] : [path];
	for (const owned of paths) {
		if (candidates.some((candidate) => contains(owned, candidate))) {
			paths.delete(owned);
			unresolved.push(`保留仍被引用的旧资产：${owned} ← ${label}`);
		}
	}
}

for (const { scope, file, key, source } of declarations) {
	if (key === 'packages' && /^(npm|git|github|https?|ssh|builtin):/.test(source)) continue;
	if (key !== 'packages' && /^[+!-]/.test(source)) continue; // filters do not declare resources
	const path = resolve(scope, normalizePiPath(source));
	const real = existsSync(path) ? realpathSync(path) : path;
	for (const owned of paths) {
		if (dirname(owned) === linksDir) continue;
		if ([path, real].some((p) => contains(owned, p) || contains(p, owned))) {
			paths.delete(owned);
			unresolved.push(
				`保留 ${file} ${key} 引用的旧扩展：${source} → ${owned}；请先移除或迁移声明`,
			);
		}
	}
}

// Retained extensions can resolve bare imports through the target's node_modules.
// Static scans cannot prove absence (dynamic imports, transitive dependencies, package filters).
if (fileDeps.length || [...paths].some((path) => dirname(path) === linksDir)) {
	const consumers = [
		...legacyExtensions(target)
			.map((name) => join(extDir, name))
			.filter((path) => !paths.has(path)),
		...declarations.map(({ file, key, source }) => `${file} ${key}: ${source}`),
	];
	if (consumers.length) {
		const shared = [
			...fileDeps.map(([field, name]) => `${field}.${name}`),
			...[...paths].filter((path) => dirname(path) === linksDir),
		];
		// Keep owned copies too: a retained link may point at one of them.
		paths.clear();
		fileDeps.length = 0;
		unresolved.push(
			`保留旧资产及共享依赖 ${shared.join(', ')}；无法排除保留扩展依赖：${consumers.join(', ')}`,
		);
	}
}

console.log(`迁移体检（namespace=${repo.piBundle?.namespace}, target=${target}）：`);
for (const path of paths)
	console.log(`  - ${ownedCopies.has(path) ? '移入备份' : '删除链接'}：${path}`);
for (const [field, name] of fileDeps) console.log(`  - 删除依赖：${field}.${name}`);
for (const entry of unresolved) console.warn(`  ! 未迁移：${entry}`);
const total = paths.size + fileDeps.length;
if (!total && !unresolved.length) console.log('  ✓ 没有可确认归属的旧资产');
else if (!total) process.exitCode = 1;
else if (!apply) {
	console.log('（只报告；确认无误后加 --yes 执行）');
	if (unresolved.length) process.exitCode = 1;
} else {
	const copies = [...paths].filter((path) => ownedCopies.has(path));
	if (copies.length) {
		// Package identity proves ownership, not absence of local changes.
		const backup = mkdtempSync(join(target, '.package-layout-backup-'));
		console.log(`  旧扩展备份（可手动恢复）：${backup}`);
		for (const path of copies) {
			renameSync(path, join(backup, basename(path)));
			paths.delete(path);
		}
	}
	if (fileDeps.length) {
		for (const [field, name] of fileDeps) delete pkg[field][name];
		writeJsonAtomic(pkgPath, pkg);
	}
	for (const path of paths) rmSync(path);
	console.log(
		`✓ 已清理 ${total} 项；${unresolved.length ? '请先处理上述保留项' : '下一步运行 sync --layout package'}。`,
	);
	if (unresolved.length) process.exitCode = 1;
}
