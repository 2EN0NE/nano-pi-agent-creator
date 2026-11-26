/**
 * ADR 门禁 — 编号唯一、H1 合规、引用可达、D 锚点可定位、墓碑连续、骨架规范
 *
 * 用法：
 *   npx tsx scripts/check-adr-refs.ts                   # 告警模式（exit 0）
 *   npx tsx scripts/check-adr-refs.ts --error           # 阻塞模式（error 层违规 exit 1）
 *   npx tsx scripts/check-adr-refs.ts --error --strict  # 骨架违规也阻塞（P1 回填后接入 CI）
 *   npx tsx scripts/check-adr-refs.ts --error --all     # 骨架检查扩到全部存量 ADR（回填时用）
 *   npx tsx scripts/check-adr-refs.ts --files 0065-x.md # 只查指定文件（测试 / 单文件调试）
 *
 * 检测项（依据 AGENTS.md「ADR：编号与写作」与 `docs/adr/README.md` 的详细约定）：
 *   1. adr-h1            — 每份 ADR 的 H1 必须是 `# ADR-00XX: <标题>`，编号与文件名一致
 *   2. adr-number-dup    — 编号唯一（撞号会让 `ADR-00XX` 引用产生歧义）
 *   3. adr-ref-dangling  — 全仓 `ADR-XXXX` 引用必须指向存在的 ADR
 *                          （扫描后缀含 py / mjs / js / cjs：bench 与离线脚本里同样有引用；
 *                          2026-11-12 去重就因为漏掉 `.py` 留下 5 处指错）
 *   4. adr-ref-unanchored— `ADR-XXXX D<n>` / `ADR-XXXX 决策 <n>` 必须在目标 ADR 里有对应锚点
 *                          （锚点形态：`### D5`、`**D5 …**`、表首列 `| D5 |`、`### 决策 5`）
 *   5. adr-link-broken   — `docs/` 与仓库根文档（AGENTS/README/CONTEXT/CHANGELOG）的 markdown
 *                          相对链接必须可达（只看 `.md` 目标；代码块/行内代码里的示例链接不算）
 *   6. adr-number-retired— `docs/adr/RETIRED.md` **必须存在**（缺文件即报错：墓碑是「编号不
 *                          回收」的唯一凭据，缺失会让整条规则静默失效）；墓碑 ∪ 现存编号在
 *                          `[最小号, 最大号]` 内必须连续无空洞（更小的前导空洞不查）；登记
 *                          「已删除」的编号不得再被文件占用（编号一经使用不得回收）
 *   7. adr-skeleton      — 状态行存在且状态词在 5 值白名单内（proposed / accepted /
 *                          superseded by ADR-XXXX / deprecated / rejected），必需章节齐备
 *                          （背景、考虑过的选项、决策、后果）；`修订记录` 若存在则不得为空壳
 *                          （只有标题 + 引导句 = 空壳，读起来像条目被删过）
 *   8. adr-relation-passive — 头部 `关系` / `取代/修订` 字段只写**主动**关系（本条修订/取代谁）；
 *                          被动语态（含「被」）必须另起一行 `- 被修订：ADR-XXXX（…）` 或
 *                          `- ⚠️ **部分被修订**（YYYY-MM-DD，ADR-XXXX）：…`。混写会让读者把
 *                          「谁修订谁」读反（2026-11-21 ADR-0100 就这么把自己的旧读数写成了
 *                          「正在修订」ADR-0125）
 *   9. adr-glossary-term-anchor — GLOSSARY 已登记定义处的术语（危险标签 / 决策标签 / 摩擦信号 /
 *                          分数间隙 / 题面漂移），在**非定义 ADR** 里出现时同一段必须写明定义处
 *                          （`ADR-0125 D<n>` 或链到该 ADR）。否则各 ADR 会各自重定义同一术语
 *                          （2026-11-21 ADR-0098 就把 fixture 的人工验收标注叫作「摩擦信号」）
 *  10. adr-revision-note-missing — 头部声明「修订 / 取代 / 停用 ADR-B」时，B 的文件头必须有指回
 *                          本条的修订注记（`- ⚠️ **部分被修订**（…，ADR-A）：…`）——「待同步 / 须同步」
 *                          这类「落地时才改对方」的声明同样计入。只改一边会让
 *                          读者在 A 里读到「已改」、在 B 里读到未改的原文——2026-11-25 ADR-0131 就是
 *                          这么改了来源约定与 org 静态块，却漏给 ADR-0044 D4 / ADR-0070 D9 留注记
 *                          （两条 P0 矛盾）。只判「声明了却没留痕」，不判注记写得对不对。
 *
 * 为什么要有 4：裸 `1.`–`n.` 列表让「按引用核对」退化成人工作业——2026-11-12 一次复核就
 * 因此把「ADR-0097 D10」误判为悬空引用（它其实存在，只是没有可锚定标记）。
 *
 * 为什么要有 6：2026-08-11 `revert(smart-context,pi-lab)` 删掉 0004/0005 后 0004 被复用，
 * 同一编号前后指两件事（静态看不出、读老提交必错），比撞号更隐蔽。
 *
 * 为什么 7 默认 WARN：存量 98 份里 30+ 份是旧式散文结构（无「决策」「后果」章节），
 * 一次性阻塞会红海，第一反应就是放宽规则，连索引层门禁的信誉一起丢。故作用域默认「本次
 * 改动/新增的 ADR」、层级默认 WARN；`--strict` 阻塞、`--all` 全量（回填时人工跑）。
 *
 * 豁免：无。扫描跳过 node_modules / .git / .pi / tmp / results / dist。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { DOC_SCAN_FILES, collectScanFiles } from './lib/doc-scan.js';
import { statusPattern } from './lib/status-token.js';

const ADR_DIR = 'docs/adr';
const RETIRED_FILE = join(ADR_DIR, 'RETIRED.md');
/**
 * 骨架规则的自生效编号门槛：编号 ≥ 此值的 ADR 才受骨架检查（状态行 / 状态词 / 章节）。
 * 存量 ≤ 0101 冻结不重审——它们的「考虑过的选项」等内容无法回溯，回填等于编造历史（见 ADR-0102）。
 * 需要收窄时把这个常数往前挪一位，不要改成 git diff 判据（理由见 skeletonScope）。
 */
