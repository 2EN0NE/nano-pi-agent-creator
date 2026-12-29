#!/usr/bin/env node
/**
 * check-version-sources.mjs — 版本口径门禁（ADR-0137 D5）
 *
 * 三种分发单元的版本来源必须唯一且互不重叠：
 *   - 扩展：`extensions/<cat>/<name>/package.json` 的 `version`（必填）
 *   - 顶层技能：`skills/<cat>/<name>/SKILL.md` frontmatter 的 `version`（必填）
 *   - 内嵌技能（`extensions/**\/skills/<name>/SKILL.md`）：**不得**带 `version`（跟随宿主扩展）
 *
 * 用 Node 直接运行（无需 tsx）；技能 frontmatter 与 Pi 共用解析器。
 *
 * 用法：
 *   node scripts/check-version-sources.mjs          # 人读
 *   node scripts/check-version-sources.mjs --error  # 阻塞（退出码 1）
 */

import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { discoverExtensionUnits, isVersion, skillMetadata } from './lib/materialize.mjs';

const ROOT = process.cwd();

const problems = [];
const fail = (msg) => problems.push(msg);

function walk(dir, out = []) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if (error.code === 'ENOENT') return out;
		throw error;
	}
	for (const e of entries) {
		const p = join(dir, e.name);
		if (e.isDirectory()) walk(p, out);
		else if (e.name === 'SKILL.md') out.push(p);
	}
	return out;
}

// ── 1. 扩展：package.json.version 必填且为 semver ──
for (const { dir, version } of discoverExtensionUnits(ROOT)) {
	if (!isVersion(version)) {
		fail(
			`${relative(ROOT, dir)}/package.json 的 version 缺失或非 semver：${JSON.stringify(version)}`,
		);
	}
}

// ── 2. 顶层技能：frontmatter.version 必填且为 semver ──
const topSkills = walk(join(ROOT, 'skills'));
for (const p of topSkills) {
	const rel = relative(ROOT, p);
	const version = skillMetadata(p, 'version');
	if (version === undefined)
		fail(`${rel} 缺 frontmatter 的 version（顶层技能必须有版本；内嵌技能相反：禁止 version）`);
	else if (!isVersion(version)) fail(`${rel} 的 version 非 semver：${JSON.stringify(version)}`);
}

// ── 3. 内嵌技能：不得带 version ──
const embedded = walk(join(ROOT, 'extensions'));
for (const p of embedded) {
	const rel = relative(ROOT, p);
	const version = skillMetadata(p, 'version');
	if (version !== undefined) {
		fail(`${rel} 带 version（内嵌技能不得单独设版本，跟随宿主扩展；顶层技能才必须有 version）`);
	}
}

const blocking = process.argv.includes('--error');
if (problems.length === 0) {
	console.log(
		`✓ 版本口径一致：${topSkills.length} 个顶层技能 + 若干扩展 + 内嵌技能全部符合 ADR-0137 D5`,
	);
	process.exit(0);
}
console.log(`版本口径违规 ${problems.length} 项：`);
for (const p of problems) console.log(`  - ${p}`);
if (blocking) {
	console.log('\n[ERROR] 阻塞（--error）');
	process.exit(1);
}
