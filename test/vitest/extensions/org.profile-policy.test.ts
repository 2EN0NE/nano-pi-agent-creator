/**
 * 成员简介可见闭环（ticket 01）+ 派活策略一等数据（ticket 02）。
 *
 * 钉住的事：
 *  · 简介草稿的**提取规则**（首段 / `## 这是什么` 节 / 无 AGENTS.md），且**不用模型总结**；
 *  · `ensureManifestDraft` 只在缺 description 时动笔，人不被机器覆盖；
 *  · 简报的「职责」行带草稿标记、在岗行带同级成员的简介、`settings.chiefPolicy` 独占一行；
 *  · `org_fleet` 的名册行带简介与草稿标记；
 *  · org **不解释** `chiefPolicy` 的内容（只判非空）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const { logger } = vi.hoisted(() => ({
	logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@zenone/pi-logger', () => ({ createLogger: () => logger }));

import ext from '../../../extensions/auto/org/index.js';
import {
	DRAFT_MARK,
	buildDynamicBriefing,
	resetPresenceCache,
} from '../../../extensions/auto/org/briefing.js';
import {
	ensureManifestDraft,
	extractSummaryFromAgentsMd,
	loadManifest,
} from '../../../extensions/auto/org/manifest.js';
import { createOrg, readOrg, setChiefPolicy } from '../../../extensions/auto/org/orgstore.js';
import { CONTROL_SOCKET_EVENT } from '../../../extensions/auto/org/onduty.js';
import { ORG_TOOL_NAMES } from '../../../extensions/auto/org/capability.js';
import { closeServers, listenFakeControl, writeRuntimeFile } from './org-lifecycle-helpers.js';
import type { Server } from 'node:net';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Handler = (event?: unknown, ctx?: unknown) => unknown;
type Tool = {
	name: string;
	description?: string;
	execute?: (
		id: unknown,
		params: Record<string, unknown>,
	) => Promise<{
		content: { type: string; text: string }[];
	}>;
};

function stubPi(): {
	handlers: Map<string, Handler>;
	tools: Tool[];
	emit: (channel: string, data: unknown) => void;
} {
	const handlers = new Map<string, Handler>();
	const channels = new Map<string, Handler[]>();
	const tools: Tool[] = [];
	const pi = {
		on: (name: string, fn: Handler) => handlers.set(name, fn),
		events: {
			on: (name: string, fn: Handler) =>
				channels.set(name, [...(channels.get(name) ?? []), fn]),
			emit: () => undefined,
		},
		sendMessage: () => undefined,
		registerCommand: () => undefined,
		registerTool: (tool: Tool) => {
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

const ctx = (): unknown => ({
	sessionManager: { getSessionId: () => 'sess-profile' },
	ui: {
		setStatus: () => undefined,
		notify: () => undefined,
		theme: { fg: (_c: unknown, t: string) => t },
	},
	modelRegistry: { getAvailableOfType: async () => [], classify: async () => ({}) },
});

let tmpRoot = '';
let origCwd = '';
let servers: Server[] = [];

beforeEach(async () => {
	tmpRoot = mkdtempSync(join(tmpdir(), 'org-profile-'));
	process.env.ORG_ROOT = join(tmpRoot, 'orgdata');
	mkdirSync(join(tmpRoot, 'cwd'), { recursive: true });
	origCwd = process.cwd();
	process.chdir(join(tmpRoot, 'cwd'));
	servers = [];
	resetPresenceCache();
	for (const l of ['info', 'warn', 'error', 'debug'] as const) logger[l].mockClear();
});

afterEach(async () => {
	await closeServers(servers);
	process.chdir(origCwd);
	delete process.env.ORG_ROOT;
	rmSync(tmpRoot, { recursive: true, force: true });
});

/** 让成员「在岗」：fake control socket + runtime 记录（判据见 ADR-0043 D2） */
async function goOnline(name: string): Promise<void> {
	const socketPath = join(tmpRoot, `${name}.sock`);
	const server = await listenFakeControl(socketPath);
	servers.push(server);
	await writeRuntimeFile('dev-team', name, { socketPath, pid: process.pid, busy: false });
}

/** 轮询直到条件成立（goOnDuty 是异步的，固定 sleep 是脆的） */
async function until(cond: () => boolean | Promise<boolean>, ms = 1500): Promise<void> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await cond()) return;
		await sleep(20);
	}
}

describe('简介草稿的提取规则（ticket 01：不做模型总结）', () => {
	it('优先取 `## 这是什么` 节的第一段', async () => {
		const dir = join(tmpRoot, 'a');
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, 'AGENTS.md'),
			[
				'# 某仓库',
				'',
				'开头的废话，不是定位语。',
				'',
				'## 这是什么',
				'',
				'Auday Skill 把手机录音同步到本机供检索。',
				'',
				'## 命令入口',
				'',
				'别管这里',
			].join('\n'),
			'utf8',
		);
		expect(await extractSummaryFromAgentsMd(dir)).toBe(
			'Auday Skill 把手机录音同步到本机供检索。',
		);
	});

	it('没有该节时取标题后的第一段，且跳过表格与代码块', async () => {
		const dir = join(tmpRoot, 'b');
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, 'AGENTS.md'),
			['# 项目', '', '| 列 | 列 |', '| --- | --- |', '', '这是第一段正文。', ''].join('\n'),
			'utf8',
		);
		expect(await extractSummaryFromAgentsMd(dir)).toBe('这是第一段正文。');
	});

	it('没有 AGENTS.md → null（调用方保留「（未填写）」）', async () => {
		const dir = join(tmpRoot, 'c');
		mkdirSync(dir, { recursive: true });
		expect(await extractSummaryFromAgentsMd(dir)).toBeNull();
	});
});

