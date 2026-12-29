/**
 * 决策记录（ADR-0109 D10 / D23）。
 *
 * 只记录**进入联合评估**的决策：压缩 / 弃权 / 被门抑制。不记录"触发条件未满足即返回"。
 * 按天分片 append-only，便于 e2e 与回检技能断言（屏幕文本不算证据）。
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createLogger } from '@zenone/pi-logger';
import { decisionsDir, type Decision } from './policy.js';

const log = createLogger('custom-compaction:decisions');

/** 发起方（ADR-0110 D7） */
export type DecisionInitiator = 'policy' | 'pi-threshold' | 'pi-overflow' | 'manual';

/** 发起边界：`turn_end` 无中断边界压缩 / `agent_end` 中断式回退压缩 */
export type DecisionBoundary = 'turn_end' | 'agent_end';

export type GateVerdict = 'ok' | 'disabled' | 'interval' | 'cooldown' | 'reentrant' | 'no-model';

export interface DecisionRecord {
	v: 1;
	ts: string;
	sessionId?: string;
	initiator: DecisionInitiator;
	/** 发起边界（可选；手动/宿主发起不写） */
	boundary?: DecisionBoundary;
	/**
	 * 只有两种取值：被门抑制的决策写成 `wait` + `gate` 字段（不是第三种取值），
	 * 这样 `audit.py` 按 decision 统计时不会漏掉"被门挡住"这一类——
	 * 它靠 `gate !== 'ok'` 区分。历史上声明过 `'blocked-by-gate'` 但从未写入，已删除。
	 */
	decision: 'compact' | 'wait';
	gate: GateVerdict;
	usage: { tokens: number; percent: number | null; window?: number };
	/** 参与评估的方法（策略候选集） */
	enabled: string[];
	/** 命中行（索引从 0 计）、文本与规则身份；无命中时为空数组 */
	rows: Array<{
		index?: number;
		text?: string;
		id?: string;
		fingerprint?: string;
		use?: string;
		/** 命中所在 modelGroup 的 `model`（兜底分组记 `*`）；顶层 rows 无此字段 */
		group?: string;
	}>;
	basePlan: string[];
	finalPlan: string[];
	maskedRows: number[];
	advisor: {
		used: boolean;
		provider?: string;
		id?: string;
		p?: number;
		picked?: string;
		probabilities?: Record<string, number>;
		/** 建议被否决的原因（含保底线改写；见 ADR-0111 D5） */
		rejected?: 'below-min-confidence' | 'out-of-plan' | 'reserve-line';
		latencyMs?: number;
		tokens?: number;
		stopReason?: string;
		error?: string;
	};
	reason: string;
	attemptedMethod?: string;
	tokensAfter?: number;
	group?: string;
	skipped?: Decision['skipped'];
	hostResult?: {
		before: number;
		after?: number;
		error?: string;
		/** 摘要由扩展（任一 handler）提供，而非 Pi 原生（ADR-0133 D6「只记录实际结果」） */
		fromExtension?: boolean;
	};
	failure?: { methodId: string; attempt: number; error: string };
	/**
	 * 压缩**结果**（成功后才写）：G5「连续无效上限」的唯一依据。
	 *
	 * 与 `decision:'compact'` 的预判记录区分开——只有带 `outcome` 的记录才推进/清零计数，
	 * 否则每次压缩的"预判记录"都会把计数清零，门永远不成立。
	 */
	outcome?: { effective: boolean; savedRatio?: number };
}

/**
 * 决策记录保留天数（按天分片，一天一个文件）。
 *
 * 文件是 append-only 的观测产物，不轮转就会在长期使用中无限增长；读取侧
 * （`recentDecisionRecords`）只读最新几个文件，旧分片留着也没有消费者。
 */
const DECISION_RETENTION_DAYS = 14;

/** 删除超过保留期的分片（按文件名里的日期比较，失败只 warn） */
function pruneDecisionFiles(
	keepDays: number = DECISION_RETENTION_DAYS,
	opts: { cwd?: string; homeDir?: string } = {},
): void {
	const dir = decisionsDir(opts);
	if (!existsSync(dir)) return;
	const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000;
	let names: string[] = [];
	try {
		names = readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
	} catch (e) {
		log.warn('decisions dir unreadable:', e instanceof Error ? e.message : String(e));
		return;
	}
	for (const name of names) {
		const ts = Date.parse(`${name.slice(0, 10)}T00:00:00Z`);
		if (Number.isNaN(ts) || ts >= cutoff) continue;
		try {
			rmSync(join(dir, name), { force: true });
		} catch (e) {
			log.warn('decision file prune failed:', e instanceof Error ? e.message : String(e));
		}
	}
}

