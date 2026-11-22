#!/usr/bin/env node
/**
 * 维护健康度 — 只告警不阻塞
 *
 * 决策来源：ADR-0118 D4（全量停摆可见）/ D5（results 保留策略）、ADR-0119 D7（常驻预算余量）。
 * 「只告警不阻塞」的依据是 ADR-0102 D3 的观察层：度量类指标不进阻塞门禁。
 *
 * 用法：
 *   node scripts/health.mjs                  # 打印 8 项指标
 *   node scripts/health.mjs --json           # 机器可读
 *   node scripts/health.mjs --prune          # 执行 test/results 保留策略（50 份 / 2GB）
 *   node scripts/health.mjs --prune --dry-run # 只报不删
 *
 * 退出码：恒为 0（观测工具）；脚本自身异常才非 0。停摆、超预算、撞号一律只是 WARN。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ARGV = process.argv.slice(2);
/** 脚本自身所在目录：定位同级脚本用（`--root` 只改数据根，不搬代码）。 */
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(
	ARGV.includes('--root') ? ARGV[ARGV.indexOf('--root') + 1] : join(SCRIPT_DIR, '..'),
);
const RESULTS_DIR = join(ROOT, 'test/results');
const ADR_DIR = join(ROOT, 'docs/adr');
const SPECS_DIR = join(ROOT, 'docs/specs');
const AGENTS_FILE = join(ROOT, 'AGENTS.md');

/** 常驻预算（ADR-0119 D1） */
const AGENTS_BUDGET = 400;
/** 全量 e2e 停摆阈值（ADR-0118 D4）：超过即 WARN */
const STALL_WARN_HOURS = 24 * 7;
/**
 * 旧快照的模块数下限（**仅**用于没有 `shard` 字段的历史记录）。
 *
 * 「全量」的判据是 `target === 'all'` 且不是分片运行（见 fullE2eStall）——不写死 66，因为
 * 矩阵模块数随新增模块变化（2026-11-03 的全量是 65 模块，今天 D1 是 66）。这个下限只挡
 * 「历史遗留的误标记录」：实测 2026-09/10 有 target=all 但只有 4/7 模块的快照，而真全量是 62+。
 */
const LEGACY_FULL_MODULE_FLOOR = 30;
/** 活跃 SPEC 上限（ADR-0119 派生；超过说明同时推进过多） */
const ACTIVE_SPEC_MAX = 3;
/** results 保留策略（ADR-0118 D5） */
const KEEP_SNAPSHOTS = 50;
const MAX_RESULTS_BYTES = 2 * 1024 ** 3;

/**
 * git 失败必须上报为「未知」而不是空串：本工具存在的意义是「不假装健康」，
 * 它自己的依赖（git / 非仓库目录）挂了却报 OK 就是静默降级。
 * 调用方拿到 null 时一律标 UNKN。
 */
