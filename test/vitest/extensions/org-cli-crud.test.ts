/**
 * `/org` 命令行 CRUD 补齐 + 未上岗告知行的收窄条件 + 面板被收口时的降级告知。
 *
 * 钉住的行为：
 *  · 成员 CRUD：kick（需 --confirm、负责人不可踢）、transfer（负责人转移）；
 *  · 组织/任务查询：list（无参列组织概览，带 org 列成员+任务）、task 详情；
 *  · 任务 CRUD：dispatch 从命令行创建并派发任务；
 *  · 设置：settings 查看 + set 修改（背景/策略/自动唤醒/词表/成员标签/启动参数/简介/领地/顾问偏好）；
 *  · 未上岗行：只有本目录是负责人，或所属 org 的负责人此刻在岗时才出现；
 *  · 面板被 Agent 免确认模式收口（custom 返回 undefined）时不再静默，告知 /no-agent off。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { logger, aliveSockets, inboxControl } = vi.hoisted(() => ({
	logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
	aliveSockets: new Set<string>(),
	inboxControl: { throwOnPeek: false },
}));
vi.mock('@zenone/pi-logger', () => ({ createLogger: () => logger }));
// 沙箱环境禁止 bind unix socket；在岗判据只依赖 isSocketAlive 的布尔结果 → 用哨兵路径模拟「可连」
vi.mock('../../../extensions/auto/org/util.js', async (importOriginal) => {
	const mod = await importOriginal<typeof import('../../../extensions/auto/org/util.js')>();
	return {
		...mod,
		isSocketAlive: async (socketPath: string) => aliveSockets.has(socketPath),
	};
});
// 给「未上岗行计算异常要留痕」留一个可注入点（其余导出原样透传）
vi.mock('../../../extensions/auto/org/inbox.js', async (importOriginal) => {
	const mod = await importOriginal<typeof import('../../../extensions/auto/org/inbox.js')>();
	return {
		...mod,
		peekInbox: async (org: string, agent: string) => {
			if (inboxControl.throwOnPeek) throw new Error('boom');
			return mod.peekInbox(org, agent);
		},
	};
});

import ext from '../../../extensions/auto/org/index.js';
import { orgConfigStore, resetOrgConfigStore } from '../../../extensions/auto/org/config.js';
import { createOrg, inboxDir, joinOrg, readOrg } from '../../../extensions/auto/org/orgstore.js';
import { dispatchTask } from '../../../extensions/auto/org/dispatch.js';
import { listTasks } from '../../../extensions/auto/org/task.js';
import { autoWakeEnabled, leaveOrg } from '../../../extensions/auto/org/orgstore.js';
import { selfSocketPath } from '../../../extensions/auto/org/onduty.js';
import { writeRuntimeFile } from './org-lifecycle-helpers.js';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

type EvHandler = (event?: unknown, ctx?: unknown) => unknown;
type CommandHandler = (args: string, ctx: unknown) => Promise<void>;

let root = '';
let chiefDir = '';
let workerDir = '';
let origCwd = '';

function stubPi(): {
	on: Map<string, EvHandler>;
	commands: Map<string, CommandHandler>;
	messages: string[];
	emit: (channel: string, data: unknown) => void;
} {
	const on = new Map<string, EvHandler>();
	const commands = new Map<string, CommandHandler>();
	const messages: string[] = [];
	const channels = new Map<string, EvHandler[]>();
	const pi = {
		on: (name: string, fn: EvHandler) => {
			on.set(name, fn);
		},
		events: {
			on: (name: string, fn: EvHandler) => {
				channels.set(name, [...(channels.get(name) ?? []), fn]);
			},
			emit: () => undefined,
		},
		sendMessage: (msg: { content?: string }) => {
			messages.push(String(msg.content ?? ''));
		},
		registerCommand: (name: string, opts: { handler: CommandHandler }) => {
			if (name === 'org') commands.set(name, opts.handler);
		},
		registerTool: () => undefined,
		getActiveTools: () => [],
		setActiveTools: () => undefined,
		getAllTools: () => [],
		getCommands: () => [],
		registerProvider: () => undefined,
	} as unknown as ExtensionAPI;
	ext(pi);
	return {
		on,
		commands,
		messages,
		emit: (channel, data) => {
			for (const fn of channels.get(channel) ?? []) fn(data);
		},
	};
}

const notices: string[] = [];

function cmdCtx(overrides: Record<string, unknown> = {}): unknown {
	return {
		mode: 'print',
		hasUI: true,
		sessionManager: { getSessionId: () => 'sess-cli' },
		ui: {
			custom: async () => null,
			setStatus: () => undefined,
			notify: (text: string) => {
				notices.push(text);
			},
			theme: { fg: (_c: unknown, t: string) => t },
		},
		modelRegistry: { getAvailableOfType: async () => [], classify: async () => ({}) },
		...overrides,
	};
}

/** 执行一条 `/org` 子命令，返回本次产生的人类可见文本（message card + notify） */
async function runOrg(
	stub: ReturnType<typeof stubPi>,
	sub: string,
	rest: string[] = [],
	ctx = cmdCtx(),
): Promise<string> {
	const handler = stub.commands.get('org');
	if (!handler) throw new Error('org command 未注册');
	const beforeMsgs = stub.messages.length;
	const beforeNotices = notices.length;
	await handler([sub, ...rest].filter(Boolean).join(' '), ctx);
	return [...stub.messages.slice(beforeMsgs), ...notices.slice(beforeNotices)].join('\n');
}

