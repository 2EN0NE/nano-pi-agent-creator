/**
 * 领地判定与越界软拦（ticket 10/12 / ADR-0157 D1/D2）。
 *
 * 钉住的事：**宁可漏报绝不误报**——命中会 block 一次工具调用，误报直接把负责人卡死。
 * 所以这里把"盲区"也写成断言：相对路径、变量、子 shell 一律**不许**命中。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	blockReason,
	isInside,
	literalPathsFromToolCall,
	matchTerritory,
	otherTerritories,
	parseTerritoryOverride,
	renderTerritoryLine,
	TERRITORY_OVERRIDE_COMMAND,
} from '../../../extensions/auto/org/territory.js';
import type { OrgFile } from '../../../extensions/auto/org/types.js';

let root = '';

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'org-terr-'));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function orgWith(dirs: { name: string; dir: string }[]): OrgFile {
	return {
		schemaVersion: 1,
		name: 'dev-team',
		createdAt: '2026-12-12T00:00:00.000Z',
		updatedAt: '2026-12-12T00:00:00.000Z',
		members: dirs.map((d) => ({
			name: d.name,
			dir: d.dir,
			role: d.name === 'chief' ? 'chief' : 'member',
			manifest: {},
			joinedAt: '2026-12-12T00:00:00.000Z',
		})),
	};
}

describe('literalPathsFromToolCall：只认字面绝对路径', () => {
	it('bash 的 `cd /abs` 被认出来（含引号形式）', () => {
		expect(literalPathsFromToolCall('bash', { command: 'cd /w/assay && ls' })).toEqual([
			'/w/assay',
		]);
		expect(literalPathsFromToolCall('bash', { command: 'cd "/w/assay" && ls' })).toEqual([
			'/w/assay',
		]);
		expect(literalPathsFromToolCall('bash', { command: 'true && cd /w/x; ls' })).toEqual([
			'/w/x',
		]);
	});

	it('盲区：相对路径 / 变量 / 子 shell 一律不认（宁可漏报）', () => {
		expect(literalPathsFromToolCall('bash', { command: 'cd assay-workspace && ls' })).toEqual(
			[],
		);
		expect(literalPathsFromToolCall('bash', { command: 'cd $OTHER && ls' })).toEqual([]);
		expect(literalPathsFromToolCall('bash', { command: 'cat /w/assay/x' })).toEqual([]); // 不解析非 cd 的参数
		expect(literalPathsFromToolCall('bash', { command: 'cd "$(pwd)/../x" && ls' })).toEqual([]);
	});

	it('read/write 的 path 字段是绝对路径时被认出', () => {
		expect(literalPathsFromToolCall('read', { path: '/w/assay/a.md' })).toEqual([
			'/w/assay/a.md',
		]);
		expect(literalPathsFromToolCall('read', { path: 'a.md' })).toEqual([]);
	});
});

describe('领地集合：自己的目录不算越界', () => {
	it('otherTerritories 排除自己，并合并 pi.agent.json 的 territory', async () => {
		const chief = join(root, 'chief');
		const worker = join(root, 'worker');
		const ext = join(root, 'product-repo');
		for (const d of [chief, worker, ext]) mkdirSync(d, { recursive: true });
		writeFileSync(
			join(worker, 'pi.agent.json'),
			JSON.stringify({ name: 'worker-a', territory: [ext, 'relative/x'] }),
			'utf8',
		);
		const org = orgWith([
			{ name: 'chief', dir: chief },
			{ name: 'worker-a', dir: worker },
		]);
		const got = await otherTerritories(org, 'chief');
		expect(got).toHaveLength(1);
		expect(got[0].member).toBe('worker-a');
		expect(got[0].dirs).toEqual([worker, ext]); // 相对路径被 manifest 层丢掉
	});

	// ADR-0157 D1 末条「只在双方都在岗时生效」——在岗是**时刻事实**，必须等命中那一刻再判。
	// 本函数只吐「目录事实」，**不**按在岗过滤：集合会被会话缓存，在采集时过滤会把在岗状态
	// 钉在采集那一刻（主人随后休眠仍被拦；采集后才上岗的成员永不入账）。
	it('不按在岗过滤：休眠中的成员同样入账（在岗判定留到命中点）', async () => {
		const chief = join(root, 'chief');
		const awake = join(root, 'awake');
		const asleep = join(root, 'asleep');
		for (const d of [chief, awake, asleep]) mkdirSync(d, { recursive: true });
		const org = orgWith([
			{ name: 'chief', dir: chief },
			{ name: 'awake', dir: awake },
			{ name: 'asleep', dir: asleep },
		]);
		const got = await otherTerritories(org, 'chief');
		expect(got.map((t) => t.member)).toEqual(['awake', 'asleep']);
	});
});

describe('命中的边界必须对齐到目录分隔符', () => {
	const terr = [{ member: 'worker-a', dirs: ['/w/assay'] }];

	it('/w/assay 与其子路径命中', () => {
		expect(matchTerritory(['/w/assay'], terr)?.member).toBe('worker-a');
		expect(matchTerritory(['/w/assay/docs/a.md'], terr)?.member).toBe('worker-a');
	});

	it('前缀相同但不同目录（/w/assay-2）不命中', () => {
		expect(matchTerritory(['/w/assay-2/x'], terr)).toBeNull();
		expect(isInside('/w/assay-2', '/w/assay')).toBe(false);
	});
});

describe('出口：echo territory_override: <理由>（理由必填）', () => {
	it('带理由才算表态', () => {
		expect(parseTerritoryOverride('echo territory_override: 这是只读查询')).toBe(
			'这是只读查询',
		);
		expect(parseTerritoryOverride(`echo '${'territory_override: 顺手看一眼'}'`)).toBe(
			'顺手看一眼',
		);
	});

	it('空理由不算（空话不构成可审计的意图）', () => {
		expect(parseTerritoryOverride('echo territory_override:')).toBeNull();
		expect(parseTerritoryOverride('echo territory_override:   ')).toBeNull();
	});

	it('别的 echo 不算', () => {
		expect(parseTerritoryOverride('echo hello')).toBeNull();
	});

	// ADR-0157 D2：表态的**唯一形态**是「一条 echo」；夹带其它命令的同名文本不解除拦截。
	it('复合命令不算表态（串行 / 管道 / 重定向 / 命令替换一律拒）', () => {
		for (const cmd of [
			'echo territory_override: 自己看 && rm -rf /w/assay',
			'echo territory_override: 自己看; cd /w/assay',
			'echo territory_override: 自己看 | tee /tmp/x',
			'echo territory_override: 自己看 > /tmp/x',
			'echo territory_override: 自己看 $(rm -rf /w)',
			'echo territory_override: 自己看 `rm -rf /w`',
		]) {
			expect(parseTerritoryOverride(cmd), cmd).toBeNull();
		}
	});
});

describe('文案', () => {
	it('block.reason 同时给出派活与表态两条出路', () => {
		const reason = blockReason({ member: 'worker-a', dir: '/w/assay', path: '/w/assay' });
		expect(reason).toContain('dispatch_task');
		expect(reason).toContain(TERRITORY_OVERRIDE_COMMAND);
	});

	it('简报行只在有命中时出现', () => {
		expect(renderTerritoryLine(null)).toBeNull();
		expect(
			renderTerritoryLine({ member: 'worker-a', dir: '/w/assay', path: '/w/assay' }),
		).toContain('worker-a');
	});
});
