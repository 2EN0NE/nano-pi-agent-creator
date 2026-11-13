/**
 * Invisible continue — resume the agentic loop after compaction without
 * injecting a visible user message.
 *
 * 隐形 marker 的**过滤**已集中到 `@zenone/pi-eventlog`（ADR-0108）：全仓唯一的
 * `context` 过滤实现，判据是结构（空 content + display:false），因此本插件只需
 * 发出结构合规的 marker，不再自带过滤逻辑。
 *
 * 已知代价（会话 append-only）：marker 作为 role="custom" 条目持久化；中央过滤不在场时
 * 它退化为一条空 user 消息（噪声，不崩溃）。
 */

import { DEFAULT_AUTO_CONTINUE_MESSAGE, type CompactionProfile } from './types.js';

/** Hidden custom message type used to resume the loop invisibly. */
export const INVISIBLE_CONTINUE_CUSTOM_TYPE = 'custom-compaction:invisible-continue';

/** How to resume after compaction. */
export type ContinueDecision =
	{ kind: 'none' } | { kind: 'invisible' } | { kind: 'message'; text: string };

/**
 * Resolve how to continue after compaction from a profile.
 * - autoContinue=false → none
 * - injectContinueText=false → invisible (hidden marker, LLM sees no text)
 * - injectContinueText=true → message (visible user text)
 */
export function resolveContinueDecision(profile: CompactionProfile): ContinueDecision {
	if (!profile.autoContinue) return { kind: 'none' };
	if (!profile.injectContinueText) return { kind: 'invisible' };
	return {
		kind: 'message',
		text: profile.autoContinueMessage || DEFAULT_AUTO_CONTINUE_MESSAGE,
	};
}
