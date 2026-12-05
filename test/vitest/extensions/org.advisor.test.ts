/**
 * 派活顾问（ADR-0132）—— 判定编排、提醒文案、审计与降级。
 *
 * 口径：本模块是纯编排，注入一个假分类器端口即可把每条分支测到；真实判定模型的
 * 可用性/凭证问题属 `pi-classifier-doctor` 的领域，不在这里用真模型（会让测试依赖网络与余额）。
 *
 * 多 org（D3「多 org 归属」）：候选是**全部所属 org 的并集**，一次消息只判一轮（最多两次调用），
 * 命中的 org 各出一条提醒与一条审计；未命中时逐 org 各记一条 `no-match`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { logger } = vi.hoisted(() => ({
	logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@zenone/pi-logger', () => ({ createLogger: () => logger }));

import {
	decideAdvice,
	finalizeAdvice,
	memberCriteria,
	resolveAdvisorSettings,
	smokeAdvisor,
	tagCriteria,
	type AdvisorEntryDraft,
	type AdvisorInput,
	type AdvisorMemberView,
	type AdvisorOrgView,
	type ClassifierPort,
	type ClassifierResponse,
} from '../../../extensions/auto/org/advisor.js';
import {
	appendAuditEntry,
	getAuditHealth,
	listAuditFiles,
	readRecentAudit,
	resetAuditHealth,
	resetAuditStore,
} from '../../../extensions/auto/org/advisor-audit.js';
import {
	createOrg,
	joinOrg,
	readOrg,
	setAdvisorTags,
	setMemberTags,
} from '../../../extensions/auto/org/orgstore.js';

const ORG = 'dev-team';
let root = '';

function members(over: Partial<AdvisorMemberView>[] = []): AdvisorMemberView[] {
	const base: AdvisorMemberView[] = [
		{
			name: 'chief',
			role: 'chief',
			description: '定方向、派活、验收',
			tags: [],
			presence: 'idle',
		},
		{
			name: 'notes',
			role: 'member',
			description: 'obsidian 笔记检索与整理',
			tags: ['notes'],
			presence: 'sleeping',
		},
		{ name: 'web', role: 'member', description: '网页抓取与调研', tags: [], presence: 'idle' },
	];
	return base.map((m, i) => ({ ...m, ...(over[i] ?? {}) }));
}

/** 一个所属 org 的判定视图 */
function orgView(over: Partial<AdvisorOrgView> = {}): AdvisorOrgView {
	return {
		org: ORG,
		member: 'chief',
		tags: [
			{ id: 'notes', label: '笔记检索' },
			{ id: 'research', label: '外部调研' },
		],
		members: members(),
		autoWake: true,
		...over,
	};
}

/** 假端口：固定返回一个模型 + 按队列给出每一级判定的答案 */
interface FakeAnswer {
	choice?: string;
	p?: number;
	error?: string;
}
function fakePort(
	model: { provider?: string; id?: string; error?: string } = {
		provider: 'typesafe',
		id: 'jev-latest',
	},
	answers: FakeAnswer[] = [],
	opts: { hang?: boolean; throwOnce?: string } = {},
): ClassifierPort & { calls: number; payloads: { state: Record<string, unknown> }[] } {
	let i = 0;
	const port = {
		calls: 0,
		payloads: [] as { state: Record<string, unknown> }[],
		async pick() {
			if (model.error) return { error: model.error };
			return { provider: model.provider ?? 'typesafe', id: model.id ?? 'jev-latest' };
		},
		async classify(
			_model: unknown,
			payload: { state: Record<string, unknown> },
		): Promise<ClassifierResponse> {
			port.calls++;
			port.payloads.push(payload);
			if (opts.throwOnce) throw new Error(opts.throwOnce);
			if (opts.hang) return new Promise<ClassifierResponse>(() => undefined);
			const a = answers[i++] ?? { choice: 'none', p: 0.9 };
			if (a.error) return { stopReason: 'error', errorMessage: a.error };
			return {
				stopReason: 'stop',
				answers: {
					scope: {
						type: 'choice',
						choice: a.choice,
						probabilities:
							a.choice === undefined || a.p === undefined
								? undefined
								: { [a.choice]: a.p },
					},
				},
			};
		},
	};
	return port as ClassifierPort & {
		calls: number;
		payloads: { state: Record<string, unknown> }[];
	};
}

