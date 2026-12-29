/**
 * review / doc / config — 文稿分块三键的读取、clamp 与统一配置段读写（工单 03）
 *
 * 判据不进配置（ADR-0078/0081）：单块硬上限、验算规则、阻塞级别都是代码常量。
 * 配置并入 review 统一配置的 `doc` 段（项目级 > 用户级）；未配置 `doc` 段时向后兼容回退
 * 读取旧的 `doc-review` 配置文件。非法值一律回落默认、绝不抛异常。
 */

import { loadLayeredConfig } from '@zenone/pi-config';
import { createLogger } from '@zenone/pi-logger';
import { readReviewDocSection, writeReviewDocSection } from '../config.js';
import {
	CHUNK_STRATEGIES,
	CONFIG_BOUNDS,
	CONFIG_DEFAULTS,
	type ChunkStrategy,
	type DocReviewConfig,
} from './types.js';

const log = createLogger('review');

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

export interface DocConfigLocation {
	cwd?: string;
	homeDir?: string;
}

/** 上次已写日志的告警集合（JSON）：面板循环里每次按键都重读配置，同一条告警不重复刷日志 */
let lastLoggedWarningsJson: string | undefined;

/** 读 review 统一配置的 `doc` 段；缺失则回退旧 doc-review 配置文件；再失败回落默认 */
export function loadConfig(opts?: DocConfigLocation): LoadedConfig {
	const withWarningsLogged = (loaded: LoadedConfig): LoadedConfig => {
		// ADR-0190 D4：畸形值一律 clamp 回默认并告警——告警必须进日志，不能只留给设置面板。
		// 去重：同一条告警只在首次（或内容变化）时写入，避免设置面板每次交互重复刷屏。
		const json = JSON.stringify(loaded.warnings);
		if (loaded.warnings.length > 0 && json !== lastLoggedWarningsJson) {
			for (const warning of loaded.warnings) log.warn('文稿分块配置告警: %s', warning);
		}
		lastLoggedWarningsJson = loaded.warnings.length > 0 ? json : undefined;
		return loaded;
	};
	try {
		const { doc } = readReviewDocSection({ cwd: opts?.cwd, homeDir: opts?.homeDir });
		if (doc !== undefined) return withWarningsLogged(normalizeConfig(doc));
		// 向后兼容：旧 doc-review 配置文件（无 review.doc 段的存量用户）
		const legacy = loadLayeredConfig<DocReviewConfig>({
			pluginName: 'doc-review',
			defaults: CONFIG_DEFAULTS,
			cwd: opts?.cwd,
			homeDir: opts?.homeDir,
		});
		return withWarningsLogged(normalizeConfig(legacy.config));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return withWarningsLogged({
			config: { ...CONFIG_DEFAULTS },
			warnings: [`读取配置失败（${message}），已用默认值`],
		});
	}
}

/** 写 review 统一配置的用户层 `doc` 段（TUI 改值的唯一落点） */
export function saveConfig(next: DocReviewConfig, opts?: DocConfigLocation): boolean {
	const res = writeReviewDocSection(next, 'user', { cwd: opts?.cwd, homeDir: opts?.homeDir });
	if (!res.ok) {
		log.warn('写入文稿分块配置失败: %s', res.file);
	}
	return res.ok;
}