function agentJson(dir: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(dir, 'pi.agent.json'), 'utf8')) as Record<string, unknown>;
}

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), 'org-cli-crud-'));
	process.env.ORG_ROOT = join(root, 'orgdata');
	resetOrgConfigStore(join(root, 'home'));
	chiefDir = join(root, 'chief');
	workerDir = join(root, 'worker');
	for (const d of [chiefDir, workerDir]) mkdirSync(d, { recursive: true });
	writeFileSync(
		join(chiefDir, 'pi.agent.json'),
		JSON.stringify({ name: 'chief', role: 'chief', description: '负责人' }),
	);
	writeFileSync(
		join(workerDir, 'pi.agent.json'),
		JSON.stringify({ name: 'worker', role: 'member', description: '写解析器' }),
	);
	await createOrg('dev-team', { name: 'chief', dir: chiefDir });
	await joinOrg('dev-team', {
		manifest: { name: 'worker', role: 'member', description: '写解析器' },
		dir: workerDir,
	});
	origCwd = process.cwd();
	process.chdir(chiefDir);
	notices.length = 0;
	aliveSockets.clear();
	for (const l of ['info', 'warn', 'error', 'debug'] as const) logger[l].mockClear();
});

afterEach(() => {
	process.chdir(origCwd);
	delete process.env.ORG_ROOT;
	resetOrgConfigStore();
	rmSync(root, { recursive: true, force: true });
});