/** 两级都提醒、阈值 0.6 的插件配置（档位/阈值是**本机偏好**，不进 org.json；D3） */
const REMIND_BOTH = resolveAdvisorSettings({
	tagClassify: 'remind',
	memberRoute: 'remind',
	minConfidence: 0.6,
});

function baseInput(over: Partial<AdvisorInput> = {}): AdvisorInput {
	return {
		text: '我 obsidian 里最近写的是什么',
		onDuty: true,
		isChief: true,
		unavailableTools: [],
		orgs: [orgView()],
		settings: REMIND_BOTH,
		port: fakePort(undefined, [{ choice: `${ORG}:notes`, p: 0.82 }]),
		levelBudgetMs: 50,
		...over,
	};
}

/** 单 org 断言便利：entry / reminder */
const entryOf = (out: { entries: AdvisorEntryDraft[] }) => out.entries[0]!;
const reminderOf = (out: { reminders: string[] }) => out.reminders[0];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'org-advisor-'));
	process.env.ORG_ROOT = root;
	resetAuditStore(root);
	resetAuditHealth();
	for (const l of ['info', 'warn', 'error', 'debug'] as const) logger[l].mockClear();
});

afterEach(() => {
	delete process.env.ORG_ROOT;
	resetAuditStore();
	rmSync(root, { recursive: true, force: true });
});

describe('门槛（ADR-0132 D4）', () => {
	it.each([
		[{ onDuty: false }, 'skip:off-duty'],
		[{ isChief: false }, 'skip:not-chief'],
		[{ text: '<sender_info> 来自 worker 的消息' }, 'skip:member-message'],
		[{ text: '/org tasks' }, 'skip:slash'],
		[{ text: '   ' }, 'skip:empty'],
		// 流式插话不判（会挡当前这一轮），但必须留痕——否则这类人类消息永远无法回答「为什么没提醒」
		[{ steer: true }, 'skip:steer'],
	] as [Partial<AdvisorInput>, string][])('跳过：%o → %s', async (over, reason) => {
		const out = await decideAdvice(baseInput(over));
		expect(entryOf(out).gate).toBe(reason);
		expect(entryOf(out).action).toBe('gate-skip');
		expect(reminderOf(out)).toBeUndefined();
	});

	it('多 org：被挡下时逐 org 各一条（D8「逐 org 可查」）', async () => {
		const out = await decideAdvice(
			baseInput({ text: '/org tasks', orgs: [orgView(), orgView({ org: 'team-b' })] }),
		);
		expect(out.entries.map((e) => e.org)).toEqual([ORG, 'team-b']);
		expect(out.entries.every((e) => e.action === 'gate-skip')).toBe(true);
	});
});

describe('能力受限 → 按 D7 分层降级', () => {
	it('派活链路断了（缺 dispatch_task）→ 不提醒，审计记 degraded: tools-masked', async () => {
		const out = await decideAdvice(baseInput({ unavailableTools: ['dispatch_task'] }));
		expect(reminderOf(out)).toBeUndefined();
		expect(entryOf(out).action).toBe('degraded');
		expect(entryOf(out).reason).toContain('degraded: tools-masked');
		expect(entryOf(out).reason).toContain('dispatch_task');
	});

	it('缺 org_report / org_review 同样降级（链路不完整就没法收交付/验收）', async () => {
		for (const t of ['org_report', 'org_review']) {
			const out = await decideAdvice(baseInput({ unavailableTools: [t] }));
			expect(entryOf(out).action).toBe('degraded');
		}
	});

	it('**只**缺 org_wake → 照常提醒，并追一句「无法自动唤醒」；审计无 degraded', async () => {
		const out = await decideAdvice(baseInput({ unavailableTools: ['org_wake'] }));
		expect(entryOf(out).action).toBe('remind');
		expect(reminderOf(out)).toContain('无法自动唤醒');
		expect(entryOf(out).reason ?? '').not.toContain('tools-masked');
	});

	it('缺其他工具（org_fleet / org_abort …）不降级、也不加唤醒说明', async () => {
		const out = await decideAdvice(baseInput({ unavailableTools: ['org_fleet', 'org_abort'] }));
		expect(entryOf(out).action).toBe('remind');
		expect(reminderOf(out)).not.toContain('无法自动唤醒');
	});
});