const SKELETON_SINCE = '0102';
// 扫描域与 SPEC 门禁共用一份清单（scripts/lib/doc-scan.ts）：两个门禁的作用域必须一致。
const SCAN_FILES = DOC_SCAN_FILES;

interface Finding {
	file: string;
	line: number;
	rule: string;
	text: string;
	/**
	 * error = 永远阻塞；warn = `--strict` 才阻塞；info = 永不改退出码（只提示）。
	 * 三级来自 OpenSpec 的 validate 分层：结构可解析性 → ERROR，内容质量建议 → WARNING，
	 * 命名/迁移提示 → INFO；`--strict` 只做「warn 升级」，不新增检查项。
	 */
	tier: 'error' | 'warn' | 'info';
}

const findings: Finding[] = [];

function push(
	file: string,
	line: number,
	rule: string,
	text: string,
	tier: Finding['tier'] = 'error',
): void {
	findings.push({ file, line, rule, text: text.trim().slice(0, 160), tier });
}

// ── 收集 ADR 编号 / H1 / 锚点 ────────────────────────────────────────────────

const adrNums = new Set<string>();
const anchors = new Map<string, Set<string>>();

function collectAdrs(): void {
	if (!existsSync(ADR_DIR)) return;
	for (const name of readdirSync(ADR_DIR).sort((a, b) => a.localeCompare(b))) {
		const m = /^(\d{4})-.+\.md$/.exec(name);
		if (!m) continue;
		const num = m[1];
		const file = join(ADR_DIR, name);
		if (adrNums.has(num)) {
			push(
				file,
				1,
				'adr-number-dup',
				`编号 ${num} 与另一份 ADR 重复（撞号会让 ADR-${num} 引用产生歧义）`,
			);
		}
		adrNums.add(num);

		const text = readFileSync(file, 'utf8');
		const lines = text.split('\n');

		const h1Line = lines.findIndex((l) => l.startsWith('# '));
		if (h1Line < 0) {
			push(file, 1, 'adr-h1', '缺少 H1 标题');
		} else {
			const h1 = lines[h1Line];
			const prefix = `# ADR-${num}: `;
			if (!h1.startsWith(prefix) || h1.length === prefix.length) {
				push(file, h1Line + 1, 'adr-h1', `H1 应为 "# ADR-${num}: <标题>"，实际：${h1}`);
			}
		}

		const found = new Set<string>();
		for (const re of [
			/^#{2,4}\s*D(\d+)\b/gm,
			/\*\*D(\d+)\b/g,
			/^\|\s*D(\d+)\s*\|/gm,
			/^#{2,4}\s*决策\s*(\d+)\b/gm,
		]) {
			for (const mm of text.matchAll(re)) found.add(mm[1]);
		}
		anchors.set(num, found);
	}
}

// ── 规则 6：墓碑清单与现存编号必须连续无空洞 ────────────────────────────────

interface Tombstone {
	num: string;
	status: string;
}

function readTombstones(): Tombstone[] {
	if (!existsSync(RETIRED_FILE)) return [];
	const out: Tombstone[] = [];
	for (const line of readFileSync(RETIRED_FILE, 'utf8').split('\n')) {
		const m = /^\|\s*(\d{4})\s*\|\s*([^|]+?)\s*\|/.exec(line);
		if (m) out.push({ num: m[1], status: m[2] });
	}
	return out;
}

