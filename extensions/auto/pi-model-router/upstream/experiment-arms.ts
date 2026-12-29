/**
 * [pi-model-router patch-62] 在线实验策略臂（ADR-0194）。
 *
 * 70/15/15 会话级稳定分桶（与 pi-lab `stable-hash` 同口径 FNV-1a），
 * 以及预算降档 / preset 接管 / 钉住 / 池内选模不可用时的探索阻断判定。
 */

export type StrategyArm = 'weighted' | 'in-pool-explore' | 'pool-judgment';

export const STRATEGY_ARMS = [
	{ id: 'weighted' as const, label: '加权选模（主对照）', weight: 70 },
	{ id: 'in-pool-explore' as const, label: '档内探索抽样', weight: 15 },
	{ id: 'pool-judgment' as const, label: '池内选模', weight: 15 },
] as const;

/** FNV-1a 稳定分桶：同一 sessionId 恒定同一臂 */
export function strategyArmFor(sessionId: string): StrategyArm {
	let hash = 0x811c9dc5;
	for (let i = 0; i < sessionId.length; i++) {
		hash ^= sessionId.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	const unit = (hash >>> 0) / 0x100000000;
	const total = STRATEGY_ARMS.reduce((sum, arm) => sum + arm.weight, 0);
	let acc = 0;
	for (const arm of STRATEGY_ARMS) {
		acc += arm.weight / total;
		if (unit < acc) return arm.id;
	}
	return 'weighted';
}

export interface EffectiveStrategyArm {
	readonly arm: StrategyArm;
	/** 分配了探索臂/池内选模臂但因权威/预算/不可用退回对照（不向探索臂记污染样本） */
	readonly blocked: boolean;
}

/**
 * 把分配臂折算成实际生效臂：
 *  · weighted 始终是可控对照；
 *  · 预算降档、preset 接管、手动钉住、路由关闭 → 一律退回 weighted 并标 blocked；
 *  · `pool-judgment` 需要 poolSelection 启用，否则退回 weighted 并标 blocked。
 */
export function effectiveStrategyArm(input: {
	readonly assigned: StrategyArm;
	readonly authorityBlocked: boolean;
	readonly budgetBlocked: boolean;
	readonly poolJudgmentEnabled: boolean;
}): EffectiveStrategyArm {
	if (input.assigned === 'weighted') return { arm: 'weighted', blocked: false };
	if (input.authorityBlocked || input.budgetBlocked) return { arm: 'weighted', blocked: true };
	if (input.assigned === 'pool-judgment' && !input.poolJudgmentEnabled) {
		return { arm: 'weighted', blocked: true };
	}
	return { arm: input.assigned, blocked: false };
}
