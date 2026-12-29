import { join } from 'node:path';
import { ensurePrivateDir, writePrivateFile } from './config.ts';
import { layout, listAllMemories, listMemories, readState, writeState } from './store.ts';
import type { ReplayConclusion } from './types.ts';

export interface ReplayPlanEntry {
	memoryId: string;
	project: string | null;
	task: string;
	armOff: string;
	armOn: string;
	verify: string;
}

export interface ReplayPlan {
	generatedAt: string;
	entries: ReplayPlanEntry[];
}

const REPLAY_RESULT_LIMIT = 50;

function opening(text: string): string {
	const flat = text.replace(/\s+/g, ' ').trim();
	return flat.length > 60 ? `${flat.slice(0, 60)}…` : flat;
}

export function planPath(root: string): string {
	return join(layout(root).reports, 'replay-plan.json');
}

/**
 * 弱化评测（ADR-0185 D9）：只产出计划文件供人手动两臂对照。
 * 不起子进程、不发模型调用、不自动判分。
 */
export function writeReplayPlan(
	root: string,
	now = new Date(),
): { path: string; plan: ReplayPlan } {
	const entries: ReplayPlanEntry[] = listMemories(root, now).map((memory) => ({
		memoryId: memory.id,
		project: memory.project,
		task: `验证正式记忆「${opening(memory.text)}」是否改善回答`,
		armOff: `在未注入该记忆的会话里执行一个与它相关的任务（记忆关）`,
		armOn: `在注入该记忆的会话里执行同一个任务（记忆开）`,
		verify: `对比两臂答案：更准确或更省步骤记 helps，更差记 hurts，无差别记 tie，并用 replay record 录入结论`,
	}));
	const plan: ReplayPlan = { generatedAt: now.toISOString(), entries };
	const path = planPath(root);
	ensurePrivateDir(layout(root).reports);
	writePrivateFile(path, `${JSON.stringify(plan, null, 2)}\n`);
	return { path, plan };
}

export function recordReplayConclusion(
	root: string,
	input: { memoryId: string; verdict: ReplayConclusion['verdict']; note?: string },
	now = new Date(),
): ReplayConclusion {
	const memory = listAllMemories(root).find((item) => item.id === input.memoryId);
	if (!memory) throw new Error('memory-not-found');
	if (!['helps', 'hurts', 'tie'].includes(input.verdict)) throw new Error('invalid-verdict');
	const conclusion: ReplayConclusion = {
		memoryId: input.memoryId,
		verdict: input.verdict,
		...(input.note ? { note: input.note } : {}),
		at: now.toISOString(),
	};
	const state = readState(root);
	const results = [...(state.replayResults ?? []), conclusion].slice(-REPLAY_RESULT_LIMIT);
	writeState(root, { lastReplay: conclusion, replayResults: results });
	return conclusion;
}

export function formatReplayVerdict(verdict: ReplayConclusion['verdict']): string {
	if (verdict === 'helps') return '更好';
	if (verdict === 'hurts') return '更差';
	return '无差别';
}