describe('两级编排（ADR-0132 D2）', () => {
	it('标签命中且有承接者：只调一次判定，提醒里列出全部候选 + 在岗/唤醒后果', async () => {
		const port = fakePort(undefined, [{ choice: `${ORG}:notes`, p: 0.82 }]);
		const out = await decideAdvice(baseInput({ port }));
		expect(port.calls).toBe(1);
		expect(entryOf(out).action).toBe('remind');
		expect(entryOf(out).tag).toBe('notes');
		expect(entryOf(out).candidates).toEqual(['notes']);
		expect(reminderOf(out)).toContain('笔记检索');
		expect(reminderOf(out)).toContain('派活会自动唤醒');
		expect(reminderOf(out)).toContain('派给谁由你决定');
	});

	it('autoWake 关：睡眠候选要说明「派过去只进收件箱」', async () => {
		const out = await decideAdvice(baseInput({ orgs: [orgView({ autoWake: false })] }));
		expect(reminderOf(out)).toContain('只进收件箱');
	});

	it('低于阈值：动作降为 observe 且记原因，不打扰', async () => {
		const port = fakePort(undefined, [{ choice: `${ORG}:notes`, p: 0.31 }]);
		const out = await decideAdvice(baseInput({ port }));
		expect(entryOf(out).action).toBe('observe');
		expect(entryOf(out).reason).toBe('below-min-confidence');
		expect(reminderOf(out)).toBeUndefined();
	});

	it('标签命中但没人被标记 → 落二级路由（会调第二次判定）', async () => {
		const port = fakePort(undefined, [
			{ choice: `${ORG}:research`, p: 0.7 }, // ①命中 research，但没人标它
			{ choice: `${ORG}/web`, p: 0.66 }, // ②按介绍路由到 web
		]);
		const out = await decideAdvice(baseInput({ port }));
		expect(port.calls).toBe(2);
		expect(entryOf(out).levels?.route?.picked).toBe(`${ORG}/web`);
		expect(entryOf(out).action).toBe('remind');
		expect(reminderOf(out)).toContain('按成员介绍判断');
		expect(reminderOf(out)).toContain('web');
	});

	it('标签落到「无」→ 二级路由', async () => {
		const port = fakePort(undefined, [
			{ choice: 'none', p: 0.9 },
			{ choice: `${ORG}/web`, p: 0.71 },
		]);
		const out = await decideAdvice(baseInput({ port }));
		expect(entryOf(out).levels?.tag?.picked).toBe('none');
		expect(entryOf(out).candidates).toEqual(['web']);
	});

	it('总控阻断路由不会产生无匹配提醒，标签命中仍有效', async () => {
		const blocked = fakePort(undefined, [{ choice: 'none', p: 0.9 }]);
		const out = await decideAdvice(baseInput({ port: blocked, memberRouteToken: () => null }));
		expect(blocked.calls).toBe(1);
		expect(entryOf(out).reason).toBe('member-route-disabled-or-unreadable');
		expect(out.reminders).toEqual([]);
		const tagged = fakePort(undefined, [{ choice: `${ORG}:notes`, p: 0.9 }]);
		const hit = await decideAdvice(baseInput({ port: tagged, memberRouteToken: () => null }));
		expect(tagged.calls).toBe(1);
		expect(hit.reminders).toHaveLength(1);
		expect(finalizeAdvice(hit, () => 'different')).toBe(hit);
	});

	it.each([`${ORG}/web`, 'none'])('注入前重新检查已返回的成员路由 %s', async (choice) => {
		const settings = resolveAdvisorSettings({ tagClassify: 'off', memberRoute: 'remind' });
		const port = fakePort(undefined, [{ choice, p: 0.9 }]);
		const out = await decideAdvice(
			baseInput({ settings, port, memberRouteToken: () => 'before' }),
		);
		expect(out.reminders).toHaveLength(1);
		expect(finalizeAdvice(out, () => 'before')).toBe(out);
		const invalidated = finalizeAdvice(out, () => 'after');
		expect(invalidated.reminders).toEqual([]);
		expect(entryOf(invalidated)).toMatchObject({
			action: 'off',
			candidates: [],
			reason: 'member-route-ui-decision-result-invalidated',
		});
	});

	it('只有成员路由把发送前代际检查传给分类端口', async () => {
		let token = 'before';
		const port = fakePort(undefined, [{ choice: 'none', p: 0.9 }]);
		const classify = port.classify.bind(port);
		const checks: (boolean | undefined)[] = [];
		port.classify = async (model, payload, opts) => {
			if (port.calls === 0) {
				checks.push(opts.canRequest?.());
				return classify(model, payload, opts);
			}
			await Promise.resolve();
			token = 'after';
			checks.push(opts.canRequest?.());
			return { stopReason: 'error', errorMessage: 'request cancelled before send' };
		};
		const out = await decideAdvice(baseInput({ port, memberRouteToken: () => token }));
		expect(checks).toEqual([undefined, false]);
		expect(port.calls).toBe(1);
		expect(entryOf(out).reason).toBe('member-route-ui-decision-result-invalidated');
		expect(out.reminders).toEqual([]);
	});

	it('成员路由返回前代际变化，旧结果不能触发任何建议', async () => {
		const settings = resolveAdvisorSettings({ tagClassify: 'off', memberRoute: 'remind' });
		const port = fakePort(undefined, [{ choice: `${ORG}/web`, p: 0.8 }]);
		const classify = port.classify.bind(port);
		let token = 'before';
		port.classify = async (...args) => {
			const answer = await classify(...args);
			token = 'after';
			return answer;
		};
		const out = await decideAdvice(
			baseInput({ settings, port, memberRouteToken: () => token }),
		);
		expect(entryOf(out).reason).toBe('member-route-ui-decision-result-invalidated');
		expect(out.reminders).toEqual([]);
	});

	it('两级都落空 + remind 档 → 必须给「无匹配」提醒（D5 不得沉默）', async () => {
		const port = fakePort(undefined, [
			{ choice: 'none', p: 0.9 },
			{ choice: 'none', p: 0.8 },
		]);
		const out = await decideAdvice(baseInput({ port }));
		expect(entryOf(out).action).toBe('no-match');
		expect(reminderOf(out)).toContain('无匹配');
	});

	it('两级都落空 + observe 档 → 只留痕，不出提醒（D5）', async () => {
		const port = fakePort(undefined, [
			{ choice: 'none', p: 0.9 },
			{ choice: 'none', p: 0.8 },
		]);
		const settings = resolveAdvisorSettings({ tagClassify: 'observe', memberRoute: 'observe' });
		const out = await decideAdvice(baseInput({ port, settings }));
		expect(entryOf(out).action).toBe('no-match');
		expect(reminderOf(out)).toBeUndefined();
	});

	it('标签档关、路由档提醒：直接从二级起步', async () => {
		const settings = resolveAdvisorSettings({ tagClassify: 'off', memberRoute: 'remind' });
		const port = fakePort(undefined, [{ choice: `${ORG}/web`, p: 0.8 }]);
		const out = await decideAdvice(baseInput({ settings, port }));
		expect(entryOf(out).levels?.tag).toBeUndefined();
		expect(entryOf(out).levels?.route?.picked).toBe(`${ORG}/web`);
		expect(entryOf(out).action).toBe('remind');
	});

	it('两级都关：直接放弃（不调判定）', async () => {
		const settings = resolveAdvisorSettings({ tagClassify: 'off', memberRoute: 'off' });
		const port = fakePort();
		const out = await decideAdvice(baseInput({ settings, port }));
		expect(port.calls).toBe(0);
		expect(entryOf(out).action).toBe('off');
	});
});

