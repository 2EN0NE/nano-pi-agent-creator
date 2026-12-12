/**
 * 领地软拦的**接线集成**（ADR-0157 D2）：从真实的 `tool_call` / `input` 事件进去，
 * 断言"用户与模型能看见的结果"，而不是只测纯函数。
 *
 * 钉住的事（这正是 ADR-0157「验证方式」第 2 条，纯单测覆盖不到的那一半）：
 *  · 本条人类请求内**第一次**跨入他人领地 → `{ block: true }`，理由给出两条出路；
 *  · 同一条请求内**第二次**跨入 → 不再拦，但**仍留痕**（D2 事实层，违反判据明写
 *    「命中却不写任何事实记录」）；
 *  · `echo territory_override: <理由>` 之后整条请求放行；
 *  · 下一条人类消息的简报里，越界事实**独立成行**，且不得被并进「配置不足」那一行
 *    （ADR-0158 D2 ⑦ 的通道规则）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { logger } = vi.hoisted(() => ({
	logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@zenone/pi-logger', () => ({ createLogger: () => logger }));

import ext from '../../../extensions/auto/org/index.js';
import { CONTROL_SOCKET_EVENT } from '../../../extensions/auto/org/onduty.js';
import { buildDynamicBriefing, resetPresenceCache } from '../../../extensions/auto/org/briefing.js';
import type { HealthFinding } from '../../../extensions/auto/org/health.js';
import { createOrg, joinOrg } from '../../../extensions/auto/org/orgstore.js';
import { resetOrgConfigStore } from '../../../extensions/auto/org/config.js';
import { resetAuditStore } from '../../../extensions/auto/org/advisor-audit.js';
import { ORG_TOOL_NAMES } from '../../../extensions/auto/org/capability.js';
import { closeServers, listenFakeControl, writeRuntimeFile } from './org-lifecycle-helpers.js';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const ORG = 'dev-team';
let root = '';
let chiefDir = '';
let workerDir = '';
/** worker 声明的外部领地（模拟"产品仓"） */
let assayDir = '';
/** worker 的在岗载体：runtime 指向一个真在监听的 socket（judgePresence 才判非 sleeping） */
let workerSocket = '';
let workerServer: import('node:net').Server | null = null;
let origCwd = '';

type EvHandler = (event?: unknown, ctx?: unknown) => unknown;

function stubPi(): { on: Map<string, EvHandler>; emit: (channel: string, data: unknown) => void } {
	const on = new Map<string, EvHandler>();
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
		sendMessage: () => undefined,
		registerCommand: () => undefined,
		registerTool: () => undefined,
		getActiveTools: () => [...ORG_TOOL_NAMES],
		setActiveTools: () => undefined,
		getAllTools: () => [],
		getCommands: () => [],
		registerProvider: () => undefined,
	} as unknown as ExtensionAPI;
	ext(pi);
	return {
		on,
		emit: (channel, data) => {
			for (const fn of channels.get(channel) ?? []) fn(data);
		},
	};
}

const ctx = (): unknown => ({
	sessionManager: { getSessionId: () => 'sess-territory' },
	ui: {
		setStatus: () => undefined,
		notify: () => undefined,
		theme: { fg: (_c: unknown, t: string) => t },
	},
	modelRegistry: { getAvailableOfType: async () => [], classify: async () => ({}) },
});

/** 把 chief 送进在岗态：session_start + control 的「跟随启动 flag」广播（ADR-0046 D4） */
async function onDuty(): Promise<Map<string, EvHandler>> {
	const stub = stubPi();
	await (stub.on.get('session_start') as EvHandler)({ reason: 'startup' }, ctx());
	stub.emit(CONTROL_SOCKET_EVENT, { enabled: true, origin: 'startup' });
	// goOnDuty 是异步的（写 runtime / 采领地 / 采健康项），轮询而不是赌时序
	const deadline = Date.now() + 2000;
	while (Date.now() < deadline) {
		const tc = stub.on.get('tool_call');
		if (tc && logger.info.mock.calls.some((c) => String(c[0]).includes('在岗注册'))) break;
		await new Promise((r) => setTimeout(r, 20));
	}
	return stub.on;
}

/** 一次工具调用的返回值（`undefined` = 放行） */
function callTool(
	handlers: Map<string, EvHandler>,
	toolName: string,
	input: Record<string, unknown>,
): unknown {
	return handlers.get('tool_call')?.({ toolName, input }, ctx());
}