function git(args) {
	try {
		return execFileSync('git', args, {
			cwd: ROOT,
			encoding: 'utf8',
			// stderr 也吞掉：git 在非仓库目录的报错不该污染健康度报告（失败已由 null 表达）
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
	} catch {
		return null;
	}
}

function parseStamp(name) {
	const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})$/.exec(name);
	if (!m) return null;
	return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

function listResultDirs() {
	if (!existsSync(RESULTS_DIR)) return [];
	return (
		readdirSync(RESULTS_DIR)
			// 只认时间戳目录：test/results 下还混着 .active-runs / .repro / .gitkeep /
			// UAT-*.md / vitest-junit.xml 等非快照条目，按名字过滤会把它们当快照删掉（2026-11-20 实测）。
			.filter((n) => statSync(join(RESULTS_DIR, n)).isDirectory() && parseStamp(n) !== null)
			.sort()
	);
}

function dirSize(dir) {
	let total = 0;
	const walk = (d) => {
		for (const n of readdirSync(d)) {
			const p = join(d, n);
			const st = statSync(p);
			if (st.isDirectory()) walk(p);
			else total += st.size;
		}
	};
	walk(dir);
	return total;
}

function countLines(file) {
	if (!existsSync(file)) return 0;
	const text = readFileSync(file, 'utf8');
	const m = text.match(/\n/g);
	return (m ? m.length : 0) + (text.endsWith('\n') ? 0 : 1);
}

function listNumbered(dir) {
	if (!existsSync(dir)) return [];
	return readdirSync(dir).filter((n) => /^\d{4}-.+\.md$/.test(n));
}

/** 1. CHANGELOG 落后：最后一次改 CHANGELOG 之后又有多少提交 */
function changelogLag() {
	const last = git(['log', '-1', '--format=%H', '--', 'CHANGELOG.md']);
	if (last === null) return { value: null, unknown: 'git 不可用（非仓库或缺 git）' };
	if (!last) return { value: null, unknown: '无 CHANGELOG 提交记录' };
	const raw = git(['rev-list', '--count', `${last}..HEAD`]);
	if (raw === null) return { value: null, unknown: 'git rev-list 失败' };
	return {
		value: Number(raw),
		detail: `最近一次改 CHANGELOG: ${git(['log', '-1', '--format=%h %ad', '--date=short', last]) ?? '?'}`,
	};
}

/** 读某个快照目录的 summary.json：缺失或损坏都返回 null（调用方按「不是全量」处理）。 */
function readSummarySnapshot(dir) {
	const f = join(RESULTS_DIR, dir, 'summary.json');
	if (!existsSync(f)) return null;
	try {
		return JSON.parse(readFileSync(f, 'utf8'));
	} catch {
		return null;
	}
}

/** 该快照是否代表一次**全量**运行（ADR-0118 D1）：target=all 且不是分片运行。 */
function isFullRunSummary(d) {
	if (d?.target !== 'all') return false;
	// 分片运行同样写 target: 'all'（--shard 只改分桶），故必须看 shard 字段；
	// 历史快照没有该字段 → 退回模块数下限，挡住 2026-09/10 那批 4/7 模块的误标记录。
	if (typeof d.shard === 'string') return d.shard === '';
	const mods = Array.isArray(d.modules) ? d.modules.length : 0;
	return mods >= LEGACY_FULL_MODULE_FLOOR;
}

/** 2. 全量 e2e 停摆小时数（ADR-0118 D4） */
function fullE2eStall() {
	if (!existsSync(RESULTS_DIR)) {
		return {
			value: null,
			unknown:
				'无 test/results（该目录被 gitignore，CI 里没有快照）——停摆只能在本地跑本脚本时算',
		};
	}
	let newest = null;
	let newestName = null;
	for (const name of listResultDirs()) {
		if (!isFullRunSummary(readSummarySnapshot(name))) continue;
		const t = parseStamp(name);
		if (!t) continue;
		if (!newest || t > newest) {
			newest = t;
			newestName = name;
		}
	}
	if (!newest) {
		return {
			value: null,
			unknown: '无全量记录（test/results 里没有 target=all 且非分片的快照）',
		};
	}
	const hours = (Date.now() - newest.getTime()) / 3_600_000;
	return { value: Math.round(hours), detail: `最近全量: ${newestName}` };
}

/** 3. results 目录占用 */
function resultsFootprint() {
	const dirs = listResultDirs();
	const bytes = existsSync(RESULTS_DIR) ? dirSize(RESULTS_DIR) : 0;
	return { value: dirs.length, bytes, detail: `${(bytes / 1024 ** 2).toFixed(0)} MB` };
}

/** 4. AGENTS.md 常驻预算（ADR-0119 D1/D7） */
function agentsBudget() {
	if (!existsSync(AGENTS_FILE)) return { value: null, unknown: 'AGENTS.md 不存在' };
	const lines = countLines(AGENTS_FILE);
	const remain = AGENTS_BUDGET - lines;
	return { value: lines, remain, detail: `预算 ${AGENTS_BUDGET}，余量 ${remain}` };
}

/** 5. ADR / SPEC 数量与活跃 spec */
function docCounts() {
	const adrs = listNumbered(ADR_DIR).length;
	const specs = listNumbered(SPECS_DIR);
	let active = 0;
	for (const n of specs) {
		const text = readFileSync(join(SPECS_DIR, n), 'utf8');
		if (/^- 状态：\s*active/m.test(text)) active += 1;
	}
	return {
		value: { adrs, specs: specs.length, active },
		detail: `ADR ${adrs} / SPEC ${specs.length}（active ${active}）`,
	};
}

/** 6. ADR 撞号（ADR 编号规则：合并前必查） */
function adrDupNumbers() {
	const seen = new Map();
	for (const n of listNumbered(ADR_DIR)) {
		const num = n.slice(0, 4);
		seen.set(num, (seen.get(num) ?? 0) + 1);
	}
	const dups = [...seen.entries()].filter(([, c]) => c > 1).map(([num]) => num);
	return { value: dups.length, detail: dups.length ? `撞号: ${dups.join(', ')}` : '无' };
}

/** 7. ADR 索引一致性（ADR-0117 D2） */
function indexDrift() {
	try {
		execFileSync('node', [join(SCRIPT_DIR, 'gen-adr-index.mjs'), '--check', '--root', ROOT], {
			cwd: ROOT,
			stdio: 'pipe',
		});
		return { value: 0, detail: '索引与磁盘一致' };
	} catch (err) {
		// 只有 exit 1 是「内容漂移」；其余（prettier 缺失、语法错、node 不在 PATH）是脚本执行失败，
		// 建议跑生成器修不好——把它们归为同一句话就是隐藏失败信号。
		const e = /** @type {{ status?: number, stderr?: Buffer | string }} */ (err);
		if (e.status === 1) return { value: 1, detail: '漂移：跑 npm run adr:index' };
		const stderr =
			String(e.stderr ?? '')
				.trim()
				.split('\n')[0] ?? '';
		return {
			value: null,
			unknown: `脚本执行失败（exit ${e.status ?? '?'}）${stderr ? `: ${stderr}` : ''}`,
		};
	}
}

/** 8. 近 50 提交的新增行分布（审查粒度） */
function commitGranularity() {
	const out = git(['log', '-50', '--numstat', '--format=@%H']);
	if (out === null) return { value: null, unknown: 'git 不可用' };
	if (!out) return { value: null, unknown: '无 git 历史' };
	const sizes = [];
	let cur = 0;
	let has = false;
	for (const line of out.split('\n')) {
		if (line.startsWith('@')) {
			if (has) sizes.push(cur);
			cur = 0;
			has = true;
			continue;
		}
		const m = /^(\d+)\t/.exec(line);
		if (m) cur += Number(m[1]);
	}
	if (has) sizes.push(cur);
	if (!sizes.length) return { value: null, detail: '（无提交）' };
	const sorted = [...sizes].sort((a, b) => a - b);
	const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
	return {
		value: at(0.9),
		detail: `中位数 ${at(0.5)} 行 / P90 ${at(0.9)} 行 / 最大 ${sorted.at(-1)} 行（近 ${sizes.length} 提交）`,
	};
}

/** ADR-0118 D5：保留最近 KEEP_SNAPSHOTS 份且总量 ≤ MAX_RESULTS_BYTES */
function prune(dryRun) {
	const dirs = listResultDirs().slice().reverse(); // 新 → 旧
	const victims = dirs.slice(KEEP_SNAPSHOTS);
	let kept = dirs.slice(0, KEEP_SNAPSHOTS);
	let bytes = 0;
	const keptSizes = kept.map((n) => ({ n, b: dirSize(join(RESULTS_DIR, n)) }));
	for (const { b } of keptSizes) bytes += b;
	// 仍超上限：从剩余最旧的继续删
	for (let i = keptSizes.length - 1; i >= 0 && bytes > MAX_RESULTS_BYTES; i -= 1) {
		victims.push(keptSizes[i].n);
		bytes -= keptSizes[i].b;
		kept = kept.filter((n) => n !== keptSizes[i].n);
	}
	const freed = victims.reduce((s, n) => s + dirSize(join(RESULTS_DIR, n)), 0);
	process.stdout.write(
		`[prune] ${dryRun ? '将删除' : '删除'} ${victims.length} 份，释放 ${(freed / 1024 ** 2).toFixed(0)} MB；` +
			`保留 ${kept.length} 份 / ${(bytes / 1024 ** 2).toFixed(0)} MB\n`,
	);
	if (dryRun) {
		if (victims.length)
			process.stdout.write(`[prune] 最旧将删: ${victims[victims.length - 1]}\n`);
		return;
	}
	for (const n of victims) rmSync(join(RESULTS_DIR, n), { recursive: true, force: true });
}

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
	process.stdout.write(
		'用法: node scripts/health.mjs [--json] [--prune [--dry-run]]\n' +
			'  --json     机器可读输出\n' +
			`  --prune    保留最近 ${KEEP_SNAPSHOTS} 份且总量 ≤ ${MAX_RESULTS_BYTES / 1024 ** 3}GB（ADR-0118 D5）\n`,
	);
	process.exit(0);
}

