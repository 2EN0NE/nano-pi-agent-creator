/**
 * 硬门（ADR-0109 D7）：不可委派的确定性谓词，作用是**阻止发起**。
 *
 * 关键约束：门的输入必须能从**会话历史/决策记录**重建——`/reload` 后内存清零，
 * 恰是插件最可能失控的时刻。所以这里不保存运行期状态，只从 jsonl 尾部和快照推导。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLogger } from '@zenone/pi-logger';
import type { DecisionRecord, GateVerdict } from './decisions.js';
import { decisionsDir, type PolicyGates } from './policy.js';
import type { ContextSnapshot } from './snapshot.js';

const log = createLogger('custom-compaction:gates');

export interface GateState {
	/** 冷却截止时间（epoch ms）；undefined = 无冷却 */
	cooldownUntil?: number;
	/** 连续"压了但没效果"的次数 */
	consecutiveIneffective: number;
}

const EMPTY_STATE: GateState = { consecutiveIneffective: 0 };

/** 从决策记录尾部重建门状态（**只算本会话**）
 *
 * 决策记录是全用户共享的日分片文件（跨会话、跨 cwd）。门必须按 `sessionId` 过滤，
 * 否则会话 A 的失败会让会话 B 进冷却、甚至被 A 的"连续无效"永久挡住（ADR-0109 D7：
 * 门的输入必须能从**本会话**的痕迹重建）。缺 `sessionId` 的历史记录直接跳过。
 */
export function readGateState(
	records: readonly DecisionRecord[],
	cooldownMs: number,
	sessionId?: string,
): GateState {
	const scoped =
		sessionId === undefined ? records : records.filter((r) => r.sessionId === sessionId);
	let state: GateState = { ...EMPTY_STATE };
	let lastFailureAt: number | undefined;
	for (const r of scoped) {
		const ts = Date.parse(r.ts);
		if (Number.isNaN(ts)) continue;
		if (r.failure) {
			// 失败尝试：冷却起点（失败的压缩在 journal 里没有 compaction 条目）
			lastFailureAt = ts;
			continue;
		}
		// 只有**带结果**的压缩才推进/清零"连续无效"计数。
		// 用决策预判记录（decision='compact'）清零会让计数永远是 0，门形同不存在。
		if (!r.outcome) continue;
		lastFailureAt = undefined; // 有结果的压缩清掉失败冷却
		if (r.outcome.effective) {
			state.consecutiveIneffective = 0;
			state.cooldownUntil = undefined;
		} else {
			state.consecutiveIneffective += 1;
			state.cooldownUntil = ts + cooldownMs;
		}
	}
	if (lastFailureAt !== undefined) state.cooldownUntil = lastFailureAt + cooldownMs;
	return state;
}

/**
 * 读最近 N 条决策记录（按天分片，从新到旧）。
 *
 * `sessionId` 过滤必须下推到这里（而不是读回来再 filter）：决策 jsonl 是全用户共享的，
 * 每次 `agent_end` 都会写（含 wait / 被门抑制），多会话并行时本会话的记录会被
 * 别人的记录挤出 limit 窗口 → 冷却与"连续无效"计数静默丢失，门退化成不存在（ADR-0109 D7）。
 */
export function recentDecisionRecords(
	limit = 200,
	opts: { cwd?: string; homeDir?: string } = {},
	sessionId?: string,
): DecisionRecord[] {
	const dir = decisionsDir(opts);
	if (!existsSync(dir)) return [];
	let files: string[] = [];
	try {
		files = readdirSync(dir)
			.filter((f) => f.endsWith('.jsonl'))
			.sort((a, b) => a.localeCompare(b));
	} catch (e) {
		log.warn('decisions dir unreadable:', e instanceof Error ? e.message : String(e));
		return [];
	}
	const out: DecisionRecord[] = [];
	for (const file of [...files.slice(-3)].reverse()) {
		let lines: string[] = [];
		try {
			lines = readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean);
		} catch {
			continue;
		}
		for (const line of [...lines].reverse()) {
			let record: DecisionRecord;
			try {
				record = JSON.parse(line) as DecisionRecord;
			} catch {
				// 坏行跳过：决策记录是观测设施，不能因为它阻断压缩
				continue;
			}
			if (sessionId !== undefined && record.sessionId !== sessionId) continue;
			out.push(record);
			if (out.length >= limit) return [...out].reverse();
		}
	}
	return [...out].reverse();
}

/** 结构性间隔剩余条数（用于状态栏"冷却中，剩 N 条"） */
export function remainingMessages(snapshot: ContextSnapshot, gates: PolicyGates): number {
	return Math.max(0, gates.minMessagesSinceCompact - snapshot.messagesSinceCompact);
}

export interface GateInput {
	gates: PolicyGates;
	snapshot: ContextSnapshot;
	state: GateState;
	/** 压缩进行中（G1） */
	reentrant: boolean;
	/** 摘要模型可解析（G2） */
	modelResolved: boolean;
	now?: number;
}

export interface GateResult {
	verdict: GateVerdict;
	detail?: string;
	remainingMessages?: number;
}

/**
 * 依次判定 G1→G5。返回第一个不通过的门。
 *
 * 顺序刻意从"不可能绕过"到"用户可配"：先防重入、再模型可用、再开关、再间隔与冷却。
 */
export function evaluateGates(input: GateInput): GateResult {
	const now = input.now ?? Date.now();
	const { gates, snapshot, state } = input;

	if (input.reentrant) return { verdict: 'reentrant', detail: '压缩进行中' };
	if (!input.modelResolved) return { verdict: 'no-model', detail: '摘要模型不可解析' };
	if (!gates.enabled) return { verdict: 'disabled', detail: '策略已停用' };

	// 结构性间隔只在"已经有上一次压缩"时成立：没有上次压缩就没有"距上次 N 条"可言
	const remaining = snapshot.compactionCount > 0 ? remainingMessages(snapshot, gates) : 0;
	if (remaining > 0) {
		return {
			verdict: 'interval',
			detail: `距上次压缩仅 ${snapshot.messagesSinceCompact} 条消息`,
			remainingMessages: remaining,
		};
	}

	if (state.cooldownUntil !== undefined && state.cooldownUntil > now) {
		const seconds = Math.ceil((state.cooldownUntil - now) / 1000);
		return { verdict: 'cooldown', detail: `冷却中，剩 ${seconds}s` };
	}

	if (state.consecutiveIneffective >= gates.maxConsecutiveIneffective) {
		return { verdict: 'cooldown', detail: `连续 ${state.consecutiveIneffective} 次压缩无效果` };
	}

	return { verdict: 'ok' };
}