describe('多 org 归属（ADR-0132 D3）：候选并集、一次判定', () => {
	const orgB = orgView({
		org: 'team-b',
		member: 'chief-b',
		tags: [{ id: 'design', label: '视觉设计' }],
		members: [
			{ name: 'chief-b', role: 'chief', description: '定方向', tags: [], presence: 'idle' },
			{
				name: 'pixel',
				role: 'member',
				description: '画界面',
				tags: ['design'],
				presence: 'idle',
			},
		],
		autoWake: false,
	});

	it('命中 B 的标签 → 只调一次判定，只记 B 的那条提醒与审计', async () => {
		const port = fakePort(undefined, [{ choice: 'team-b:design', p: 0.77 }]);
		const out = await decideAdvice(baseInput({ port, orgs: [orgView(), orgB] }));
		expect(port.calls).toBe(1);
		expect(out.entries).toHaveLength(1);
		expect(out.entries[0]?.org).toBe('team-b');
		expect(out.entries[0]?.candidates).toEqual(['pixel']);
		expect(out.reminders[0]).toContain('team-b');
	});

	it('候选集是并集：两家的标签都在题面里，且带来源前缀去歧', async () => {
		const views = [orgView(), orgB];
		expect(Object.keys(tagCriteria(views))).toEqual([
			`${ORG}:notes`,
			`${ORG}:research`,
			'team-b:design',
			'none',
		]);
		// 单 org 时不加来源后缀（避免无谓噪音）
		expect(tagCriteria([orgView()])[`${ORG}:notes`]).toBe('笔记检索');
		expect(tagCriteria(views)['team-b:design']).toBe('视觉设计（team-b）');
	});

	it('org 名含冒号（合法名）也能把候选键解回正确的 org：不静默判成「无命中」', async () => {
		const weird = orgView({
			org: 'team:b',
			member: 'chief-b',
			tags: [{ id: 'design', label: '视觉设计' }],
			members: [
				{
					name: 'chief-b',
					role: 'chief',
					description: '定方向',
					tags: [],
					presence: 'idle',
				},
				{
					name: 'pixel',
					role: 'member',
					description: '画界面',
					tags: ['design'],
					presence: 'idle',
				},
			],
		});
		const port = fakePort(undefined, [{ choice: 'team:b:design', p: 0.8 }]);
		const views = [orgView(), weird];
		const out = await decideAdvice(baseInput({ port, orgs: views }));
		expect(out.entries[0]?.org).toBe('team:b');
		expect(out.entries[0]?.tag).toBe('design');
	});

	it('两级都落空时逐 org 各记一条 no-match（谁的日志都能回答「为什么没提醒」）', async () => {
		const port = fakePort(undefined, [
			{ choice: 'none', p: 0.9 },
			{ choice: 'none', p: 0.8 },
		]);
		const out = await decideAdvice(baseInput({ port, orgs: [orgView(), orgB] }));
		expect(out.entries.map((e) => e.org)).toEqual([ORG, 'team-b']);
		expect(out.reminders).toHaveLength(1); // 一条无匹配提醒，不按 org 重复
	});
});

