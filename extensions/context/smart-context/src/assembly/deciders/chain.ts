/**
 * 降级链（ADR-0128 D2）。
 *
 * `deciders: ["classifier:typesafe/jev-latest", "rule"]` —— 链尾必须是永不失败的 `rule`；
 * 任一环返回 null / 抛错 / 超时 / 答案类型不符 → 顺延下一环。
 * 决策器只在「本次决策」范围内生效：它拿不到会话全文，也改不了工具/技能。
 */

import type { AssemblyDecision, AssemblyInput, Decider } from '../types.js';

export type DeciderSpec =
	| { kind: 'rule'; raw: string }
	| { kind: 'classifier'; raw: string; provider: string; id: string }
	| { kind: 'adapter'; raw: string; id: string }
	| { kind: 'unknown'; raw: string };

export function parseDeciderSpec(raw: string): DeciderSpec {
	const spec = (raw ?? '').trim();
	if (spec === 'rule') return { kind: 'rule', raw: spec };
	const [head, ...rest] = spec.split(':');
	const arg = rest.join(':');
	if (head === 'classifier') {
		const [provider, id] = arg.split('/');
		if (provider && id) return { kind: 'classifier', raw: spec, provider, id };
		return { kind: 'unknown', raw: spec };
	}
	if (head === 'adapter' && arg) return { kind: 'adapter', raw: spec, id: arg };
	return { kind: 'unknown', raw: spec };
}

export interface ChainRunResult {
	decision: AssemblyDecision | null;
	/** 分配到的环（配置里的第一环，用于实验臂归属） */
	deciderId: string;
	/** 实际产出结果的环 */
	effectiveDeciderId?: string;
	failedOver: { deciderId: string; reason: string }[];
	latencyMs: number;
	/** 链上有环因超时放弃（用于把最终失败归为 validation-timeout） */
	timedOut?: boolean;
}

/** 把配置里的链补成「以 rule 收尾」（缺 rule 时补，重复则保留首次出现） */
export function normalizeChain(specs: readonly string[]): string[] {
	const out: string[] = [];
	for (const s of specs) {
		const t = (s ?? '').trim();
		if (t && !out.includes(t)) out.push(t);
	}
	if (!out.includes('rule')) out.push('rule');
	return out;
}

export function createChainRunner(deps: {
	resolve(spec: DeciderSpec): Decider | null;
	now?: () => number;
}) {
	const now = deps.now ?? Date.now;

	return async function runChain(input: {
		specs: readonly string[];
		input: AssemblyInput;
		ctx: Parameters<Decider['choose']>[1];
	}): Promise<ChainRunResult> {
		const specs = normalizeChain(input.specs);
		const started = now();
		const failedOver: ChainRunResult['failedOver'] = [];
		let timedOut = false;
		const deciderId = specs[0] ?? 'rule';

		for (const raw of specs) {
			const spec = parseDeciderSpec(raw);
			const decider = deps.resolve(spec);
			if (!decider) {
				failedOver.push({ deciderId: raw, reason: '未注册或配置非法' });
				continue;
			}
			try {
				const decision = await decider.choose(input.input, input.ctx);
				if (!decision) {
					failedOver.push({ deciderId: decider.id, reason: '本次不作决定' });
					continue;
				}
				return {
					decision,
					deciderId,
					effectiveDeciderId: decider.id,
					failedOver,
					latencyMs: now() - started,
				};
			} catch (err) {
				const name = (err as { name?: string })?.name;
				if (name === 'ValidationTimeout') timedOut = true;
				// 「本环不作决定」带的是人话原因（DeciderDecline），其它异常保留完整字符串
				const reason = name === 'DeciderDecline' ? (err as Error).message : String(err);
				failedOver.push({ deciderId: decider.id, reason });
			}
		}

		return { decision: null, deciderId, failedOver, latencyMs: now() - started, timedOut };
	};
}
