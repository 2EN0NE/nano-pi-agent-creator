/**
 * spin-guard — 配置与默认阈值（ADR-0138 D5）。
 *
 * 阈值与模型强相关，所以走 `@zenone/pi-config` 双层（默认 → 用户级 → 项目级 → 会话级）。
 * 不要手写路径拼接，也不要另造 deepMerge。
 */
import { createConfigStore } from '@zenone/pi-config';
import type { SpinGuardConfig } from './types.js';

export const DEFAULT_SPIN_GUARD_CONFIG: SpinGuardConfig = {
	enabled: true,
	repeat: { threshold: 3 },
	coverage: {
		repeatThreshold: 3,
		babystepCalls: 5,
		babystepMaxNewLines: 3,
	},
	stall: { threshold: 3 },
};

/** 跨进程共享的配置名（目录名 = `extensions-data/spin-guard/`）。 */
export const PLUGIN_NAME = 'spin-guard';

/**
 * 配置锚在**会话 cwd**（pi-config 的默认层序）：空转阈值是「这个目录里的任务怎么跑」的
 * 策略，不是仓库级花名册类配置，故不锚到仓库根。
 */
export function createSpinGuardStore(cwd?: string) {
	return createConfigStore<SpinGuardConfig>({
		pluginName: PLUGIN_NAME,
		defaults: DEFAULT_SPIN_GUARD_CONFIG,
		cwd,
		strict: true,
		validate: (raw) => {
			const config = raw as Record<string, unknown>; // strict reader guarantees an object
			if ('enabled' in config && typeof config.enabled !== 'boolean') {
				throw new TypeError('spin-guard.enabled must be a boolean');
			}
			for (const [name, defaults] of Object.entries(DEFAULT_SPIN_GUARD_CONFIG)) {
				if (name === 'enabled' || !(name in config)) continue;
				const section = config[name];
				if (typeof section !== 'object' || section === null || Array.isArray(section)) {
					throw new TypeError(`spin-guard.${name} must be an object`);
				}
				for (const key of Object.keys(defaults)) {
					if (!(key in section)) continue;
					const value = (section as Record<string, unknown>)[key];
					if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
						throw new TypeError(
							`spin-guard.${name}.${key} must be a non-negative integer`,
						);
					}
				}
			}
			return config as Partial<SpinGuardConfig>;
		},
	});
}