describe('fail-open（ADR-0132 D4）', () => {
	it('无可用判定模型：不提醒，记原因', async () => {
		const port = fakePort({ error: '无凭证：typesafe' });
		const out = await decideAdvice(baseInput({ port }));
		expect(entryOf(out).action).toBe('fail-open');
		expect(entryOf(out).reason).toContain('no-classifier');
		expect(reminderOf(out)).toBeUndefined();
	});

	it('判定超时：放弃本轮提醒并记 timeout', async () => {
		const port = fakePort(undefined, [], { hang: true });
		const out = await decideAdvice(baseInput({ port, levelBudgetMs: 10 }));
		expect(entryOf(out).action).toBe('fail-open');
		expect(entryOf(out).reason).toContain('timeout');
	});

	it('端口抛错（不是 stopReason:error）：仍 fail-open 并留痕，不冒泡', async () => {
		const port = fakePort(undefined, [], { throwOnce: 'ECONNRESET' });
		const out = await decideAdvice(baseInput({ port }));
		expect(entryOf(out).action).toBe('fail-open');
		expect(entryOf(out).reason).toContain('端口异常');
		expect(entryOf(out).reason).toContain('ECONNRESET');
	});

	it('总预算用尽 → 第二级不再发起，直接 fail-open（D4：两级共享 4s）', async () => {
		// 第一级就用掉全部预算（levelBudget=totalBudget=10ms），第二级应因剩余 0 而放弃
		const port = fakePort(undefined, [{ choice: 'none', p: 0.9 }], { hang: true });
		const out = await decideAdvice(baseInput({ port, levelBudgetMs: 10, totalBudgetMs: 10 }));
		expect(port.calls).toBe(1);
		expect(entryOf(out).action).toBe('fail-open');
		expect(entryOf(out).reason).toContain('timeout');
	});
});

