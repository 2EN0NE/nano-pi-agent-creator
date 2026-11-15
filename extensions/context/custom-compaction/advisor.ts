/**
 * 判定模型（ADR-0111）：可选的**计划修饰器**。
 *
 * 硬约束：
 *   1. 只能在 base plan 内重排，或插入 `wait`；出现计划外方法 → 拒绝该次建议。
 *   2. 默认关闭；关闭时不发生任何模型调用。
 *   3. fail-open 四级（无凭证 / 报错 / 超时 / 答案类型不符）→ 回落 base plan，且**必须可见**。
 *   4. 请求留痕 + 延迟/token 计量（没有题面就无法复现"选择怎么来的"）。
 */

import { createLogger } from '@zenone/pi-logger';
import type { ClassifierApi, ClassifierModel, JsonObject } from '@earendil-works/pi-ai';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import type { AdvisorConfig, CompactionMethod } from './policy.js';
import type { ContextSnapshot } from './snapshot.js';

const log = createLogger('custom-compaction:advisor');

/** 决策记录里的判定模型痕迹（字段见 ADR-0109 D10（决策记录）） */
export interface AdvisorRecord {
	used: boolean;
	provider?: string;
	id?: string;
	p?: number;
	picked?: string;
	/** 题面各选项的概率分布（ADR-0111 D5）：事后复现"为什么选它而不是另一个"的唯一依据 */
	probabilities?: Record<string, number>;
	/** 建议被拒绝的原因（建议本身仍要留痕，否则"模型说了什么"不可查） */
	rejected?: 'below-min-confidence' | 'out-of-plan' | 'reserve-line';
	latencyMs?: number;
	tokens?: number;
	stopReason?: string;
	error?: string;
}

export interface AdvisorOutcome {
	plan: string[];
	record: AdvisorRecord;
}

export interface AdvisorInput {
	registry: Pick<ModelRegistry, 'getAvailableOfType' | 'classify'>;
	advisor: AdvisorConfig;
	methods: Record<string, CompactionMethod>;
	plan: string[];
	snapshot: ContextSnapshot;
	/** 默认 8s：压缩时机本来就晚，再拖没有收益 */
	timeoutMs?: number;
}

/** 题面：只放可机械得到的结构化事实，不放正文（体积/隐私/可复现性） */
export function buildAdvisorState(snapshot: ContextSnapshot): JsonObject {
	// 只放可机械得到的标量事实：不放正文（体积/隐私），也不放可推导的复合结构（题面要小）
	const events: JsonObject = {};
	for (const [kind, count] of Object.entries(snapshot.eventCounts)) {
		if (typeof count === 'number') events[kind] = count;
	}
	return {
		percent: snapshot.usage.percent,
		tokens: snapshot.usage.tokens,
		window: snapshot.usage.window ?? null,
		messagesSinceCompact: snapshot.messagesSinceCompact,
		compactionCount: snapshot.compactionCount,
		entryCount: snapshot.entryCount,
		events,
	};
}

/** 候选题面：从方法画像的 keeps/note 生成（这就是 D6 保留 keeps 的用处） */
export function buildCriteria(
	methods: Record<string, CompactionMethod>,
	plan: string[],
): Record<string, string> {
	const criteria: Record<string, string> = {};
	for (const id of plan) {
		const m = methods[id];
		if (!m) continue;
		const keeps = m.profile.keeps ? `保留：${m.profile.keeps}。` : '';
		const note = m.profile.note ? `适用：${m.profile.note}。` : '';
		criteria[id] =
			`${m.label}（损失档 ${m.profile.loss}，成本 ${m.profile.cost}）。${keeps}${note}`;
	}
	criteria.wait = '这次先不要压缩：继续积累上下文更划算（例如工作即将结束）。';
	return criteria;
}

/** 挑选可用分类器：显式配置优先，否则优先 typesafe/jev-latest */
async function resolveClassifier(
	registry: Pick<ModelRegistry, 'getAvailableOfType'>,
	advisor: AdvisorConfig,
): Promise<{ model?: ClassifierModel<ClassifierApi>; error?: string }> {
	let available: readonly ClassifierModel<ClassifierApi>[] = [];
	try {
		available = await registry.getAvailableOfType('classifier', advisor.provider);
	} catch (e) {
		return { error: `判定模型目录不可读：${e instanceof Error ? e.message : String(e)}` };
	}
	if (available.length === 0) {
		return {
			error: advisor.provider
				? `无凭证：${advisor.provider}`
				: '无可用判定模型（目录为空或都没配凭证）',
		};
	}
	if (advisor.provider && advisor.id) {
		const exact = available.find((m) => m.provider === advisor.provider && m.id === advisor.id);
		return exact ? { model: exact } : { error: `无凭证：${advisor.provider}/${advisor.id}` };
	}
	const preferred = available.find((m) => m.provider === 'typesafe' && m.id === 'jev-latest');
	return { model: preferred ?? available[0] };
}

/**
 * 咨询判定模型并修饰计划。
 *
 * 任何失败都返回**原计划**（fail-open），并把原因放进 `record.error` 供日志/预览展示。
 */