const hitLogs = (): string[] => logger.info.mock.calls.map((c) => String(c[0]));

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), 'org-territory-guard-'));
	process.env.ORG_ROOT = root;
	resetAuditStore(root);
	resetOrgConfigStore(root);
	resetPresenceCache();
	chiefDir = join(root, 'chief');
	workerDir = join(root, 'worker');
	assayDir = join(root, 'assay');
	for (const d of [chiefDir, workerDir, assayDir]) mkdirSync(d, { recursive: true });
	writeFileSync(
		join(chiefDir, 'pi.agent.json'),
		JSON.stringify({ name: 'chief', role: 'chief' }),
	);
	writeFileSync(
		join(workerDir, 'pi.agent.json'),
		JSON.stringify({
			name: 'worker',
			role: 'member',
			description: '写解析器',
			territory: [assayDir],
		}),
	);
	await createOrg(ORG, { name: 'chief', dir: chiefDir });
	await joinOrg(ORG, {
		manifest: { name: 'worker', role: 'member', description: '写解析器' },
		dir: workerDir,
	});
	// ADR-0157 D1 末条：领地「只在双方都**在岗**时生效」→ 默认把 worker 置为在岗
	// （runtime + 可连 socket）。守门用例都把 chief 送进在岗再调工具，与生产路径一致。
	workerSocket = join(root, 'worker.sock');
	workerServer = await listenFakeControl(workerSocket);
	await writeRuntimeFile(ORG, 'worker', {
		dir: workerDir,
		pid: process.pid,
		socketPath: workerSocket,
	});
	origCwd = process.cwd();
	process.chdir(chiefDir);
	for (const l of ['info', 'warn', 'error', 'debug'] as const) logger[l].mockClear();
});

afterEach(async () => {
	process.chdir(origCwd);
	if (workerServer) await closeServers([workerServer]);
	workerServer = null;
	delete process.env.ORG_ROOT;
	rmSync(root, { recursive: true, force: true });
});

describe('tool_call 接线：越界软拦只拦一次、但每次都留痕', () => {
	it('第一次跨入他人领地 → block，理由给出派活与表态两条出路', async () => {
		const handlers = await onDuty();
		const out = (await callTool(handlers, 'read', {
			path: join(assayDir, 'notes.md'),
		})) as { block?: boolean; reason?: string };
		expect(out?.block).toBe(true);
		expect(out?.reason).toContain('dispatch_task');
		expect(out?.reason).toContain('territory_override');
	});

	it('同一条请求内第二次跨入 → 不再拦，但仍写事实日志（D2 违反判据）', async () => {
		const handlers = await onDuty();
		await callTool(handlers, 'read', { path: join(assayDir, 'a.md') });
		const second = await callTool(handlers, 'read', { path: join(assayDir, 'b.md') });
		expect(second).toBeUndefined();
		expect(hitLogs()).toContain('领地越界（本条请求已拦过，只留痕）');
	});

	it('自己的注册目录不算越界（否则负责人每一步都要表态）', async () => {
		const handlers = await onDuty();
		expect(await callTool(handlers, 'read', { path: join(chiefDir, 'x.md') })).toBeUndefined();
	});

	// ADR-0157 D1 末条：「只在双方都在岗时生效」——对着一个已休眠成员的目录不需要表态。
	it('领地主人已休眠 → 不构成领地（不拦、不留痕）', async () => {
		resetPresenceCache();
		await writeRuntimeFile(ORG, 'worker', { dir: workerDir, pid: process.pid, socketPath: '' });
		const handlers = await onDuty();
		expect(
			await callTool(handlers, 'read', { path: join(assayDir, 'notes.md') }),
		).toBeUndefined();
		expect(hitLogs().some((l) => l.includes('领地越界'))).toBe(false);
	});

	it('`echo territory_override: <理由>` 之后整条请求放行', async () => {
		const handlers = await onDuty();
		await callTool(handlers, 'read', { path: join(assayDir, 'a.md') });
		await callTool(handlers, 'bash', { command: 'echo territory_override: 这次我自己看完' });
		expect(hitLogs()).toContain('越界表态（自己干）');
		expect(await callTool(handlers, 'read', { path: join(assayDir, 'b.md') })).toBeUndefined();
	});

	it('空理由的 echo 不算表态（拦截仍生效）', async () => {
		const handlers = await onDuty();
		await callTool(handlers, 'bash', { command: 'echo territory_override:' });
		const out = (await callTool(handlers, 'read', {
			path: join(assayDir, 'a.md'),
		})) as { block?: boolean };
		expect(out?.block).toBe(true);
	});

	// ADR-0157 D2：「表态的**唯一形态** = 一条 echo」；夹带其它命令的同名文本不解除拦截。
	it('复合命令（&& 串行）不构成表态：仍被当作普通越界调用拦下', async () => {
		const handlers = await onDuty();
		const out = (await callTool(handlers, 'bash', {
			command: `echo territory_override: 自己看 && cd ${assayDir}`,
		})) as { block?: boolean };
		expect(out?.block).toBe(true);
		expect(hitLogs().some((l) => l.includes('越界表态'))).toBe(false);
	});

	// ADR-0157 D1 末条：在岗判据必须在**命中那一刻**算（不能拿上岗那一刻的快照冻结）。
	it('主人中途休眠 → 本会话立刻不再拦它（不靠上岗时的快照）', async () => {
		const handlers = await onDuty();
		const first = (await callTool(handlers, 'read', {
			path: join(assayDir, 'a.md'),
		})) as { block?: boolean };
		expect(first?.block).toBe(true); // 在岗时确实拦

		// 主人休眠：runtime 仍在但 socket 不可连（judgePresence → sleeping）
		await writeRuntimeFile(ORG, 'worker', { dir: workerDir, pid: process.pid, socketPath: '' });
		resetPresenceCache();
		// 下一条人类消息 = 新请求（拦一次的作用域重置）
		await handlers.get('input')?.({ text: '继续', streamingBehavior: undefined }, ctx());

		expect(await callTool(handlers, 'read', { path: join(assayDir, 'b.md') })).toBeUndefined();
	});

	it('下一条人类消息：越界事实独立成行，且不并进「配置不足」那一行', async () => {
		const handlers = await onDuty();
		await callTool(handlers, 'read', { path: join(assayDir, 'a.md') });
		const out = (await handlers.get('input')?.(
			{ text: '继续', streamingBehavior: undefined },
			ctx(),
		)) as { action: string; text?: string };
		expect(out.action).toBe('transform');
		const lines = (out.text ?? '').split('\n');
		expect(lines.some((l) => l.startsWith('越界：') && l.includes('worker'))).toBe(true);
		expect(lines.some((l) => l.startsWith('配置不足：') && l.includes('越界'))).toBe(false);
	});

	it('事实只报一轮：再下一条人类消息不再重复（每轮现算）', async () => {
		const handlers = await onDuty();
		await callTool(handlers, 'read', { path: join(assayDir, 'a.md') });
		await handlers.get('input')?.({ text: '继续', streamingBehavior: undefined }, ctx());
		const second = (await handlers.get('input')?.(
			{ text: '再说一句', streamingBehavior: undefined },
			ctx(),
		)) as { action: string; text?: string };
		expect((second.text ?? '').includes('越界：')).toBe(false);
	});
});

