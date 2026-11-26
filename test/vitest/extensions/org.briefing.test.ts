/**
 * 在岗简报（ADR-0042）+ 成员简档刷新（ADR-0042 D6 / ticket 06）单元测试。
 *
 * 静态块：内容与角色指路、缺失字段兜底；
 * 动态块：只列在岗成员 + 状态 + 一行计数；
 * 简档刷新：路径①在岗注册回写、路径②看板 r 重读全体、路径③简报只读（不改 mtime）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:net';
import {
	createOrg,
	joinOrg,
	readOrg,
	refreshAllMemberManifests,
	refreshMemberManifest,
} from '../../../extensions/auto/org/orgstore.js';
import {
	buildDynamicBriefing,
	capabilityLine,
	countWork,
	PRESENCE_TTL_MS,
	remainingText,
	resetPresenceCache,
	SKILL_HINT,
} from '../../../extensions/auto/org/briefing.js';
import { writeJsonAtomic } from '../../../extensions/auto/org/util.js';
import { dispatchTask } from '../../../extensions/auto/org/dispatch.js';
import { ORG_TOOL_NAMES } from '../../../extensions/auto/org/capability.js';
import { peekInbox } from '../../../extensions/auto/org/inbox.js';
import { claimSlot } from '../../../extensions/auto/org/slot.js';
import { orgConfigStore, resolveMemberQueueCap } from '../../../extensions/auto/org/config.js';
import { visibleWidth } from '@earendil-works/pi-tui';
import { closeServers, listenFakeControl, writeRuntimeFile } from './org-lifecycle-helpers.js';
import { inboxDir, orgFile } from '../../../extensions/auto/org/orgstore.js';
import type { Task } from '../../../extensions/auto/org/types.js';

const ORG = 'dev-team';
let root = '';
let chiefDir = '';
let workerDir = '';
let workerBDir = '';
let servers: Server[] = [];

function writeManifest(dir: string, obj: Record<string, unknown>): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'pi.agent.json'), JSON.stringify(obj), 'utf8');
}

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), 'org-brief-'));
	process.env.ORG_ROOT = root;
	resetPresenceCache(); // 探活缓存的 key 含 orgDir，但同一临时目录被复用时仍要清（测试隔离）
	chiefDir = join(root, 'chief');
	workerDir = join(root, 'worker');
	workerBDir = join(root, 'worker-b');
	writeManifest(chiefDir, { name: 'chief', role: 'chief', description: '定方向' });
	writeManifest(workerDir, { name: 'worker-a', role: 'member', description: '写解析器' });
	writeManifest(workerBDir, { name: 'worker-b', role: 'member' });
	await createOrg(ORG, { name: 'chief', dir: chiefDir, description: '定方向' });
	await joinOrg(ORG, { manifest: { name: 'worker-a', role: 'member' }, dir: workerDir });
	await joinOrg(ORG, { manifest: { name: 'worker-b', role: 'member' }, dir: workerBDir });
	servers = [];
});

afterEach(async () => {
	await closeServers(servers);
	rmSync(root, { recursive: true, force: true });
});

async function goOnline(name: string, busy = false): Promise<Server> {
	const socketPath = join(root, `${name}.sock`);
	const server = await listenFakeControl(socketPath);
	servers.push(server);
	await writeRuntimeFile(ORG, name, { socketPath, pid: process.pid, busy });
	return server;
}

describe('归属层（ADR-0131 D1/D2/D3：原来的静态块已撒，内容改由尾部块每轮现算）', () => {
	it('负责人：身份/职责/背景/技能指路（含绝对路径与加载状态）都在尾部块里', async () => {
		await goOnline('chief');
		const text = await buildDynamicBriefing(ORG, 'chief', {
			skill: {
				name: 'org-chief',
				hint: SKILL_HINT.chief,
				path: '/opt/ext/org/skills/org-chief/SKILL.md',
				loaded: false,
			},
		});
		expect(text).toContain(`[org] ${ORG} · 我：负责人 chief`);
		expect(text).toContain('职责：定方向');
		expect(text).toContain('技能：org-chief');
		expect(text).toContain('/opt/ext/org/skills/org-chief/SKILL.md');
		expect(text).toContain('本会话未加载');
		expect(text).not.toContain('org-member');
	});

	it('成员：技能指路指向 org-member', async () => {
		await goOnline('worker-a');
		const text = await buildDynamicBriefing(ORG, 'worker-a', {
			skill: {
				name: 'org-member',
				hint: SKILL_HINT.member,
				path: '/p/SKILL.md',
				loaded: true,
			},
		});
		expect(text).toContain('技能：org-member');
		expect(text).toContain('/p/SKILL.md');
		expect(text).not.toContain('org-chief');
	});

	it('已加载 → 不声称「可见」，只请 agent 自己核对 <skills> 并给出路径（D3 判据）', async () => {
		await goOnline('worker-a');
		const text = await buildDynamicBriefing(ORG, 'worker-a', {
			skill: {
				name: 'org-member',
				hint: SKILL_HINT.member,
				path: '/p/SKILL.md',
				loaded: true,
			},
		});
		// 拼尾部块时拿不到「经 preset skills 白名单裁剪后」的名单，所以**不许**声称可见
		expect(text).not.toContain('已在本会话技能列表里');
		expect(text).not.toContain('本会话未加载');
		expect(text).toContain('<skills>');
		expect(text).toContain('/p/SKILL.md');
	});

	it('职责优先用**实时**简介（ADR-0042 D6③），快照只是兜底', async () => {
		await goOnline('chief');
		const text = await buildDynamicBriefing(ORG, 'chief', { selfDescription: '改过的新职责' });
		expect(text).toContain('职责：改过的新职责');
		expect(text).not.toContain('职责：定方向');
		// 不传时回落到 org.json 的快照
		expect(await buildDynamicBriefing(ORG, 'chief')).toContain('职责：定方向');
	});

	it('职责缺失时显式标注（未填写），不留空标题', async () => {
		await goOnline('worker-b');
		const text = await buildDynamicBriefing(ORG, 'worker-b');
		expect(text).toContain('职责：（未填写）');
	});

	it('含成员消息的来源约定（ADR-0044 D4）：说明带 <sender_info> 的是成员而非人类', async () => {
		await goOnline('chief');
		const text = await buildDynamicBriefing(ORG, 'chief');
		expect(text).toContain('来源约定');
		expect(text).toContain('<sender_info>');
		expect(text).toContain('不是人类操作者');
	});

	it('超长组织背景被截断并标注（每轮都拼，不能无限长）', async () => {
		await goOnline('chief');
		const org = await readOrg(ORG);
		await writeJsonAtomic(orgFile(ORG), { ...org, background: '背景'.repeat(1000) });
		resetPresenceCache();
		const text = await buildDynamicBriefing(ORG, 'chief');
		expect(text).toContain('（已截断）');
		const bgLine = text.split('\n').find((l) => l.startsWith('组织背景：')) ?? '';
		expect(visibleWidth(bgLine)).toBeLessThanOrEqual(1220);
	});

	it('归属每轮现算：成员被踢退后，下一轮块里不再有该 org（无快照可陈）', async () => {
		await goOnline('chief');
		expect(await buildDynamicBriefing(ORG, 'chief')).toContain('我：负责人 chief');
		const { leaveOrg } = await import('../../../extensions/auto/org/orgstore.js');
		await leaveOrg(ORG, chiefDir, 'test');
		const after = await buildDynamicBriefing(ORG, 'chief');
		// 快照会继续报「负责人」；现算则立刻降为成员（角色/成员数都变了）
		expect(after).toContain('我：成员 chief');
		expect(after).not.toContain('负责人');
	});
});

describe('探活 TTL 与状态时间戳（ADR-0131 D6）', () => {
	const T0 = Date.parse('2026-11-25T10:00:00');

	it('短 TTL 内复用探活结果：成员刚掉线，下一轮块仍按上次结果（并带时间戳）', async () => {
		await goOnline('chief');
		const worker = await goOnline('worker-a');
		const first = await buildDynamicBriefing(ORG, 'chief', { now: T0 });
		expect(first).toContain('在岗（2/3）');
		expect(first).toMatch(/状态截至 \d{2}:\d{2}:\d{2}/);
		// 只抽掉 worker-a 的 socket（chief 仍在），仍在 TTL 内 → 缓存命中，不重探
		await closeServers([worker]);
		const second = await buildDynamicBriefing(ORG, 'chief', { now: T0 + 1_000 });
		expect(second).toContain('在岗（2/3）');
	});

	it('超过 TTL 重探：掉线成员从在岗行消失', async () => {
		await goOnline('chief');
		const worker = await goOnline('worker-a');
		expect(await buildDynamicBriefing(ORG, 'chief', { now: T0 })).toContain('在岗（2/3）');
		await closeServers([worker]);
		const later = await buildDynamicBriefing(ORG, 'chief', { now: T0 + PRESENCE_TTL_MS + 1 });
		expect(later).toContain('在岗（1/3）');
	});

	it('runtime 在但探活失败 → 明说「可能过期」，不把“睡眠”当成事实', async () => {
		await writeRuntimeFile(ORG, 'worker-a', {
			socketPath: join(root, 'gone.sock'),
			pid: process.pid,
			busy: false,
		});
		const text = await buildDynamicBriefing(ORG, 'chief', { now: T0 });
		expect(text).toContain('可能过期');
	});
});

describe('countWork（动态块的一行计数）', () => {
	function task(over: Partial<Task>): Task {
		return {
			id: 'T1',
			org: ORG,
			title: 't',
			background: 'b',
			items: [],
			dispatcher: 'chief',
			dispatcherRole: 'chief',
			createdAt: '',
			updatedAt: '',
			status: 'in_progress',
			subTasks: [],
			...over,
		} as Task;
	}
	const assignee = (agent: string, status: string, stopped = false) =>
		({ agent, status, round: 0, deliveries: [], stopped }) as never;

	it('只统计未关闭任务', () => {
		const tasks = [
			task({ id: 'T1', status: 'in_progress' }),
			task({ id: 'T2', status: 'closed' }),
		];
		expect(countWork(tasks, 'chief').dispatched).toBe(1);
	});

	it('我接 = 名下有 invited/claimed/returned 的子任务', () => {
		const tasks = [
			task({
				id: 'T1',
				subTasks: [
					{ id: 'S1', description: 'd', assignees: [assignee('worker-a', 'claimed')] },
				] as never,
			}),
		];
		expect(countWork(tasks, 'worker-a').received).toBe(1);
		expect(countWork(tasks, 'worker-b').received).toBe(0);
	});

	it('待我验收 = 我派发且有人已交付（stopped 的不算）', () => {
		const tasks = [
			task({
				id: 'T1',
				subTasks: [
					{ id: 'S1', description: 'd', assignees: [assignee('worker-a', 'delivered')] },
				] as never,
			}),
			task({
				id: 'T2',
				subTasks: [
					{
						id: 'S2',
						description: 'd',
						assignees: [assignee('worker-a', 'delivered', true)],
					},
				] as never,
			}),
		];
		expect(countWork(tasks, 'chief').awaitingMe).toBe(1);
	});
});

describe('buildDynamicBriefing（动态块，ADR-0042 D3）', () => {
	it('只列在岗成员并标状态；睡眠成员不出现；自己带（我）', async () => {
		await goOnline('chief');
		await goOnline('worker-a', true);
		// worker-b 无 runtime → 睡眠
		const text = await buildDynamicBriefing(ORG, 'chief');
		expect(text).toContain('在岗（2/3）');
		expect(text).toContain('chief 空闲（我）');
		expect(text).toContain('worker-a 工作中');
		expect(text).not.toContain('worker-b');
		expect(text).toContain('未结：我派 0 · 我接 0 · 待我验收 0 · inbox 0');
	});

	it('计数随任务变化：派发后「我派」+1；投递给离线成员入 inbox 可数', async () => {
		await goOnline('chief');
		await dispatchTask({
			org: ORG,
			dispatcher: 'chief',
			dispatcherRole: 'chief',
			title: '任务一',
			background: 'b',
			items: ['x'],
			targets: [{ agent: 'worker-a', description: '写出报告', dueAt: null }],
		});
		const text = await buildDynamicBriefing(ORG, 'chief');
		expect(text).toContain('我派 1');
	});

	it('无人在岗时块仍成立', async () => {
		const text = await buildDynamicBriefing(ORG, 'chief');
		expect(text).toContain('在岗（0/3）：（暂时无人在岗）');
	});

	it('能力受限行（D1）：工具被遮时紧跟在岗行，并明说不可假装已派活', async () => {
		await goOnline('chief');
		const text = await buildDynamicBriefing(ORG, 'chief', {
			unavailableTools: [...ORG_TOOL_NAMES],
		});
		const lines = text.split('\n');
		const statusIdx = lines.findIndex((l) => l.startsWith('在岗（'));
		expect(lines[statusIdx + 1]).toContain('能力受限');
		expect(lines[statusIdx + 1]).toContain(`11/11`);
		expect(lines[statusIdx + 1]).toContain('不要假装已派人');
	});

	it('能力全部可用 / 未传参时不出现能力受限行（不制造噪点）', async () => {
		await goOnline('chief');
		expect(await buildDynamicBriefing(ORG, 'chief')).not.toContain('能力受限');
		expect(await buildDynamicBriefing(ORG, 'chief', { unavailableTools: [] })).not.toContain(
			'能力受限',
		);
	});

	it('只读：不修改 org.json（mtime 不变）— ADR-0042 D6③', async () => {
		await goOnline('chief');
		const before = statSync(orgFile(ORG)).mtimeMs;
		await new Promise((r) => setTimeout(r, 20));
		await buildDynamicBriefing(ORG, 'chief');
		expect(statSync(orgFile(ORG)).mtimeMs).toBe(before);
	});
});

describe('capabilityLine（D1：能力受限的文案口径）', () => {
	it('全部可用 → null（不渲染）', () => {
		expect(capabilityLine([])).toBeNull();
	});

	it('全缺 → 总数字 + 出路 + 禁止静默降级', () => {
		const line = capabilityLine([...ORG_TOOL_NAMES]) ?? '';
		expect(line).toContain(`11/${ORG_TOOL_NAMES.length}`);
		expect(line).toContain('如实告知人类');
		expect(line).toContain('不要假装已派人');
	});

	it('部分缺 → 逐项点名「工具 → 唯一带不动的操作」，不设上限、不做「等」收口', () => {
		const few = capabilityLine(['org_wake', 'org_review']) ?? '';
		expect(few).toContain('2/11');
		expect(few).toContain('org_wake 缺 → 叫不醒睡眠成员');
		expect(few).toContain('org_review 缺 → 验收不了');

		const many = capabilityLine(ORG_TOOL_NAMES.slice(0, 6)) ?? '';
		expect(many).toContain('6/11');
		// 6 个都带自己的操作句 = 没有被截断成「等」（旧口径最多列 4 个）
		for (const t of ORG_TOOL_NAMES.slice(0, 6)) expect(many).toContain(`${t} 缺 →`);
	});

	it('部分缺 → 不得升级为全面失能（ADR-0131 D5）', () => {
		const line = capabilityLine(['org_wake']) ?? '';
		expect(line).not.toContain('无法派活');
		expect(line).not.toContain('不能派活');
		// 全部缺失才说全面失能
		expect(capabilityLine([...ORG_TOOL_NAMES]) ?? '').toContain('无法派活、验收或唤醒');
	});
});

describe('buildDynamicBriefing（ADR-0054 D5 / ADR-0055 D2/D3/D4/D5）', () => {
	/** 往某成员收件箱写一条记录（等价于投递侧落盘，避免依赖 socket） */
	function putInbox(member: string, id: string, message: string): void {
		const dir = inboxDir(ORG, member);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, `${id}.json`),
			JSON.stringify({ at: '2026-09-14T00:00:00.000Z', message }),
		);
	}

	it('收件箱内容清单化（D5）：列出 [msg:id] 与正文，而非只有计数', async () => {
		await goOnline('chief');
		putInbox('chief', 'msg-1', '请先看 A');
		putInbox('chief', 'msg-2', '再做 B');

		const text = await buildDynamicBriefing(ORG, 'chief');
		expect(text).toContain('inbox 2');
		expect(text).toContain('收件箱内容（未处理）：');
		expect(text).toContain('[msg:msg-1]');
		expect(text).toContain('请先看 A');
	});

	it('简报是只读的（D5：peek 不删）——消化只由 flushInbox 负责', async () => {
		await goOnline('chief');
		putInbox('chief', 'msg-1', '别丢了我');
		await buildDynamicBriefing(ORG, 'chief');
		// 回归防守：若简报改回删除式读取，内容会在消化前被清掉 → 任务静默丢失
		expect((await peekInbox(ORG, 'chief')).map((r) => r.id)).toEqual(['msg-1']);
	});

	it('队列 / 在执行 / 期限（D2/D3/D4/D5）：有信息才出现', async () => {
		const dueAt = new Date(Date.now() + 3_600_000).toISOString();
		await dispatchTask({
			org: ORG,
			dispatcher: 'chief',
			dispatcherRole: 'chief',
			title: '带期限的任务',
			background: 'bg',
			items: ['a'],
			targets: [{ agent: 'worker-a', description: '做 A', dueAt }],
		});
		await claimSlot(ORG, 'worker-a', { taskId: 'M-exec', subTaskId: 'S-1' });

		const text = await buildDynamicBriefing(ORG, 'worker-a');
		const cap = resolveMemberQueueCap(orgConfigStore.get().memberQueueCap);
		expect(text).toContain('我手上：正在执行 M-exec/S-1');
		expect(text).toContain(
			`待办队列：1${cap === undefined ? '（未设上限）' : `/${cap}（上限）`}`,
		);
		expect(text).toContain('期限：');
		expect(text).toMatch(/剩 \d/);
	});

	it('无任何信息时不出现空占位行（不做推测性展示）', async () => {
		await goOnline('chief');
		const text = await buildDynamicBriefing(ORG, 'chief');
		expect(text).not.toContain('我手上：');
		expect(text).not.toContain('收件箱内容');
	});
});

