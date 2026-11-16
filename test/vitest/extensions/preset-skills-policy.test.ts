/**
 * preset 的只读访问器 `hasSkillsPolicy()`（ADR-0115 D4 的消费契约）
 *
 * 判据是「preset 声明过 skills 白名单」（overlay 存在，含尚未应用的 pending），
 * **不是**「有效可见集 ≠ 全量」——后者会把用户用 `/skills` 手工关掉几个技能误判成策略。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

vi.mock('@zenone/pi-selector', () => ({
	showSelect: vi.fn(),
	showConfirm: vi.fn(),
	showConfirmDestructive: vi.fn(),
	isSelecting: () => false,
}));
vi.mock('../../../extensions/meta/preset/model.js', () => ({
	default: vi.fn(),
	registerModelApi: vi.fn(),
	pickModel: vi.fn(),
}));

import presetExtension from '../../../extensions/meta/preset/index.js';

const ORIGINAL_HOME = process.env.HOME;
let tmpHome: string;
let tmpCwd: string;

function setupDirs(projectConfig?: Record<string, unknown>): void {
	tmpHome = resolve(tmpdir(), `preset-skills-policy-${randomUUID()}`);
	tmpCwd = resolve(tmpHome, 'cwd');
	mkdirSync(resolve(tmpCwd, '.pi', 'extensions-data', 'preset'), { recursive: true });
	if (projectConfig) {
		writeFileSync(
			resolve(tmpCwd, '.pi', 'extensions-data', 'preset', 'config.json'),
			JSON.stringify(projectConfig),
			'utf8',
		);
	}
	process.env.HOME = tmpHome;
}

beforeEach(() => {
	process.env.HOME = ORIGINAL_HOME;
});

afterEach(() => {
	process.env.HOME = ORIGINAL_HOME;
	try {
		rmSync(tmpHome, { recursive: true, force: true });
	} catch {
		/* ignore */
	}
	delete (globalThis as Record<string, unknown>).__skillsApi;
});

function makeFakePi() {
	const handlers: Record<string, Array<(e: unknown, ctx: unknown) => unknown>> = {};
	const commands: Record<string, (args: string, ctx: unknown) => Promise<void>> = {};
	const pi = {
		on: (event: string, handler: (e: unknown, ctx: unknown) => unknown) => {
			(handlers[event] ??= []).push(handler);
		},
		registerCommand: (
			name: string,
			def: { handler: (a: string, c: unknown) => Promise<void> },
		) => {
			commands[name] = def.handler;
		},
		registerFlag: () => {},
		registerShortcut: () => {},
		getFlag: () => undefined,
		getThinkingLevel: () => 'off',
		setThinkingLevel: () => {},
		getActiveTools: () => ['read', 'bash'],
		setActiveTools: () => {},
		getSettings: () => ({}),
		getAllTools: () => [],
		appendEntry: () => {},
		setModel: async () => true,
		sendMessage: () => {},
	};
	return { pi, handlers, commands };
}

function makeCtx(overrides: { customResult?: string } = {}) {
	return {
		cwd: tmpCwd,
		hasUI: true,
		model: { provider: 'mock', id: 'm1' },
		modelRegistry: {
			getAvailable: () => [],
			hasConfiguredAuth: () => true,
			find: (p: string, m: string) => ({ provider: p, id: m }),
		},
		ui: {
			notify: () => {},
			setStatus: () => {},
			theme: { fg: (_c: string, t: string) => t },
			custom: async () => overrides.customResult ?? '(none)',
			input: async () => undefined,
			editor: async () => undefined,
		},
		sessionManager: {
			getSessionId: () => 'sess-skills-policy',
			getEntries: () => [],
			getBranch: () => [],
		},
		getSystemPromptOptions: () => ({ skills: [] }),
		getSystemPrompt: () => '',
	};
}

async function fire(
	handlers: Record<string, Array<(e: unknown, ctx: unknown) => unknown>>,
	event: string,
	payload: unknown,
	ctx: unknown,
): Promise<void> {
	for (const handler of handlers[event] ?? []) await handler(payload, ctx);
}

function skillsApi() {
	return (
		globalThis as {
			__skillsApi?: { hasSkillsPolicy?: () => boolean; isLoaded?: () => boolean };
		}
	).__skillsApi;
}

describe('hasSkillsPolicy', () => {
	it('未激活任何 preset → false', async () => {
		setupDirs({ plan: { skills: ['a'] } });
		const { pi, handlers } = makeFakePi();
		presetExtension(pi as never);
		await fire(handlers, 'session_start', null, makeCtx());
		expect(skillsApi()?.hasSkillsPolicy?.()).toBe(false);
	});

	it('preset 声明 skills 空集 → true', async () => {
		setupDirs({ plan: { skills: [] } });
		const { pi, handlers, commands } = makeFakePi();
		presetExtension(pi as never);
		const ctx = makeCtx();
		await fire(handlers, 'session_start', null, ctx);
		await commands['preset']('plan', ctx);
		expect(skillsApi()?.hasSkillsPolicy?.()).toBe(true);
	});

	it('preset 声明 skills 白名单（技能清单尚未收集，pending）→ 仍为 true', async () => {
		setupDirs({ plan: { skills: ['a'] } });
		const { pi, handlers, commands } = makeFakePi();
		presetExtension(pi as never);
		const ctx = makeCtx();
		await fire(handlers, 'session_start', null, ctx);
		await commands['preset']('plan', ctx);
		expect(skillsApi()?.isLoaded?.()).toBe(false);
		expect(skillsApi()?.hasSkillsPolicy?.()).toBe(true);
	});

	it('清除 preset 后回到 false', async () => {
		setupDirs({ plan: { skills: ['a'] } });
		const { pi, handlers, commands } = makeFakePi();
		presetExtension(pi as never);
		const ctx = makeCtx();
		await fire(handlers, 'session_start', null, ctx);
		await commands['preset']('plan', ctx);
		expect(skillsApi()?.hasSkillsPolicy?.()).toBe(true);

		await commands['preset']('', makeCtx());
		expect(skillsApi()?.hasSkillsPolicy?.()).toBe(false);
	});

	it('preset 未声明 skills 维度 → false（不约束就不锁定）', async () => {
		setupDirs({ plan: { tools: ['read'] } });
		const { pi, handlers, commands } = makeFakePi();
		presetExtension(pi as never);
		const ctx = makeCtx();
		await fire(handlers, 'session_start', null, ctx);
		await commands['preset']('plan', ctx);
		expect(skillsApi()?.hasSkillsPolicy?.()).toBe(false);
	});
});
