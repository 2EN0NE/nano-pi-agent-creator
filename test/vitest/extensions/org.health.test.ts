/**
 * 配置自愈（ticket 03 / ADR-0158 D2）。
 *
 * 钉住的事：判据逐条可触发（ADR-0158 D2 的七条 + `D1` 要求由 D2 报缺的「派活策略」）；
 * 补全后**同一行必须消失**（这是本机制唯一的验收判据）；
 * 健康时 `renderHealthLine` 返回 null（不是空串——空串会在简报里留一行空白）。
 */
import { describe, it, expect } from 'vitest';
import {
	collectHealth,
	renderHealthLine,
	renderHealthReport,
	advisorModelConfigured,
	type HealthInput,
} from '../../../extensions/auto/org/health.js';
import type { MemberPresence } from '../../../extensions/auto/org/presence.js';
import type { OrgFile } from '../../../extensions/auto/org/types.js';

function org(over: Partial<OrgFile> = {}): OrgFile {
	return {
		schemaVersion: 1,
		name: 'dev-team',
		chiefName: 'chief',
		createdAt: '2026-12-12T00:00:00.000Z',
		updatedAt: '2026-12-12T00:00:00.000Z',
		members: [
			{
				name: 'chief',
				dir: '/w/chief',
				role: 'chief',
				manifest: { description: '定方向' },
				tags: ['decision-record'],
				joinedAt: '2026-12-12T00:00:00.000Z',
			},
			{
				name: 'worker-a',
				dir: '/w/worker-a',
				role: 'member',
				manifest: { description: '写解析器' },
				tags: ['ipo-research'],
				joinedAt: '2026-12-12T00:00:00.000Z',
			},
		],
		settings: {
			dispatchAdvisor: { tags: [{ id: 'decision-record', label: '决策记录' }] },
			chiefPolicy: '需要别人地盘的凭据才能做的事，一律派',
		},
		...over,
	};
}

function input(over: Partial<HealthInput> = {}): HealthInput {
	return {
		org: org(),
		advisor: {
			tagClassify: 'observe',
			memberRoute: 'observe',
			provider: 'typesafe',
			id: 'jev-latest',
		},
		dirExists: () => true,
		...over,
	};
}

const ids = (i: HealthInput) => collectHealth(i).map((f) => f.id);

describe('判据（ADR-0158 D2 七条 + D1 的「策略缺失」）', () => {
	it('健康时一条都不报，且告知行为 null（不是空串）', () => {
		const i = input();
		expect(collectHealth(i)).toEqual([]);
		expect(renderHealthLine(collectHealth(i))).toBeNull();
	});

	it('未选判定模型 → advisor-no-model（provider 与 id 必须同时给出）', () => {
		expect(
			ids(input({ advisor: { tagClassify: 'observe', memberRoute: 'observe' } })),
		).toContain('advisor-no-model');
		expect(advisorModelConfigured({ provider: 'typesafe' })).toBe(false);
		expect(advisorModelConfigured({ provider: 'typesafe', id: 'jev-latest' })).toBe(true);
	});

	it('顾问两级都关 → 不报「未选模型」（不启用不是配置缺失）', () => {
		expect(ids(input({ advisor: { tagClassify: 'off', memberRoute: 'off' } }))).not.toContain(
			'advisor-no-model',
		);
	});

	it('词表为空 → advisor-no-vocab', () => {
		expect(ids(input({ org: org({ settings: {} }) }))).toContain('advisor-no-vocab');
	});

	it('有词表但有成员没打标签 → members-untagged', () => {
		const o = org();
		o.members[1].tags = [];
		expect(ids(input({ org: o }))).toContain('members-untagged');
	});

	it('未写派活策略 → policy-missing（ADR-0158 D1「空值由 D2 报缺」）', () => {
		const o = org();
		delete o.settings?.chiefPolicy;
		expect(ids(input({ org: o }))).toContain('policy-missing');
		// 只有空白也算缺：策略是自由文本，org 只判 trim 非空（D1 不许解析语义）
		expect(ids(input({ org: org({ settings: { chiefPolicy: '   ' } }) }))).toContain(
			'policy-missing',
		);
	});

	it('成员缺简介 → members-no-profile', () => {
		const o = org();
		o.members[1].manifest = {};
		expect(ids(input({ org: o }))).toContain('members-no-profile');
	});

	it('注册目录失效 → members-dir-missing（与「睡眠」区分开）', () => {
		expect(ids(input({ dirExists: (d) => d !== '/w/worker-a' }))).toContain(
			'members-dir-missing',
		);
	});

	it('进程在但 socket 不通 → members-unreachable（典型：没开 --session-control）', () => {
		const presences = new Map<string, MemberPresence>([
			[
				'worker-a',
				{
					state: 'sleeping',
					runtime: { pid: 1, socketPath: '/s/x.sock' } as MemberPresence['runtime'],
					socketAlive: false,
					pidAlive: true,
				},
			],
		]);
		expect(ids(input({ presences }))).toContain('members-unreachable');
	});

	it('持久离岗 → duty-off-persisted', () => {
		expect(ids(input({ dutyIntent: 'off' }))).toContain('duty-off-persisted');
	});

	it('持久在岗不报（只有 off 才需要人看一眼）', () => {
		expect(ids(input({ dutyIntent: 'on' }))).toEqual([]);
	});

	it('持久离岗只进 `/org health` 列表，不进每轮告知行（ADR-0158 D2 例外）', () => {
		const findings = collectHealth(input({ dutyIntent: 'off' }));
		// 报告里有它（人主动查时看得到）
		expect(renderHealthReport('dev-team', findings)).toContain('持久离岗');
		// 每轮那行里没有它：持久离岗是正当状态，把它写成每日缺陷会让人学会无视整行
		expect(renderHealthLine(findings)).toBeNull();
	});
});

describe('告知行与报告', () => {
	it('顾问本轮的 fail-open 原因与配置项压在同一行（但仍是同一条通道）', () => {
		const findings = collectHealth(input({ dirExists: () => false }));
		const line = renderHealthLine(findings, ['派活顾问未生效（未选择判定模型）']);
		expect(line).toContain('配置不足：');
		expect(line).toContain('派活顾问未生效');
	});

	it('告知行把多项压成一行，并指路 /org health', () => {
		const line = renderHealthLine(collectHealth(input({ dirExists: () => false })));
		expect(line).toContain('配置不足：');
		expect(line).toContain('/org health');
		expect(line?.includes('\n')).toBe(false);
	});

	it('报告逐条给**补全动作**（不是错误码），健康时明说通过', () => {
		const report = renderHealthReport(
			'dev-team',
			collectHealth(input({ dirExists: () => false })),
		);
		expect(report).toContain('注册目录已不存在');
		expect(report).toContain('→');
		expect(renderHealthReport('dev-team', [])).toContain('配置健康');
	});
});
