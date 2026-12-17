#!/usr/bin/env node
/**
 * check-plugin-readme.ts — README 取件门槛（ADR-0137 D10 / SPEC-0002 C9）
 *
 * 对每个「已具备 manifest 的扩展单元」检查其 README 是否符合 8 节模板：
 *   1. H1 + 三条定位行（**一句话** / **解决什么** / **别用它**）
 *   2. 7 个 H2，顺序固定：安装 / 接口 / 配置 / 可观测性 / 已知边界 / 依赖与版本 / 相关 ADR
 *   3. 「接口」表与源码静态提取的工具、命令、快捷键、flag 双向一致；解析失败阻塞。
 *   4. 不得留占位符（TODO / 待补 / <插件名>）
 *   5. 正文超过 MAX_LINES 行只给 WARN（建议上限，不阻塞）
 *
 * 基线棘轮：`.scratch` 之外、仓库内的 `scripts/plugin-readme-baseline.json` 记录当前未达标的单元，
 * 只允许缩小。`--update-baseline` 重算；**默认拒绝**把新违规写进基线（先打印再 exit 1、不动磁盘），
 * 确属例外（如整包移植）才显式加 `--allow-baseline-growth`。
 *
 * 用法：
 *   npx tsx scripts/check-plugin-readme.ts              # 人读
 *   npx tsx scripts/check-plugin-readme.ts --error      # 阻塞
 *   npx tsx scripts/check-plugin-readme.ts --update-baseline
 *   npx tsx scripts/check-plugin-readme.ts --update-baseline --allow-baseline-growth  # 例外：允许基线变大
 */

import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRegistrationSource, scanFile } from './extract-extension-docs.ts';
import { discoverExtensionUnits } from './lib/materialize.mjs';

const ROOT = process.cwd();
const BASELINE = join(ROOT, 'scripts', 'plugin-readme-baseline.json');
const REQUIRED_SECTIONS = [
	'安装',
	'接口',
	'配置',
	'可观测性',
	'已知边界',
	'依赖与版本',
	'相关 ADR',
];
const PLACEHOLDER = /(TODO|待补|<插件名>|<plugin-name>|<name>)/;
const MAX_LINES = 120;

interface Unit {
	id: string;
	dir: string;
}

function isDir(p: string): boolean {
	// Distribution units cannot be symlinks; IO failures must stop the gate.
	return lstatSync(p).isDirectory();
}

function fileExists(path: string): boolean {
	// Suppress missing files only; permission and IO errors retain the offending path.
	return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

// Keep line boundaries, but never treat a fenced example as a heading or table row.
function withoutFencedCode(lines: string[]): string[] {
	let fence: string | undefined;
	return lines.map((line) => {
		const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence) {
			if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
			return '';
		}
		if (!marker || (marker[1].startsWith('`') && marker[2].includes('`'))) return line;
		fence = marker[1];
		return '';
	});
}

