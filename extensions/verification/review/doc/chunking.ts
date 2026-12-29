/**
 * doc-review / chunking — 分块计划：产生 + 验算（纯函数，无 IO）
 *
 * 三种策略（ADR-0077）：
 *   - equal    ：用户给 N，代码按行均分
 *   - headings ：代码扫 markdown 标题切节，超硬上限的节按行二次切
 *   - agent    ：模型只输出计划（`CHUNK k: a-b | 标签`），**必须过 validateChunkPlan**
 *
 * 四条验算：无缺口 / 无重叠 / 单块可被一次 read 读完 / 块数不超上限。
 */

import {
	HARD_MAX_BYTES,
	HARD_MAX_LINES,
	type Chunk,
	type ChunkPlan,
	type ChunkStrategy,
	type PlanLimits,
} from './types.js';

export const DEFAULT_LIMITS: PlanLimits = {
	maxLines: HARD_MAX_LINES,
	maxBytes: HARD_MAX_BYTES,
	maxChunks: 30,
};

/** 行文本 → 行字节数（UTF-8，含换行符，贴近 read 的实际字节口径） */
export function lineByteLengths(text: string): number[] {
	const lines = text.split('\n');
	return lines.map(
		(line, i) => Buffer.byteLength(line, 'utf8') + (i === lines.length - 1 ? 0 : 1),
	);
}

export function countLines(text: string): number {
	return text.split('\n').length;
}

/**
 * 按「行装箱」估算整篇切进硬上限至少需要几块（每块 ≤ maxBytes 且 ≤ maxLines）。
 *
 * 不能拿 `ceil(总字节 / maxBytes)` 估：切分是**按行**的，一条 30KB 的行只能独占一块——
 * 200 行 × 30KB 的文稿按字节量算出 126 块，真实要 200 块。能力闸门若按前者判「可行」，
 * 用户会走完全部向导、最后在 `buildPlan` 被「计划无法通过验算」整次中止。
 *
 * `oversizedLine`（1-based 行号）= 存在单行字节超过 maxBytes：按行切分无法解决，整篇不可切。
 */
export function estimateMinChunks(
	text: string,
	limits: Pick<PlanLimits, 'maxLines' | 'maxBytes'> = DEFAULT_LIMITS,
): { chunks: number; oversizedLine?: number } {
	return estimateMinChunksIn(text.split('\n'), limits);
}

/**
 * 已拆好行时的装箱估算：`inspectDoc` 对同一份全文只 split 一次（64MB / 33M 行实测：
 * 每个辅助函数各拆一次 = 4.2s、1.9GB RSS）。这里不再构造 `lineByteLengths` 的整份数组，
 * 逐行算字节即可——只为当前块累加，内存 O(1)。
 */
export function estimateMinChunksIn(
	lines: readonly string[],
	limits: Pick<PlanLimits, 'maxLines' | 'maxBytes'> = DEFAULT_LIMITS,
): { chunks: number; oversizedLine?: number } {
	let chunks = 0;
	let curBytes = 0;
	let curLines = 0;
	for (let i = 0; i < lines.length; i++) {
		const size = Buffer.byteLength(lines[i], 'utf8') + (i === lines.length - 1 ? 0 : 1);
		if (size > limits.maxBytes)
			return { chunks: Math.max(1, chunks + 1), oversizedLine: i + 1 };
		// 当前块已装东西，再装这行就超限 → 收块，另起一块
		if (curLines > 0 && (curBytes + size > limits.maxBytes || curLines + 1 > limits.maxLines)) {
			chunks += 1;
			curBytes = 0;
			curLines = 0;
		}
		curBytes += size;
		curLines += 1;
	}
	return { chunks: Math.max(1, chunks + (curLines > 0 ? 1 : 0)) };
}

/** 前缀和，便于 O(1) 求任意行区间的字节数 */
function prefixSums(bytes: number[]): number[] {
	const sums = new Array<number>(bytes.length + 1);
	sums[0] = 0;
	for (let i = 0; i < bytes.length; i++) sums[i + 1] = sums[i] + bytes[i];
	return sums;
}

export function rangeBytes(prefix: number[], start: number, end: number): number {
	return prefix[end] - prefix[start - 1];
}

