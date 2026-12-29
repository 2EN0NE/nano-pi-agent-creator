import { MINE_SIMILARITY_THRESHOLD } from './limits.ts';
import { readCapture } from './store.ts';
import { normalizeText, similarity } from './text.ts';
import type { CaptureRecord } from './types.ts';

export interface MineClue {
	text: string;
	project: string;
	sessions: string[];
	score: number;
}

const COMMAND_LIKE =
	/^\s*[/$#]|^\s*(?:git|npm|npx|pnpm|yarn|cd|ls|cat|curl|node|python|python3|mkdir|rm|mv|cp|grep|rg|find|bash|sh)\b/iu;

function commandLike(text: string): boolean {
	return COMMAND_LIKE.test(text);
}

interface Cluster {
	text: string;
	project: string;
	sessions: Set<string>;
	score: number;
}

/**
 * 重复偏好识别（ADR-0185 D9）：同项目内、至少两个不同会话给出、文本相似度达到阈值的输入。
 * 无模型调用；没有会话标识的历史材料不参与（不做时间窗猜测）；只产线索，不写候选。
 */
export function mineClues(
	root: string,
	options: { threshold?: number; limit?: number } = {},
): MineClue[] {
	const threshold = options.threshold ?? MINE_SIMILARITY_THRESHOLD;
	const limit = options.limit ?? 20;
	const captures = readCapture(root).filter(
		(record): record is CaptureRecord & { sessionId: string } =>
			typeof record.sessionId === 'string' && record.sessionId.length > 0,
	);
	const clusters: Cluster[] = [];
	for (const record of captures) {
		if (record.text.length < 8) continue;
		if (commandLike(record.text)) continue;
		let matched: { cluster: Cluster; score: number } | null = null;
		for (const cluster of clusters) {
			if (cluster.project !== record.project) continue;
			const score = similarity(cluster.text, record.text);
			if (score >= threshold) {
				matched = { cluster, score };
				break;
			}
		}
		if (matched) {
			matched.cluster.sessions.add(record.sessionId);
			// score = 并入的输入与簇代表的最高相似度（定簇的首个成员不参与计分）。
			matched.cluster.score = Math.max(matched.cluster.score, matched.score);
			continue;
		}
		clusters.push({
			text: record.text,
			project: record.project,
			sessions: new Set([record.sessionId]),
			score: 0,
		});
	}
	return clusters
		.filter((cluster) => cluster.sessions.size >= 2)
		.map((cluster) => ({
			text: cluster.text,
			project: cluster.project,
			sessions: [...cluster.sessions].sort(),
			score: cluster.score,
		}))
		.sort((a, b) => b.sessions.length - a.sessions.length || a.text.localeCompare(b.text))
		.slice(0, limit);
}

export function formatMineClues(clues: readonly MineClue[]): string {
	if (!clues.length) return 'mine：未发现跨会话重复的偏好线索';
	const lines = [`mine：${clues.length} 条跨会话重复线索（只供参考，不自动落候选）`];
	for (const clue of clues) {
		const preview = normalizeText(clue.text).slice(0, 80);
		lines.push(`  · ${preview}（${clue.sessions.length} 个会话 · ${clue.project}）`);
	}
	return lines.join('\n');
}