describe('题面必须带请求正文（否则判定模型只能盲判）', () => {
	it('state.request 是这一轮的人类原话，不是长度', async () => {
		const port = fakePort(undefined, [{ choice: `${ORG}:notes`, p: 0.82 }]);
		await decideAdvice(baseInput({ port }));
		expect(port.payloads[0]?.state.request).toBe('我 obsidian 里最近写的是什么');
	});

	it('正文只进模型题面，不进审计（D8 只记摘要）', async () => {
		const port = fakePort(undefined, [{ choice: `${ORG}:notes`, p: 0.82 }]);
		const out = await decideAdvice(baseInput({ port }));
		const serialized = JSON.stringify(out.entries);
		expect(serialized).not.toContain('obsidian 里最近写的是什么');
		expect(serialized).toContain(`${ORG}:notes`); // 候选集照旧在（判定可复现）
	});
});

describe('冲烟（ADR-0132 D3：必须真打一次 classify 才能开 remind）', () => {
	it('**词表为空**的组织也真发起一次调用（合成词表，不让空词表把冲烟变成为真）', async () => {
		const port = fakePort(undefined, [{ choice: 'smoke:smoke-tag', p: 0.9 }]);
		const res = await smokeAdvisor(port, REMIND_BOTH);
		expect(res.ok).toBe(true);
		expect(port.calls).toBe(1);
	});

	it('模型解析期间停用成员路由 → 零请求并返回重试原因', async () => {
		const port = fakePort(undefined, [{ choice: 'smoke:smoke-tag', p: 0.9 }]);
		let current = true;
		const pick = port.pick;
		const res = await smokeAdvisor(
			{
				...port,
				pick: async () => {
					const model = await pick();
					current = false;
					return model;
				},
			},
			REMIND_BOTH,
			undefined,
			() => current,
		);
		expect(res).toEqual({ ok: false, reason: expect.stringContaining('恢复允许后手动重试') });
		expect(port.calls).toBe(0);
	});

	it('判定模型未选择 → ok:false 且**零调用**（不是「通过」）', async () => {
		const port = fakePort({ error: '未选择判定模型' });
		const res = await smokeAdvisor(port, REMIND_BOTH);
		expect(res.ok).toBe(false);
		expect(res.reason).toContain('未选择判定模型');
		expect(port.calls).toBe(0);
	});

	it('凭证失效（stopReason:error）→ ok:false 并给原因（不会悄悄开成假开关）', async () => {
		const port = fakePort(undefined, [{ error: '401' }]);
		const res = await smokeAdvisor(port, REMIND_BOTH);
		expect(res.ok).toBe(false);
		expect(res.reason).toContain('401');
	});

	it('冲烟不写审计（零副作用，不会被当成一次真判定记进永久流水）', async () => {
		const port = fakePort(undefined, [{ choice: 'smoke:smoke-tag', p: 0.9 }]);
		await smokeAdvisor(port, REMIND_BOTH);
		expect(listAuditFiles()).toEqual([]);
	});
});

