/**
 * permission-gate — 信任层级策略表（唯一来源，ADR-0085）
 *
 * 同一张 tier→scope 映射决定两件事：
 *   ① graduated 沉淀时「这次确认记到哪一层」（`approval-store.ts`）
 *   ② 确认树里「手动添加为策略」允许选到哪一层（`confirm-tree.ts` 的上限裁剪）
 *
 * 两处各留一份拷贝，任一处改动都会让「手动可选层级」与「实际沉淀层级」静默分叉，
 * 而这恰是 ADR-0085 补充要消除的不一致。所以只在这里定义。
 */

import type { DangerTier } from './config.js';

/** 持久化层级（对齐 approval-store / manual-strategies 的 scope） */
export type StrategyScope = 'session' | 'project' | 'user';

/** tier → 可沉淀的最高层级（危险等级越高，信任越不持久）；`none` 按 info 处理 */
export const TIER_SCOPE: Record<DangerTier | 'none', StrategyScope> = {
	critical: 'session',
	warning: 'project',
	info: 'user',
	none: 'user',
};
