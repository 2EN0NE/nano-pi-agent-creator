/**
 * 配置层：`pi-config` 双层合并（默认 → 用户级 → 项目级），编辑写用户级（ADR-0150 D10）。
 *
 * 字段只有三个：总开关、被禁用的规则 id、自定义规则数组。**内置规则不在这里** ——
 * 它跟代码走，配置只能禁用（数组替换语义下，把内置规则写进配置会让官方更新永远到不了用户）。
 */

import { createConfigStore, type ConfigStore } from '@zenone/pi-config';
import { compileRules, type CompiledRule, type CompileProblem, type RuleSpec } from './rules.js';

export const PLUGIN_NAME = 'pi-dynamic-pricing';

export interface DynamicPricingConfig {
	/** 总开关（另有环境变量 `PI_DYNAMIC_PRICING=off` 用于 A/B 对照） */
	enabled: boolean;
	/** 被停用的规则 id（内置与自定义共用一套机制） */
	disabled: string[];
	/** 自定义规则；内置规则在代码里，不在此列出 */
	rules: RuleSpec[];
}

export const CONFIG_DEFAULTS: DynamicPricingConfig = {
	enabled: true,
	disabled: [],
	rules: [],
};

export type PricingStore = ConfigStore<DynamicPricingConfig>;

export function createPricingStore(options: { cwd?: string; homeDir?: string } = {}): PricingStore {
	return createConfigStore<DynamicPricingConfig>({
		pluginName: PLUGIN_NAME,
		defaults: CONFIG_DEFAULTS,
		...options,
	});
}

/** `PI_DYNAMIC_PRICING` 只给测试 harness 与 A/B 对照用（照抄 `PI_PRESET_CHAIN` 的纪律） */
export function disabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.PI_DYNAMIC_PRICING?.trim().toLowerCase();
	return raw === 'off' || raw === '0' || raw === 'false' || raw === 'no';
}

export function compileFromConfig(config: DynamicPricingConfig): {
	rules: CompiledRule[];
	problems: CompileProblem[];
} {
	return compileRules({
		custom: Array.isArray(config.rules) ? config.rules : [],
		disabled: Array.isArray(config.disabled) ? config.disabled : [],
	});
}
