/**
 * sync-profiles 门禁 — profile 互斥 + 墓碑清单不冲突
 *
 * 背景（2026-11-19 事故）：`pi-eventlog` 同时在 `user-install.extensions` 与
 * `project` 的有效集合（`extensions: '*'` 减 exclude）里，于是同一份扩展被装进
 * `~/.pi/agent/extensions/` 与本仓 `.pi/extensions/`，pi 启动加载两份：
 * `/eventlog`（现名 `/journal`）与 `agent_settled` 的痕迹翻译各注册两遍（同一轮可写两条事实）。
 *
 * AGENTS.md 早已写下「两个 profile 必须互斥」这条铁律，但**没有任何自动化**，
 * 靠人记必然复发。本用例把铁律变成断言：
 *   1. 任意两个 profile 的有效扩展集两两不相交（不写死 user-install × project，
 *      未来新增同步到别处的 profile 自动纳入）
 *   2. `retiredAssets` 里的名字不出现在任何 profile 的有效集里
 *   3. profile 点名的扩展必须真实存在于源树（改名漏同步会红）
 *
 * 语义来源：`scripts/lib/sync-scan.ts` 与同步工具共用同一实现，门禁不另抄一份。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';

import {
	findPairwiseOverlaps,
	scanExtensionsRecursively,
	selectFromInventory,
} from '../../../scripts/lib/sync-scan.js';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const PROFILE_FILE = join(REPO_ROOT, 'scripts/sync-profiles.yaml');

interface SyncConfig {
	profiles: Record<
		string,
		{
			target?: string;
			extensions?: string[] | '*';
			exclude?: { extensions?: string[] };
		}
	>;
	retiredAssets?: { extensions?: string[] };
}

function loadConfig(): SyncConfig {
	return yaml.load(readFileSync(PROFILE_FILE, 'utf8')) as SyncConfig;
}

const config = loadConfig();
const inventory = scanExtensionsRecursively(join(REPO_ROOT, 'extensions'));

const effectiveExtensions = Object.fromEntries(
	Object.entries(config.profiles).map(([name, profile]) => [
		name,
		selectFromInventory(inventory, profile.extensions ?? [], profile.exclude?.extensions),
	]),
);

const summaries = Object.entries(effectiveExtensions).map(([name, extensionNames]) => ({
	name,
	extensionNames,
}));

describe('profile 互斥（AGENTS.md 铁律的自动化）', () => {
	it('至少有两个 profile，否则本门禁没有意义', () => {
		expect(summaries.length).toBeGreaterThanOrEqual(2);
	});

	it('源清单非空（扫描器失效会让下面所有断言假绿）', () => {
		expect(inventory.length).toBeGreaterThan(20);
	});

	it('任意两个 profile 的有效扩展集两两不相交', () => {
		const overlaps = findPairwiseOverlaps(summaries);
		const readable = overlaps.map((o) => `${o.name}（${o.profiles.join(' × ')}）`);
		expect(
			readable,
			`同一扩展被多个 profile 同步 = pi 会加载两遍：${readable.join('; ')}`,
		).toEqual([]);
	});

	it('retiredAssets 里的扩展不出现在任何 profile 的有效集里', () => {
		const retired = config.retiredAssets?.extensions ?? [];
		const union = new Set(Object.values(effectiveExtensions).flat());
		expect(retired.filter((name) => union.has(name))).toEqual([]);
	});

	it('profile 点名的扩展必须存在于源树（改名/删除漏同步会红）', () => {
		const missing: string[] = [];
		for (const [name, profile] of Object.entries(config.profiles)) {
			const declared = profile.extensions;
			if (!Array.isArray(declared)) continue;
			for (const ext of declared) {
				if (ext === '*') continue;
				if (!inventory.includes(ext)) missing.push(`${name}: ${ext}`);
			}
		}
		expect(missing).toEqual([]);
	});

	it('回归样例：user-install 的每个扩展都被其它 profile 排除', () => {
		const userInstall = effectiveExtensions['user-install'] ?? [];
		expect(userInstall.length).toBeGreaterThan(0);
		const leaked = userInstall.filter((ext) =>
			Object.entries(effectiveExtensions).some(
				([name, set]) => name !== 'user-install' && set.includes(ext),
			),
		);
		expect(leaked).toEqual([]);
	});
});

describe('selectFromInventory（有效集合的唯一定义）', () => {
	const available = ['a', 'b', 'c'];

	it("'*' 取全量", () => {
		expect(selectFromInventory(available, '*', undefined)).toEqual(['a', 'b', 'c']);
	});

	it("['*'] 与 '*' 等价", () => {
		expect(selectFromInventory(available, ['*'], undefined)).toEqual(['a', 'b', 'c']);
	});

	it('名单模式只取点名项，未知名字被静默丢弃（工具侧另有告警）', () => {
		expect(selectFromInventory(available, ['c', 'zzz'], undefined)).toEqual(['c']);
	});

	it('exclude 在 include 之后生效', () => {
		expect(selectFromInventory(available, '*', ['b'])).toEqual(['a', 'c']);
		expect(selectFromInventory(available, ['a', 'b'], ['b'])).toEqual(['a']);
	});
});

describe('findPairwiseOverlaps（不是「所有 profile 的交集」）', () => {
	it('三个 profile 中只有两个重叠也要报出来', () => {
		const result = findPairwiseOverlaps([
			{ name: 'p1', extensionNames: ['a', 'x'] },
			{ name: 'p2', extensionNames: ['b', 'x'] },
			{ name: 'p3', extensionNames: ['c'] },
		]);
		expect(result).toEqual([{ name: 'x', profiles: ['p1', 'p2'] }]);
	});

	it('无重叠时返回空', () => {
		expect(
			findPairwiseOverlaps([
				{ name: 'p1', extensionNames: ['a'] },
				{ name: 'p2', extensionNames: ['b'] },
			]),
		).toEqual([]);
	});
});
