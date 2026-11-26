/**
 * 派活顾问的**接线集成**（ADR-0132 D5/D7/D8）：从 `input` 事件进去，看四种可见结果。
 *
 * 这一层刻意比单测"宽"：它驱动真实的扩展工厂与事件处理函数，只把两样东西换成替身——
 * ① 判定模型（外部 LLM 服务商，按 AGENTS.md 的 e2e 口径本就该 mock）；
 * ② control 的 socket 广播（把"上岗"这件事直接喂给 org，不用真起 control 进程）。
 * 于是断言的是**用户能看见的结果**：注入文本里有没有提醒、审计文件里有没有那条记录。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { logger } = vi.hoisted(() => ({
	logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@zenone/pi-logger', () => ({ createLogger: () => logger }));

import ext from '../../../extensions/auto/org/index.js';
import { CONTROL_SOCKET_EVENT } from '../../../extensions/auto/org/onduty.js';
import {
	createOrg,
	joinOrg,
	setAdvisorTags,
	setMemberTags,
} from '../../../extensions/auto/org/orgstore.js';
import {
	resetOrgConfigStore,
	saveDispatchAdvisorConfig,
} from '../../../extensions/auto/org/config.js';
import {
	resetAuditStore,
	type AdvisorAuditEntry,
} from '../../../extensions/auto/org/advisor-audit.js';
import { ORG_TOOL_NAMES } from '../../../extensions/auto/org/capability.js';
import { resetPresenceCache } from '../../../extensions/auto/org/briefing.js';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const ORG = 'dev-team';
let root = '';
let chiefDir = '';
let origCwd = '';
/** 判定模型的下一条答案：'notes' 命中标签 / 'none' 落空 / 'error' 失败 */
let nextChoice: string = 'none';
let classifyCalls = 0;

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
		// 活动集留空 = 能力受限（org 工具被白名单遮住的现场）；需要"健康"时由用例覆盖
		getActiveTools: () => (globalThis as { __orgActive?: string[] }).__orgActive ?? [],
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
	sessionManager: { getSessionId: () => 'sess-advisor' },
	ui: {
		setStatus: () => undefined,
		notify: () => undefined,
		theme: { fg: (_c: unknown, t: string) => t },
	},
	modelRegistry: {
		getAvailableOfType: async () => [{ provider: 'typesafe', id: 'jev-latest' }],
		classify: async () => {
			classifyCalls++;
			if (nextChoice === 'error') return { stopReason: 'error', errorMessage: '401' };
			return {
				stopReason: 'stop',
				answers: {
					scope: {
						type: 'choice',
						choice: nextChoice,
						probabilities: { [nextChoice]: 0.9 },
					},
				},
			};
		},
	},
});

/** 在岗所需的 org 数据 + 词表（chief + notes 成员，notes 标了「笔记检索」） */
async function seed(): Promise<void> {
	await createOrg(ORG, { name: 'chief', dir: chiefDir });
	const notesDir = join(root, 'notes');
	mkdirSync(notesDir, { recursive: true });
	writeFileSync(
		join(notesDir, 'pi.agent.json'),
		JSON.stringify({ name: 'notes', role: 'member', description: 'obsidian 笔记检索' }),
	);
	await joinOrg(ORG, {
		manifest: { name: 'notes', role: 'member', description: 'obsidian 笔记检索' },
		dir: notesDir,
	});
	await setAdvisorTags(ORG, [{ id: 'notes', label: '笔记检索' }]);
	await setMemberTags(ORG, 'notes', ['notes']);
}

async function onDuty(): Promise<Map<string, EvHandler>> {
	const stub = stubPi();
	await (stub.on.get('session_start') as EvHandler)({ reason: 'startup' }, ctx());
	// control 广播：跟随启动 flag 建的 socket ⇒ 自动上岗（ADR-0046 D4）
	stub.emit(CONTROL_SOCKET_EVENT, { enabled: true, origin: 'startup' });
	// goOnDuty 是异步的（写 runtime / 补投），等一拍
	await new Promise((r) => setTimeout(r, 40));
	return stub.on;
}

