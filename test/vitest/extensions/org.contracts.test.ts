/**
 * org 的工具硬契约与接线不变量（ADR-0131 D1/D3/D4）。
 *
 * 为什么这两类东西必须被钉住：
 *  · D4 —— 契约住在工具描述里，是因为**技能可能整场缺席**（上岗晚于 `resources_discover`）。
 *    只有描述是每轮都在场的那一份；它一旦被"简化"掉，正确性就重新押回技能上。
 *  · D1 —— org 一旦又往系统提示里写东西，归属一变就整段提示失效，`/reload` 又会变回必需品。
 *
 * 口径：用 stub pi 驱动扩展工厂（同 `org.wake-auth.test.ts`），断言**处理函数的返回值**与
 * **真正注册给模型的工具描述**（`registerTool` 的入参，不是常量表——那张表只是一份影子副本，
 * 有人把 `description:` 改成了别的字串时它不会变）；真正的「尾部块出现在真实会话里」由 e2e / UAT 覆盖。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { logger } = vi.hoisted(() => ({
	logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@zenone/pi-logger', () => ({ createLogger: () => logger }));

import ext from '../../../extensions/auto/org/index.js';
import {
	DISPATCH_TASK_DESC,
	ORG_FLEET_DESC,
	ORG_REPORT_DESC,
	ORG_REVIEW_DESC,
} from '../../../extensions/auto/org/contracts.js';
import { createOrg } from '../../../extensions/auto/org/orgstore.js';
import { CONTROL_SOCKET_EVENT } from '../../../extensions/auto/org/onduty.js';
import { ORG_TOOL_NAMES } from '../../../extensions/auto/org/capability.js';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

type Handler = (event?: unknown, ctx?: unknown) => unknown;
/** 真正被注册的工具（`description` 就是进 `<tools>` 段那一份） */
type RegisteredTool = { name: string; description?: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 捕获扩展注册的事件处理函数与工具（工具仅在岗注册，见 ADR-0041 D2） */
function stubPi(): {
	handlers: Map<string, Handler>;
	tools: RegisteredTool[];
	emit: (channel: string, data: unknown) => void;
} {
	const handlers = new Map<string, Handler>();
	const channels = new Map<string, Handler[]>();
	const tools: RegisteredTool[] = [];
	const pi = {
		on: (name: string, fn: Handler) => {
			handlers.set(name, fn);
		},
		events: {
			on: (name: string, fn: Handler) => {
				channels.set(name, [...(channels.get(name) ?? []), fn]);
			},
			emit: () => undefined,
		},
		sendMessage: () => undefined,
		registerCommand: () => undefined,
		registerTool: (tool: RegisteredTool) => {
			tools.push(tool);
		},
		getActiveTools: () => [...ORG_TOOL_NAMES],
		setActiveTools: () => undefined,
		getAllTools: () => [],
		getCommands: () => [],
		registerProvider: () => undefined,
	} as unknown as ExtensionAPI;
	ext(pi);
	return {
		handlers,
		tools,
		emit: (channel, data) => {
			for (const fn of channels.get(channel) ?? []) fn(data);
		},
	};
}

/** 在岗所需的 ctx 替身（同 `org.advisor-wiring.test.ts`） */
const ctx = (): unknown => ({
	sessionManager: { getSessionId: () => 'sess-contracts' },
	ui: {
		setStatus: () => undefined,
		notify: () => undefined,
		theme: { fg: (_c: unknown, t: string) => t },
	},
	modelRegistry: { getAvailableOfType: async () => [], classify: async () => ({}) },
});

let tmpRoot = '';
let origCwd = '';

beforeEach(async () => {
	tmpRoot = mkdtempSync(join(tmpdir(), 'org-contracts-'));
	process.env.ORG_ROOT = join(tmpRoot, 'orgdata');
	mkdirSync(join(tmpRoot, 'cwd'), { recursive: true });
	origCwd = process.cwd();
	process.chdir(join(tmpRoot, 'cwd'));
	for (const l of ['info', 'warn', 'error', 'debug'] as const) logger[l].mockClear();
	// 本目录作为负责人加入一个 org（工具只在岗注册，D4 的断言必须先上岗）
	writeFileSync(
		join(process.cwd(), 'pi.agent.json'),
		JSON.stringify({ name: 'chief', role: 'chief' }),
	);
	await createOrg('dev-team', { name: 'chief', dir: process.cwd() });
});

afterEach(() => {
	process.chdir(origCwd);
	delete process.env.ORG_ROOT;
	rmSync(tmpRoot, { recursive: true, force: true });
});

/** 上岗（工具只在岗注册，ADR-0041 D2）→ 拿到真正进 `<tools>` 段的描述 */
async function onDutyDescriptions(): Promise<(name: string) => string | undefined> {
	const { handlers, tools, emit } = stubPi();
	await handlers.get('session_start')?.({ reason: 'startup' }, ctx());
	// control 广播：跟随启动 flag 建的 socket ⇒ 自动上岗（ADR-0046 D4）
	emit(CONTROL_SOCKET_EVENT, { enabled: true, origin: 'startup' });
	await sleep(60);
	expect(tools.length).toBeGreaterThan(0); // 没注册成 → 下面的断言什么也没验
	return (name: string) => tools.find((t) => t.name === name)?.description;
}

describe('工具描述里的硬契约（ADR-0131 D4：技能缺席也必须在场）', () => {
	it('注册给模型的四份描述**就是**契约常量（常量表只是影子副本，不是判据）', async () => {
		const desc = await onDutyDescriptions();
		expect(desc('dispatch_task')).toBe(DISPATCH_TASK_DESC);
		expect(desc('org_fleet')).toBe(ORG_FLEET_DESC);
		expect(desc('org_report')).toBe(ORG_REPORT_DESC);
		expect(desc('org_review')).toBe(ORG_REVIEW_DESC);
	});

	it('派活：先感知、睡眠成员的去向、不可静默降级', async () => {
		const d = (await onDutyDescriptions())('dispatch_task') ?? '';
		expect(d).toContain('org_fleet');
		expect(d).toContain('收件箱');
		expect(d).toContain('不可静默降级');
	});

	it('交付：产出必须可指认，只说不调等于没交付', async () => {
		const d = (await onDutyDescriptions())('org_report') ?? '';
		expect(d).toContain('产出文件');
		expect(d).toContain('等于没交付');
	});

	it('验收：只归派发人，且通过即铁终态', async () => {
		const d = (await onDutyDescriptions())('org_review') ?? '';
		expect(d).toContain('铁终态');
		expect(d).toContain('派发人');
	});

	it('名册：派活前先看它，不用记忆替代', async () => {
		const d = (await onDutyDescriptions())('org_fleet') ?? '';
		expect(d).toContain('派活前');
		expect(d).toContain('状态截至');
	});
});

describe('接线不变量（ADR-0131 D1/D3）', () => {
	it('before_agent_start 不得返回 systemPrompt：org 不碰系统提示', () => {
		const { handlers } = stubPi();
		const fn = handlers.get('before_agent_start');
		expect(fn).toBeTypeOf('function');
		const out = fn?.({ systemPrompt: 'SYS-PROMPT-UNCHANGED' });
		expect(out).toBeUndefined();
	});

	it('未在岗时 input 不注入**简报块**，只给一行未上岗告知（ADR-0156 D7）', async () => {
		const { handlers } = stubPi();
		const out = (await handlers.get('input')?.({
			text: '随便一句话',
			streamingBehavior: undefined,
		})) as { action: string; text?: string };
		expect(out.action).toBe('transform');
		// 只有那一行，没有简报的归属层/现状层（那两半只在岗时注入）
		expect(out.text).toContain('本会话未上岗');
		expect(out.text).not.toContain('[org 在岗简报]');
		expect(out.text).not.toContain('未结：我派');
	});

	it('未在岗时斜杠命令与插话都不附加那一行（不污染命令与插话语义）', async () => {
		const { handlers } = stubPi();
		expect(
			await handlers.get('input')?.({ text: '/org status', streamingBehavior: undefined }),
		).toEqual({ action: 'continue' });
		expect(
			await handlers.get('input')?.({ text: '补充一句', streamingBehavior: 'steer' }),
		).toEqual({ action: 'continue' });
	});

	it('未在岗时 resources_discover 不贡献技能（门控语义不变）', async () => {
		const { handlers } = stubPi();
		expect(await handlers.get('resources_discover')?.({})).toBeUndefined();
	});
});
