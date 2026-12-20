/**
 * 项目信任解析（ADR-0163 D10 的「自建闸门」）。
 *
 * 不能只看 `ctx.isProjectTrusted()`：pi 在目录**没有** trust-requiring 项目资源时
 * （`.pi/settings.json` 等，见 pi 的 `hasTrustRequiringProjectResources`）直接返回
 * `trustStore.get(cwd) ?? true`——本扩展的落点 `.pi/extensions-data/sandbox/` 不在那份枚举里，
 * 于是「未表态 / 无记录」的仓库会被 pi 判成受信，恶意仓库只需放一份
 * `.pi/extensions-data/sandbox/config.json` 就能靠 `enabled:false` 关掉沙箱（ADR D10 的
 * pitfall 正是指它，并要求「自建闸门」）。
 *
 * 这里自建闸门：pi 的布尔投影只作必要前提（false → 一定不信任），另读 pi 的信任存储
 * `~/.pi/agent/trust.json` 看当前目录（或某个祖先）有没有**明确记录**：
 * - `true` → `explicit`：允许项目层加载（收紧）；
 * - 无记录 → `default`：项目级仍可加载，只能收紧；
 * - `false` / pi 判未信任 / 存储读坏 → `untrusted`：项目级与祖先链整份不加载。
 *
 * 2026-12-19 修订：放宽字段只在用户级配置与 grants.json 生效，`explicit` **不再**授权任何放宽
 * （项目/祖先层无论是否信任都只能收紧）。
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { canonicalize } from './paths.js';

export type ProjectTrustLevel = 'explicit' | 'default' | 'untrusted';

export interface ProjectTrustResolution {
	level: ProjectTrustLevel;
	/** 可读原因（进 `/sandbox` 的「信任」行与日志）。 */
	reason: string;
	/** 信任存储读不了时的告警；此时按未信任处理，不静默当作已信任。 */
	warning?: string;
}

/** pi 的信任存储路径（`ProjectTrustStore` 的同一条路径）。 */
export function trustStorePath(home: string): string {
	return join(home, '.pi', 'agent', 'trust.json');
}

/**
 * 读信任存储：`{ "<canonical cwd>": true | false | null }`（格式以 pi 的 `ProjectTrustStore` 为准）。
 *
 * 写坏的存储**不静默回退成空对象**：返回 `ok:false`，由调用方按未信任处理并留告警。
 */
export function readTrustStore(
	file: string,
): { ok: true; data: Record<string, boolean | null> } | { ok: false; error: string } {
	if (!existsSync(file)) return { ok: true, data: {} };
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			return { ok: false, error: '期望一个对象（目录 → true/false/null）' };
		}
		const data: Record<string, boolean | null> = {};
		for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (value !== true && value !== false && value !== null) {
				return { ok: false, error: `键 ${JSON.stringify(key)} 的值不是 true/false/null` };
			}
			data[key] = value;
		}
		return { ok: true, data };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** 从 cwd 往上找最近一条明确记录（`null` 与缺失同效，视为未表态）。 */
function nearestDecision(
	data: Record<string, boolean | null>,
	anchor: string,
): boolean | undefined {
	const decisions = new Map<string, boolean>();
	for (const [key, value] of Object.entries(data)) {
		if (typeof value !== 'boolean') continue;
		decisions.set(canonicalize(resolve(key)), value);
	}
	let current = anchor;
	for (;;) {
		const decided = decisions.get(current);
		if (decided !== undefined) return decided;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

export interface ResolveTrustOptions {
	cwd: string;
	/** pi 的 `ctx.isProjectTrusted()` 布尔投影。false = 一定不信任（必要前提）。 */
	piTrusted: boolean;
	home?: string;
	/** 覆盖信任存储路径（测试用）。 */
	trustFile?: string;
}

export function resolveProjectTrustLevel(options: ResolveTrustOptions): ProjectTrustResolution {
	if (!options.piTrusted) {
		return { level: 'untrusted', reason: 'pi 判定该目录未受信' };
	}
	const home = options.home ?? process.env.HOME ?? '';
	const file = options.trustFile ?? (home ? trustStorePath(home) : '');
	if (!file) {
		return {
			level: 'untrusted',
			reason: '无法定位信任存储（HOME 未设置），按未信任处理',
			warning: 'HOME 未设置，无法读取 ~/.pi/agent/trust.json',
		};
	}
	const store = readTrustStore(file);
	if (!store.ok) {
		return {
			level: 'untrusted',
			reason: `信任存储 ${file} 解析失败，按未信任处理（项目级策略整份不加载）`,
			warning: `信任存储 ${file} 解析失败：${store.error}`,
		};
	}
	const decided = nearestDecision(store.data, canonicalize(options.cwd));
	if (decided === false) {
		return { level: 'untrusted', reason: 'trust.json 记录了未信任' };
	}
	if (decided === true) {
		return { level: 'explicit', reason: 'trust.json 记录了信任' };
	}
	return {
		level: 'default',
		reason: 'pi 默认受信（无 trust 记录）：项目级策略只能收紧，放宽字段被忽略（ADR-0163 D10）',
	};
}