interface Heading {
	line: number;
	level: number;
	title: string;
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;

export function findHeadings(text: string, lines?: readonly string[]): Heading[] {
	// 一行一字符的病态文稿有 3300 万行：没有 `#` 就必然没有 markdown 标题，别去逐行跑正则
	if (!text.includes('#')) return [];
	const headings: Heading[] = [];
	const sourceLines = lines ?? text.split('\n');
	let inFence = false;
	for (let i = 0; i < sourceLines.length; i++) {
		const line = sourceLines[i];
		if (/^\s*(```|~~~)/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const m = HEADING_RE.exec(line);
		if (m) headings.push({ line: i + 1, level: m[1].length, title: m[2].trim() });
	}
	return headings;
}

/**
 * 选切分用的标题层级：取「出现 ≥2 次的最小层级」。
 * 单一级别只有一个标题时无切分价值（典型反例：整篇只有一个 `# 标题`）。
 */
export function pickHeadingLevel(headings: Heading[]): number | null {
	for (let level = 1; level <= 3; level++) {
		if (headings.filter((h) => h.level === level).length >= 2) return level;
	}
	return null;
}

/**
 * 章节标题行的形态：`01 概述` / `1. 概述` / `3、概述` / `四、总结`。
 *
 * 为什么需要它：PDF 提取出来的文本**没有 markdown 标题**（`pdftotext` 不产 `#`，markitdown 对
 * PDF 也不产——实测 3 份真实 PDF 全是 0 个 `#`），但章节编号本身是干净的：实测某篇提取结果里
 * `01 什么是客户端健壮性` … `07 参考资料` 逐行独立。不认这些行，「按标题分」对 PDF 就永远不可用。
 *
 * 三条约束防止把正文里的编号列表切成章节（详见 `findSectionHeadings`）：标题首字符不能是数字
 * （排除 `0.9k` / `1.2万` 这类阅读数）、标题 ≤40 字符（长行是正文）、编号必须严格递增。
 */
const SECTION_HEADING_RE =
	/^\s*(?:(\d{1,2})(?:[.、]|\s)\s*|([一二三四五六七八九十])、\s*)([^\d\s].{0,39})$/;

const CN_NUMERALS: Record<string, number> = {
	一: 1,
	二: 2,
	三: 3,
	四: 4,
	五: 5,
	六: 6,
	七: 7,
	八: 8,
	九: 9,
	十: 10,
};

/** 章节标题启发式：只在「没有 markdown 标题」的文稿上兜底用（见 `usableHeadings`） */
export function findSectionHeadings(text: string, lines?: readonly string[]): Heading[] {
	// 编号标题必须以数字 / 中文数字开头：全文没有这类字符时逐行跑正则只是白烧 CPU
	if (!/[0-9一二三四五六七八九十]/.test(text)) return [];
	const found: Array<{ line: number; order: number; title: string }> = [];
	const sourceLines = lines ?? text.split('\n');
	for (let i = 0; i < sourceLines.length; i++) {
		const m = SECTION_HEADING_RE.exec(sourceLines[i]);
		if (!m) continue;
		const order = m[1] !== undefined ? Number(m[1]) : CN_NUMERALS[m[2]];
		if (order === undefined) continue;
		found.push({ line: i + 1, order, title: m[3].trim() });
	}
	// 至少 3 个、且编号严格递增，否则视为正文里的编号清单（日志/清单被切碎比切不开更糟）
	if (found.length < 3) return [];
	for (let i = 1; i < found.length; i++) {
		if (found[i].order <= found[i - 1].order) return [];
	}
	return found.map((item) => ({ line: item.line, level: 1, title: item.title }));
}

/** 本次文稿可用的标题层：优先 markdown 标题，没有则退回章节编号标题 */
export function usableHeadings(
	text: string,
	lines?: readonly string[],
): { headings: Heading[]; source: 'markdown' | 'sections' } | null {
	const markdown = findHeadings(text, lines);
	if (pickHeadingLevel(markdown) !== null) return { headings: markdown, source: 'markdown' };
	const sections = findSectionHeadings(text, lines);
	return sections.length >= 3 ? { headings: sections, source: 'sections' } : null;
}

/**
 * 把行区间按硬上限**按行装箱**切成若干块（每块 ≤ maxLines 且 ≤ maxBytes）。
 *
 * 不能按「总字节 / 单块上限」算出块数再等分行数：行长方差大时会切出超限的块
 * （200 行 × 30KB → 按字节算 126 块、每块 2 行 = 60KB > 48KB，`validateChunkBytes` 直接判死）。
 */
function splitRange(
	start: number,
	end: number,
	prefix: number[],
	label: string,
	limits: PlanLimits,
): Chunk[] {
	const bounds: Array<{ start: number; end: number }> = [];
	let curStart = start;
	let curBytes = 0;
	let curLines = 0;
	for (let line = start; line <= end; line++) {
		const size = prefix[line] - prefix[line - 1];
		// 当前块已装东西，再装这行会超上限 → 收块，从这行另起
		if (curLines > 0 && (curBytes + size > limits.maxBytes || curLines + 1 > limits.maxLines)) {
			bounds.push({ start: curStart, end: line - 1 });
			curStart = line;
			curBytes = 0;
			curLines = 0;
		}
		curBytes += size;
		curLines += 1;
	}
	bounds.push({ start: curStart, end });

	if (bounds.length === 1) return [{ index: 0, start, end, label }];
	return bounds.map((b, p) => ({
		index: 0,
		start: b.start,
		end: b.end,
		label: `${label} (${p + 1}/${bounds.length})`,
	}));
}

function reindex(chunks: Chunk[]): Chunk[] {
	return chunks.map((c, i) => ({ ...c, index: i + 1 }));
}

/**
 * 合并相邻块的**同步计算预算**（大致运算次数）。
 *
 * 这里每轮都是「扫一遍找最优可合并对 + `[...slice, merged, ...slice]` 重建数组」，
 * 总成本 ≈ `(n - target) × n`。小幅度超限（几十个小节）完全在预算内，必须保留按小节合并；
 * 但 n 上万时它是 O(n²) 的**同步阻塞**——实测（默认 maxChunks=30）40 000 个 `##` 行
 * （389KB，远在包络内）→ 8 008ms 卡死主线程，TUI 无任何反馈，循环模式下每轮重复。
 *
 * 超预算时**放弃对齐章节边界**，由调用方退回按行均分：结果仍满足「块数 ≤ 上限」，
 * 只是不再按小节切。5e6 次简单运算的量级约几十毫秒，对上述两面的行为都是安全分界。
 */
const MAX_MERGE_SCAN = 5_000_000;

/**
 * 块数超过上限时的兜底：合并**相邻**块（保序、无缺口、无重叠）。
 *
 * 每次挑「合并后仍在上限内、且合并后最小」的一对，直到块数达标或没有可合并的对。
 * 为什么不把「小节数 > 块数上限」交给上层中止评审：按标题分时块数 = 小节数，
 * 一篇 8KB、40 个 `##` 的文稿会切成 41 块，而它完全能合并成几块读完——
 * 「碎片化」是可修的，不等于文稿不可评。
 */
function mergeAdjacentChunks(
	chunks: Chunk[],
	prefix: number[],
	limits: PlanLimits,
	target: number,
): Chunk[] {
	if ((chunks.length - target) * chunks.length > MAX_MERGE_SCAN) return chunks;

	let current = chunks;
	while (current.length > target) {
		let bestIndex = -1;
		let bestBytes = Number.POSITIVE_INFINITY;
		for (let i = 1; i < current.length; i++) {
			const prev = current[i - 1];
			const cur = current[i];
			if (cur.end - prev.start + 1 > limits.maxLines) continue;
			const bytes = rangeBytes(prefix, prev.start, cur.end);
			if (bytes > limits.maxBytes || bytes >= bestBytes) continue;
			bestIndex = i;
			bestBytes = bytes;
		}
		if (bestIndex < 0) break;
		const prev = current[bestIndex - 1];
		const cur = current[bestIndex];
		const merged: Chunk = {
			index: 0,
			start: prev.start,
			end: cur.end,
			label: `${prev.label} … ${cur.label}`,
		};
		current = [...current.slice(0, bestIndex - 1), merged, ...current.slice(bestIndex + 1)];
	}
	return current;
}

/** 均分 N 段（按行；N 由用户给，最终仍要过验算）。
 *  `limits` 只为与 `planByHeadings` / `planChunks` 的调用口径对齐，本函数不做上限裁剪。 */
export function planEqual(text: string, parts: number, _limits = DEFAULT_LIMITS): ChunkPlan {
	const totalLines = countLines(text);
	const n = Math.max(1, Math.min(parts, totalLines));
	const per = Math.ceil(totalLines / n);
	const chunks: Chunk[] = [];
	for (let i = 0; i < n; i++) {
		const start = i * per + 1;
		if (start > totalLines) break;
		const end = Math.min(totalLines, start + per - 1);
		chunks.push({ index: 0, start, end, label: `均分 ${i + 1}/${n}` });
	}
	return { strategy: 'equal', chunks: reindex(chunks), totalLines };
}

/**
 * 按行硬切到硬上限以内（不看标题、不按用户段数）。
 * 用途：低于分块阈值、但整篇一块仍会被 `read` 静默截断时（短行/清单类文稿）。
 */
export function planByLines(text: string, limits = DEFAULT_LIMITS): ChunkPlan {
	const totalLines = countLines(text);
	const prefix = prefixSums(lineByteLengths(text));
	const chunks = splitRange(1, totalLines, prefix, '按行', limits);
	return { strategy: 'equal', chunks: reindex(chunks), totalLines };
}

/** 按 markdown 标题切节；无可用标题时退化为「整篇一块」，交给调用方决定是否按行硬切 */
export function planByHeadings(text: string, limits = DEFAULT_LIMITS): ChunkPlan {
	const totalLines = countLines(text);
	const prefix = prefixSums(lineByteLengths(text));
	const usable = usableHeadings(text);
	const headings = usable?.headings ?? [];
	const level = usable === null ? null : pickHeadingLevel(headings);

	if (level === null) {
		const chunks = splitRange(1, totalLines, prefix, '整篇', limits);
		// 策略仍是 headings，只是没有标题可切：用 notes 说明，不能写 `degradedFrom: 'headings'`
		// （那会让报告渲染成「从「headings」降级为按标题分」这种自指文案）。
		return {
			strategy: 'headings',
			chunks: reindex(chunks),
			totalLines,
			notes: ['文稿没有可用标题，已按行切分'],
		};
	}

	const picked = headings.filter((h) => h.level === level);
	const sections: Array<{ start: number; end: number; title: string }> = [];
	for (let i = 0; i < picked.length; i++) {
		const h = picked[i];
		const start = Math.max(1, h.line);
		const next = picked[i + 1];
		const end = next ? next.line - 1 : totalLines;
		if (end >= start) sections.push({ start, end, title: h.title });
	}
	// 首个标题之前的前言
	const firstStart = sections[0]?.start ?? totalLines + 1;
	if (firstStart > 1) sections.unshift({ start: 1, end: firstStart - 1, title: '前言' });

	const raw: Chunk[] = [];
	for (const section of sections) {
		const label = `§${section.title}`;
		raw.push(...splitRange(section.start, section.end, prefix, label, limits));
	}

	const merged = mergeAdjacentChunks(raw, prefix, limits, limits.maxChunks);
	if (merged.length <= limits.maxChunks) {
		return {
			strategy: 'headings',
			chunks: reindex(merged),
			totalLines,
			notes:
				merged.length < raw.length
					? [
							`小节数 ${raw.length} 超过块数上限 ${limits.maxChunks}，已合并相邻小节为 ${merged.length} 块`,
						]
					: undefined,
		};
	}

	// 小节边界合不到上限内（有空节已接近单块上限）：退回按行均分。
	// 这里仍能保证「块数 ≤ 上限」，因为能走到这一步时整篇内容在包络内（见 inspectDoc）。
	const byLines = splitRange(1, totalLines, prefix, '按行', limits);
	return {
		strategy: 'headings',
		chunks: reindex(byLines),
		totalLines,
		notes: [
			`小节数 ${raw.length} 未能合并到块数上限 ${limits.maxChunks} 内，已按行均分 ${byLines.length} 块（不再按章节边界切）`,
		],
	};
}

const CHUNK_LINE_RE =
	/^\s*(?:[-*+]\s*)?CHUNK\s*(\d+)\s*[:：]\s*(\d+)\s*[-–~]\s*(\d+)\s*(?:\|\s*(.*))?$/i;

/** 解析 agent 的计划轮输出（宽松：忽略解释文字，只收 CHUNK 行） */
export function parseAgentPlan(
	text: string,
	totalLines: number,
	limits = DEFAULT_LIMITS,
): { chunks: Chunk[]; errors: string[] } {
	const chunks: Chunk[] = [];
	const errors: string[] = [];
	for (const line of text.split('\n')) {
		const m = CHUNK_LINE_RE.exec(line);
		if (!m) continue;
		const start = Number.parseInt(m[2], 10);
		const end = Number.parseInt(m[3], 10);
		const label = (m[4] ?? '').trim() || `CHUNK ${m[1]}`;
		if (!Number.isFinite(start) || !Number.isFinite(end)) {
			errors.push(`块 ${m[1]} 的行号不是数字：${line.trim()}`);
			continue;
		}
		chunks.push({ index: 0, start, end, label });
	}
	if (chunks.length === 0) errors.push('未解析到任何 CHUNK 行');
	const plan: ChunkPlan = { strategy: 'agent', chunks: reindex(chunks), totalLines };
	return {
		chunks: plan.chunks,
		errors: errors.concat(validateChunkPlan(plan, limits).errors),
	};
}

export interface ValidationResult {
	ok: boolean;
	errors: string[];
}

/** 四条验算（ADR-0077） */
export function validateChunkPlan(plan: ChunkPlan, limits = DEFAULT_LIMITS): ValidationResult {
	const errors: string[] = [];
	const { chunks, totalLines } = plan;

	if (chunks.length === 0) return { ok: false, errors: ['块计划为空'] };
	if (chunks.length > limits.maxChunks) {
		errors.push(`块数 ${chunks.length} 超过上限 ${limits.maxChunks}（碎片化）`);
	}

	for (const [i, chunk] of chunks.entries()) {
		if (chunk.start < 1 || chunk.end < chunk.start || chunk.end > totalLines) {
			errors.push(
				`块 ${i + 1} 行号非法：${chunk.start}-${chunk.end}（文件共 ${totalLines} 行）`,
			);
			continue;
		}
		const lines = chunk.end - chunk.start + 1;
		if (lines > limits.maxLines) {
			errors.push(`块 ${i + 1} 有 ${lines} 行，超过 ${limits.maxLines} 行上限`);
		}
	}

	if (chunks[0].start !== 1)
		errors.push(`首块从第 ${chunks[0].start} 行开始，缺口在 1-${chunks[0].start - 1}`);

	for (let i = 1; i < chunks.length; i++) {
		const prev = chunks[i - 1];
		const cur = chunks[i];
		if (cur.start === prev.start && cur.end === prev.end) {
			errors.push(`块 ${i} 与块 ${i + 1} 完全重复`);
		} else if (cur.start > prev.end + 1) {
			errors.push(`缺口在 ${prev.end + 1}-${cur.start - 1} 行（块 ${i}→${i + 1}）`);
		} else if (cur.start <= prev.end) {
			errors.push(`块 ${i + 1} 与块 ${i} 重叠（${cur.start} ≤ ${prev.end}）`);
		}
	}

	const last = chunks[chunks.length - 1];
	if (last.end !== totalLines) {
		errors.push(`末块止于第 ${last.end} 行，缺口在 ${last.end + 1}-${totalLines}`);
	}

	return { ok: errors.length === 0, errors };
}

/** 字节维度的验算（行维度已在 validateChunkPlan 里查，字节需要文件内容） */
export function validateChunkBytes(
	plan: ChunkPlan,
	text: string,
	limits = DEFAULT_LIMITS,
): ValidationResult {
	const prefix = prefixSums(lineByteLengths(text));
	const errors: string[] = [];
	for (const chunk of plan.chunks) {
		if (chunk.start < 1 || chunk.end > plan.totalLines) continue;
		const size = rangeBytes(prefix, chunk.start, chunk.end);
		if (size > limits.maxBytes) {
			errors.push(
				`块 ${chunk.index} 有 ${(size / 1024).toFixed(1)}KB，超过 ${(limits.maxBytes / 1024).toFixed(0)}KB 上限`,
			);
		}
	}
	return { ok: errors.length === 0, errors };
}

/** `planEqual` 的实际切法（`per = ceil(totalLines / n)`）下，`parts` 段是否每块都 ≤ maxBytes */
function fitsEvenParts(
	totalLines: number,
	prefix: number[],
	parts: number,
	limits: PlanLimits,
): boolean {
	const n = Math.max(1, Math.min(parts, totalLines));
	const per = Math.ceil(totalLines / n);
	for (let start = 1; start <= totalLines; start += per) {
		const end = Math.min(totalLines, start + per - 1);
		if (rangeBytes(prefix, start, end) > limits.maxBytes) return false;
	}
	return true;
}

/**
 * 均分 N 段（等行数切分）的真实下界：每块都必须 ≤ maxBytes。
 *
 * 不能用 `estimateMinChunks`（任意切块的下界）充当：它允许把超长行单独成块，
 * 而等行数切分做不到——1 条 40KB 行 + 100 条 1KB 行，装箱下界是 3，
 * 但均分 3 段会让首块达 73KB（实测），用户会在 `buildPlan` 才被中止。
 *
 * 可行性对 N **不单调**：`per = ceil(totalLines / n)` 的块边界随 N 平移，N+1 的新块可能横跨
 * N 的旧块边界。实测反例（6 行、第 3/4 行各 40KB、maxBytes 48KB）：`N=2` 的两块各 ~40KB
 * 可行，而二分中点判出的「不可行」会把人推向 6 段（多花 LLM 轮次，可行解反被拒）。
 * 值域只有 ≤ `maxChunks`（默认 30），从下界向上线性探测，成本可忽略。
 */
function minEvenParts(text: string, from: number, limits: PlanLimits): number | null {
	const totalLines = countLines(text);
	const prefix = prefixSums(lineByteLengths(text));
	for (let parts = Math.max(1, from); parts <= limits.maxChunks; parts++) {
		if (fitsEvenParts(totalLines, prefix, parts, limits)) return parts;
	}
	return null;
}

/** 用户填的 N 是否可行；不可行时给出均分几何下的最小可行 N */
export function checkEqualParts(
	text: string,
	parts: number,
	limits = DEFAULT_LIMITS,
): { ok: boolean; errors: string[]; minParts: number } {
	const estimate = estimateMinChunks(text, limits);
	const packedMin = Math.max(1, estimate.chunks);
	if (!Number.isFinite(parts) || parts < 1) {
		return { ok: false, errors: ['片段数必须是正整数'], minParts: packedMin };
	}
	if (estimate.oversizedLine !== undefined) {
		return {
			ok: false,
			errors: [
				`第 ${estimate.oversizedLine} 行本身超过 ${(limits.maxBytes / 1024).toFixed(0)}KB 单块上限，按行切分无法解决；请先拆分该行`,
			],
			minParts: packedMin,
		};
	}
	if (parts > limits.maxChunks) {
		return {
			ok: false,
			errors: [`片段数 ${parts} 超过上限 ${limits.maxChunks}`],
			minParts: packedMin,
		};
	}
	const minParts = minEvenParts(text, packedMin, limits);
	if (minParts === null) {
		return {
			ok: false,
			errors: [`均分到上限 ${limits.maxChunks} 段仍有块超可读上限，请改用按标题分或压缩文稿`],
			minParts: limits.maxChunks,
		};
	}
	if (parts < minParts) {
		return {
			ok: false,
			errors: [`片段数 ${parts} 太小，每块会超过可读上限；至少需要 ${minParts} 段`],
			minParts,
		};
	}
	// `parts ≥ minParts` 不等于可行：可行性对 N 不单调（见 minEvenParts），必须验算用户实际填的 N，
	// 否则段数屏会放行一个 `planEqual` 必然切出超限块的 N，评审在 `buildPlan` 才被中止。
	if (!fitsEvenParts(countLines(text), prefixSums(lineByteLengths(text)), parts, limits)) {
		return {
			ok: false,
			errors: [
				`片段数 ${parts} 时仍有块超过可读上限（可行性对段数不单调；${minParts} 段可行）`,
			],
			minParts,
		};
	}
	return { ok: true, errors: [], minParts };
}

/** 单一入口：按策略产出计划（agent 策略的提案在调用方拿模型输出后另行传入） */
export function planChunks(options: {
	text: string;
	strategy: ChunkStrategy;
	parts?: number;
	maxChunks: number;
	limits?: PlanLimits;
}): ChunkPlan {
	const limits: PlanLimits = {
		...(options.limits ?? DEFAULT_LIMITS),
		maxChunks: options.maxChunks,
	};
	if (options.strategy === 'equal') return planEqual(options.text, options.parts ?? 1, limits);
	return planByHeadings(options.text, limits);
}

/** 从 agent 提案落地为可用计划；验算不过则返回 null，由调用方重试或降级 */
export function adoptAgentPlan(
	text: string,
	proposal: string,
	maxChunks: number,
	limits = DEFAULT_LIMITS,
): { plan: ChunkPlan | null; errors: string[] } {
	const totalLines = countLines(text);
	// 行维度验算只做一次，且必须用**调用方的** maxChunks：按 DEFAULT_LIMITS（30）判会把
	// 配置调到 30 以上时本来合法的 31–100 块计划一律拒掉，再降级成按标题分。
	const lim: PlanLimits = { ...limits, maxChunks };
	const parsed = parseAgentPlan(proposal, totalLines, lim);
	const plan: ChunkPlan = { strategy: 'agent', chunks: parsed.chunks, totalLines };
	const byteCheck =
		parsed.errors.length === 0
			? validateChunkBytes(plan, text, lim)
			: { ok: false, errors: [] };
	const errors = [...parsed.errors, ...byteCheck.errors];
	if (errors.length > 0) return { plan: null, errors };
	return { plan, errors: [] };
}