function auditLines(): AdvisorAuditEntry[] {
	const dir = join(root, '.pi', 'agent', 'extensions-data', 'org', 'audit');
	const { readdirSync } = require('node:fs') as typeof import('node:fs');
	const files = readdirSync(dir).filter((f: string) => f.endsWith('.jsonl'));
	return files.flatMap((f: string) =>
		readFileSync(join(dir, f), 'utf-8')
			.split('\n')
			.filter(Boolean)
			.map((l: string) => JSON.parse(l) as AdvisorAuditEntry),
	);
}

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), 'org-advisor-wiring-'));
	process.env.ORG_ROOT = root;
	resetAuditStore(root);
	// 档位/阈值/模型是**插件配置**（本机偏好）：指到临时 HOME，别写进开发者的真实配置
	resetOrgConfigStore(root);
	resetPresenceCache();
	saveDispatchAdvisorConfig({
		tagClassify: 'remind',
		memberRoute: 'observe',
		minConfidence: 0.6,
		// 判定模型必须**显式**选（ADR-0132 D3「模型不设缺省 id」）：未配置时一次调用都不发，
		// 下面「未配置模型」用例专门验那条零调用路径
		provider: 'typesafe',
		id: 'jev-latest',
	});
	resetPresenceCache();
	chiefDir = join(root, 'chief');
	mkdirSync(chiefDir, { recursive: true });
	writeFileSync(
		join(chiefDir, 'pi.agent.json'),
		JSON.stringify({ name: 'chief', role: 'chief' }),
	);
	origCwd = process.cwd();
	process.chdir(chiefDir);
	nextChoice = 'none';
	classifyCalls = 0;
	// 缺省"健康"：org 工具都在活动集里（能力受限用例会显式清空）
	(globalThis as { __orgActive?: string[] }).__orgActive = [...ORG_TOOL_NAMES];
	for (const l of ['info', 'warn', 'error', 'debug'] as const) logger[l].mockClear();
	await seed();
});

afterEach(async () => {
	process.chdir(origCwd);
	delete process.env.ORG_ROOT;
	(globalThis as { __orgActive?: string[] }).__orgActive = undefined;
	resetAuditStore();
	resetOrgConfigStore();
	rmSync(root, { recursive: true, force: true });
});