function checkRetiredNumbers(): void {
	const tombstones = readTombstones();
	// 缺墓碑清单 = 整条规则静默失效（「编号不得回收」失去唯一凭据）→ fail-closed 报错。
	// 不报错的话，删掉这个文件即可让阻塞规则空转，成功语还会宣称「墓碑连续」。
	if (!existsSync(RETIRED_FILE)) {
		push(
			RETIRED_FILE,
			1,
			'adr-number-retired',
			'缺少 docs/adr/RETIRED.md 墓碑清单（删除 ADR 必须在此登记；缺文件即无法核对编号是否被回收）',
		);
		return;
	}
	const all = new Set<string>([...adrNums, ...tombstones.map((t) => t.num)]);
	if (all.size === 0) return;

	const nums = [...all].map(Number).sort((a, b) => a - b);
	const max = nums[nums.length - 1];
	const missing: number[] = [];
	for (let n = nums[0]; n <= max; n++) {
		if (!all.has(String(n).padStart(4, '0'))) missing.push(n);
	}
	if (missing.length > 0) {
		push(
			RETIRED_FILE,
			1,
			'adr-number-retired',
			`编号空洞：${missing.map((n) => String(n).padStart(4, '0')).join(', ')} 既无文件也无墓碑登记（删除 ADR 必须在 RETIRED.md 登记）`,
		);
	}

	// 登记「已删除」的编号不得再被文件占用——编号一经使用不得回收
	const deleted = new Map(
		tombstones.filter((t) => t.status.includes('删除')).map((t) => [t.num, t.status]),
	);
	for (const num of adrNums) {
		if (deleted.has(num)) {
			push(
				join(ADR_DIR, `${num}-*.md`),
				1,
				'adr-number-retired',
				`编号 ${num} 已登记为「已删除」却被文件占用（编号不得回收；若是复用须在墓碑里改成「复用」并记明旧标题）`,
			);
		}
	}
}

// ── 规则 7：骨架规范（状态行 / 状态词 / 必需章节）────────────────────────────

/** 状态词白名单 = MADR 官方 5 值；中英择一但同一仓库统一（本仓用英文 token） */
const STATUS_VALUES = ['proposed', 'accepted', 'deprecated', 'rejected', 'superseded by ADR-'];
const STATUS_LINE = /^(?:[-*>]\s*)?(?:\*\*)?状态(?:\*\*)?\s*[:：]\s*(.+)$/;
// 状态行判据与 SPEC 门禁共用（`- 状态：` 的形状两边必须一致，见 scripts/lib/status-token.ts）
const STATUS_TOKEN = statusPattern(
	'proposed|accepted|deprecated|rejected|superseded by ADR-\\d{4}',
);

/**
 * 章节规则：同一语义允许历史别名（存量 4 种命名），`missing` 决定「缺席」的严重度。
 * 注意「空壳」与「缺席」不是一回事：缺席可原谅（历史写法/不适用），空壳不可原谅（假装写了）。
 */
interface SectionRule {
	label: string;
	/** 规范名（命中即无 INFO） */
	canonical: RegExp;
	/** 历史别名，命中即算这一节存在 */
	alias: RegExp[];
	/** 缺席时的严重度：决策是 ADR 的本体 → error；叙事章节 → warn */
	missing: 'error' | 'warn';
}

const SECTION_RULES: SectionRule[] = [
	{
		label: '背景',
		canonical: /^背景/,
		alias: [/^背景/, /^问题/, /^现状/, /^context/i],
		missing: 'warn',
	},
	{
		label: '考虑过的选项',
		canonical: /考虑过的选项/,
		alias: [
			/考虑过的选项/,
			/考虑过的替代方案/,
			/被否掉的替代方案/,
			/被否决/,
			/^备选/,
			/^替代方案/,
			/^选项/,
			/considered options/i,
		],
		missing: 'warn',
	},
	{
		label: '决策',
		canonical: /^决策/,
		alias: [/^决策/, /^决定/, /^决策共识/, /^decision/i],
		missing: 'error',
	},
	{
		label: '后果',
		canonical: /^后果/,
		alias: [/^后果/, /^影响/, /^consequences/i],
		missing: 'warn',
	},
];

const TEMPLATE_HINT = '（模板见 docs/adr/TEMPLATE.md）';
/** 「修订记录」的引导句（模板固定文案）：它不能单独构成内容，否则就是空壳 */
const REVISION_BOILERPLATE = /^只追加[，,]?\s*不改写已有条目[:：]?$/;

interface SectionBlock {
	line: number;
	heading: string;
	body: string[];
}

/**
 * 切出 H2/H3 段（含行号与正文），正文止于「同级或更高级」的下一个标题。
 * 收 H3 是因为存量里确有 `### 考虑过的选项`（如 ADR-0038）——只认 H2 会把它误判成缺席。
 */
