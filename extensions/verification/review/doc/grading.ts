/**
 * doc-review / grading — 解析评审输出 + 阻塞判定（纯函数）
 *
 * 与 `/review` 的关键差异（ADR-0079/0082）：阻塞**不看模型自述结论**，而是数解析出的
 * P0/P1 条目；「结论词」那套只在一条条目都没解析到时兜底。
 */

import {
	BLOCKING_LEVELS,
	type DimensionRating,
	type Finding,
	type ParsedReview,
	type PlusPoint,
	type Priority,
} from './types.js';

/** 行内位置：`L88` / `L88-95` / `行 88` / `:88` ；markdown 章节锚点：`§2.3` */
const LOCATION_RE = /(?:^|[\s（(·|])(?:L|行\s?)(\d+)(?:\s*[-–~]\s*\d+)?/i;
const ANCHOR_RE = /§\s*([0-9]+(?:\.[0-9]+)*)/;
const PRIORITY_RE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?\[?(P[0-3])\]?\s*[:：·—-]?\s*(.*)$/i;
const PLUS_RE = /^\s*(?:[-*+]\s+)?\[\+\]\s*[:：·—-]?\s*(.*)$/;
const RATING_RE =
	/^\s*(?:[-*+]\s+)?维度\s*(\d+)?\s*[（(]?([^）)：:]{1,24})?[）)]?\s*[:：]\s*(强|中|弱)\s*(?:[·—-]\s*)?(.*)$/;

