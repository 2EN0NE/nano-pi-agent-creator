import { createConfigStore, loadLayeredConfig } from '@zenone/pi-config';
import type { ConfigStore } from '@zenone/pi-config';
import {
	COMPLETION_JUDGE_MODES,
	DEFAULT_PLUGIN_CONFIG,
	JUDGE_THRESHOLD_DEFAULT,
	JUDGE_THRESHOLD_MAX,
	JUDGE_THRESHOLD_MIN,
	JUDGE_THRESHOLD_STEP,
	PLUGIN_NAME,
	type CompletionJudgeMode,
	type TodoPluginConfig,
} from './types.js';

let store: ConfigStore<TodoPluginConfig> | null = null;

export function getConfigStore(): ConfigStore<TodoPluginConfig> {
	if (!store) {
		store = createConfigStore<TodoPluginConfig>({
			pluginName: PLUGIN_NAME,
			defaults: DEFAULT_PLUGIN_CONFIG,
		});
	}
	return store;
}

/** One-shot load without cache. */
export function loadConfig(): TodoPluginConfig {
	const result = loadLayeredConfig<TodoPluginConfig>({
		pluginName: PLUGIN_NAME,
		defaults: DEFAULT_PLUGIN_CONFIG,
	});
	return result.config ?? DEFAULT_PLUGIN_CONFIG;
}

export function getConfig(): TodoPluginConfig {
	return getConfigStore().get();
}

export function saveConfig(config: Partial<TodoPluginConfig>): void {
	const store = getConfigStore();
	const merged = { ...store.get(), ...config };
	store.save(merged, 'user');
}

export function updateConfig(key: keyof TodoPluginConfig, value: unknown): void {
	const store = getConfigStore();
	const current = { ...store.get() };
	// SAFETY: store.get() 已返回 TodoPluginConfig，此处按 unknown 字典逐键改写是唯一可靠的动态写入方式
	const dict = current as unknown as Record<string, unknown>;
	dict[key] = value;
	// SAFETY: 只写入了 keyof TodoPluginConfig 范围内的键，对象形状不变，断言回原类型成立
	store.save(dict as unknown as TodoPluginConfig, 'user');
}

export function reloadConfig(): void {
	getConfigStore().reload();
}

// ── 完成判定（ADR-0162 D1）──────────────────────────

/** 归一化后的判定配置（读侧统一夹取，避免旧配置值越界） */
export interface JudgeConfig {
	mode: CompletionJudgeMode;
	threshold: number;
	provider?: string;
	id?: string;
}

export function normalizeJudgeMode(value: unknown): CompletionJudgeMode {
	return (COMPLETION_JUDGE_MODES as readonly string[]).includes(value as string)
		? (value as CompletionJudgeMode)
		: 'remind';
}

/** 夹回 `[0.70, 1.00]` 并对齐到 0.05 步进（ADR-0162 D3 的地板不得被配置绕过） */
export function normalizeJudgeThreshold(value: unknown): number {
	const raw =
		typeof value === 'number' && Number.isFinite(value) ? value : JUDGE_THRESHOLD_DEFAULT;
	const clamped = Math.min(JUDGE_THRESHOLD_MAX, Math.max(JUDGE_THRESHOLD_MIN, raw));
	// 对齐到 0.05 步进后再收掉浮点尾差（0.7 / 0.05 = 13.999… 会得到 0.7000000000000001）
	return Number((Math.round(clamped / JUDGE_THRESHOLD_STEP) * JUDGE_THRESHOLD_STEP).toFixed(2));
}

export function getJudgeConfig(config: TodoPluginConfig = getConfig()): JudgeConfig {
	return {
		mode: normalizeJudgeMode(config.completionJudge),
		threshold: normalizeJudgeThreshold(config.completionJudgeThreshold),
		provider: config.completionJudgeProvider || undefined,
		id: config.completionJudgeId || undefined,
	};
}