export async function consultAdvisor(input: AdvisorInput): Promise<AdvisorOutcome> {
	const base = input.plan;
	const resolved = await resolveClassifier(input.registry, input.advisor);
	if (!resolved.model) {
		log.warn('advisor unavailable (%s) — falling back to plan', resolved.error ?? 'unknown');
		return {
			plan: base,
			record: { used: true, stopReason: 'unavailable', error: resolved.error },
		};
	}
	const model = resolved.model;
	const timeoutMs = input.timeoutMs ?? 8_000;
	const started = Date.now();

	const state = buildAdvisorState(input.snapshot);
	const criteria = buildCriteria(input.methods, base);
	const questions = {
		mechanism: {
			type: 'choice' as const,
			instructions:
				'当前上下文即将压缩。选择这次应使用哪一种方式；若继续积累上下文更划算就选 wait。',
			criteria,
		},
	};
	// 请求留痕（题面即证据：没有它，"这个选择怎么来的"不可复现）
	log.info(
		'advisor request (%s/%s): %s',
		model.provider,
		model.id,
		JSON.stringify({ state, questions }),
	);

	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<'timeout'>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve('timeout');
		}, timeoutMs);
	});

	try {
		const classifying = input.registry.classify(
			model,
			{ state, questions },
			{ signal: controller.signal },
		);
		classifying.catch(() => {});
		const raced = await Promise.race([classifying, deadline]);
		if (raced === 'timeout') {
			log.warn('advisor timeout (>%dms) — falling back to plan', timeoutMs);
			return {
				plan: base,
				record: {
					used: true,
					provider: model.provider,
					id: model.id,
					stopReason: 'timeout',
					latencyMs: Date.now() - started,
				},
			};
		}
		const latencyMs = Date.now() - started;
		const tokens = raced.usage?.totalTokens;
		if (raced.stopReason !== 'stop') {
			const error = raced.errorMessage ?? `判定失败（${raced.stopReason}）`;
			log.warn('advisor failed: %s', error);
			return {
				plan: base,
				record: {
					used: true,
					provider: model.provider,
					id: model.id,
					stopReason: raced.stopReason,
					error,
					latencyMs,
					tokens,
				},
			};
		}
		const answer = raced.answers?.mechanism;
		if (!answer || answer.type !== 'choice') {
			log.warn('advisor answer type mismatch — falling back to plan');
			return {
				plan: base,
				record: {
					used: true,
					provider: model.provider,
					id: model.id,
					stopReason: raced.stopReason,
					error: '答案类型不符',
					latencyMs,
					tokens,
				},
			};
		}
		const picked = answer.choice;
		const p = answer.probabilities?.[picked];
		if (p === undefined) {
			// 分类器没给概率 ⇒ `minConfidence` 无从判定。不能当作"足够有把握"放行：
			// 那是 ADR-0111 D4 四级 fail-open 之外的第五条静默通道。
			log.warn(
				'advisor answer carried no probability for "%s" — falling back to plan',
				picked,
			);
			return {
				plan: base,
				record: {
					used: true,
					provider: model.provider,
					id: model.id,
					picked,
					stopReason: raced.stopReason,
					error: '无置信度（分类器未返回概率）',
					latencyMs,
					tokens,
				},
			};
		}
		if (p < input.advisor.minConfidence) {
			log.info(
				'advisor below confidence (p=%s < %s) — keep plan',
				p.toFixed(2),
				input.advisor.minConfidence,
			);
			return {
				plan: base,
				record: {
					used: true,
					provider: model.provider,
					id: model.id,
					p,
					// 建议本身必须留痕：只记"rejected"会丢掉"模型想选什么"
					picked,
					rejected: 'below-min-confidence',
					probabilities: answer.probabilities,
					stopReason: raced.stopReason,
					latencyMs,
					tokens,
				},
			};
		}
		if (picked === 'wait') {
			log.info('advisor says wait (p=%s) — plan suppressed', p?.toFixed(2) ?? 'n/a');
			return {
				plan: [],
				record: {
					used: true,
					provider: model.provider,
					id: model.id,
					p,
					picked,
					probabilities: answer.probabilities,
					stopReason: raced.stopReason,
					latencyMs,
					tokens,
				},
			};
		}
		if (!base.includes(picked)) {
			// 计划外方法：拒绝该次建议（ADR-0111 D1）
			log.warn('advisor proposed out-of-plan method "%s" — rejected', picked);
			return {
				plan: base,
				record: {
					used: true,
					provider: model.provider,
					id: model.id,
					p,
					picked,
					probabilities: answer.probabilities,
					stopReason: raced.stopReason,
					rejected: 'out-of-plan',
					error: 'out-of-plan',
					latencyMs,
					tokens,
				},
			};
		}
		// 计划内重排：把选中的提到最前
		const reordered = [picked, ...base.filter((id) => id !== picked)];
		return {
			plan: reordered,
			record: {
				used: true,
				provider: model.provider,
				id: model.id,
				p,
				picked,
				probabilities: answer.probabilities,
				stopReason: raced.stopReason,
				latencyMs,
				tokens,
			},
		};
	} catch (e) {
		const error = e instanceof Error ? e.message : String(e);
		log.warn('advisor threw: %s', error);
		return {
			plan: base,
			record: {
				used: true,
				provider: model.provider,
				id: model.id,
				stopReason: 'threw',
				error,
				latencyMs: Date.now() - started,
			},
		};
	} finally {
		if (timer) clearTimeout(timer);
	}
}
