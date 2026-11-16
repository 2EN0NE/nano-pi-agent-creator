/**
 * 配置面（ADR-0115 D1/D3）：只有三个键可配，其余是常量。
 *
 * 边界 `cwd`、注入载体、`refreshOnAccess` 一律钉死——它们是安全/正确性约束，
 * 不是口味（见 ADR-0115「钉死为常量」）。
 */

import { createConfigStore } from '@zenone/pi-config';
import type { ConfigStore } from '@zenone/pi-config';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('project-subpath-context');

export interface SubpathContextConfig {
	/** 整体开关。false = 不发现、不注入、不写状态栏。 */
	enabled: boolean;
	/** 触发发现的工具名。默认只有 `read`（ADR-0115 D3）。 */
	tools: string[];
	/** 单个上下文文件的大小上限（字节）。超限跳过，原因是固定码 `too-large`。 */
	maxFileSizeBytes: number;
}

export const DEFAULTS: SubpathContextConfig = {
	enabled: true,
	tools: ['read'],
	maxFileSizeBytes: 65536,
};

/** 插件认识的全部触发工具；其余工具名一律不触发。 */
export const SUPPORTED_TOOLS = ['read', 'edit', 'write'] as const;

/**
 * 逐层净化：只接受已知键与合法类型，非法值丢弃并告警一次。
 *
 * 返回 `Partial<T>` 而不是 `null`——一个坏字段不该让整层配置失效，
 * 但也不允许坏值穿过（`fail-closed` 到默认值）。
 */
export function sanitizeConfig(raw: unknown): Partial<SubpathContextConfig> | null {
	if (!isPlainObject(raw)) {
		if (raw !== null && raw !== undefined) log.warn('忽略非对象配置层（expected-object）');
		return null;
	}
	const out: Partial<SubpathContextConfig> = {};
	const { enabled, tools, maxFileSizeBytes } = raw as Record<string, unknown>;

	if (enabled !== undefined) {
		if (typeof enabled === 'boolean') out.enabled = enabled;
		else log.warn('忽略非法配置 enabled（expected-boolean）');
	}
	if (tools !== undefined) {
		if (Array.isArray(tools) && tools.every((t) => typeof t === 'string')) {
			const known = tools.filter((t): t is string =>
				(SUPPORTED_TOOLS as readonly string[]).includes(t),
			);
			const unknown = tools.filter(
				(t) => !(SUPPORTED_TOOLS as readonly string[]).includes(t),
			);
			if (unknown.length > 0) {
				log.warn(`忽略未支持的触发工具（unknown-tool: ${unknown.join(',')}）`);
			}
			out.tools = known;
		} else {
			log.warn('忽略非法配置 tools（expected-string-array）');
		}
	}
	if (maxFileSizeBytes !== undefined) {
		if (
			typeof maxFileSizeBytes === 'number' &&
			Number.isFinite(maxFileSizeBytes) &&
			maxFileSizeBytes > 0
		) {
			out.maxFileSizeBytes = Math.floor(maxFileSizeBytes);
		} else {
			log.warn('忽略非法配置 maxFileSizeBytes（expected-positive-number）');
		}
	}

	for (const key of Object.keys(raw)) {
		if (!['enabled', 'tools', 'maxFileSizeBytes'].includes(key)) {
			log.warn(`忽略未知配置键（unknown-key: ${key}）`);
		}
	}
	return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createStore(): ConfigStore<SubpathContextConfig> {
	// config-scope: session-cwd —— 本插件的行为边界就是 cwd（ADR-0115 D1），
	// 配置与它同源：worktree / 子目录里启动时各自读自己的那两层，
	// 不能锚仓库根（那会让“在这个目录跑 pi”与“按那个目录的配置”错配）。
	return createConfigStore<SubpathContextConfig>({
		pluginName: 'project-subpath-context',
		defaults: DEFAULTS,
		validate: sanitizeConfig,
	});
}
