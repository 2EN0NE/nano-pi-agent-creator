import { DEFAULT_BLOCKING_LEVELS } from './config.js';
import {
	hydrateProfile,
	type FindingLineRule,
	type FindingsRule,
	type ReviewProfile,
	type VerdictRule,
} from './profiles.js';

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 把 profile 词表里的一个词转成正则片段。
 * - 空格 → \s*（宽容连续/零空格）
 * - 以英文字母开头的词 → 追加 \b（避免 "protected" 误匹配 "unprotected" 等）
 */
function wordToRegexFragment(word: string): string {
	const frag = escapeRegExp(word).replace(/ /g, '\\s*');
	return /^[A-Za-z]/.test(word) ? frag + '\\b' : frag;
}

/** 把词表拼成一个带 `^` 锚定的 alternation 正则（i 标志） */
function wordsToRegex(words: string[], anchor = '^'): RegExp {
	const body = words.map(wordToRegexFragment).join('|');
	return new RegExp(`${anchor}(?:${body})`, 'i');
}

/** 词是否命中（英文词用 \b 边界，词内空格转 \s+） */
function wordMatches(text: string, word: string): boolean {
	const escaped = escapeRegExp(word).replace(/ /g, '\\s+');
	const hasAscii = /[A-Za-z]/.test(word);
	const boundary = hasAscii ? '\\b' : '';
	return new RegExp(`${boundary}${escaped}${boundary}`, 'i').test(text);
}

/** 是否 "not <word>" 的否定形式 */
function isNegated(text: string, word: string): boolean {
	const escaped = escapeRegExp(word).replace(/ /g, '\\s+');
	return new RegExp(`\\bnot\\s+${escaped}\\b`, 'i').test(text);
}

// ═══════════════════════════════════════════════════════════════════════════
// 判定结束条件（参数化——骨架统一，词表来自 profile.verdict / findings / findingLine）
// ═══════════════════════════════════════════════════════════════════════════

