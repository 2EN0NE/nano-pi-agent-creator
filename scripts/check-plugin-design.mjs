#!/usr/bin/env node
/**
 * 插件安装设计门禁（SPEC-0002 C15 / ADR-0137 D1·D6·D13）
 *
 * 判「一个分发单元能不能被单独取走并在离线机上自证依赖」，全部在**源侧**判定，
 * 不需要产物、不需要目标机。四组判据：
 *
 *   1. 身份  — manifest 完整（name / semver version / pi.extensions），不是 private，
 *              入口不指向不存在的 dist/（历史残留）。
 *   2. 边界  — 源码 import 不得逃出单元目录（跨扩展共享只能走 `@zenone/*` 包名）。
 *   3. 闭包  — 源码引用的每个 `@zenone/*` 都必须在本仓解析到（防幽灵依赖）。
 *   4. 可副本化 — 会被拷进宿主 `node_modules` 的库必须显式声明 `piCopySafe`（D13）。
 *
 * 单元发现与闭包计算复用物化器（D11：闭包只有一份实现），本文件不另写扫描。
 *
 * 用法：
 *   node scripts/check-plugin-design.mjs              # 报告模式（exit 0）
 *   node scripts/check-plugin-design.mjs --error      # 阻塞模式（有 error 即 exit 1）
 *   node scripts/check-plugin-design.mjs --strict     # 连 warn 一起阻塞
 *   node scripts/check-plugin-design.mjs --root=<dir> # 换个仓根（门禁自测用）
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { discoverUnits, isVersion, libraryClosure } from './lib/materialize.mjs';

const rootArg = process.argv.find((a) => a.startsWith('--root='));
const REPO_ROOT = rootArg
	? rootArg.slice('--root='.length)
	: fileURLToPath(new URL('../', import.meta.url));
const SOURCE_RE = /\.(?:ts|tsx|js|mjs|cjs)$/;
const IMPORT_RE = /(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g;
const SKIP_DIRS = new Set(['node_modules', '.git']);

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