describe('「配置不足」行的通道规则（ADR-0158 D2 ⑦）', () => {
	const listOnly: HealthFinding = {
		id: 'duty-off-persisted',
		text: '本目录记着**持久离岗**意愿',
		fix: '要上岗就 `/org on`',
		listOnly: true,
	};
	const inline: HealthFinding = {
		id: 'members-no-profile',
		text: '1 名成员缺简介（worker）',
		fix: '在成员视角按 `e` 确认/编辑简介',
	};

	it('listOnly 项（持久离岗）只进 /org health 列表，不进简报那一行', async () => {
		const text = await buildDynamicBriefing(ORG, 'chief', { health: [inline, listOnly] });
		expect(text).toContain('配置不足：1 名成员缺简介（worker）');
		expect(text).not.toContain('持久离岗');
	});

	it('只有 listOnly 项时整行不出现（否则人要开始无视这一行）', async () => {
		const text = await buildDynamicBriefing(ORG, 'chief', { health: [listOnly] });
		expect(text).not.toContain('配置不足：');
	});
});

describe('未上岗告知的原因会过期（ADR-0156 D5/D7）', () => {
	/** 一条人类消息的告知行（未在岗分支返回 transform） */
	async function offDutyLine(handlers: Map<string, EvHandler>): Promise<string> {
		const out = (await handlers.get('input')?.(
			{ text: '在吗', streamingBehavior: undefined },
			ctx(),
		)) as { action: string; text?: string };
		expect(out.action).toBe('transform');
		return out.text ?? '';
	}

	it('挡住上岗的进程退出后，那一行不再断言「已有在岗进程」', async () => {
		// 造一个「别的存活进程」（用父进程 pid：alive ∧ ≠ process.pid）+ 它的可连 socket
		const blockerSocket = join(root, 'blocker.sock');
		const blockerServer = await listenFakeControl(blockerSocket);
		try {
			await writeRuntimeFile(ORG, 'chief', {
				dir: chiefDir,
				pid: process.ppid,
				socketPath: blockerSocket,
			});
			const stub = stubPi();
			await (stub.on.get('session_start') as EvHandler)({ reason: 'startup' }, ctx());
			stub.emit(CONTROL_SOCKET_EVENT, { enabled: true, origin: 'startup' });
			// 自动上岗被 D5 拒：原因进缓存，下一轮告知行用它
			const deadline = Date.now() + 2000;
			let line = '';
			while (Date.now() < deadline) {
				line = await offDutyLine(stub.on);
				if (line.includes('已有在岗进程')) break;
				await new Promise((r) => setTimeout(r, 20));
			}
			expect(line).toContain('已有在岗进程');
			expect(line).toContain('--force');

			// 那个进程走了（runtime 消失）→ 原因必须复核并清掉，回到通用出路
			rmSync(join(root, 'dev-team', 'runtime', 'chief.json'), { force: true });
			const after = await offDutyLine(stub.on);
			expect(after).not.toContain('已有在岗进程');
			expect(after).toContain('本会话未上岗');
		} finally {
			await closeServers([blockerServer]);
		}
	});
});