describe('remainingText（剩余/逾期时长的人话）', () => {
	it('未到期 → 剩 h/m；已过期 → 已逾期', () => {
		const now = Date.parse('2026-09-14T12:00:00.000Z');
		expect(remainingText('2026-09-14T13:30:00.000Z', now)).toBe('剩 1h30m');
		expect(remainingText('2026-09-14T12:00:30.000Z', now)).toBe('剩 1m');
		expect(remainingText('2026-09-14T11:30:00.000Z', now)).toBe('已逾期 30m');
	});

	it('非法时间 → 空串（不抛错）', () => {
		expect(remainingText('not-a-date', 0)).toBe('');
	});
});

describe('成员简档刷新（ADR-0042 D6）', () => {
	it('① 在岗注册回写：与目录 pi.agent.json 对齐，幂等', async () => {
		const changed = await refreshMemberManifest(ORG, chiefDir, {
			description: '新职责',
		});
		expect(changed).toBe(true);
		const member = (await readOrg(ORG)).members.find((m) => m.name === 'chief');
		expect(member?.manifest.description).toBe('新职责');
		expect(await refreshMemberManifest(ORG, chiefDir, { description: '新职责' })).toBe(false);
	});

	it('① 目录不是成员时不写盘', async () => {
		const before = statSync(orgFile(ORG)).mtimeMs;
		expect(await refreshMemberManifest(ORG, join(root, 'stranger'), { description: 'x' })).toBe(
			false,
		);
		expect(statSync(orgFile(ORG)).mtimeMs).toBe(before);
	});

	it('② 看板 r：重读全体成员目录并对齐（含改简介与新增缺失）', async () => {
		writeManifest(workerDir, { name: 'worker-a', role: 'member', description: '改了简介' });
		writeFileSync(join(workerBDir, 'pi.agent.json'), '{ 坏 JSON', 'utf8');
		const changed = await refreshAllMemberManifests(ORG);
		expect(changed).toBe(1);
		const org = await readOrg(ORG);
		expect(org.members.find((m) => m.name === 'worker-a')?.manifest.description).toBe(
			'改了简介',
		);
		// worker-b 的 JSON 非法 → 保留原快照（不破坏）
		expect(org.members.find((m) => m.name === 'worker-b')?.manifest).toEqual({});
	});

	it('② 收紧后无变化时返回 0 且不写盘（收敛幂等）', async () => {
		// 首次对齐（join 用的是行内 manifest，与目录里的 pi.agent.json 可能不同）
		await refreshAllMemberManifests(ORG);
		const before = statSync(orgFile(ORG)).mtimeMs;
		expect(await refreshAllMemberManifests(ORG)).toBe(0);
		expect(statSync(orgFile(ORG)).mtimeMs).toBe(before);
	});
});