function parseMarkdownHeading(line: string): { level: number; title: string } | null {
	const headingMatch = line.match(/^\s*(#{1,6})\s+(.+?)\s*$/);
	if (!headingMatch) return null;
	const rawTitle = headingMatch[2].replace(/\s+#+\s*$/, '').trim();
	return { level: headingMatch[1].length, title: rawTitle };
}

function getFindingsSectionBounds(
	lines: string[],
	findingsRule: FindingsRule,
): { start: number; end: number } | null {
	const headingTitleRe = wordsToRegex(findingsRule.headings, '^');
	const boundaryRe = wordsToRegex(findingsRule.boundaryHeadings, '^');

	let start = -1;
	let findingsHeadingLevel: number | null = null;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const heading = parseMarkdownHeading(line);
		if (heading && headingTitleRe.test(heading.title)) {
			start = i + 1;
			findingsHeadingLevel = heading.level;
			break;
		}
		// 纯文本行匹配："findings" 或 "发现列表" 单独成行（可带冒号）
		const trimmed = line.trim();
		if (
			findingsRule.headings.some((h) =>
				new RegExp(`^${escapeRegExp(h)}\\s*[:：]?\\s*$`, 'i').test(trimmed),
			)
		) {
			start = i + 1;
			break;
		}
	}

	if (start < 0) return null;

	let end = lines.length;
	for (let i = start; i < lines.length; i++) {
		const line = lines[i];
		const heading = parseMarkdownHeading(line);
		if (heading) {
			const normalizedTitle = heading.title.replace(/[*_`]/g, '').trim();
			if (boundaryRe.test(normalizedTitle)) {
				end = i;
				break;
			}
			if (/\[P[0-3]\]/i.test(heading.title)) continue;
			// 兄弟级发现章节不结束扫描：一个方案可以有**多个**并列的发现章节
			// （adr-review 的「逐条」与「集合发现」同级，后者装 S1–S7 集合发现，
			// 其中 S1 矛盾是 P0——把它排除在计数外会让报告计数与结论互相否定；见 ADR-0153 D2）。
			if (headingTitleRe.test(normalizedTitle)) continue;
			if (findingsHeadingLevel !== null && heading.level <= findingsHeadingLevel) {
				end = i;
				break;
			}
		}
		if (boundaryRe.test(line.trim())) {
			end = i;
			break;
		}
	}

	return { start, end };
}

function isLikelyFindingLine(line: string, findingLineRule: FindingLineRule): boolean {
	const tag = findingLineRule.priorityTag;
	if (!new RegExp(tag, 'i').test(line)) {
		return false;
	}

	// 排除 "priority tag" 说明行（rubric 里的元说明，非真发现）
	if (/^\s*(?:[-*+]|(?:\d+)[.)]|#{1,6})\s+priority\s+tag\b/i.test(line)) {
		return false;
	}

	// 排除"优先级定义行"（rubric 里解释 P0/P1/P2/P3 含义的那几行）
	const defWords = findingLineRule.excludeDefinitionPatterns;
	if (defWords.length > 0) {
		const defRe = new RegExp(
			`^\\s*(?:[-*+]|(?:\\d+)[.)]|#{1,6})\\s+(?:\\*\\*|__)?${tag}(?:\\*\\*|__)?\\s*-\\s*(?:${defWords
				.map(escapeRegExp)
				.join('|')})`,
			'i',
		);
		if (defRe.test(line)) return false;
	}

	// 排除"rubric 示例回显"占位符
	if (findingLineRule.excludePlaceholderPatterns.length > 0) {
		const phRe = new RegExp(findingLineRule.excludePlaceholderPatterns.join('|'));
		if (phRe.test(line)) return false;
	}

	const allPriorityTags = line.match(/\[P[0-3]\]/gi) ?? [];
	if (allPriorityTags.length > 1) return false;

	if (/^\s*(?:[-*+]|(?:\d+)[.)])\s+/.test(line)) return true;
	if (/^\s*#{1,6}\s+/.test(line)) return true;
	if (/^\s*(?:\*\*|__)?\[P[0-3]\](?:\*\*|__)?(?=\s|:|-)/i.test(line)) return true;

	return false;
}

function normalizeVerdictValue(value: string): string {
	return value
		.trim()
		.replace(/^[-*+]\s*/, '')
		.replace(/^['"`]+|['"`]+$/g, '')
		.toLowerCase();
}

/** 行是否像"多选回显"（含枚举分隔符：or / 或 / 斜杠 / 顿号） */
function hasEnumerationMarker(text: string): boolean {
	return /\bor\b|或|\/|、/.test(text);
}

/**
 * 判定单个结论值是否"阻塞"（需要继续循环修复）。
 * 统一算法覆盖二态（correct/needs attention）与三态（protected/gaps found/unprotected）：
 *   1. 枚举拒绝：safe + blocking 词命中数 > 1 且行含枚举分隔符 → 是 rubric 的多选回显，拒绝
 *      （仅拒绝枚举回显，避免 "needs attention — 结构整体 correct" 这类
 *        附带解释的结论被误判为非阻塞）
 *   2. blocking 词命中（且非 "not X"）→ 阻塞
 *   3. 否则非阻塞
 */
function isBlockingVerdictValue(value: string, verdictRule: VerdictRule): boolean {
	const normalized = normalizeVerdictValue(value);
	const allValues = [...verdictRule.safeValues, ...verdictRule.blockingValues];
	const hits = allValues.filter((w) => wordMatches(normalized, w));
	if (hits.length > 1 && hasEnumerationMarker(normalized)) return false;

	for (const w of verdictRule.blockingValues) {
		if (wordMatches(normalized, w) && !isNegated(normalized, w)) return true;
	}
	return false;
}

function hasBlockingVerdict(messageText: string, verdictRule: VerdictRule): boolean {
	const lines = messageText.split(/\r?\n/);
	const headingTitleRe = wordsToRegex(verdictRule.headings, '^');
	const stopRe = wordsToRegex(verdictRule.stopHeadings, '^');
	const inlineRe = new RegExp(
		`^\\s*(?:[*-+]\\s*)?(?:${verdictRule.headings.map(wordToRegexFragment).join('|')})\\s*[:：]\\s*(.+)$`,
		'i',
	);

	for (const line of lines) {
		const inlineMatch = line.match(inlineRe);
		if (inlineMatch && isBlockingVerdictValue(inlineMatch[1], verdictRule)) {
			return true;
		}
	}

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const heading = parseMarkdownHeading(line);

		let verdictLevel: number | null = null;
		if (heading) {
			const normalizedHeading = heading.title.replace(/[*_`]/g, '').trim();
			if (!headingTitleRe.test(normalizedHeading)) continue;
			verdictLevel = heading.level;
		} else if (
			!verdictRule.headings.some((h) =>
				new RegExp(`^\\s*${escapeRegExp(h)}\\s*[:：]?\\s*$`, 'i').test(line),
			)
		) {
			continue;
		}

		for (let j = i + 1; j < lines.length; j++) {
			const verdictLine = lines[j];
			const nextHeading = parseMarkdownHeading(verdictLine);
			if (nextHeading) {
				const normalizedNextHeading = nextHeading.title.replace(/[*_`]/g, '').trim();
				if (verdictLevel === null || nextHeading.level <= verdictLevel) break;
				if (stopRe.test(normalizedNextHeading)) break;
			}

			const trimmed = verdictLine.trim();
			if (!trimmed) continue;

			if (isBlockingVerdictValue(trimmed, verdictRule)) return true;

			if (
				verdictRule.safeValues.some((s) => wordMatches(normalizeVerdictValue(trimmed), s))
			) {
				break;
			}
		}
	}

	return false;
}

/**
 * 一次判定用的依据：`tag` = 由 `[Pn]` 标签行决定；`verdict` = 回落结论词；`none` = 该方案不循环。
 * 阻塞等级**默认值的唯一定义处**是 `config.ts` 的 `DEFAULT_BLOCKING_LEVELS`（ADR-0146 D10）。
 */
export type BlockingBasis = 'tag' | 'verdict' | 'none';

export type PriorityCounts = { P0: number; P1: number; P2: number; P3: number };

/**
 * 一次判定所需的全部事实：是否阻塞、依据是什么、各级计数、以及造成阻塞的条目原文行。
 *
 * 数字与判定必须出自同一次解析（ADR-0146 D2）——否则报告会说「P1 ×2」而循环按
 * 「P1 ×1」收尾，读者无从判断哪个是真的。
 */
export interface BlockingAnalysis {
	blocking: boolean;
	/** `tag` = 由生效等级的标签行决定；`verdict` = 回落结论词；`none` = 该方案不循环 */
	basis: BlockingBasis;
	counts: PriorityCounts;
	/** 造成阻塞的条目行原文（生效等级，逐字、未改写） */
	blockingLines: string[];
	/** findings 段内识别到的全部带标签行原文（含未生效等级的 P2/P3，口径同 `blockingLevels`） */
	taggedLines: string[];
}

/**
 * 未修复条目的逐字引用（ADR-0146 D2 的 `remaining`）。
 *
 * 优先生效等级的标签行原文；靠 verdict 词阻塞时没有这类行可引用，退回其余带标签行原文——
 * 否则报告会一边说「未收敛」一边说「剩余 0 条」。两者都没有（纯 verdict）时为空数组，
 * 由调用方的文案说明「结论仍为阻塞」。
 */
export function remainingLines(analysis: BlockingAnalysis): string[] {
	if (!analysis.blocking) return [];
	if (analysis.blockingLines.length > 0) return analysis.blockingLines;
	return analysis.taggedLines;
}

export function emptyAnalysis(basis: BlockingBasis): BlockingAnalysis {
	return {
		blocking: false,
		basis,
		counts: { P0: 0, P1: 0, P2: 0, P3: 0 },
		blockingLines: [],
		taggedLines: [],
	};
}

/**
 * 解析一次审查报告，回答「是否还有阻塞发现项」。
 *
 * 规则（ADR-0146 D3，其「P0/P1」自 D10 起只是**默认值**）：
 *   1. findings 段内出现**生效等级**的标签行（默认 `[P0]`/`[P1]`，可经 `loopFixing.blockingLevels`
 *      调整）→ 阻塞，basis=`tag`；
 *   2. 生效等级内没有标签行（其余等级的标签行，或完全没有标签行）→ 回落 verdict 词，
 *      basis=`verdict`。**不得**因为「存在标签行」就压掉 verdict——那会让「只写了 P2 的发现 +
 *      结论 needs attention」被读成无阻塞。
 *
 *      ⚠️ 回落**与生效等级无关**（ADR-0146 D10 修订注记）：所以 `blockingLevels: ["P0"]` 时，
 *      「只有 `[P1]` 行 + 结论 `needs attention`」仍会阻塞（basis=`verdict`）。等级只决定
 *      **标签行**的拦截口径，不是「关掉 verdict 回落」的开关——后者会推翻本条规则 2。
 *   3. 不提供循环修复的方案 → 永不阻塞，basis=`none`。
 */
export function analyzeBlocking(
	messageText: string,
	inputProfile: ReviewProfile,
	options?: { blockingLevels?: readonly string[] },
): BlockingAnalysis {
	const profile = hydrateProfile(inputProfile);
	const blockingLevels = options?.blockingLevels ?? DEFAULT_BLOCKING_LEVELS;
	// 只有提供循环修复的方案才有判定结束条件（不循环的方案 → 永不阻塞）。
	if (!profile.supportsLoopFixing) return emptyAnalysis('none');
	// 循环方案的规则由 loadProfile 的 assertLoopRules 在加载期校验，此处缺规则属内部错误：
	// 宁可炸掉，也不能静默返回 false 让循环「第一轮就宣告无阻塞问题」。
	const { verdict: verdictRule, findings, findingLine } = profile;
	if (!verdictRule || !findings || !findingLine) {
		throw new Error(`profile "${profile.id}" 提供循环修复，但判定规则未加载`);
	}

	const lines = messageText.split(/\r?\n/);
	const bounds = getFindingsSectionBounds(lines, findings);
	const candidateLines = bounds ? lines.slice(bounds.start, bounds.end) : lines;

	const counts: PriorityCounts = { P0: 0, P1: 0, P2: 0, P3: 0 };
	const blockingLines: string[] = [];
	const taggedLines: string[] = [];

	let inCodeFence = false;
	for (const line of candidateLines) {
		if (/^\s*```/.test(line)) {
			inCodeFence = !inCodeFence;
			continue;
		}
		if (inCodeFence) continue;
		if (!isLikelyFindingLine(line, findingLine)) continue;

		const tag = line.match(/\[(P[0-3])\]/i)?.[1]?.toUpperCase();
		if (tag !== 'P0' && tag !== 'P1' && tag !== 'P2' && tag !== 'P3') continue;

		counts[tag] += 1;
		const text = line.trim();
		taggedLines.push(text);
		if (blockingLevels.includes(tag)) blockingLines.push(text);
	}

	if (blockingLines.length > 0) {
		return { blocking: true, basis: 'tag', counts, blockingLines, taggedLines };
	}

	// 生效等级内没有标签行 → 结论词说了算。**等级不参与这一步**（D10 修订注记）：
	// 把 `["P0"]` 读成「忽略 verdict」会让 D3 规则 2 的判据失效。
	return {
		blocking: hasBlockingVerdict(messageText, verdictRule),
		basis: 'verdict',
		counts,
		blockingLines,
		taggedLines,
	};
}
