/**
 * 项目归并与配置/登记表（票 02）
 *
 * 覆盖：噪声匹配（$TMPDIR 展开、前缀、glob）、三桶优先级（登记 > 噪声 > git > 未归组）、
 * worktree 合并到仓库根、桶占比、解析器缓存、用户层配置与登记表的读写（含坏数据回退）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	bucketRatios,
	classifyCwd,
	createRepoRootResolver,
	groupByProject,
	matchesNoise,
} from '../../../extensions/observability/pi-time-journal/derive/project.js';
import {
	NOISE_BUCKET,
	UNGROUPED_BUCKET,
} from '../../../extensions/observability/pi-time-journal/config/defaults.js';
import {
	loadUserConfig,
	userConfigFile,
	saveUserConfig,
} from '../../../extensions/observability/pi-time-journal/config/store.js';
import {
	loadRegistry,
	registryFile,
	saveRegistry,
} from '../../../extensions/observability/pi-time-journal/state/registry.js';

const PLUGIN = 'pi-time-journal';
const patterns = ['$TMPDIR', '/var/folders/', '/tmp/', '**/pi-clone-test-*'];

describe('matchesNoise', () => {
	it('展开 $TMPDIR 并做前缀匹配', () => {
		const env = { TMPDIR: '/var/folders/ab/T/' };
		expect(matchesNoise('/var/folders/ab/T/work', patterns, env)).toBe(true);
		expect(matchesNoise('/tmp/foo', patterns, env)).toBe(true);
		expect(matchesNoise('/Users/me/repo', patterns, env)).toBe(false);
	});

	it('支持 glob（** 与 *）', () => {
		expect(
			matchesNoise('/home/u/T/pi-clone-test-wt-1', patterns, { TMPDIR: '/home/u/T' }),
		).toBe(true);
		expect(matchesNoise('/repo/.pi/tmp/x', ['**/.pi/tmp/**'], {})).toBe(true);
		expect(matchesNoise('/repo/.pi/tmpx', ['**/.pi/tmp/**'], {})).toBe(false);
	});

	it('不做"包含即命中"的宽松匹配', () => {
		expect(matchesNoise('/Users/me/tmp-ish/repo', ['/tmp/'], {})).toBe(false);
	});
});

describe('classifyCwd', () => {
	const repoRootOf = createRepoRootResolver((cwd) => (cwd.startsWith('/repo') ? '/repo' : null));

	it('登记表优先于噪声与 git', () => {
		const got = classifyCwd('/var/folders/x/registered', {
			registry: [{ path: '/var/folders/x/registered', label: 'scratch' }],
			noisePatterns: patterns,
			repoRootOf,
			env: { TMPDIR: '/var/folders/x' },
		});
		expect(got).toEqual({ key: '/var/folders/x/registered', kind: 'named', label: 'scratch' });
	});

	it('登记父目录命中子目录（子目录继承 label）', () => {
		const got = classifyCwd('/data/proj/sub', {
			registry: [{ path: '/data/proj', label: 'data' }],
			noisePatterns: [],
			repoRootOf,
		});
		expect(got.kind).toBe('named');
		expect(got.label).toBe('data');
	});

	it('噪声 → __noise__；非 git → __ungrouped__；git → 仓库根', () => {
		expect(
			classifyCwd('/tmp/x', { noisePatterns: patterns, repoRootOf, env: { TMPDIR: '/tmp' } })
				.kind,
		).toBe('noise');
		expect(classifyCwd('/somewhere', { noisePatterns: patterns, repoRootOf }).kind).toBe(
			'ungrouped',
		);
		expect(classifyCwd('/repo/worktree/a', { noisePatterns: patterns, repoRootOf }).key).toBe(
			'/repo',
		);
	});
});