function sectionBlocks(lines: string[]): SectionBlock[] {
	const blocks: SectionBlock[] = [];
	for (let i = 0; i < lines.length; i++) {
		const m = /^(#{2,3})\s+(.+)$/.exec(lines[i]);
		if (!m) continue;
		const level = m[1].length;
		const body: string[] = [];
		for (let j = i + 1; j < lines.length; j++) {
			const next = /^(#{1,6})\s+/.exec(lines[j]);
			if (next && next[1].length <= level) break;
			body.push(lines[j]);
		}
		blocks.push({ line: i + 1, heading: m[2].trim(), body });
	}
	return blocks;
}

/** 空壳判定：正文只有标题/空白 → empty；只写了「不适用」却没给理由 → na-without-reason */
function sectionProblem(body: string[]): 'empty' | 'na-without-reason' | null {
	const content = body.filter((l) => l.trim() && !/^#{1,6}\s/.test(l));
	if (content.length === 0) return 'empty';
	if (content.every((l) => /不适用\s*[:：]\s*$/.test(l.trim()))) return 'na-without-reason';
	return null;
}

/**
 * 「修订记录」不是必需章节（新 ADR 本无修订可记），但**存在即不得是空壳**：只有标题 + 模板引导句
 * 会读成「原有条目被删了」，也会变成塞入非修订内容的垃圾桶（2026-11-21 ADR-0102 的「观察」就这么
 * 进去了）。没有修订就不留这一节。
 */
function checkRevisionSection(file: string, blocks: SectionBlock[]): void {
	const revision = blocks.find((b) => /^修订记录/.test(b.heading));
	if (!revision) return;
	const content = revision.body
		.map((l) => l.trim())
		.filter((l) => l && !REVISION_BOILERPLATE.test(l) && !/^#{1,6}\s/.test(l));
	if (content.length > 0) return;
	push(
		file,
		revision.line,
		'adr-skeleton',
		'章节「修订记录」只有标题与引导句（空壳：没有修订就不留这一节，否则读起来像条目被删过）',
		'error',
	);
}

function checkSkeleton(file: string): void {
	const lines = readFileSync(file, 'utf8').split('\n');
	const h1 = lines.findIndex((l) => l.startsWith('# '));

	// 状态行：H1 之后、第一个 H2 之前的头部区域
	let statusLine = -1;
	let statusValue = '';
	for (let i = h1 + 1; i < lines.length; i++) {
		if (/^#{2,}/.test(lines[i])) break;
		const m = STATUS_LINE.exec(lines[i].trim());
		if (m) {
			statusLine = i;
			statusValue = m[1].trim();
			break;
		}
	}
	if (statusLine < 0) {
		push(file, 1, 'adr-skeleton', `缺状态行（\`- 状态：accepted\`）${TEMPLATE_HINT}`, 'error');
	} else if (!STATUS_TOKEN.test(statusValue)) {
		push(
			file,
			statusLine + 1,
			'adr-skeleton',
			`状态词「${statusValue}」不在白名单（${STATUS_VALUES.join(' / ')}…）${TEMPLATE_HINT}`,
			'error',
		);
	}

	const blocks = sectionBlocks(lines);
	checkRevisionSection(file, blocks);
	const missingError: string[] = [];
	const missingWarn: string[] = [];
	for (const rule of SECTION_RULES) {
		const hit = blocks.find((b) => rule.alias.some((r) => r.test(b.heading)));
		if (!hit) {
			(rule.missing === 'error' ? missingError : missingWarn).push(rule.label);
			continue;
		}
		if (!rule.canonical.test(hit.heading)) {
			push(
				file,
				hit.line,
				'adr-skeleton',
				`章节「${hit.heading}」建议改名为「${rule.label}」（历史别名仍接受，不计入阻塞）`,
				'info',
			);
		}
		const problem = sectionProblem(hit.body);
		if (problem === 'empty') {
			push(
				file,
				hit.line,
				'adr-skeleton',
				`章节「${rule.label}」只有标题没有内容（空壳不接受；确实不适用请写 \`- 不适用：<理由>\`）`,
				'error',
			);
		} else if (problem === 'na-without-reason') {
			push(
				file,
				hit.line,
				'adr-skeleton',
				`章节「${rule.label}」的「不适用」需要给出理由`,
				'error',
			);
		}
	}
	if (missingError.length > 0) {
		push(
			file,
			1,
			'adr-skeleton',
			`缺章节：${missingError.join('、')}（决策是 ADR 的本体）${TEMPLATE_HINT}`,
			'error',
		);
	}
	if (missingWarn.length > 0) {
		push(file, 1, 'adr-skeleton', `缺章节：${missingWarn.join('、')}${TEMPLATE_HINT}`, 'warn');
	}
}

/**
 * 骨架检查作用域（优先级）：`--files` 显式指定 > `--all` 全量存量 > 默认「编号 ≥ SKELETON_SINCE」。
 *
 * 默认作用域**刻意不用 `git diff`**：CI 的 `actions/checkout` 默认 `fetch-depth: 1`，既没有
 * `origin/main` 也没有 `@{push}`，基于 diff 的判定会静默退化成「骨架检查 0 份」——门禁在最该
 * 生效的地方变成假绿（2026-11-12 实测 shallow clone 复现）。编号门槛不依赖任何 git ref，
 * 本地与 CI 行为一致；它同时也承担「存量冻结」：≤ 0101 的历史 ADR 不重审、不回填。
 */
function skeletonScope(all: boolean, filesArg: string | undefined): string[] {
	if (filesArg) {
		const named = filesArg
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean)
			.map((s) => (s.includes('/') ? s : join(ADR_DIR, s)));
		// 点名但不存在的文件必须报错：静默丢弃会输出「骨架检查 0 份 + ✓ 骨架全部通过」的
		// 假绿（`--files` 正是单文件自查/调试入口，拼错一个字符最该被抓住）。
		const missing = named.filter((p) => !existsSync(p));
		for (const p of missing) {
			push(p, 1, 'adr-files-missing', '`--files` 点名的文件不存在（拼错会给假绿）');
		}
		return named.filter((p) => existsSync(p));
	}
	if (!existsSync(ADR_DIR)) return [];
	const adrs = readdirSync(ADR_DIR).filter((n) => /^\d{4}-.+\.md$/.test(n));
	const picked = all ? adrs : adrs.filter((n) => n.slice(0, 4) >= SKELETON_SINCE);
	return picked.sort((a, b) => a.localeCompare(b)).map((n) => join(ADR_DIR, n));
}

// ── 扫描全仓引用与链接 ───────────────────────────────────────────────────────

const REF = /ADR[- ]?(\d{4})((?:\/\d{4})*)/g;
const DECISION_REF = /ADR[- ]?(\d{4})((?:\/\d{4})*)\s*(?:的)?\s*`?(?:D|决策\s*)(\d+)/g;
const MD_LINK = /\[[^\]]*\]\(([^)\s]+\.md)(?:#[^)]*)?\)/g;

const lineOf = (text: string, index: number): number => text.slice(0, index).split('\n').length;

/** 规则 3：`ADR-XXXX` 必须指向存在的 ADR（支持 `ADR-0049/0031` 这类并列写法） */
function checkRefTargets(file: string, text: string): void {
	for (const m of text.matchAll(REF)) {
		const line = lineOf(text, m.index);
		for (const num of [m[1], ...m[2].split('/').flatMap((s) => (s ? [s] : []))]) {
			if (adrNums.size > 0 && !adrNums.has(num)) {
				push(file, line, 'adr-ref-dangling', `ADR-${num} 不存在（引用打到了不存在的编号）`);
			}
		}
	}
}

/** 规则 4：`ADR-XXXX D<n>` 必须在目标 ADR 里有 D<n> 锚点 */
function checkDecisionAnchors(file: string, text: string): void {
	for (const m of text.matchAll(DECISION_REF)) {
		const num = m[1];
		const dec = m[3];
		if (!adrNums.has(num)) continue; // 断引用已由规则 3 报出
		if (anchors.get(num)?.has(dec)) continue;
		const defined = [...(anchors.get(num) ?? [])].sort((a, b) => +a - +b);
		push(
			file,
			lineOf(text, m.index),
			'adr-ref-unanchored',
			`ADR-${num} D${dec} 在目标 ADR 里没有锚点（已定义：${defined.length ? defined.map((d) => `D${d}`).join(',') : '无'}）`,
		);
	}
}

/**
 * 规则 5 的扫描范围：`docs/` 与仓库根文档。
 *
 * 为什么必须含根文档：ADR 重编号会同时改「文本编号」与「链接文件名」，只扫 `docs/`
 * 时根目录 `AGENTS.md` 里的死链无人拦（2026-11-17 实测：`[ADR-0104](0103-…md)` 一直绿）。
 */
function isDocLinkScope(file: string): boolean {
	return file.startsWith('docs/') || SCAN_FILES.includes(file);
}

/** 把 fenced code block 与行内代码替换成等长空白（保留换行），避免把示例/模板里的链接当真链。 */
function blankCodeSpans(text: string): string {
	const blank = (m: string): string => m.replace(/[^\n]/g, ' ');
	return text.replace(/```[\s\S]*?```/g, blank).replace(/`[^`\n]*`/g, blank);
}

/** 规则 5：docs/ 与根文档的 markdown 相对链接必须可达 */
function checkDocLinks(file: string, text: string): void {
	if (!isDocLinkScope(file)) return;
	for (const m of blankCodeSpans(text).matchAll(MD_LINK)) {
		const target = m[1];
		if (/^(https?:|mailto:)/.test(target)) continue;
		if (existsSync(resolve(dirname(file), target))) continue;
		push(file, lineOf(text, m.index), 'adr-link-broken', `链接不可达：${target}`);
	}
}

function checkFile(file: string): void {
	const text = readFileSync(file, 'utf8');
	checkRefTargets(file, text);
	checkDecisionAnchors(file, text);
	checkDocLinks(file, text);
	checkRelationPassive(file);
	checkGlossaryTermAnchors(file, text);
	checkRevisionNotes(file);
}

// ── 规则 8：关系字段禁写被动语态 ────────────────────────────────────────────

/** 头部可与「我修订了谁」混写的字段（都是主动语态：本条 → 目标） */
const RELATION_FIELD = /^[-*]\s*(?:\*\*)?(关系|取代\/修订|取代)(?:\*\*)?\s*[:：]/;

/** 规则 8：`关系` / `取代/修订` 字段内出现「被」= 主动被动混写，读者会把方向读反 */
function checkRelationPassive(file: string): void {
	if (!isAdrFile(file)) return;
	const lines = readFileSync(file, 'utf8').split('\n');
	const h1 = lines.findIndex((l) => l.startsWith('# '));
	if (h1 < 0) return;
	for (let i = h1 + 1; i < lines.length; i++) {
		if (/^#{2,}/.test(lines[i])) break;
		const m = RELATION_FIELD.exec(lines[i].trim());
		if (!m || !lines[i].includes('被')) continue;
		push(
			file,
			i + 1,
			'adr-relation-passive',
			`「${m[1]}」字段混写了被动关系：该字段只写主动（本条修订/取代谁）。被动关系另起一行：\`- 被修订：ADR-XXXX（…）\` 或 \`- ⚠️ **部分被修订**（YYYY-MM-DD，ADR-XXXX）：…\``,
		);
	}
}

// ── 规则 9：GLOSSARY 术语必须就近指明定义处 ─────────────────────────────────

/**
 * GLOSSARY 已登记「定义处」的术语 → 定义它的 ADR 编号。
 * 只查 ADR（`docs/adr/NNNN-*.md`）：插件 README 属解释层，允许直接链到 ADR；
 * 定义方自身豁免（它就是定义处）。新增术语时在这里登记一行。
 */
const GLOSSARY_TERM_ANCHORS = {
	危险标签: '0125',
	决策标签: '0125',
	摩擦信号: '0125',
	分数间隙: '0125',
	题面漂移: '0125',
};

function isAdrFile(file: string): boolean {
	return /^docs\/adr\/\d{4}-[^/]+\.md$/.test(file);
}

/** 按「空行 / 只有 `>` 的行」切段：术语的定义指针只要落在同一段即可，不要求同一行。 */
function paragraphs(text: string): { line: number; body: string }[] {
	const lines = text.split('\n');
	const out: { line: number; body: string }[] = [];
	let start = -1;
	let buf: string[] = [];
	const flush = (): void => {
		if (buf.length > 0) out.push({ line: start + 1, body: buf.join('\n') });
		buf = [];
		start = -1;
	};
	for (let i = 0; i < lines.length; i++) {
		if (/^[>\s]*$/.test(lines[i])) {
			flush();
			continue;
		}
		if (start < 0) start = i;
		buf.push(lines[i]);
	}
	flush();
	return out;
}

/** 规则 9：非定义 ADR 使用 GLOSSARY 术语时，同一段必须写出定义处 */
function checkGlossaryTermAnchors(file: string, text: string): void {
	if (!isAdrFile(file)) return;
	const own = /^docs\/adr\/(\d{4})-/.exec(file)?.[1];
	for (const p of paragraphs(text)) {
		for (const [term, defined] of Object.entries(GLOSSARY_TERM_ANCHORS)) {
			if (own === defined || !p.body.includes(term)) continue;
			if (new RegExp(`ADR[- ]?${defined}\\b`).test(p.body)) continue;
			push(
				file,
				p.line,
				'adr-glossary-term-anchor',
				`术语「${term}」未指明定义处（定义在 ADR-${defined}）：同一段里写 \`ADR-${defined} D<n>\` 或链到该 ADR，否则各 ADR 会各自重定义同一术语`,
			);
		}
	}
}

// ── 规则 10：关系声明修订的对象，必须在该对象头部留注记 ──────────────────────

/** 视为「我改了别人」的动词 */
const REVISION_VERB = /(修订|取代|停用|修正|待同步|须同步|需同步)/;
/** 关系行的动词表：用来判断「这个引用归哪个动词管」，非修订动词不触发本规则 */
const GOVERNING_TOKEN =
	/(修订|取代|停用|修正|待同步|须同步|需同步|延伸|扩展|复用|遵循|承接|姊妹决策|相关|受|与|和)/g;

/** 头部元数据块：H1 之后到第一个 `##` 之前 */
function headerBlock(lines: string[]): { start: number; lines: string[] } {
	const h1 = lines.findIndex((l) => l.startsWith('# '));
	if (h1 < 0) return { start: 0, lines: [] };
	const end = lines.findIndex((l, i) => i > h1 && /^#{2,}\s/.test(l));
	return { start: h1 + 1, lines: lines.slice(h1 + 1, end < 0 ? lines.length : end) };
}

let adrHeaderCache: Map<string, string> | null = null;

/** 全部 ADR 的头部元数据块（判据要跨文件读，缓存一次） */
function adrHeaderTexts(): Map<string, string> {
	if (adrHeaderCache) return adrHeaderCache;
	const map = new Map<string, string>();
	if (existsSync(ADR_DIR)) {
		for (const name of readdirSync(ADR_DIR)) {
			const m = /^(\d{4})-.+\.md$/.exec(name);
			if (!m) continue;
			const lines = readFileSync(join(ADR_DIR, name), 'utf8').split('\n');
			map.set(m[1], headerBlock(lines).lines.join('\n'));
		}
	}
	adrHeaderCache = map;
	return map;
}

/** 该位置是否落在括注里：「（它修正了 ADR-0050…）」是别人的关系，不是本条的声明 */
function insideParens(text: string, index: number): boolean {
	const before = text.slice(0, index);
	return (before.match(/[（(]/g) ?? []).length > (before.match(/[）)]/g) ?? []).length;
}

/** 这个引用归哪个动词管：同一子句（`；` / `。` 切分）里它之前出现的最后一个关系动词 */
function governingToken(text: string, index: number): string | null {
	const clause =
		text
			.slice(0, index)
			.split(/[；;。]/)
			.pop() ?? '';
	const all = [...clause.matchAll(GOVERNING_TOKEN)];
	return all.length > 0 ? all[all.length - 1][1] : null;
}

/**
 * 规则 10：关系字段声明「修订 / 取代 / 停用 ADR-B」时，B 的头部必须有指回本条的注记
 * （`- ⚠️ **部分被修订**（YYYY-MM-DD，ADR-A）：…`）。
 *
 * 只改一边的后果是读者在 A 里读到「已改」、在 B 里读到未改的原文：2026-11-25 ADR-0131
 * 改了来源约定与 org 静态块，却漏给 ADR-0044 D4 / ADR-0070 D9 留注记，两条 P0 矛盾由此而来。
 *
 * 层级 ERROR（2026-11-25 起）：此前为 WARN，但存量 5 处未回填让 `--strict` 永远是红的，
 * 而主门禁不拦——结果既没约束力、又给出「绿 = 关系都成对」的假信号。这 5 处已回填
 * （`0100`→`0098`、`0110`→`0036`、`0113`→`0104`、`0121`→`0105`、`0130`→`0014`），
 * 因此升 ERROR：判据仍是启发式（靠动词表），漏判只会少拦，不会再静默放行已声明的单边改动。
 */
function checkRevisionNotes(file: string): void {
	if (!isAdrFile(file)) return;
	const own = /^docs\/adr\/(\d{4})-/.exec(file)?.[1];
	if (!own) return;
	const head = headerBlock(readFileSync(file, 'utf8').split('\n'));
	const headers = adrHeaderTexts();
	for (let i = 0; i < head.lines.length; i++) {
		const line = head.lines[i];
		if (!RELATION_FIELD.test(line.trim())) continue;
		for (const m of line.matchAll(/ADR-(\d{4})/g)) {
			const target = m[1];
			if (target === own || !adrNums.has(target)) continue;
			const at = m.index ?? 0;
			if (insideParens(line, at)) continue;
			const token = governingToken(line, at);
			if (!token || !REVISION_VERB.test(token)) continue;
			// 「不再单独修订 ADR-0006」这类否定式声明不算
			if (/(不再|未|无需|不必)$/.test(line.slice(Math.max(0, at - 8), at).slice(-3)))
				continue;
			if (headers.get(target)?.includes(`ADR-${own}`)) continue;
			push(
				file,
				head.start + i + 1,
				'adr-revision-note-missing',
				`关系声明修订 ADR-${target}，但 ADR-${target} 头部没有指回本条的注记：在那里加一行 \`- ⚠️ **部分被修订**（YYYY-MM-DD，ADR-${own}）：…\`（引用层可就地加），否则读者只在一侧看到改动`,
				'error',
			);
		}
	}
}

// ── main ────────────────────────────────────────────────────────────────────

const FIX_HINTS: [string, string][] = [
	['adr-h1', '统一为 "# ADR-00XX: <标题>"'],
	['adr-number-dup', '按「抢号规则」重编号并写进 docs/adr/RENUMBERING.md'],
	['adr-number-retired', '删 ADR 必须登记 docs/adr/RETIRED.md 墓碑；编号不得回收'],
	['adr-ref-dangling', '引用打到不存在的编号，改正或补写 ADR'],
	['adr-ref-unanchored', '给目标 ADR 的决策条目补 D<n> 锚点（结构化标记层，可加不改语义）'],
	['adr-link-broken', '相对链接不可达，通常是改名后漏改文件名'],
	['adr-files-missing', '`--files` 的路径不存在，改正文件名（拼错会给假绿）'],
	[
		'adr-relation-passive',
		'「关系」字段只写主动（本条修订/取代谁）；被动关系另起一行 `- 被修订：ADR-XXXX（…）`',
	],
	[
		'adr-glossary-term-anchor',
		'术语的定义处只登记在 GLOSSARY 指向的 ADR；别处引用时同段写明 `ADR-XXXX D<n>` 或链到该 ADR',
	],
	[
		'adr-revision-note-missing',
		'改了别人的决定就得到对方头部留一行指回来的注记（`- ⚠️ **部分被修订**（YYYY-MM-DD，ADR-A）：…`），否则只在一侧看到改动',
	],
	['adr-skeleton', '状态行/状态词/章节按 docs/adr/TEMPLATE.md 补齐；章节不得只有标题'],
];

function argValue(argv: string[], name: string): string | undefined {
	const eq = argv.find((a) => a.startsWith(`${name}=`));
	if (eq) return eq.slice(name.length + 1);
	const i = argv.indexOf(name);
	return i >= 0 ? argv[i + 1] : undefined;
}

function printGrouped(list: Finding[]): void {
	const byRule = new Map<string, Finding[]>();
	for (const f of list) byRule.set(f.rule, [...(byRule.get(f.rule) ?? []), f]);
	for (const [rule, group] of [...byRule].sort((a, b) => a[0].localeCompare(b[0]))) {
		console.log(`\n[${rule}] ${group.length} 处`);
		for (const f of group.slice(0, 20)) {
			console.log(`  ${relative(process.cwd(), f.file)}:${f.line}  ${f.text}`);
		}
		if (group.length > 20) console.log(`  …还有 ${group.length - 20} 处`);
	}
}

function report(
	errors: Finding[],
	warnings: Finding[],
	infos: Finding[],
	strict: boolean,
	errorMode: boolean,
): void {
	const blocking = strict ? [...errors, ...warnings] : errors;

	if (blocking.length === 0) {
		console.log(
			'✓ 无阻塞违规（编号唯一 / H1 合规 / 引用可达 / D 锚点可定位 / 链接可达 / 墓碑连续 / 关系无被动 / 术语有锚点）',
		);
	} else {
		console.log(
			`\n发现 ${blocking.length} 处违规${strict ? '（--strict：骨架层的 WARN 已计入）' : ''}：`,
		);
		printGrouped(blocking);
		console.log('\n修复指引（AGENTS.md「ADR：编号与写作」+ docs/adr/README.md）：');
		for (const [rule, hint] of FIX_HINTS) console.log(`  ${rule.padEnd(18)}→ ${hint}`);
	}

	// 骨架层分两档打印：WARN 在非 strict 下只提示（strict 时已并入上面的 blocking，避免
	// 同一批问题出现两遍）；INFO 永不改退出码，所以两种模式都单独列。
	if (!strict && warnings.length > 0) {
		// 按规则分组打印：WARN 层目前只剩骨架一条，但分组本身是给未来的 WARN 规则留的
		// （2026-11-25 前 `adr-revision-note-missing` 也走这里，已升 ERROR）
		console.log(`\n[WARN] ${warnings.length} 处（不阻塞；--strict 才阻塞）：`);
		printGrouped(warnings);
	}
	if (infos.length > 0) {
		console.log(`\n[adr-skeleton·INFO] ${infos.length} 处（仅建议，不计入退出码）：`);
		for (const f of infos.slice(0, 20)) {
			console.log(`  ${relative(process.cwd(), f.file)}:${f.line}  ${f.text}`);
		}
		if (infos.length > 20) console.log(`  …还有 ${infos.length - 20} 处`);
	}
	if (warnings.length > 0 || infos.length > 0) {
		console.log('  骨架模板：docs/adr/TEMPLATE.md ｜ 全量体检：--all');
	} else if (blocking.length === 0) {
		console.log('✓ 骨架全部通过（状态行 / 状态词 / 必需章节）');
	}

	if (blocking.length === 0) return;
	if (errorMode) {
		console.log('\n[ERROR] 违规未清，阻塞。');
		process.exit(1);
	}
	console.log('\n[WARN] 告警模式，不阻塞。');
}

function main(): void {
	const argv = process.argv.slice(2);
	const strict = argv.includes('--strict');
	collectAdrs();
	checkRetiredNumbers();
	const skeletonFiles = skeletonScope(argv.includes('--all'), argValue(argv, '--files'));
	for (const f of skeletonFiles) checkSkeleton(f);

	const files = collectScanFiles();
	for (const f of files) checkFile(f);

	console.log(
		`ADR 门禁：${adrNums.size} 份 ADR，扫描 ${files.length} 个文件（骨架检查 ${skeletonFiles.length} 份）`,
	);
	report(
		findings.filter((f) => f.tier === 'error'),
		findings.filter((f) => f.tier === 'warn'),
		findings.filter((f) => f.tier === 'info'),
		strict,
		argv.includes('--error') || strict,
	);
}

main();