describe('派活顾问的四种可见结果（ADR-0132 D5/D7）', () => {
	it('命中标签 + 提醒档 → 本轮用户消息尾部多一条提醒，审计记 remind', async () => {
		const handlers = await onDuty();
		nextChoice = `${ORG}:notes`;
		const out = (await (handlers.get('input') as EvHandler)(
			{ text: '我 obsidian 里最近写的是什么', streamingBehavior: undefined },
			ctx(),
		)) as { action: string; text: string };
		expect(out.action).toBe('transform');
		expect(out.text).toContain('[org:派活建议]');
		expect(out.text).toContain('notes');
		expect(out.text).toContain('笔记检索');
		// 简报也在尾部（同一通道）：身份 + 技能路径
		expect(out.text).toContain('[org] dev-team · 我：负责人 chief');
		expect(out.text).toContain('SKILL.md');
		expect(auditLines().some((e) => e.action === 'remind' && e.tag === 'notes')).toBe(true);
	});

	it('只记录档 → 没有提醒，但审计里有 observe（可回答"为什么没提醒"）', async () => {
		saveDispatchAdvisorConfig({ tagClassify: 'observe' });
		const handlers = await onDuty();
		nextChoice = `${ORG}:notes`;
		const out = (await (handlers.get('input') as EvHandler)(
			{ text: '查一下笔记', streamingBehavior: undefined },
			ctx(),
		)) as { text: string };
		expect(out.text).not.toContain('[org:派活建议]');
		expect(auditLines().some((e) => e.action === 'observe')).toBe(true);
	});

	it('两级都落空（remind 档）→ 出一条「无匹配」提醒，不沉默（D5）', async () => {
		const handlers = await onDuty();
		nextChoice = 'none';
		const out = (await (handlers.get('input') as EvHandler)(
			{ text: '帮我订张机票', streamingBehavior: undefined },
			ctx(),
		)) as { text: string };
		expect(out.text).toContain('无匹配');
		expect(classifyCalls).toBeGreaterThanOrEqual(1);
		expect(auditLines().some((e) => e.action === 'no-match')).toBe(true);
	});

	it('两级都落空（observe 档）→ 只留痕、不打扰对话', async () => {
		saveDispatchAdvisorConfig({ tagClassify: 'observe' });
		const handlers = await onDuty();
		nextChoice = 'none';
		const out = (await (handlers.get('input') as EvHandler)(
			{ text: '帮我订张机票', streamingBehavior: undefined },
			ctx(),
		)) as { text: string };
		expect(out.text).not.toContain('[org:派活建议]');
		expect(auditLines().some((e) => e.action === 'no-match')).toBe(true);
	});

	it('能力受限（派活链路被遮）→ 强制降级：无提醒，审计记 degraded', async () => {
		(globalThis as { __orgActive?: string[] }).__orgActive = [];
		const handlers = await onDuty();
		nextChoice = `${ORG}:notes`;
		const out = (await (handlers.get('input') as EvHandler)(
			{ text: '我 obsidian 里最近写的是什么', streamingBehavior: undefined },
			ctx(),
		)) as { text: string };
		expect(out.text).not.toContain('[org:派活建议]');
		// 但必须如实告知能力受限（ADR-0131 D5）
		expect(out.text).toContain('能力受限');
		expect(auditLines().some((e) => e.reason?.includes('tools-masked'))).toBe(true);
	});

	it('只缺 org_wake（派活链路完好）→ 仍出提醒，并追一句「无法自动唤醒」（D7）', async () => {
		(globalThis as { __orgActive?: string[] }).__orgActive = ORG_TOOL_NAMES.filter(
			(n) => n !== 'org_wake',
		);
		const handlers = await onDuty();
		nextChoice = `${ORG}:notes`;
		const out = (await (handlers.get('input') as EvHandler)(
			{ text: '我 obsidian 里最近写的是什么', streamingBehavior: undefined },
			ctx(),
		)) as { text: string };
		expect(out.text).toContain('[org:派活建议]');
		expect(out.text).toContain('无法自动唤醒');
		expect(auditLines().some((e) => e.reason?.includes('tools-masked'))).toBe(false);
	});

	it('判定失败（401）→ fail-open：无提醒，审计记原因', async () => {
		const handlers = await onDuty();
		nextChoice = 'error';
		const out = (await (handlers.get('input') as EvHandler)(
			{ text: '查一下笔记', streamingBehavior: undefined },
			ctx(),
		)) as { text: string };
		expect(out.text).not.toContain('[org:派活建议]');
		expect(auditLines().some((e) => e.action === 'fail-open')).toBe(true);
	});

	it('未选择判定模型 → **零模型调用**（ADR-0132 D3「模型不设缺省 id」），审计记 fail-open', async () => {
		// 默认配置（provider/id 空串）就是新装状态：不许替用户挑一家供应商、也不许真打一次
		saveDispatchAdvisorConfig({ provider: null, id: null });
		const handlers = await onDuty();
		const out = (await (handlers.get('input') as EvHandler)(
			{ text: '我 obsidian 里最近写的是什么', streamingBehavior: undefined },
			ctx(),
		)) as { text: string };
		expect(classifyCalls).toBe(0);
		expect(out.text).not.toContain('[org:派活建议]');
		const fail = auditLines().find((e) => e.action === 'fail-open');
		expect(fail?.reason).toContain('未选择判定模型');
	});

	it('`/` 开头的消息也留一条门槛记录（D8：被门槛挡下也要能回答「为什么没提醒」）', async () => {
		const handlers = await onDuty();
		const out = (await (handlers.get('input') as EvHandler)(
			{ text: '/org tasks', streamingBehavior: undefined },
			ctx(),
		)) as { action: string };
		// 命令消息不附简报
		expect(out.action).toBe('continue');
		const skipped = auditLines().find((e) => e.action === 'gate-skip');
		expect(skipped?.gate).toBe('skip:slash');
		// 被挡下时只写真值部分：不写题面与置信度
		expect(skipped?.levels).toBeUndefined();
		expect(skipped?.prompt).toBeUndefined();
	});

	it('流式插话（steer）不判也不附简报，但留 `skip:steer` 痕（D8）', async () => {
		const handlers = await onDuty();
		nextChoice = `${ORG}:notes`;
		const out = (await (handlers.get('input') as EvHandler)(
			{ text: '顺便问一下笔记', streamingBehavior: 'steer' },
			ctx(),
		)) as { action: string };
		expect(out.action).toBe('continue'); // 插话不追加任何块（不挡当前这一轮）
		expect(classifyCalls).toBe(0); // 一次判定都不发
		const skipped = auditLines().find((e) => e.action === 'gate-skip');
		expect(skipped?.gate).toBe('skip:steer');
	});
});

describe('系统提示不被 org 触碰（ADR-0131 D1/D2 的接线面）', () => {
	it('上岗前后 before_agent_start 都不返回 systemPrompt', async () => {
		const handlers = await onDuty();
		const fn = handlers.get('before_agent_start') as EvHandler;
		expect(fn({ systemPrompt: 'SYS' })).toBeUndefined();
	});
});