/** 去掉 ``` 围栏内的行（围栏里的示例条目不算发现） */
export function stripFencedLines(text: string): string[] {
	const out: string[] = [];
	let inFence = false;
	for (const line of text.split('\n')) {
		if (/^\s*(```|~~~)/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (!inFence) out.push(line);
	}
	return out;
}

function parseLocation(line: string): { line?: number; anchor?: string } {
	const loc = LOCATION_RE.exec(line);
	const anchorMatch = ANCHOR_RE.exec(line);
	return {
		line: loc ? Number.parseInt(loc[1], 10) : undefined,
		anchor: anchorMatch ? `§${anchorMatch[1]}` : undefined,
	};
}

/** 把 `问题 · 建议` 拆开（首个 ` · ` 或 ` | ` 作为分隔） */
function splitProblemSuggestion(rest: string): { problem: string; suggestion?: string } {
	const parts = rest.split(/\s+·\s+|\s+\|\s+/);
	const problem = (parts[0] ?? '').trim();
	const suggestion = parts.slice(1).join(' · ').trim();
	return { problem, suggestion: suggestion.length > 0 ? suggestion : undefined };
}

/**
 * 解析一份（单块或合成）评审输出。
 * `allowP0=false` 时（无参照源的 digest）P0 条目一律降级为「未定位外的不计入」——
 * 实现上直接丢弃并记入 unlocated，保证「无源模式 P0 不阻塞」是代码事实。
 */
export function parseReview(
	text: string,
	options: { allowP0: boolean } = { allowP0: true },
): ParsedReview {
	const findings: Finding[] = [];
	const unlocated: Finding[] = [];
	const plus: PlusPoint[] = [];
	const ratings: DimensionRating[] = [];
	const crossNotes: string[] = [];

	for (const rawLine of stripFencedLines(text)) {
		const line = rawLine.trimEnd();

		const cross = /^\s*跨块备注\s*[:：]\s*(.*)$/.exec(line);
		if (cross) {
			if (cross[1].trim()) crossNotes.push(cross[1].trim());
			continue;
		}

		const rating = RATING_RE.exec(line);
		if (rating) {
			ratings.push({
				dimension: (rating[2] ?? `维度${rating[1] ?? ''}`).trim(),
				level: rating[3] as DimensionRating['level'],
				note: rating[4].trim(),
			});
			continue;
		}

		const plusMatch = PLUS_RE.exec(line);
		if (plusMatch) {
			const loc = parseLocation(plusMatch[1]);
			plus.push({
				...loc,
				text: plusMatch[1].replace(LOCATION_RE, '').trim(),
				raw: line.trim(),
			});
			continue;
		}

		const prio = PRIORITY_RE.exec(line);
		if (prio) {
			const priority = prio[1].toUpperCase() as Priority;
			const rest = prio[2] ?? '';
			// 排除 rubric 回显：`[P0] - 放下一切立即修复` 这类定义行不含位置
			const loc = parseLocation(rest);
			// 去掉位置后清掉前导分隔符（`L20 · xxx` → `xxx`），否则去重键会被行号前缀污染
			const withoutLocation = rest.replace(LOCATION_RE, '').replace(/^[\s·|—:：-]+/, '');
			const { problem, suggestion } = splitProblemSuggestion(withoutLocation);
			const finding: Finding = {
				priority,
				...loc,
				problem: problem || withoutLocation.trim() || rest.trim(),
				suggestion,
				raw: line.trim(),
			};
			if (priority === 'P0' && !options.allowP0) {
				unlocated.push(finding);
				continue;
			}
			if (loc.line === undefined) {
				unlocated.push(finding);
				continue;
			}
			findings.push(finding);
		}
	}

	return { findings, plus, ratings, crossNotes, unlocated };
}

/** 合并多块结果（去重：同级别 + 同行号 + 问题前缀相同） */
export function mergeReviews(parsed: ParsedReview[]): ParsedReview {
	const findings: Finding[] = [];
	const plus: PlusPoint[] = [];
	const ratings: DimensionRating[] = [];
	const crossNotes: string[] = [];
	const unlocated: Finding[] = [];

	/**
	 * 同一处（级别 + 行号）且问题描述互为前缀 → 视为同一条。
	 * 合成轮常会把各块的发现复述一遍（措辞略有增补），只按哈希去重会漏。
	 */
	const sameFinding = (a: Finding, b: Finding): boolean =>
		a.priority === b.priority &&
		a.line === b.line &&
		(a.problem.startsWith(b.problem) || b.problem.startsWith(a.problem));

	for (const review of parsed) {
		for (const f of review.findings) {
			if (findings.some((existing) => sameFinding(existing, f))) continue;
			findings.push(f);
		}
		unlocated.push(...review.unlocated);
		plus.push(...review.plus);
		ratings.push(...review.ratings);
		crossNotes.push(...review.crossNotes);
	}

	findings.sort((a, b) => {
		const order: Record<Priority, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
		if (order[a.priority] !== order[b.priority]) return order[a.priority] - order[b.priority];
		return (a.line ?? 0) - (b.line ?? 0);
	});

	return { findings, plus, ratings, crossNotes, unlocated };
}

export function countByPriority(findings: Finding[]): Record<Priority, number> {
	const counts: Record<Priority, number> = { P0: 0, P1: 0, P2: 0, P3: 0 };
	for (const f of findings) counts[f.priority]++;
	return counts;
}

export function blockingFindings(findings: Finding[]): Finding[] {
	return findings.filter((f) => (BLOCKING_LEVELS as readonly string[]).includes(f.priority));
}

/** 是否仍有阻塞项 → 是否继续循环 */
export function hasBlockingFindings(findings: Finding[]): boolean {
	return blockingFindings(findings).length > 0;
}

/** 兜底：一条条目都没解析到时才看模型自述结论（对齐 review 的做法，但只作兜底） */
export function verdictSaysBlocking(text: string): boolean {
	const verdictLine = /^\s*(?:结论|总体结论|verdict)\s*[:：]\s*(.+)$/im.exec(text);
	if (!verdictLine) return false;
	const value = verdictLine[1].toLowerCase();
	// 先判否定式：「无阻塞」里含「阻塞」，直接正向匹配会误判
	if (/无阻塞|不阻塞|no blocking|clean|通过/.test(value)) return false;
	return /needs attention|gaps found|unprotected|阻塞|存在问题|需要修/.test(value);
}
