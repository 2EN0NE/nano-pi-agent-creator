#!/usr/bin/env node
/** Offline distribution checks. Use --report-only to report findings without failing. */
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
	DEPENDENCY_FIELDS,
	runtimeDependencyProblems,
	dirSha256,
	installedPackages,
	discoverExtensionUnits,
	distributedLegacyExtensions,
	distributionScopeNote,
	bundledLibraryProblems,
	assertBundledSkillDependencies,
	isVersion,
	packageMetadata,
	distributedLegacySkills,
	readCatalog,
	readJson,
	sourceSkillNames,
} from './lib/materialize.mjs';

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const valueOf = (flag, fallback) => (has(flag) ? argv[argv.indexOf(flag) + 1] : fallback);
const positional = [];
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i];
	if (['--target', '--namespace'].includes(arg)) {
		if (!argv[++i] || argv[i].startsWith('-')) throw new Error(`${arg} 缺参数`);
	} else if (!arg.startsWith('-')) positional.push(arg);
	else if (
		![
			'--verify',
			'--verify-catalog',
			'--verify-deps',
			'--verify-legacy',
			'--report-only',
			'--error',
			'--help',
		].includes(arg)
	)
		throw new Error(`未知参数：${arg}`);
}
if (positional.length > 1 || (positional.length && has('--target')))
	throw new Error('只允许指定一个目标目录');
const target = valueOf('--target', positional[0] ?? join(homedir(), '.pi', 'agent')).replace(
	/^~(?=\/|$)/,
	homedir(),
);
const namespace = valueOf('--namespace', readJson('package.json', true)?.piBundle?.namespace);
if (!namespace || !/^[\w][\w.-]*$/.test(namespace))
	throw new Error('需要有效的 piBundle.namespace 或 --namespace');
const root = join(target, namespace);
const problems = [];
const fail = (message) => problems.push(message);

// CLI reporting boundary: a failed check never appears as a successful one.
function check(run) {
	try {
		return run();
	} catch (error) {
		fail(error.message);
		return undefined;
	}
}

function verify(catalog) {
	const ids = new Set(catalog.items.map((item) => item.id));
	const onDisk = new Set(
		readdirSync(root, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => e.name),
	);
	const settings = readJson(join(target, 'settings.json'), true) ?? {};
	const declared = new Set();
	for (const { id } of installedPackages(settings, target, namespace)) {
		if (declared.has(id)) fail(`settings 重复声明：${id}`);
		declared.add(id);
	}
	for (const item of catalog.items) {
		const { id, kind } = item;
		if (!onDisk.has(id)) fail(`catalog 有条目但盘上缺目录：${id}`);
		else if (!declared.has(id) && packageMetadata(join(root, id), kind, id).loaded)
			fail(`catalog 有条目但 settings 未声明：${id}`);
	}
	for (const id of onDisk) if (!ids.has(id)) fail(`盘上有目录但 catalog 无条目：${id}`);
	for (const id of declared) if (!ids.has(id)) fail(`settings 死声明：${id}`);
	const overlap = distributedLegacyExtensions(
		target,
		root,
		catalog.items,
		discoverExtensionUnits(process.cwd()),
	);
	if (overlap.length) fail(`新旧扩展布局并存：${overlap.join(', ')}`);
	const skills = distributedLegacySkills(
		target,
		catalog.items.flatMap((item) => item.skills.map((skill) => basename(skill))),
		root,
	);
	if (skills.length) fail(`新旧技能布局并存：${[...new Set(skills)].join(', ')}`);
}

