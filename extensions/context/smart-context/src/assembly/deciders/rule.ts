/**
 * `rule` 决策器：零依赖、永不失败的机械映射（ADR-0128 「决策器契约」）。
 *
 * 它是降级链的收尾环 —— 任何抛错都算契约违反，所以这里不 await 任何外部资源。
 */

import { modelPackId } from '../pack.js';
import type { AssemblyDecision, AssemblyInput, Decider, DeciderContext } from '../types.js';

export function createRuleDecider(): Decider {
	return {
		id: 'rule',
		label: '机械映射',
		profile: { cost: 'free', latency: 'instant' },
		async choose(input: AssemblyInput, ctx: DeciderContext): Promise<AssemblyDecision> {
			if (ctx.families.includes(input.family)) {
				return {
					packId: modelPackId(input.family),
					reason: `模型家族 ${input.family} 命中映射`,
				};
			}
			return {
				packId: 'default',
				reason: `模型家族 ${input.family} 未命中映射，使用默认包`,
			};
		},
	};
}