describe('未上岗告知行的收窄条件', () => {
	async function inputOf(
		stub: ReturnType<typeof stubPi>,
	): Promise<{ action: string; text?: string }> {
		return (await stubPiInput(stub)) as { action: string; text?: string };
	}
	async function stubPiInput(stub: ReturnType<typeof stubPi>): Promise<unknown> {
		return stub.on.get('input')?.({ text: '在吗', streamingBehavior: undefined }, cmdCtx());
	}

	it('成员目录 + 负责人休眠 → 不出未上岗行', async () => {
		process.chdir(workerDir);
		const stub = stubPi();
		expect(await inputOf(stub)).toEqual({ action: 'continue' });
	});

	it('成员目录 + 负责人休眠，但有未读 inbox → 仍出未上岗行（抑制不得盖掉待消化工作）', async () => {
		const dir = inboxDir('dev-team', 'worker');
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, 'msg-1.json'),
			JSON.stringify({ at: new Date().toISOString(), message: '你收到一个待办任务' }),
		);
		process.chdir(workerDir);
		const stub = stubPi();
		const out = await inputOf(stub);
		expect(out.action).toBe('transform');
		expect(out.text).toContain('本会话未上岗');
	});

	it('成员目录 + 负责人休眠，但有待确认握手 → 仍出未上岗行', async () => {
		const peerDir = join(root, 'peer');
		mkdirSync(peerDir, { recursive: true });
		await joinOrg('dev-team', {
			manifest: { name: 'peer', role: 'member', description: '同僚' },
			dir: peerDir,
		});
		await dispatchTask({
			org: 'dev-team',
			dispatcher: 'peer',
			dispatcherRole: 'member',
			title: '复核',
			background: '',
			items: [],
			dueAt: null,
			targets: [{ agent: 'worker', description: '看看文档', dueAt: null }],
		});
		// 摸掉 inbox 落点，只留「待确认握手」这一条（隔离两只分支）
		rmSync(inboxDir('dev-team', 'worker'), { recursive: true, force: true });
		process.chdir(workerDir);
		const stub = stubPi();
		const out = await inputOf(stub);
		expect(out.action).toBe('transform');
		expect(out.text).toContain('本会话未上岗');
	});

	it('成员目录 + 负责人在岗 → 出未上岗行', async () => {
		const chiefSocket = join(root, 'chief.sock');
		aliveSockets.add(chiefSocket);
		try {
			await writeRuntimeFile('dev-team', 'chief', {
				dir: chiefDir,
				pid: process.pid,
				socketPath: chiefSocket,
			});
			process.chdir(workerDir);
			const stub = stubPi();
			const out = await inputOf(stub);
			expect(out.action).toBe('transform');
			expect(out.text).toContain('本会话未上岗');
		} finally {
			aliveSockets.delete(chiefSocket);
		}
	});

	it('负责人目录自身未上岗 → 即使负责人进程不在也出未上岗行', async () => {
		const stub = stubPi();
		const out = await inputOf(stub);
		expect(out.action).toBe('transform');
		expect(out.text).toContain('本会话未上岗');
	});

	it('探活/读账本异常 → 本轮不出未上岗行，但必须在日志留痕（不静默）', async () => {
		inboxControl.throwOnPeek = true;
		try {
			process.chdir(workerDir);
			const stub = stubPi();
			expect(await inputOf(stub)).toEqual({ action: 'continue' });
			expect(logger.warn).toHaveBeenCalledWith(
				'未上岗告知行计算失败（本轮不提示）',
				expect.objectContaining({ err: 'boom' }),
			);
		} finally {
			inboxControl.throwOnPeek = false;
		}
	});
});

describe('面板被收口时的降级告知', () => {
	it('custom 被 Agent 免确认模式跳过（返回 undefined）→ 告知原因与恢复命令', async () => {
		const stub = stubPi();
		const ctx = cmdCtx({
			mode: 'tui',
			ui: { ...(cmdCtx() as any).ui, custom: async () => undefined },
		});
		const text = await runOrg(stub, '', [], ctx);
		expect(text).toContain('面板未打开');
		expect(text).toContain('/no-agent off');
		expect(text).toContain('/org help');
	});
});