function verifyCatalog(catalog) {
	const seen = new Map();
	for (const item of catalog.items) {
		const dir = join(root, item.id);
		check(() => {
			const { sha256, bytes } = dirSha256(dir);
			if (sha256 !== item.sha256)
				fail(`${item.id}: 目录内容或执行权限与 catalog sha256 不符（drift）`);
			const { version, versionSource, ...metadata } = packageMetadata(
				dir,
				item.kind,
				item.id,
			);
			if (item.version !== version || item.versionSource !== versionSource)
				fail(`${item.id}: catalog version/versionSource 与盘上版本不符（drift）`);
			if (item.kind === 'skill')
				assertBundledSkillDependencies(dirname(join(dir, metadata.entry)));
			for (const [key, value] of Object.entries({ ...metadata, bytes })) {
				if (JSON.stringify(item[key]) !== JSON.stringify(value))
					fail(`${item.id}: catalog ${key} 与盘上内容不符（drift）`);
			}
		});
		if (item.kind === 'extension')
			check(() => {
				for (const problem of bundledLibraryProblems(dir, item.sourceName, item.libraries))
					fail(`${item.id}: ${problem}`);
			});
		for (const [name, version] of Object.entries(item.libraries)) {
			if (!/^@zenone\/[\w][\w.-]*$/.test(name)) {
				fail(`${item.id}: 非法库名 ${name}`);
				continue;
			}
			const manifest = join(dir, 'node_modules', name, 'package.json');
			const pkg = check(() => readJson(manifest));
			if (!pkg) continue;
			if (pkg.name !== name || !isVersion(pkg.version) || pkg.version !== version)
				fail(`${item.id}: 库副本 ${name} 与 catalog 不符`);
			if (Object.hasOwn(pkg, 'pi')) fail(`${item.id}: 库副本 ${name} 未剥 pi 字段`);
			const prev = seen.get(name);
			if (prev && prev.version !== pkg.version)
				fail(
					`共享库版本漂移：${name} 在 ${prev.id}=${prev.version} 与 ${item.id}=${pkg.version}`,
				);
			seen.set(name, { id: item.id, version: pkg.version });
		}
	}
}

function verifyDeps(catalog) {
	const settings = readJson(join(target, 'settings.json'), true);
	const { available, problems } = runtimeDependencyProblems(
		catalog.items,
		(id) => join(root, id),
		settings ?? (catalog.generated?.mode === 'sync' ? {} : undefined),
		target,
		namespace,
	);
	for (const problem of problems) fail(problem);
	for (const item of catalog.items)
		for (const opt of item.requiresOptional)
			if (!available.has(opt)) console.log(`  · ${item.id}: 缺可选桥接 ${opt}`);
}

function verifyLegacy() {
	const pkg = readJson(join(target, 'package.json'), true);
	for (const field of DEPENDENCY_FIELDS) {
		for (const [name, spec] of Object.entries(pkg?.[field] ?? {})) {
			if (typeof spec === 'string' && spec.startsWith('file:'))
				fail(`旧 file: 依赖：${field}.${name}`);
		}
	}
	const libs = join(target, 'node_modules', '@zenone');
	if (lstatSync(libs, { throwIfNoEntry: false })?.isSymbolicLink()) {
		fail(`旧 @zenone 符号链接目录：${libs}`);
	} else if (existsSync(libs)) {
		for (const name of readdirSync(libs)) {
			if (lstatSync(join(libs, name)).isSymbolicLink()) fail(`旧 @zenone 符号链接：${name}`);
		}
	}
	const catalog = readCatalog(root, namespace, true);
	const extensions = discoverExtensionUnits(process.cwd());
	const stray = distributedLegacyExtensions(target, root, catalog?.items ?? [], extensions, true);
	if (stray.length) fail(`目标仍有旧扩展文件或目录：${stray.join(', ')}`);
	const straySkills = distributedLegacySkills(
		target,
		[
			...new Set([
				...sourceSkillNames(process.cwd(), extensions),
				...(catalog?.items.flatMap(({ skills }) =>
					skills.map((skill) => basename(skill)),
				) ?? []),
			]),
		],
		root,
	);
	if (straySkills.length) fail(`目标仍有旧技能：${straySkills.join(', ')}`);
}

const selected = Object.entries({
	'--verify': verify,
	'--verify-catalog': verifyCatalog,
	'--verify-deps': verifyDeps,
}).filter(([flag]) => has(flag));
if (!selected.length && !has('--verify-legacy')) {
	console.log(
		'用法：check-distribution.mjs [--verify] [--verify-catalog] [--verify-deps] [--verify-legacy] [--target DIR | DIR] [--report-only]',
	);
} else {
	console.log(`分发体检（namespace=${namespace}, target=${target}）`);
	if (has('--verify') || has('--verify-legacy')) console.log(distributionScopeNote(target));
	if (selected.length) {
		const catalog = check(() => readCatalog(root, namespace));
		if (catalog) for (const [, run] of selected) check(() => run(catalog));
	}
	if (has('--verify-legacy')) check(verifyLegacy);
	if (!problems.length) console.log('  ✓ 无违规');
	else {
		for (const problem of problems) console.error(`  ✗ ${problem}`);
		if (!has('--report-only') || has('--error')) process.exitCode = 1;
	}
}