async function checkUnit(
	unit: Unit,
): Promise<{ errors: string[]; warnings: string[]; passed: boolean }> {
	const errors: string[] = [];
	const warnings: string[] = [];
	const readmePath = join(unit.dir, 'README.md');

	if (!fileExists(readmePath)) {
		return { errors: ['缺 README.md'], warnings, passed: false };
	}

	const text = readFileSync(readmePath, 'utf8');
	const prose = text.replace(/<!--[\s\S]*?-->/g, '');
	const rawLines = prose.split('\n');
	const lines = withoutFencedCode(rawLines);
	const bodyText = lines.join('\n');

	if (!/^#\s+\S/.test(lines[0] ?? '')) errors.push('首行必须是 H1（`# <插件名> <定位>`）');

	const firstSection = lines.findIndex((line) => line.startsWith('## '));
	const intro = firstSection < 0 ? lines : lines.slice(0, firstSection);
	for (const marker of ['**一句话**', '**解决什么**', '**别用它**']) {
		const line = intro.find((line) => line.startsWith(marker));
		const body = line
			?.slice(marker.length)
			.trim()
			.replace(/^[:：]\s*/, '')
			.trim();
		if (!body || (marker === '**别用它**' && /^无[。.!！]?$/.test(body)))
			errors.push(`缺定位行 ${marker} 的有效内容`);
	}

	const h2 = lines.filter((l) => l.startsWith('## ')).map((l) => l.slice(3).trim());
	for (const section of REQUIRED_SECTIONS) {
		if (!h2.includes(section)) errors.push(`缺小节「## ${section}」`);
		else if (!hasSectionContent(sliceSection(bodyText, section) ?? ''))
			errors.push(`缺「## ${section}」小节内容`);
	}
	const presentOrder = h2.filter((h) => REQUIRED_SECTIONS.includes(h));
	const expectedOrder = REQUIRED_SECTIONS.filter((s) => presentOrder.includes(s));
	if (presentOrder.join('|') !== expectedOrder.join('|')) {
		errors.push(
			`小节顺序不符：期望 ${expectedOrder.join(' → ')}，实际 ${presentOrder.join(' → ')}`,
		);
	}

	const placeholder = text.match(PLACEHOLDER);
	if (placeholder) errors.push(`残留占位符「${placeholder[0]}」`);

	// ── 接口表：README 里写到的工具/命令必须真实存在 ──
	const interfaceSection = sliceSection(bodyText, '接口');
	if (interfaceSection) {
		const registrations = await registrationsOf(unit.dir);
		const documented = new Map(
			Object.keys(registrations).map((kind) => [kind, new Set<string>()]),
		);
		for (const row of interfaceSection.split('\n')) {
			if (!row.trim().startsWith('|')) continue;
			const cells = row.split('|').map((c) => c.trim());
			const kind = cells[1];
			const bucket = documented.get(kind);
			if (!bucket) continue;
			for (const name of (cells[2] ?? '')
				.replace(/`/g, '')
				.split(/[、,]/)
				.map((name) => name.trim())) {
				if (name) bucket.add(name);
			}
		}
		for (const [kind, actual] of Object.entries(registrations)) {
			const listed = documented.get(kind)!;
			for (const name of listed)
				if (!actual.has(name))
					errors.push(`接口表声称${kind} \`${name}\`，源码里没有对应注册`);
			for (const name of actual)
				if (!listed.has(name)) errors.push(`源码注册的${kind} \`${name}\` 未进接口表`);
		}
	}

	if (lines.length > MAX_LINES)
		warnings.push(`正文 ${lines.length} 行，超过 ${MAX_LINES} 行建议上限`);

	return { errors, warnings, passed: errors.length === 0 };
}

/**
 * 扫描时要跳过的目录名。
 *
 * 只有逐字节上游快照（`upstream/`）才按「测试目录不算接口面」跳过 `tests`/`fixtures`：上游夹具会注册假命令
 * 与假工具（如 `cost-view-extension.ts`），算进接口表会逼 README 列出测试专用的名字。本仓自己的扩展没有
 * 这条豁免——它们在 `tests/` 里注册的东西仍要如实文档化。
 */
function skippedEntryName(unitDir: string, parent: string, name: string): boolean {
	if (name === 'node_modules' || name === 'dist' || name === 'skills') return true;
	if (name !== 'tests' && name !== 'fixtures' && name !== '__fixtures__') return false;
	return relative(unitDir, parent).split(sep).includes('upstream');
}

async function registrationsOf(dir: string) {
	const registrations = {
		工具: new Set<string>(),
		命令: new Set<string>(),
		快捷键: new Set<string>(),
		flag: new Set<string>(),
	};
	const files: string[] = [];
	const walk = (p: string): void => {
		if (isDir(p)) {
			for (const n of readdirSync(p)) {
				if (skippedEntryName(dir, p, n)) continue;
				walk(join(p, n));
			}
		} else if (isRegistrationSource(p)) {
			files.push(p);
		}
	};
	walk(dir);
	for (const f of files) {
		const doc = await scanFile(f);
		if (!doc) continue;
		for (const t of doc.tools) registrations.工具.add(t.name);
		for (const c of doc.commands) registrations.命令.add(`/${c.name}`);
		for (const f of doc.flags) registrations.flag.add(`--${f.name}`);
		for (const s of doc.shortcuts)
			registrations.快捷键.add(`${s.kind === 'hub' ? 'leader ' : ''}${s.keys.join(' ')}`);
	}
	return registrations;
}

function hasSectionContent(section: string): boolean {
	const lines = section.split('\n');
	return lines.some((line, index) => {
		if (!/[\p{L}\p{N}]/u.test(line) || /^\s*#/.test(line)) return false;
		// A Markdown table header followed by its divider is not a body row.
		return !(/^\s*\|/.test(line) && /^\s*\|?[\s|:-]+$/.test(lines[index + 1] ?? ''));
	});
}

function sliceSection(text: string, heading: string): string | null {
	const lines = text.split('\n');
	const start = lines.findIndex((line) => line.trimEnd() === `## ${heading}`);
	if (start === -1) return null;
	const rest = lines.slice(start + 1);
	const next = rest.findIndex((line) => line.startsWith('## '));
	return (next === -1 ? rest : rest.slice(0, next)).join('\n');
}

function loadBaseline(): Set<string> {
	if (!fileExists(BASELINE)) return new Set();
	const parsed = JSON.parse(readFileSync(BASELINE, 'utf8'));
	if (
		!Array.isArray(parsed?.missing) ||
		parsed.missing.some((id: unknown) => typeof id !== 'string')
	) {
		throw new Error(`${BASELINE}: missing 必须是字符串数组`);
	}
	return new Set(parsed.missing);
}

async function main(): Promise<void> {
	const units = discoverExtensionUnits(ROOT);
	const baseline = loadBaseline();
	const updateBaseline = process.argv.includes('--update-baseline');

	const failing: string[] = [];
	const details: string[] = [];
	const warnings: string[] = [];
	const passed: string[] = [];

	for (const unit of units) {
		const result = await checkUnit(unit);
		if (result.passed) passed.push(unit.id);
		else {
			failing.push(unit.id);
			details.push(`  ${unit.id}: ${result.errors.join('；')}`);
		}
		for (const w of result.warnings) warnings.push(`  ${unit.id}: ${w}`);
	}

	if (updateBaseline) {
		// 棘轮只许缩小：新增基线条目 = 放松门禁，必须显式带 --allow-baseline-growth。
		const growth = failing.filter((id) => !baseline.has(id)).sort();
		if (growth.length > 0 && !process.argv.includes('--allow-baseline-growth')) {
			console.log(`拒绝写入基线：以下 ${growth.length} 个单元会**新增**进基线（放松门禁）：`);
			for (const id of growth) console.log(`  ${id}`);
			console.log(
				'\n基线只允许缩小。若确属例外（如整包移植），显式加 --allow-baseline-growth 重跑。',
			);
			process.exit(1);
		}
		writeFileSync(BASELINE, JSON.stringify({ missing: failing.sort() }, null, '\t') + '\n');
		console.log(`已写入基线：${relative(ROOT, BASELINE)}（${failing.length} 个单元待补）`);
		return;
	}

	const regressions = failing.filter((id) => !baseline.has(id));
	const resolved = passed.filter((id) => baseline.has(id));
	const stillMissing = failing.filter((id) => baseline.has(id));

	console.log(
		`README 门槛：${units.length} 个扩展单元，通过 ${passed.length}，基线待补 ${stillMissing.length}`,
	);
	for (const w of warnings) console.log(`WARN ${w}`);
	if (details.length) {
		console.log('未通过明细：');
		for (const d of details) console.log(d);
	}
	if (resolved.length) {
		console.log(`基线与现实不符（这些单元已通过，应从基线移除）：${resolved.join(', ')}`);
	}
	if (regressions.length) {
		console.log(`新增违规（不在基线内）：${regressions.join(', ')}`);
	}
	const blocking = process.argv.includes('--error');
	const hardFail = regressions.length > 0 || resolved.length > 0;
	if (hardFail && blocking) {
		console.log('\n[ERROR] 阻塞（--error）：基线只允许缩小，新增单元必须自带合规 README');
		process.exit(1);
	}
}

export async function assertPluginReadmes(units: Unit[]): Promise<void> {
	for (const unit of units) {
		const { errors } = await checkUnit(unit);
		if (errors.length) throw new Error(`${unit.id}: ${errors.join('；')}`);
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void main();