describe('组织 / 成员 CRUD', () => {
	it('/org list 无参列组织概览；带 org 列成员与任务', async () => {
		const stub = stubPi();
		const overview = await runOrg(stub, 'list');
		expect(overview).toContain('dev-team');
		expect(overview).toContain('负责人 chief');
		expect(overview).toContain('成员 2');
		const detail = await runOrg(stub, 'list', ['dev-team']);
		expect(detail).toContain('worker');
		expect(detail).toContain('任务');
	});

	it('/org kick 先要求确认，--confirm 后移出；负责人不可踢', async () => {
		const stub = stubPi();
		const ask = await runOrg(stub, 'kick', ['worker']);
		expect(ask).toContain('确认');
		expect((await readOrg('dev-team')).members.some((m) => m.name === 'worker')).toBe(true);
		const chief = await runOrg(stub, 'kick', ['chief', '--confirm']);
		expect(chief).toContain('不可踢退');
		const done = await runOrg(stub, 'kick', ['worker', '--confirm']);
		expect(done).toContain('已将成员');
		expect((await readOrg('dev-team')).members.some((m) => m.name === 'worker')).toBe(false);
	});

	it('/org kick 不可踢掉最后一名成员（org 无负责人时）', async () => {
		const stub = stubPi();
		// 造「无负责人 + 仅剩一名成员」的 org：负责人离开后 chiefName 被清
		const soloChief = join(root, 'solo-chief');
		mkdirSync(soloChief, { recursive: true });
		writeFileSync(
			join(soloChief, 'pi.agent.json'),
			JSON.stringify({ name: 'solo-chief', role: 'chief', description: '负责人' }),
		);
		await createOrg('solo-team', { name: 'solo-chief', dir: soloChief });
		await joinOrg('solo-team', {
			manifest: { name: 'worker', role: 'member', description: '写解析器' },
			dir: workerDir,
		});
		await leaveOrg('solo-team', soloChief);
		const out = await runOrg(stub, 'kick', ['worker', 'solo-team', '--confirm']);
		expect(out).toContain('最后一名成员不可踢退');
		expect((await readOrg('solo-team')).members.some((m) => m.name === 'worker')).toBe(true);
	});

	it('/org transfer 需 --confirm，确认后转移负责人', async () => {
		const stub = stubPi();
		const ask = await runOrg(stub, 'transfer', ['worker']);
		expect(ask).toContain('确认');
		expect(ask).toContain('--confirm');
		expect((await readOrg('dev-team')).chiefName).toBe('chief');
		const out = await runOrg(stub, 'transfer', ['worker', '--confirm']);
		expect(out).toContain('负责人已转给');
		const org = await readOrg('dev-team');
		expect(org.chiefName).toBe('worker');
		expect(org.members.find((m) => m.name === 'worker')?.role).toBe('chief');
		expect(org.members.find((m) => m.name === 'chief')?.role).toBe('member');
	});

	it('/org kick｜transfer 的 org 名写在成员名之后：写错 org 不误踢本 org，多 org 目录也不报歧义', async () => {
		const stub = stubPi();
		// 写错 org → 报不存在，且本 org 的同名成员不受影响（修复前会被静默忽略并踢掉 worker）
		const bad = await runOrg(stub, 'kick', ['worker', 'no-such-org', '--confirm']);
		expect(bad).toContain('不存在');
		expect((await readOrg('dev-team')).members.some((m) => m.name === 'worker')).toBe(true);
		// 本目录同时属于两家 org：显式指定 org 仍能生效（修复前 pickOrg 只认首参 → 抛歧义错）
		const otherChiefDir = join(root, 'other-chief');
		mkdirSync(otherChiefDir, { recursive: true });
		await createOrg('other-team', { name: 'other-chief', dir: otherChiefDir });
		await joinOrg('other-team', {
			manifest: { name: 'chief', role: 'member', description: '负责人' },
			dir: chiefDir,
		});
		const ok = await runOrg(stub, 'kick', ['worker', 'dev-team', '--confirm']);
		expect(ok).toContain('已将成员');
		expect((await readOrg('dev-team')).members.some((m) => m.name === 'worker')).toBe(false);
		const tr = await runOrg(stub, 'transfer', ['chief', 'other-team', '--confirm']);
		expect(tr).toContain('负责人已转给');
		expect((await readOrg('other-team')).chiefName).toBe('chief');
	});
});

describe('任务 CRUD', () => {
	it('/org dispatch 创建并派发任务，/org task 查看详情', async () => {
		const stub = stubPi();
		const out = await runOrg(stub, 'dispatch', [
			'写解析器',
			'--to',
			'worker:实现解析与测试',
			'--item',
			'步骤一',
			'--item',
			'步骤二',
			'--bg',
			'背景说明',
		]);
		expect(out).toContain('已创建并投递');
		const tasks = await listTasks('dev-team');
		expect(tasks).toHaveLength(1);
		const task = tasks[0];
		expect(task.title).toBe('写解析器');
		expect(task.background).toBe('背景说明');
		expect(task.items).toEqual(['步骤一', '步骤二']);
		expect(task.subTasks[0].assignees[0].agent).toBe('worker');
		expect(task.subTasks[0].description).toBe('实现解析与测试');

		const detail = await runOrg(stub, 'task', [task.id]);
		expect(detail).toContain('写解析器');
		expect(detail).toContain('背景说明');
		expect(detail).toContain('worker');
		expect(detail).toContain('实现解析与测试');
	});

	it('/org dispatch 可指定 --org 与逗号成员', async () => {
		process.chdir(workerDir);
		const stub = stubPi();
		const out = await runOrg(stub, 'dispatch', [
			'--org',
			'dev-team',
			'--title',
			'复核',
			'--to',
			'worker:复核文档',
		]);
		expect(out).toContain('已创建并投递');
		const tasks = await listTasks('dev-team');
		expect(tasks[0].title).toBe('复核');
		// 非负责人派发 → 握手模式
		expect(out).toContain('握手请求');
	});

	it('投递状态：runtime 残留（unreachable）显示为已入收件箱（进程残留）', async () => {
		await writeRuntimeFile('dev-team', 'worker', {
			dir: workerDir,
			pid: process.pid,
			socketPath: join(root, 'dead.sock'),
		});
		const stub = stubPi();
		const out = await runOrg(stub, 'dispatch', ['标题', '--to', 'worker:做点什么']);
		expect(out).toContain('已入收件箱（进程残留）');
	});

	it('/org task 不存在 → 明确提示', async () => {
		const stub = stubPi();
		const out = await runOrg(stub, 'task', ['M-nope']);
		expect(out).toContain('不存在');
	});
});