describe('候选与文案口径', () => {
	it('候选排序：在岗优先，再按名字稳定排序', async () => {
		const ms = members([
			{},
			{ presence: 'working', tags: ['notes'] },
			{ name: 'aaa', presence: 'sleeping', tags: ['notes'] },
		]);
		ms.push({
			name: 'zzz',
			role: 'member',
			description: '',
			tags: ['notes'],
			presence: 'idle',
		});
		const out = await decideAdvice(baseInput({ orgs: [orgView({ members: ms })] }));
		expect(entryOf(out).candidates).toEqual(['notes', 'zzz', 'aaa']);
	});

	it('题面候选集含 none（受控词表 + 无）', () => {
		expect(Object.keys(tagCriteria([orgView()]))).toEqual([
			`${ORG}:notes`,
			`${ORG}:research`,
			'none',
		]);
		expect(Object.keys(memberCriteria([orgView()]))).toEqual([
			`${ORG}/chief`,
			`${ORG}/notes`,
			`${ORG}/web`,
			'none',
		]);
	});

	it('空词表：no-match 且 reason=empty-vocabulary', async () => {
		const settings = resolveAdvisorSettings({ tagClassify: 'remind', memberRoute: 'off' });
		const out = await decideAdvice(baseInput({ settings, orgs: [orgView({ tags: [] })] }));
		expect(entryOf(out).action).toBe('no-match');
		expect(entryOf(out).reason).toBe('empty-vocabulary');
	});
});

describe('审计（ADR-0132 D8：append-only + 永久）', () => {
	it('按天分片写入并可按时间倒序读回', () => {
		appendAuditEntry({
			ts: '2026-11-25T01:00:00.000Z',
			org: ORG,
			member: 'chief',
			gate: 'pass',
			action: 'remind',
			tag: 'notes',
			candidates: ['notes'],
		});
		appendAuditEntry({
			ts: '2026-11-25T02:00:00.000Z',
			org: ORG,
			member: 'chief',
			gate: 'pass',
			action: 'observe',
			reason: 'below-min-confidence',
		});
		const files = listAuditFiles();
		expect(files).toEqual(['2026-11-25.jsonl']);
		const recent = readRecentAudit(10);
		expect(recent.map((r) => r.action)).toEqual(['observe', 'remind']);
		// 文件是纯 JSONL（一行一条），便于外部工具消费
		const raw = readFileSync(
			join(root, '.pi/agent/extensions-data/org/audit/2026-11-25.jsonl'),
			'utf-8',
		);
		expect(raw.trim().split('\n')).toHaveLength(2);
	});

	it('坏行跳过而不是整页失败', () => {
		appendAuditEntry({
			ts: '2026-11-26T00:00:00.000Z',
			org: ORG,
			member: 'c',
			gate: 'pass',
			action: 'observe',
		});
		const file = join(root, '.pi/agent/extensions-data/org/audit/2026-11-26.jsonl');
		const { appendFileSync } = require('node:fs') as typeof import('node:fs');
		appendFileSync(file, '{半行 JSON\n', 'utf-8');
		expect(readRecentAudit(5).length).toBe(1);
	});

	it('连续写失败升级为 error 级日志（不静默）', () => {
		// 让审计目录不可创建：把 store 指到一个「父路径是文件」的位置
		resetAuditStore('/dev/null');
		for (let i = 0; i < 3; i++) {
			appendAuditEntry({
				ts: '2026-11-27T00:00:00.000Z',
				org: ORG,
				member: 'c',
				gate: 'pass',
				action: 'observe',
			});
		}
		expect(getAuditHealth().consecutiveFailures).toBeGreaterThanOrEqual(3);
		expect(logger.error).toHaveBeenCalled();
	});

	it('不存在清理/轮转历史分片的入口（永久保留）', async () => {
		const mod = await import('../../../extensions/auto/org/advisor-audit.js');
		expect(Object.keys(mod).filter((k) => /clean|prune|rotate|trim/i.test(k))).toEqual([]);
	});
});

