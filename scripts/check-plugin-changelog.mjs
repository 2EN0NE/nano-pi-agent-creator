#!/usr/bin/env node
/**
 * 插件版本台账门禁（每个分发单元自带的 `CHANGELOG.md`）
 *
 * 约定（唯一格式，lint 强制）：
 *   - 每个扩展单元目录（`extensions/<cat>/<name>/`）必须有 `CHANGELOG.md`；
 *   - 文件：`# Changelog` 一级标题，其下是**从新到旧**的版本节 `## <x.y.z> (<YYYY-MM-DD>)`；
 *   - 每节至少一条 `- ` 列表项；小节内可用 `### ` 分组；
 *   - **最上面一节必须等于 `package.json` 的 `version`**（改了版本没写台账、或写了台账没抬版本，
 *     都会在这里红）。版本节必须严格降序、不得重复。
 *
 * 机械判不了的留给人和 AI：**该抬哪一段**（不向后兼容 → 第一段 / 新能力 → 第二段 / 修 bug → 第三段）
 * 属语义判断，本脚本只保证「台账存在、格式统一、与 package.json 对齐」。
 *
 * 用法：
 *   node scripts/check-plugin-changelog.mjs              # 报告模式（exit 0）
 *   node scripts/check-plugin-changelog.mjs --error      # 阻塞模式（有 error 即 exit 1）
 *   node scripts/check-plugin-changelog.mjs --root=<dir> # 换仓根（门禁自测用）
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { discoverExtensionUnits } from './lib/materialize.mjs';

const rootArg = process.argv.find((a) => a.startsWith('--root='));
const ROOT = rootArg
	? rootArg.slice('--root='.length)
	: fileURLToPath(new URL('../', import.meta.url));

const problems = [];
const fail = (unit, message) => problems.push({ unit, message });

const VERSION_HEADING = /^## (\d+)\.(\d+)\.(\d+) \((\d{4})-(\d{2})-(\d{2})\)$/;

function parseChangelog(text, unit, packageVersion) {
	const lines = text.replace(/\r\n/g, '\n').split('\n');
	if (!lines.some((line) => line.trim() === '# Changelog'))
		fail(unit, 'CHANGELOG.md 缺一级标题 `# Changelog`');

	const sections = [];
	for (const [index, line] of lines.entries()) {
		if (line.startsWith('## ')) {
			const match = VERSION_HEADING.exec(line.trim());
			if (!match) {
				fail(
					unit,
					`第 ${index + 1} 行版本节不是 \`## <x.y.z> (<YYYY-MM-DD>)\`：${line.trim()}`,
				);
				continue;
			}
			const [, major, minor, patch, year, month, day] = match;
			const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
			if (
				date.getUTCFullYear() !== Number(year) ||
				date.getUTCMonth() !== Number(month) - 1 ||
				date.getUTCDate() !== Number(day)
			)
				fail(unit, `第 ${index + 1} 行日期非法（不是真实存在的日期）：${line.trim()}`);
			sections.push({
				version: `${major}.${minor}.${patch}`,
				rank: [major, minor, patch].map(Number),
				bullets: 0,
			});
		} else if (line.startsWith('### ')) {
			// 小节内分组标题，内容自定
		} else if (line.trim() === '# Changelog' || line.trim() === '') {
			// 题头/空行
		} else if (line.startsWith('#'))
			fail(
				unit,
				`第 ${index + 1} 行是不允许的标题（只允许 \`# Changelog\` / \`## <x.y.z> (<日期>)\` / \`### 分组\`）：${line.trim()}`,
			);
		else if (sections.length > 0 && /^\s*- /.test(line)) sections.at(-1).bullets++;
	}
	if (sections.length === 0) {
		fail(unit, 'CHANGELOG.md 没有任何版本节');
		return;
	}

	for (let i = 1; i < sections.length; i++) {
		const prev = sections[i - 1];
		const curr = sections[i];
		const cmp =
			prev.rank[0] - curr.rank[0] ||
			prev.rank[1] - curr.rank[1] ||
			prev.rank[2] - curr.rank[2];
		if (cmp === 0) fail(unit, `版本节重复：${curr.version}`);
		else if (cmp < 0)
			fail(unit, `版本节未按从新到旧排列：${prev.version} 之后是 ${curr.version}`);
	}

	if (sections[0].version !== packageVersion)
		fail(
			unit,
			`最上面的版本节是 ${sections[0].version}，与 package.json 的 version ${packageVersion} 不一致`,
		);

	// 每节至少一条 `- ` 列表项（允许续行与 `### ` 分组）
	for (const section of sections)
		if (section.bullets === 0)
			fail(unit, `版本节空着（至少写一条 \`- \`）：${section.version}`);
}

const units = discoverExtensionUnits(ROOT);
for (const { id, dir, version } of units) {
	const unit = id;
	const manifest = join(dir, 'package.json');
	const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
	if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
		fail(
			unit,
			`package.json 的 version 须为纯 x.y.z（台账格式依赖它）：${JSON.stringify(version)}`,
		);
		continue;
	}
	const changelog = join(dir, 'CHANGELOG.md');
	if (!existsSync(changelog)) {
		fail(unit, `${relative(ROOT, dir)}/CHANGELOG.md 缺失`);
		continue;
	}
	parseChangelog(readFileSync(changelog, 'utf8'), unit, pkg.version);
}

const blocking = process.argv.includes('--error');
if (problems.length === 0) {
	console.log(
		`✓ 版本台账一致：${units.length} 个扩展单元都有 CHANGELOG.md 且与 package.json 对齐`,
	);
	process.exit(0);
}
console.log(`插件版本台账违规 ${problems.length} 项：`);
for (const { unit, message } of problems) console.log(`  - [${unit}] ${message}`);
if (blocking) process.exit(1);