describe('组织设置 CLI', () => {
	it('/org settings 查看 + /org set 修改组织级与成员级字段', async () => {
		const stub = stubPi();
		await runOrg(stub, 'set', ['auto-wake', 'on']);
		await runOrg(stub, 'set', ['background', '组织', '背景']);
		await runOrg(stub, 'set', ['policy', '需要凭据才派']);
		await runOrg(stub, 'set', ['tags', 'notes:笔记,ipo:IPO']);
		await runOrg(stub, 'set', ['member-tags', 'worker', 'notes']);
		await runOrg(stub, 'set', [
			'launch-args',
			'worker',
			'--no-permission-gate',
			'--session-control',
		]);
		await runOrg(stub, 'set', ['profile', 'worker', '新的', '简介']);
		const territoryA = join(root, 'a');
		const territoryB = join(root, 'b');
		await runOrg(stub, 'set', ['territory', 'worker', `${territoryA},${territoryB}`]);

		const org = await readOrg('dev-team');
		expect(autoWakeEnabled(org)).toBe(true);
		expect(org.background).toBe('组织 背景');
		expect(org.settings?.chiefPolicy).toBe('需要凭据才派');
		expect(org.settings?.dispatchAdvisor?.tags).toEqual([
			{ id: 'notes', label: '笔记' },
			{ id: 'ipo', label: 'IPO' },
		]);
		const worker = org.members.find((m) => m.name === 'worker');
		expect(worker?.tags).toEqual(['notes']);
		expect(worker?.launchArgs).toBe('--no-permission-gate --session-control');
		expect(worker?.manifest.description).toBe('新的 简介');
		const manifest = agentJson(workerDir);
		expect(manifest.description).toBe('新的 简介');
		expect(manifest.territory).toEqual([territoryA, territoryB]);
		expect(manifest.draft).toBeUndefined();

		const view = await runOrg(stub, 'settings');
		expect(view).toContain('自动唤醒：开');
		expect(view).toContain('组织 背景');
		expect(view).toContain('需要凭据才派');
		expect(view).toContain('notes=笔记');
		expect(view).toContain('--no-permission-gate --session-control');
		expect(view).toContain('新的 简介');
	});

	it('/org set tags 自动编号不与显式 id 撞车；编号不随旧词表漂移；重复 id 大声失败', async () => {
		const stub = stubPi();
		await runOrg(stub, 'set', ['tags', 'tag-2:笔记,杂项']);
		expect((await readOrg('dev-team')).settings?.dispatchAdvisor?.tags).toEqual([
			{ id: 'tag-2', label: '笔记' },
			{ id: 'tag-3', label: '杂项' },
		]);
		await runOrg(stub, 'set', ['tags', '杂项']);
		expect((await readOrg('dev-team')).settings?.dispatchAdvisor?.tags).toEqual([
			{ id: 'tag-1', label: '杂项' },
		]);
		const dup = await runOrg(stub, 'set', ['tags', 'a:一,a:二']);
		expect(dup).toContain('标签 id 重复');
	});

	it('后台可清字段：--clear', async () => {
		const stub = stubPi();
		await runOrg(stub, 'set', ['background', 'x']);
		await runOrg(stub, 'set', ['background', '--clear']);
		await runOrg(stub, 'set', ['tags', 'notes:笔记']);
		await runOrg(stub, 'set', ['tags', '--clear']);
		const org = await readOrg('dev-team');
		expect(org.background).toBeUndefined();
		expect(org.settings?.dispatchAdvisor?.tags ?? []).toEqual([]);
	});

	it('/org set 顾问偏好（本机配置）', async () => {
		const stub = stubPi();
		await runOrg(stub, 'set', ['tag-mode', 'remind']);
		await runOrg(stub, 'set', ['route-mode', 'observe']);
		await runOrg(stub, 'set', ['advisor-model', 'typesafe', 'jev-latest']);
		await runOrg(stub, 'set', ['min-confidence', '0.7']);
		const cfg = orgConfigStore.get();
		expect(cfg.tagClassify).toBe('remind');
		expect(cfg.memberRoute).toBe('observe');
		expect(cfg.provider).toBe('typesafe');
		expect(cfg.id).toBe('jev-latest');
		expect(cfg.minConfidence).toBe(0.7);
	});

	it('缺值的 set 报用法且不改字段（不静默清空/置 0）', async () => {
		const stub = stubPi();
		await runOrg(stub, 'set', ['background', '保留背景']);
		await runOrg(stub, 'set', ['policy', '保留策略']);
		await runOrg(stub, 'set', ['tags', 'notes:笔记']);
		await runOrg(stub, 'set', ['member-tags', 'worker', 'notes']);
		await runOrg(stub, 'set', ['launch-args', 'worker', '--no-permission-gate']);
		await runOrg(stub, 'set', ['advisor-model', 'typesafe', 'jev-latest']);
		const beforeCfg = orgConfigStore.get();
		const expectUsage = async (args: string[]) => {
			const out = await runOrg(stub, 'set', args);
			expect(out, `set ${args.join(' ')} 应报用法`).toContain('用法');
		};
		await expectUsage(['background']);
		await expectUsage(['policy']);
		await expectUsage(['tags']);
		await expectUsage(['member-tags', 'worker']);
		await expectUsage(['launch-args', 'worker']);
		await expectUsage(['profile', 'worker']);
		await expectUsage(['territory', 'worker']);
		await expectUsage(['advisor-model']);
		await expectUsage(['min-confidence']);
		const org = await readOrg('dev-team');
		expect(org.background).toBe('保留背景');
		expect(org.settings?.chiefPolicy).toBe('保留策略');
		expect(org.settings?.dispatchAdvisor?.tags).toEqual([{ id: 'notes', label: '笔记' }]);
		expect(org.members.find((m) => m.name === 'worker')?.tags).toEqual(['notes']);
		expect(org.members.find((m) => m.name === 'worker')?.launchArgs).toBe(
			'--no-permission-gate',
		);
		expect(orgConfigStore.get().provider).toBe('typesafe');
		expect(orgConfigStore.get().id).toBe('jev-latest');
		expect(orgConfigStore.get().minConfidence).toBe(beforeCfg.minConfidence);
	});
});