describe('边界即代码（ADR-0131 D1 / ADR-0132 D1/D6 的静态判据）', () => {
	const read = (rel: string): string =>
		readFileSync(new URL(`../../../extensions/auto/org/${rel}`, import.meta.url), 'utf-8');

	it('org 不再返回 systemPrompt（ADR-0131 D1）', () => {
		expect(read('index.ts')).not.toMatch(/systemPrompt:\s*`/);
		expect(read('index.ts')).not.toContain('return { systemPrompt');
	});

	it('顾问不唤醒成员、不拦工具（ADR-0132 D1/D6）', () => {
		const advisor = read('advisor.ts');
		// D7 要求顾问「知道」org_wake 是否缺失，所以名字可以出现；**调用**它才是越界。
		expect(advisor).not.toMatch(/org_wake\s*\(/);
		expect(advisor).not.toContain('wakeMember');
		expect(advisor).not.toMatch(/block:\s*true/);
	});

	it('审计没有清理/轮转入口（ADR-0132 D8：永久保留）', () => {
		const audit = read('advisor-audit.ts');
		expect(audit).not.toMatch(/rmSync|unlinkSync|retentionDays/);
	});
});

describe('词表与成员标签的写入口（ADR-0132 D3）', () => {
	beforeEach(async () => {
		const chiefDir = join(root, 'chief');
		const memberDir = join(root, 'notes');
		await createOrg(ORG, { name: 'chief', dir: chiefDir });
		await joinOrg(ORG, { manifest: { name: 'notes', role: 'member' }, dir: memberDir });
		await setAdvisorTags(ORG, [
			{ id: 'notes', label: '笔记检索' },
			{ id: 'research', label: '外部调研' },
		]);
	});

	it('**只有词表**持久化在 org.json（档位/阈值/模型属本机偏好，不进组织数据）', async () => {
		const org = await readOrg(ORG);
		expect(org.settings?.dispatchAdvisor?.tags?.map((t) => t.id)).toEqual([
			'notes',
			'research',
		]);
		// 档位等字段不该出现在 org.json 里
		expect(
			Object.keys(org.settings?.dispatchAdvisor ?? {}).filter((k) => k !== 'tags'),
		).toEqual([]);
		// 未声明的档位走默认（resolveAdvisorSettings 读插件配置，这里给空 patch）
		const resolved = resolveAdvisorSettings({});
		expect(resolved.tagClassify).toBe('observe');
		expect(resolved.memberRoute).toBe('observe');
	});

	it('给成员标标签：只接受词表里存在的 id', async () => {
		await setMemberTags(ORG, 'notes', ['notes']);
		expect((await readOrg(ORG)).members.find((m) => m.name === 'notes')?.tags).toEqual([
			'notes',
		]);
		await expect(setMemberTags(ORG, 'notes', ['nope'])).rejects.toThrow(/词表里没有/);
	});

	it('清空标签 = 删除字段', async () => {
		await setMemberTags(ORG, 'notes', ['notes']);
		await setMemberTags(ORG, 'notes', []);
		expect((await readOrg(ORG)).members.find((m) => m.name === 'notes')?.tags).toBeUndefined();
	});

	it('清空词表 = 不留下空对象以外的残留', async () => {
		await setAdvisorTags(ORG, null);
		expect((await readOrg(ORG)).settings?.dispatchAdvisor?.tags).toBeUndefined();
	});
});
