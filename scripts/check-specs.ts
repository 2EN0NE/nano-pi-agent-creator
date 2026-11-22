/**
 * SPEC 门禁 — 编号唯一、H1 合规、状态词白名单、governed-by 归口、章节骨架、引用可达
 *
 * 与 `check-adr-refs.ts` 分家（ADR-0120 后的两层文档、两套阻塞强度可独立演化）：
 * ADR 记「为什么这样选」，SPEC 记「系统现在必须为真」，两者的合法状态词与必需章节都不同。
 *
 * 用法：
 *   npx tsx scripts/check-specs.ts           # 告警模式（exit 0）
 *   npx tsx scripts/check-specs.ts --error   # 阻塞模式（error 层违规 exit 1）
 *   npx tsx scripts/check-specs.ts --strict  # WARN 也阻塞
 *
 * 检测项（依据 docs/specs/TEMPLATE.md）：
 *   1. spec-h1              — H1 必须是 `# SPEC-NNNN: <标题>`，编号与文件名一致
 *   2. spec-number-dup      — 编号唯一
 *   3. spec-status          — 状态行存在且在 3 值白名单：active / implemented / superseded by SPEC-XXXX
 *   4. spec-governed-by     — 必须声明归口：`governed-by: ADR-XXXX` 或 `no-adr: <理由>`（理由不得空）
 *   5. spec-sections        — 必需章节：目标状态、约束与验收、未达成项、非目标
 *   6. spec-implemented-gap — `implemented` 的「未达成项」必须为空（否则状态名不副实）
 *   7. spec-ref-dangling    — 全仓 `SPEC-XXXX` 引用必须指向存在的 SPEC
 *   8. spec-acceptance-hostpath — WARN：验收表里出现宿主机绝对路径（别人机器上不存在）
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SPEC_DIR = 'docs/specs';
const TEMPLATE = 'TEMPLATE.md';
const FILE_RE = /^(\d{4})-(.+)\.md$/;
// 行内空白一律用 [ \t]，不能用 \s：\s 会跨行，`- no-adr: ` 会把下一行吃成值（实测踩到）
const STATUS_RE = /^-[ \t]*状态：[ \t]*(.+)$/;
const STATUS_WORDS = /^(active|implemented|superseded by SPEC-\d{4})$/;
const REQUIRED_SECTIONS = ['目标状态', '约束与验收', '未达成项', '非目标'];

type Tier = 'error' | 'warn';
interface Finding {
	rule: string;
	file: string;
	msg: string;
	tier: Tier;
}

const findings: Finding[] = [];
const push = (tier: Tier, rule: string, file: string, msg: string) =>
	findings.push({ rule, file, msg, tier });

const specs = new Map<string, string>(); // 编号 → 文件
const specFiles: string[] = [];

if (existsSync(SPEC_DIR)) {
	for (const name of readdirSync(SPEC_DIR).sort()) {
		if (name === TEMPLATE || !name.endsWith('.md')) continue;
		const m = FILE_RE.exec(name);
		if (!m) {
			push(
				'warn',
				'spec-file-name',
				name,
				'文件名应为 `NNNN-kebab-slug.md`（TEMPLATE.md 除外）',
			);
			continue;
		}
		const num = m[1];
		if (specs.has(num)) {
			push('error', 'spec-number-dup', name, `编号 ${num} 已被 ${specs.get(num)} 占用`);
		}
		specs.set(num, name);
		specFiles.push(name);
	}
}

function sectionBodies(text: string): Map<string, string> {
	const out = new Map<string, string>();
	const lines = text.split('\n');
	let cur: string | null = null;
	let buf: string[] = [];
	const flush = () => {
		if (cur) out.set(cur, buf.join('\n').trim());
	};
	for (const line of lines) {
		const h = /^##\s+(.+?)\s*$/.exec(line);
		if (h) {
			flush();
			cur = h[1];
			buf = [];
			continue;
		}
		if (cur) buf.push(line);
	}
	flush();
	return out;
}

for (const name of specFiles) {
	const path = join(SPEC_DIR, name);
	const text = readFileSync(path, 'utf8');
	const lines = text.split('\n');
	const num = FILE_RE.exec(name)?.[1] ?? '';

	// 1. H1
	const h1 = lines.find((l) => l.startsWith('# ')) ?? '';
	const h1m = /^# SPEC-(\d{4}):\s*(.+)$/.exec(h1);
	if (!h1m) push('error', 'spec-h1', name, 'H1 必须是 `# SPEC-NNNN: <标题>`');
	else if (h1m[1] !== num)
		push('error', 'spec-h1', name, `H1 编号 ${h1m[1]} 与文件名编号 ${num} 不一致`);

	// 3. 状态
	const statusLine = lines.map((l) => STATUS_RE.exec(l.trim())).find(Boolean);
	const status = statusLine?.[1]?.trim() ?? '';
	if (!statusLine) push('error', 'spec-status', name, '缺 `- 状态：` 行');
	else if (!STATUS_WORDS.test(status))
		push(
			'error',
			'spec-status',
			name,
			`状态词「${status}」不在白名单（active / implemented / superseded by SPEC-XXXX）`,
		);

	// 4. governed-by / no-adr
	const governed = /^-[ \t]*governed-by:[ \t]*(.+)$/m.exec(text);
	const noAdr = /^-[ \t]*no-adr:[ \t]*(.+)$/m.exec(text);
	if (!governed && !noAdr) {
		push('error', 'spec-governed-by', name, '缺 `governed-by: ADR-XXXX` 或 `no-adr: <理由>`');
	} else if (noAdr && noAdr[1].trim() === '') {
		push('error', 'spec-governed-by', name, '`no-adr:` 理由不得为空');
	} else if (governed) {
		const adrRef = /ADR-(\d{4})/.exec(governed[1]);
		if (!adrRef) push('error', 'spec-governed-by', name, '`governed-by` 未指向具体 ADR 编号');
		else if (!existsSync('docs/adr'))
			push(
				'error',
				'spec-governed-by',
				name,
				`引用的 ADR-${adrRef[1]} 无法校验（docs/adr 缺失）`,
			);
		else if (!readdirSync('docs/adr').some((f) => f.startsWith(`${adrRef[1]}-`)))
			push('error', 'spec-governed-by', name, `引用的 ADR-${adrRef[1]} 不存在`);
	}

	// 5. 章节骨架
	const sections = sectionBodies(text);
	for (const s of REQUIRED_SECTIONS) {
		if (!sections.has(s)) push('error', 'spec-sections', name, `缺章节「## ${s}」`);
		else if (!sections.get(s)) push('error', 'spec-sections', name, `章节「## ${s}」是空壳`);
	}

	// 6. implemented 必须无未达成项
	if (status === 'implemented') {
		const gap = sections.get('未达成项') ?? '';
		// 「无」的几种等价写法都算空——否则 implemented 只能留一个空章节，
		// 反而逼人把「已收口」这句话写在别处。
		const EMPTY_GAP = new Set(['', '无', '（无）', '(无)', 'None', 'none', '-']);
		const normalized = gap.replace(/[|\s:]/g, '').replace(/^-+$/, '');
		if (!EMPTY_GAP.has(normalized))
			push('error', 'spec-implemented-gap', name, '状态为 implemented 但「未达成项」非空');
	}

	// 8. 验收表的宿主机绝对路径（WARN：命令在别人机器上不存在）
	const acceptance = sections.get('约束与验收') ?? '';
	for (const line of acceptance.split('\n')) {
		if (/\/Users\/|\/home\/|[A-Za-z]:\\\\/.test(line))
			push(
				'warn',
				'spec-acceptance-hostpath',
				name,
				`验收行含宿主机绝对路径：${line.slice(0, 60)}…`,
			);
	}
}

// 7. 全仓 SPEC-XXXX 引用可达
const REF_ROOTS = ['docs', 'AGENTS.md', 'README.md', 'GLOSSARY.md', 'CHANGELOG.md'];
const walkTargets: string[] = [];
const walk = (p: string) => {
	if (!existsSync(p)) return;
	const stat = readdirSync(p, { withFileTypes: true });
	for (const e of stat) {
		const child = join(p, e.name);
		if (e.isDirectory()) walk(child);
		else if (e.name.endsWith('.md')) walkTargets.push(child);
	}
};
for (const r of REF_ROOTS) {
	if (existsSync(r) && r.endsWith('.md')) walkTargets.push(r);
	else walk(r);
}
for (const f of walkTargets) {
	if (f.startsWith(join(SPEC_DIR, TEMPLATE))) continue;
	const text = readFileSync(f, 'utf8');
	for (const m of text.matchAll(/SPEC-(\d{4})/g)) {
		if (!specs.has(m[1])) push('error', 'spec-ref-dangling', f, `引用的 SPEC-${m[1]} 不存在`);
	}
}

const errors = findings.filter((f) => f.tier === 'error');
const warns = findings.filter((f) => f.tier === 'warn');
const argv = process.argv.slice(2);
const strict = argv.includes('--strict');
const blocking = argv.includes('--error') || strict;

console.log(`SPEC 门禁：${specFiles.length} 份 SPEC，扫描 ${walkTargets.length} 个文件`);
for (const f of [...errors, ...warns]) {
	const tag = f.tier === 'error' ? 'ERROR' : 'WARN ';
	console.log(`  [${tag}] ${f.rule}: ${f.file} — ${f.msg}`);
}
if (!errors.length && !warns.length) console.log('  ✓ 无违规');

if (errors.length && blocking) {
	console.log(`\n[ERROR] ${errors.length} 项违规，阻塞。`);
	process.exit(1);
}
if (warns.length && strict) {
	console.log(`\n[ERROR] --strict：${warns.length} 项 WARN 视为阻塞。`);
	process.exit(1);
}
if (errors.length) console.log(`\n[WARN] 告警模式，不阻塞（${errors.length} 项 ERROR 未生效）。`);