describe('ensureManifestDraft：只在缺简介时动笔', () => {
	it('无 pi.agent.json → 起草并落盘，标 draft: true', async () => {
		const dir = join(tmpRoot, 'd');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'AGENTS.md'), '# x\n\n本仓库只放工作笔记与脚本。\n', 'utf8');
		const out = await ensureManifestDraft(dir, null);
		expect(out.drafted).toBe(true);
		expect(out.manifest?.description).toBe('本仓库只放工作笔记与脚本。');
		const onDisk = JSON.parse(readFileSync(join(dir, 'pi.agent.json'), 'utf8'));
		expect(onDisk.description).toBe('本仓库只放工作笔记与脚本。');
		expect(onDisk.draft).toBe(true);
	});

	it('已有 description（含人工写的）绝不覆盖', async () => {
		const dir = join(tmpRoot, 'e');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'AGENTS.md'), '# x\n\n机器可能想写的句子。\n', 'utf8');
		writeFileSync(
			join(dir, 'pi.agent.json'),
			JSON.stringify({ name: 'e', description: '人写的职责' }),
			'utf8',
		);
		const out = await ensureManifestDraft(dir, await loadManifest(dir));
		expect(out.drafted).toBe(false);
		expect(out.manifest?.description).toBe('人写的职责');
		expect(JSON.parse(readFileSync(join(dir, 'pi.agent.json'), 'utf8')).draft).toBeUndefined();
	});

	it('保留 manifest 里其它字段（只补 description 与 draft）', async () => {
		const dir = join(tmpRoot, 'f');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'AGENTS.md'), '# x\n\n一句定位。\n', 'utf8');
		writeFileSync(join(dir, 'pi.agent.json'), JSON.stringify({ tools: ['bash'] }), 'utf8');
		await ensureManifestDraft(dir, await loadManifest(dir));
		const onDisk = JSON.parse(readFileSync(join(dir, 'pi.agent.json'), 'utf8'));
		expect(onDisk.tools).toEqual(['bash']);
		expect(onDisk.description).toBe('一句定位。');
		expect(onDisk.draft).toBe(true);
	});
});

describe('简报与名册：简介可见（ticket 01）+ 派活策略（ticket 02）', () => {
	async function seed(): Promise<void> {
		const chief = process.cwd();
		const worker = join(tmpRoot, 'worker');
		mkdirSync(worker, { recursive: true });
		writeFileSync(
			join(chief, 'pi.agent.json'),
			JSON.stringify({ name: 'chief', role: 'chief', description: '定方向', draft: true }),
			'utf8',
		);
		writeFileSync(
			join(worker, 'pi.agent.json'),
			JSON.stringify({ name: 'worker-a', role: 'member', description: '写解析器' }),
			'utf8',
		);
		await createOrg('dev-team', { name: 'chief', dir: chief });
		const { joinOrg } = await import('../../../extensions/auto/org/orgstore.js');
		await joinOrg('dev-team', {
			manifest: { name: 'worker-a', role: 'member', description: '写解析器' },
			dir: worker,
		});
	}

	it('职责行带草稿标记；在岗行带同级成员简介', async () => {
		await seed();
		await goOnline('chief');
		await goOnline('worker-a');
		const text = await buildDynamicBriefing('dev-team', 'chief', {
			selfDescription: '定方向',
			selfDraft: true,
		});
		expect(text).toContain(`职责：定方向 ${DRAFT_MARK}`);
		expect(text).toMatch(/worker-a .*写解析器|worker-a .*· 写解析器/);
		// 已确认的成员不带草稿标记
		expect(text).not.toContain(`写解析器 ${DRAFT_MARK}`);
	});

	it('settings.chiefPolicy 独占一行；空值不渲染该行', async () => {
		await seed();
		expect(await buildDynamicBriefing('dev-team', 'chief', {})).not.toContain('派活策略：');
		await setChiefPolicy('dev-team', '需要别人地盘的凭据才能做的事，一律派');
		const text = await buildDynamicBriefing('dev-team', 'chief', {});
		expect(text).toContain('派活策略：需要别人地盘的凭据才能做的事，一律派');
	});

	it('org 不解释策略内容：写入原样保留（含换行外的空白归一）', async () => {
		await seed();
		await setChiefPolicy('dev-team', '  任意  乱写 的句子  ');
		expect((await readOrg('dev-team')).settings?.chiefPolicy).toBe('任意  乱写 的句子');
	});

	it('org_fleet 的名册行带简介与草稿标记', async () => {
		await seed();
		const { handlers, tools, emit } = stubPi();
		await handlers.get('session_start')?.({ reason: 'startup' }, ctx());
		emit(CONTROL_SOCKET_EVENT, { enabled: true, origin: 'startup' });
		let text = '';
		// 工具在 goOnDuty 里注册（ADR-0041 D2），而 goOnDuty 是异步的 → 轮询而不是赌时序
		await until(async () => {
			const fleet = tools.find((t) => t.name === 'org_fleet');
			if (!fleet?.execute) return false;
			const res = await fleet.execute({}, {});
			text = res?.content[0]?.text ?? '';
			// goOnDuty 会把 manifest 快照（含 draft）回写进 org.json，等它落盘
			return text.includes(DRAFT_MARK);
		});
		expect(tools.find((t) => t.name === 'org_fleet')?.execute).toBeTruthy();
		expect(text).toContain('定方向');
		expect(text).toContain(DRAFT_MARK); // chief 的简介是草稿
		expect(text).toContain('写解析器'); // 成员简介可见
	});
});