try {
	const lag = changelogLag();
	const stall = fullE2eStall();
	const foot = resultsFootprint();
	const budget = agentsBudget();
	const counts = docCounts();
	const dups = adrDupNumbers();
	const drift = indexDrift();
	const grain = commitGranularity();

	/**
	 * 统一构造指标行：有 `unknown` 就是 UNKN——观测工具宁可显「不知道」，
	 * 也不能因为自身依赖失败而报 OK（静默降级）。
	 */
	function metric(id, label, m, warnWhen, suffix = '') {
		const status = m.unknown ? 'UNKN' : warnWhen(m.value) ? 'WARN' : 'OK';
		return {
			id,
			label,
			value: m.value,
			status,
			detail: m.unknown ? m.unknown : `${m.detail}${suffix}`,
		};
	}

	const items = [
		metric('changelog-lag', 'CHANGELOG 落后提交数', lag, (v) => v > 10, '；阈值 10'),
		metric(
			'full-e2e-stall',
			'全量 e2e 停摆(h)',
			stall,
			(v) => v === null || v > STALL_WARN_HOURS,
			`；阈值 ${STALL_WARN_HOURS}h`,
		),
		metric(
			'results-footprint',
			'test/results 快照',
			foot,
			() => foot.value > KEEP_SNAPSHOTS || foot.bytes > MAX_RESULTS_BYTES,
			`；保留上限 ${KEEP_SNAPSHOTS} 份 / ${MAX_RESULTS_BYTES / 1024 ** 3}GB`,
		),
		metric('agents-budget', 'AGENTS.md 行数', budget, () => budget.remain < 0),
		metric(
			'doc-counts',
			'文档数量',
			counts,
			(v) => v.active > ACTIVE_SPEC_MAX,
			`；活跃上限 ${ACTIVE_SPEC_MAX}`,
		),
		metric('adr-dup', 'ADR 撞号', dups, (v) => v > 0),
		metric('adr-index', 'ADR 索引一致性', drift, (v) => v !== 0),
		metric('commit-granularity', '提交粒度', grain, () => false, '；参考值，不设阈值'),
	];

	if (argv.includes('--json')) {
		process.stdout.write(
			`${JSON.stringify(
				items.map(({ id, value, detail, status }) => ({ id, value, detail, status })),
				null,
				2,
			)}\n`,
		);
	} else {
		process.stdout.write('维护健康度（只告警不阻塞；ADR-0118 / ADR-0119）\n');
		for (const it of items) {
			const shown =
				typeof it.value === 'number' ? `${it.value}` : it.value === null ? '—' : '';
			process.stdout.write(
				`  ${it.status.padEnd(4)} ${it.label}：${shown ? `${shown}  ` : ''}${it.detail}\n`,
			);
		}
		const warns = items.filter((i) => i.status === 'WARN').length;
		const unknowns = items.filter((i) => i.status === 'UNKN').length;
		const parts = [];
		if (warns) parts.push(`${warns} 项 WARN`);
		if (unknowns) parts.push(`${unknowns} 项 UNKN（依赖失败，不是健康）`);
		process.stdout.write(`  ${parts.length ? parts.join('，') : '无 WARN'}\n`);
	}

	if (argv.includes('--prune')) prune(argv.includes('--dry-run'));
} catch (err) {
	process.stderr.write(`[health] 脚本异常: ${err && err.message ? err.message : err}\n`);
	process.exit(1);
}
process.exit(0);