export function decisionLogPath(
	now: Date = new Date(),
	opts: { cwd?: string; homeDir?: string } = {},
): string {
	const day = now.toISOString().slice(0, 10);
	return join(decisionsDir(opts), `${day}.jsonl`);
}

/** 轮转节流：每小时最多扫一次目录（每次写盘都 readdir 没必要） */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastPruneAt = 0;

function maybePrune(opts: { cwd?: string; homeDir?: string }): void {
	const now = Date.now();
	if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
	lastPruneAt = now;
	pruneDecisionFiles(DECISION_RETENTION_DAYS, opts);
}

/**
 * 写一条决策记录。
 *
 * 失败必须只 warn 不抛——决策记录是观测设施，不能因为它挂掉而阻断压缩本身。
 */
export function appendDecision(
	record: DecisionRecord,
	opts: { cwd?: string; homeDir?: string } = {},
): void {
	try {
		const file = decisionLogPath(new Date(record.ts), opts);
		mkdirSync(join(file, '..'), { recursive: true });
		appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
		maybePrune(opts);
	} catch (e) {
		log.warn('decision record write failed:', e instanceof Error ? e.message : String(e));
	}
}

/** 从决定结果 + 上下文组装记录（保证必有字段写满） */
export function buildDecisionRecord(input: {
	initiator: DecisionInitiator;
	decision: Decision;
	gate?: GateVerdict;
	usage: { tokens: number; percent: number | null; window?: number };
	sessionId?: string;
	/** 策略候选集（`enabled` 字段；省略时写空数组，不要用计划顶替） */
	candidates?: string[];
	/** 发起边界（可选） */
	boundary?: DecisionBoundary;
}): DecisionRecord {
	const { decision } = input;
	const isCompact = decision.kind === 'compact';
	return {
		v: 1,
		ts: new Date().toISOString(),
		sessionId: input.sessionId,
		initiator: input.initiator,
		...(input.boundary ? { boundary: input.boundary } : {}),
		decision: isCompact ? 'compact' : 'wait',
		gate: input.gate ?? 'ok',
		usage: input.usage,
		// 候选集而非计划：`enabled` 与 `basePlan` 必须是两个可区分的字段
		enabled: input.candidates ?? [],
		rows: decision.matchedRule
			? [
					{
						index: decision.matchedRule.index,
						text: decision.rowText,
						id: decision.matchedRule.id,
						fingerprint: decision.matchedRule.fingerprint,
						use: decision.matchedRule.use,
						// 命中分组：modelGroups 存在时顶层 rows 不参与评估，定位必须靠它区分
						group: decision.matchedRule.group,
					},
				]
			: decision.rowIndex === undefined && decision.rowText === undefined
				? []
				: [{ index: decision.rowIndex, text: decision.rowText }],
		basePlan: decision.plan,
		finalPlan: decision.plan,
		maskedRows: decision.maskedRows,
		// 判定模型未参与时也必须写出，用于区分"没开"与"开了但没生效"（ADR-0111 D2）
		advisor: { used: false },
		reason: decision.reason,
		group: decision.group,
		skipped: decision.skipped,
	};
}

/** 评估基线：会话开始/结束各一行，使"没有任何决策记录"可被解释 */
export function appendBaseline(
	input: {
		phase: 'start' | 'end';
		sessionId?: string;
		policyId: string;
		candidates: string[];
		methods: string[];
		gateEnabled: boolean;
		rows: number;
	},
	opts: { cwd?: string; homeDir?: string } = {},
): void {
	const record: DecisionRecord = {
		v: 1,
		ts: new Date().toISOString(),
		sessionId: input.sessionId,
		initiator: 'policy',
		decision: 'wait',
		gate: input.gateEnabled ? 'ok' : 'disabled',
		usage: { tokens: 0, percent: null },
		enabled: input.candidates,
		rows: [
			{
				text: `baseline:${input.phase} policy=${input.policyId} methods=${input.methods.join(',')} rows=${input.rows}`,
			},
		],
		basePlan: [],
		finalPlan: [],
		maskedRows: [],
		advisor: { used: false },
		reason: `baseline:${input.phase}`,
	};
	appendDecision(record, opts);
}
