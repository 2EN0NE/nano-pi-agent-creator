/**
 * 后代技能与 preset 的关系（ADR-0115 D4）。
 *
 * preset 是 skills 维度的唯一策略声明者（ADR-0049），后代技能是**运行期才发现**的技能，
 * 名字不可能出现在任何白名单里——所以只要存在 skills 策略，后代技能就整体视为禁用。
 *
 * 这里刻意只读 `__skillsApi` 的三个访问器，不碰任何写操作。
 */

/** preset 的 skills 扩展通过 `globalThis.__skillsApi` 暴露的只读面。 */
export interface SkillsApi {
	/** false = 技能清单尚未收集，此时 `hasSkillsPolicy()` 不可信。 */
	isLoaded?: () => boolean;
	/** preset 是否声明过 skills 白名单（overlay 存在）。 */
	hasSkillsPolicy?: () => boolean;
}

export type SkillsVerdict =
	/** 无策略源（未装 preset）→ 无策略即无限制 */
	| 'allow-no-policy-source'
	/** 有策略源、无策略 → 注入 */
	| 'allow-no-policy'
	/** 有策略 → 封闭集：整体不注入 */
	| 'deny-policy'
	/** 策略源在场但未就绪 → fail-closed，本次不注入 */
	| 'deny-not-ready';

/**
 * 判定是否允许注入后代技能。
 *
 * 注意 `hasSkillsPolicy` 缺失（旧版 preset）时的处置：**视为有策略**。
 * 一个不提供该访问器的 preset 我们无法证明它没有策略，按 ADR-0068 的
 * 「证明不出就不放行」口径 fail-closed。
 */
export function evaluateSkillsPolicy(api: SkillsApi | undefined): SkillsVerdict {
	if (!api) return 'allow-no-policy-source';
	if (api.isLoaded && !api.isLoaded()) return 'deny-not-ready';
	if (!api.hasSkillsPolicy) return 'deny-policy';
	return api.hasSkillsPolicy() ? 'deny-policy' : 'allow-no-policy';
}

export function skillsAllowed(verdict: SkillsVerdict): boolean {
	return verdict === 'allow-no-policy' || verdict === 'allow-no-policy-source';
}

/** 从 globalThis 读 preset 的只读面；未装 preset 时为 undefined。 */
export function readSkillsApi(): SkillsApi | undefined {
	const api = (globalThis as { __skillsApi?: SkillsApi }).__skillsApi;
	return api && typeof api === 'object' ? api : undefined;
}