describe('groupByProject', () => {
	const repoRootOf = createRepoRootResolver((cwd) => {
		if (cwd.startsWith('/repo')) return '/repo';
		if (cwd.startsWith('/other')) return '/other';
		return null;
	});

	it('worktree 合并到仓库根，children 按活跃降序，桶排最后', () => {
		const groups = groupByProject(
			[
				{
					cwd: '/repo/worktrees/security',
					activeMinutes: 30,
					humanMinutes: 10,
					agentMinutes: 25,
				},
				{
					cwd: '/repo/worktrees/tool',
					activeMinutes: 50,
					humanMinutes: 5,
					agentMinutes: 48,
				},
				{ cwd: '/tmp/junk', activeMinutes: 999, humanMinutes: 0, agentMinutes: 0 },
				{ cwd: '/nowhere', activeMinutes: 7, humanMinutes: 7, agentMinutes: 0 },
			],
			{ noisePatterns: patterns, repoRootOf, env: { TMPDIR: '/tmp' } },
		);

		expect(groups.map((g) => g.kind)).toEqual(['named', 'noise', 'ungrouped']);
		const repo = groups[0];
		expect(repo.key).toBe('/repo');
		expect(repo.activeMinutes).toBe(80);
		expect(repo.children.map((c) => c.cwd)).toEqual([
			'/repo/worktrees/tool',
			'/repo/worktrees/security',
		]);
		expect(groups[1].key).toBe(NOISE_BUCKET);
		expect(groups[2].key).toBe(UNGROUPED_BUCKET);
	});

	it('桶占比按活跃分钟计（桶自己也进分母）', () => {
		const groups = groupByProject(
			[
				{ cwd: '/repo/a', activeMinutes: 80, humanMinutes: 0, agentMinutes: 80 },
				{ cwd: '/tmp/x', activeMinutes: 15, humanMinutes: 0, agentMinutes: 0 },
				{ cwd: '/nowhere', activeMinutes: 5, humanMinutes: 0, agentMinutes: 0 },
			],
			{ noisePatterns: patterns, repoRootOf, env: { TMPDIR: '/tmp' } },
		);
		const r = bucketRatios(groups);
		expect(r.totalMinutes).toBe(100);
		expect(r.noiseRatio).toBeCloseTo(0.15, 5);
		expect(r.ungroupedRatio).toBeCloseTo(0.05, 5);
	});
});

describe('createRepoRootResolver', () => {
	it('同一 cwd 只解析一次（缓存）', () => {
		let calls = 0;
		const resolve = createRepoRootResolver(() => {
			calls++;
			return '/repo';
		});
		expect(resolve('/repo/a')).toBe('/repo');
		expect(resolve('/repo/a')).toBe('/repo');
		expect(calls).toBe(1);
	});
});

describe('用户层配置与登记表', () => {
	let home: string;

	beforeEach(() => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'pitj-home-'));
	});
	afterEach(() => {
		fs.rmSync(home, { recursive: true, force: true });
	});

	it('缺文件时用默认值；写入后可读回并深合并', () => {
		expect(loadUserConfig(PLUGIN, home).gaps.humanMinutes).toBe(10);

		const cfg = loadUserConfig(PLUGIN, home);
		cfg.gaps.humanMinutes = 15;
		saveUserConfig(PLUGIN, cfg, home);

		expect(fs.existsSync(userConfigFile(PLUGIN, home))).toBe(true);
		expect(loadUserConfig(PLUGIN, home).gaps.humanMinutes).toBe(15);
		// 未覆盖的字段保留默认
		expect(loadUserConfig(PLUGIN, home).gaps.agentSeconds).toBe(60);
	});

	it('坏 JSON / 非对象回退默认值而不抛', () => {
		const file = userConfigFile(PLUGIN, home);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, '[1,2,3]');
		expect(loadUserConfig(PLUGIN, home).idleSuspectMinutes).toBe(5);
		fs.writeFileSync(file, 'not json');
		expect(loadUserConfig(PLUGIN, home).idleSuspectMinutes).toBe(5);
	});

	it('登记表：写回后可读，坏条目被丢弃', () => {
		expect(loadRegistry(PLUGIN, home).nonGit).toEqual([]);
		saveRegistry(PLUGIN, { nonGit: [{ path: '/data/a', label: 'A' }] }, home);
		expect(loadRegistry(PLUGIN, home).nonGit).toEqual([{ path: '/data/a', label: 'A' }]);

		fs.writeFileSync(
			registryFile(PLUGIN, home),
			JSON.stringify({ nonGit: [{ path: '/ok', label: '' }, { nope: 1 }, 'x'] }),
		);
		expect(loadRegistry(PLUGIN, home).nonGit).toEqual([{ path: '/ok', label: '/ok' }]);
	});
});