describe('设置后健康缓存重算（ADR-0158 D2）', () => {
	async function bringOnDuty(stub: ReturnType<typeof stubPi>): Promise<void> {
		aliveSockets.add(selfSocketPath('sess-cli'));
		await stub.on.get('session_start')?.({ reason: 'startup' }, cmdCtx());
	}
	async function onDutyInput(stub: ReturnType<typeof stubPi>): Promise<string> {
		const out = (await stub.on.get('input')?.(
			{ text: '在吗', streamingBehavior: undefined },
			cmdCtx(),
		)) as { action: string; text?: string };
		expect(out.action).toBe('transform');
		return out.text ?? '';
	}

	it('补全判定模型后，旧简报里的「未选择判定模型」消失', async () => {
		const stub = stubPi();
		await bringOnDuty(stub);
		const before = await onDutyInput(stub);
		expect(before).toContain('派活顾问未启用（未选择判定模型）');
		await runOrg(stub, 'set', ['advisor-model', 'typesafe', 'jev-latest']);
		const after = await onDutyInput(stub);
		expect(after).not.toContain('派活顾问未启用（未选择判定模型）');
	});

	it('改背景后其他未补全健康项仍保留（不整份删缓存）', async () => {
		const stub = stubPi();
		await bringOnDuty(stub);
		const before = await onDutyInput(stub);
		expect(before).toContain('本组织还没写派活策略');
		await runOrg(stub, 'set', ['background', '新背景']);
		const after = await onDutyInput(stub);
		expect(after).toContain('本组织还没写派活策略');
	});
});
