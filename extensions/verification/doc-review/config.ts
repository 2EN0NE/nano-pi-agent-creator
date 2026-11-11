/**
 * doc-review / config — 三个「成本与体验」键的读取与 clamp
 *
 * 判据不进配置（ADR-0078/0081）：单块硬上限、验算规则、阻塞级别都是代码常量。
 * 这里只处理 splitThresholdChars / defaultStrategy / maxChunks，且**非法值一律回落默认、
 * 绝不抛异常**——配置永远不能把 `/doc-review` 变成不可用。
 */

import { createConfigStore } from '@zenone/pi-config';
import {
	CHUNK_STRATEGIES,
	CONFIG_BOUNDS,
	CONFIG_DEFAULTS,
	type ChunkStrategy,
	type DocReviewConfig,
} from './types.js';

// config-scope: session-cwd —— 这是全局偏好（用户在任意目录都想同一套阈值），
// 项目层仍可覆盖（pi-config 分层无法关闭），但 TUI 只写用户层。
export const configStore = createConfigStore<DocReviewConfig>({
	pluginName: 'doc-review',
	defaults: CONFIG_DEFAULTS,
});

export interface LoadedConfig {
	config: DocReviewConfig;
	/** clamp 发生的说明（供 log.warn 与一次 notify） */
	warnings: string[];
}

function clampNumber(
	key: 'splitThresholdChars' | 'maxChunks',
	value: unknown,
	warnings: string[],
): number {
	const bounds = CONFIG_BOUNDS[key];
	const fallback = CONFIG_DEFAULTS[key];
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		if (value !== undefined)
			warnings.push(`${key} 不是数字（${String(value)}），已用默认值 ${fallback}`);
		return fallback;
	}
	if (value < bounds.min || value > bounds.max) {
		const clamped = Math.min(bounds.max, Math.max(bounds.min, Math.round(value)));
		warnings.push(
			`${key}=${value} 超出安全区间 [${bounds.min}, ${bounds.max}]，已回落到 ${clamped}`,
		);
		return clamped;
	}
	return Math.round(value);
}

/** 纯函数：把任意入参 normalize 成可用配置（测试直接喂畸形对象） */
export function normalizeConfig(raw: unknown): LoadedConfig {
	const warnings: string[] = [];
	const source = (raw ?? {}) as Record<string, unknown>;

	const splitThresholdChars = clampNumber(
		'splitThresholdChars',
		source.splitThresholdChars,
		warnings,
	);
	const maxChunks = clampNumber('maxChunks', source.maxChunks, warnings);

	let defaultStrategy = CONFIG_DEFAULTS.defaultStrategy;
	const rawStrategy = source.defaultStrategy;
	if (rawStrategy !== undefined) {
		if (
			typeof rawStrategy === 'string' &&
			(CHUNK_STRATEGIES as readonly string[]).includes(rawStrategy)
		) {
			defaultStrategy = rawStrategy as ChunkStrategy;
		} else {
			warnings.push(
				`defaultStrategy=${String(rawStrategy)} 不是 ${CHUNK_STRATEGIES.join('|')}，已用默认值 ${defaultStrategy}`,
			);
		}
	}

	return { config: { splitThresholdChars, defaultStrategy, maxChunks }, warnings };
}

/** 读盘 + normalize；读盘失败也不抛（返回默认值 + 警告） */
export function loadConfig(): LoadedConfig {
	try {
		return normalizeConfig(configStore.get());
	} catch (error) {
		return {
			config: { ...CONFIG_DEFAULTS },
			warnings: [
				`读取配置失败（${error instanceof Error ? error.message : String(error)}），已用默认值`,
			],
		};
	}
}

/** 写用户层（TUI 改值的唯一落点） */
export function saveConfig(next: DocReviewConfig): void {
	configStore.save(next, 'user');
}
