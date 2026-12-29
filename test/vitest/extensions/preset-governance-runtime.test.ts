import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

vi.mock('@zenone/pi-selector', () => ({
	showSelect: vi.fn(),
	showConfirm: vi.fn(),
	showConfirmDestructive: vi.fn(),
	isSelecting: () => false,
	isAttended: () => true,
}));
vi.mock('../../../extensions/meta/preset/model.js', () => ({
	default: vi.fn(),
	registerModelApi: vi.fn(),
	pickModel: vi.fn(),
}));

import presetExtension from '../../../extensions/meta/preset/index.js';
import {
	evidenceFilePath,
	listDriftCandidates,
	loadDriftEvents,
	recordPreferenceEvidence,
} from '../../../extensions/meta/preset/governance.js';
import { resolveLockedToggle } from '../../../extensions/meta/preset/locked-toggle.js';

const ORIGINAL_HOME = process.env.HOME;

function setupProject(): { home: string; cwd: string } {
	const home = resolve(tmpdir(), `preset-gov-runtime-${randomUUID()}`);
	const cwd = join(home, 'project');
	mkdirSync(join(cwd, '.pi', 'extensions-data', 'preset'), { recursive: true });
	writeFileSync(
		join(cwd, '.pi', 'extensions-data', 'preset', 'config.json'),
		JSON.stringify({
			plan: { tools: ['read'] },
			other: { tools: ['edit'] },
		}),
	);
	process.env.HOME = home;
	return { home, cwd };
}

function makePi(
	allTools = ['read', 'bash', 'edit', 'write'],
	sourceInfoOverrides: Record<string, Record<string, unknown>> = {},
) {
	const handlers: Record<string, Array<(e: unknown, ctx: unknown) => unknown>> = {};
	const commands: Record<string, (args: string, ctx: unknown) => Promise<void>> = {};
	let active = [...allTools];
	const activeRef = {
		get current() {
			return active;
		},
		set current(v: string[]) {
			active = [...v];
		},
	};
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
		getActiveTools: () => [...active],
		setActiveTools: (tools: string[]) => {
			active = [...tools];
		},
		getSettings: () => ({ defaultTools: undefined }),
		getAllTools: () =>
			allTools.map((name) => ({
				name,
				sourceInfo: sourceInfoOverrides[name] ?? {
					source: ['read', 'bash', 'edit', 'write'].includes(name)
						? 'builtin'
						: 'extension',
					path: `<builtin:${name}>`,
				},
			})),
		getCommands: () => [],
		appendEntry: () => {},
		setModel: async () => true,
		sendMessage: () => {},
	};
	return { pi, handlers, commands, activeRef };
}

function makeCtx(cwd: string, sessionId = 'sess-1') {
	const notifyCalls: Array<{ message: string; type: string }> = [];
	const statusCalls: Array<{ key: string; text: string }> = [];
	const ctx = {
		cwd,
		mode: 'tui',
		hasUI: true,
		model: { provider: 'mock', id: 'm1' },
		modelRegistry: {
			getAvailable: () => [],
			hasConfiguredAuth: () => true,
			find: (p: string, m: string) => ({ provider: p, id: m }),
		},
		ui: {
			notify: (message: string, type: string) => notifyCalls.push({ message, type }),
			setStatus: (key: string, text: string) => statusCalls.push({ key, text }),
			theme: { fg: (_c: string, t: string) => t },
			custom: async () => undefined,
			input: async () => undefined,
			editor: async () => undefined,
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getEntries: () => [],
			getBranch: () => [],
		},
		getSystemPromptOptions: () => ({ skills: [] }),
		getSystemPrompt: () => '',
	};
	return { ctx, notifyCalls, statusCalls };
}

async function fire(
	handlers: Record<string, Array<(e: unknown, ctx: unknown) => unknown>>,
	event: string,
	ctx: unknown,
): Promise<void> {
	for (const h of handlers[event] ?? []) await h(null, ctx);
}

const DOWN = '\x1b[B';
const TAB = '\t';
const ENTER = '\r';
const ESC = '\x1b';

type PanelLike = { handleInput(data: string): void; render(width: number): string[] };
type Script = (panel: PanelLike) => void;

function installCustom(
	ctx: { ui: Record<string, unknown> },
	scripts: Script[],
): { readonly calls: number } {
	let calls = 0;
	const queue = [...scripts];
	ctx.ui.custom = async (
		factory: (
			tui: { terminal: { rows: number }; requestRender: () => void },
			theme: { fg: (c: string, t: string) => string; bold: (t: string) => string },
			kb: Record<string, never>,
			done: (result: unknown) => void,
		) => PanelLike,
	) =>
		new Promise((resolve) => {
			calls++;
			const script = queue.shift();
			const panel = factory(
				{ terminal: { rows: 24 }, requestRender: () => {} },
				{ fg: (_c, t) => t, bold: (t) => t },
				{},
				resolve,
			);
			if (script) script(panel);
			else panel.handleInput(ESC);
		});
	return {
		get calls() {
			return calls;
		},
	};
}

afterEach(() => {
	process.env.HOME = ORIGINAL_HOME;
	delete (globalThis as Record<string, unknown>).__toolsApi;
	delete (globalThis as Record<string, unknown>).__skillsApi;
	delete (globalThis as Record<string, unknown>).__presetGuard;
	delete (globalThis as Record<string, unknown>).__presetGovernanceApi;
});

describe('preset 运行时治理接线（ADR-0181）', () => {
	it('切换预选摘要要说明目标未声明模型/思考等级时会被解除锁定（ADR-0181 D1）', async () => {
		const home = resolve(tmpdir(), `preset-gov-switch-${randomUUID()}`);
		const cwd = join(home, 'project');
		mkdirSync(join(cwd, '.pi', 'extensions-data', 'preset'), { recursive: true });
		writeFileSync(
			join(cwd, '.pi', 'extensions-data', 'preset', 'config.json'),
			JSON.stringify({
				plan: {
					tools: ['read'],
					provider: 'mock',
					model: 'm1',
					thinkingLevel: 'high',
				},
				other: { tools: ['read', 'bash'] },
			}),
		);
		process.env.HOME = home;
		try {
			const { pi, handlers, commands } = makePi();
			presetExtension(pi as never);
			const { ctx } = makeCtx(cwd);
			await fire(handlers, 'session_start', ctx);
			await commands['preset']('plan', ctx);
			const gov = (
				globalThis as {
					__presetGovernanceApi?: {
						findSwitchCandidates: (
							d: string,
							i: string,
							e: boolean,
						) => Array<{ name: string; summary: string }>;
					};
				}
			).__presetGovernanceApi;
			const other = gov
				?.findSwitchCandidates('tools', 'bash', true)
				.find((c) => c.name === 'other');
			expect(other?.summary).toContain('模型：解除锁定');
			expect(other?.summary).toContain('thinking：解除锁定');
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it('临时突破立即生效并记录证据，切换预设后不复活', async () => {
		const { home, cwd } = setupProject();
		try {
			const { pi, handlers, commands } = makePi();
			presetExtension(pi as never);
			const { ctx } = makeCtx(cwd);
			await fire(handlers, 'session_start', ctx);
			await commands['preset']('plan', ctx);

			const toolsApi = (globalThis as { __toolsApi?: { getEffective: () => string[] } })
				.__toolsApi;
			expect(toolsApi?.getEffective()).toEqual(['read']);
			const gov = (
				globalThis as {
					__presetGovernanceApi?: {
						findSwitchCandidates: (d: string, i: string, e: boolean) => unknown[];
						temporaryOverride: (
							d: 'tools' | 'skills',
							i: string,
							e: boolean,
							c: unknown,
						) => boolean;
						switchPreset: (n: string, c: unknown) => Promise<boolean>;
					};
				}
			).__presetGovernanceApi;
			expect(gov?.findSwitchCandidates('tools', 'bash', true).length).toBeGreaterThan(0);
			expect(gov?.temporaryOverride('tools', 'bash', true, ctx)).toBe(true);
			expect(toolsApi?.getEffective()).toEqual(['read', 'bash']);
			const evidence = readFileSync(evidenceFilePath(cwd), 'utf8');
			expect(evidence).toContain('"item": "bash"');
			expect(evidence).toContain('sess-1');

			await gov?.switchPreset('other', ctx);
			expect(toolsApi?.getEffective()).toEqual(['edit']);
			await gov?.switchPreset('plan', ctx);
			expect(toolsApi?.getEffective()).toEqual(['read']);
			expect(evidenceFilePath(cwd).startsWith(home)).toBe(true);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it('turn 边界纠偏记录漂移事件（含差异与来源类别）', async () => {
		const { home, cwd } = setupProject();
		try {
			const { pi, handlers, commands, activeRef } = makePi();
			presetExtension(pi as never);
			const { ctx } = makeCtx(cwd, 'sess-drift-1');
			await fire(handlers, 'session_start', ctx);
			await commands['preset']('plan', ctx);
			activeRef.current = ['read', 'bash'];
			await fire(handlers, 'turn_start', ctx);
			const path = join(
				home,
				'.pi',
				'agent',
				'extensions-data',
				'preset',
				'drift-events.jsonl',
			);
			const content = readFileSync(path, 'utf8').trim();
			const event = JSON.parse(content.split('\n')[0]!) as {
				dimension: string;
				item: string;
				direction: string;
				writerCategory: string;
				sessionId: string;
			};
			expect(event.dimension).toBe('tools');
			expect(event.item).toBe('bash');
			expect(event.direction).toBe('added');
			expect(event.writerCategory).toBe('unattributed');
			expect(event.sessionId).toBe('sess-drift-1');
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it('工具提供者不等于写者：来源路径只作证据，不产生停用建议（ADR-0181 D6）', async () => {
		const { home, cwd } = setupProject();
		try {
			const provider = join(cwd, '.pi/extensions/editor.ts');
			// 活动集刻意不等于「默认工具选择」——否则会先被判成会话恢复（另一条分支）。
			const { pi, handlers, commands, activeRef } = makePi(
				['read', 'bash', 'edit', 'write'],
				{
					edit: {
						source: 'local',
						path: provider,
						scope: 'project',
						origin: 'top-level',
					},
				},
			);
			presetExtension(pi as never);
			for (const sessionId of ['sess-provider-1', 'sess-provider-2']) {
				const { ctx } = makeCtx(cwd, sessionId);
				await fire(handlers, 'session_start', ctx);
				await commands['preset']('plan', ctx);
				activeRef.current = ['read', 'edit'];
				await fire(handlers, 'turn_start', ctx);
			}
			const events = loadDriftEvents(cwd).filter((e) => e.item === 'edit');
			expect(events).toHaveLength(2);
			// 提供者身份留着（证据），但类别不是「扩展改写」——写者其实未知。
			expect(events[0]!.extensionId).toBe(provider);
			expect(events[0]!.writerCategory).toBe('unattributed');
			const cand = listDriftCandidates(cwd).find((c) => c.item === 'edit');
			expect(cand?.writerCategory).toBe('unattributed');
			expect(cand?.disableEligible).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it('无法询问人类时返回 unavailable（不能静默当成取消）', async () => {
		const api = {
			describeActive: () => ({ preset: 'plan', reason: '锁定' }),
			findSwitchCandidates: () => [],
			switchPreset: vi.fn(async () => true),
			temporaryOverride: vi.fn(() => true),
		};
		const { ctx } = makeCtx('/tmp/governance-test');
		const rpcCtx = { ...ctx, mode: 'rpc' };
		expect(
			await resolveLockedToggle(
				rpcCtx as never,
				{ dimension: 'tools', item: 'bash', enable: true },
				api,
			),
		).toBe('unavailable');
		expect(api.temporaryOverride).not.toHaveBeenCalled();
	});

	it('临时突破改回原值后状态栏不再挂「临时」标记', async () => {
		const { home, cwd } = setupProject();
		try {
			const { pi, handlers, commands } = makePi();
			presetExtension(pi as never);
			const { ctx, statusCalls } = makeCtx(cwd);
			await fire(handlers, 'session_start', ctx);
			await commands['preset']('plan', ctx);
			const gov = (
				globalThis as {
					__presetGovernanceApi?: {
						temporaryOverride: (
							d: 'tools' | 'skills',
							i: string,
							e: boolean,
							c: unknown,
						) => boolean;
					};
				}
			).__presetGovernanceApi;
			expect(gov?.temporaryOverride('tools', 'bash', true, ctx)).toBe(true);
			expect(statusCalls.at(-1)?.text).toContain('(临时:tools)');
			expect(gov?.temporaryOverride('tools', 'bash', false, ctx)).toBe(true);
			expect(statusCalls.at(-1)?.text).not.toContain('(临时:');
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it('锁定项在底部主视图中选择临时突破、切换预设、取消', async () => {
		const api = {
			describeActive: () => ({ preset: 'plan', reason: '当前维度已声明并被锁定' }),
			findSwitchCandidates: () => [{ name: 'other', summary: '切换后 工具:不限制' }],
			switchPreset: vi.fn(async () => true),
			temporaryOverride: vi.fn(() => true),
		};
		const { ctx } = makeCtx('/tmp/governance-test');
		const driver = installCustom(ctx, [
			// 切换预设 0 → 临时突破 1
			(p) => {
				p.handleInput(DOWN);
				p.handleInput(ENTER);
			},
			// 切换预设 0
			(p) => p.handleInput(ENTER),
			// Esc 取消
			(p) => p.handleInput(ESC),
			// 失败路径：再次选临时突破
			(p) => {
				p.handleInput(DOWN);
				p.handleInput(ENTER);
			},
		]);
		expect(
			await resolveLockedToggle(
				ctx as never,
				{ dimension: 'tools', item: 'bash', enable: true },
				api,
			),
		).toBe('overridden');
		expect(api.temporaryOverride).toHaveBeenCalled();

		expect(
			await resolveLockedToggle(
				ctx as never,
				{ dimension: 'tools', item: 'bash', enable: true },
				api,
			),
		).toBe('switched');
		expect(api.switchPreset).toHaveBeenCalledWith('other', ctx);

		expect(
			await resolveLockedToggle(
				ctx as never,
				{ dimension: 'tools', item: 'bash', enable: true },
				api,
			),
		).toBe('cancelled');

		// 人类已确认但回调失败 → failed（不能当成取消静默收场）
		const failingApi = { ...api, temporaryOverride: vi.fn(() => false) };
		expect(
			await resolveLockedToggle(
				ctx as never,
				{ dimension: 'tools', item: 'bash', enable: true },
				failingApi,
			),
		).toBe('failed');
		expect(driver.calls).toBe(4);
	});

	it('治理面板确认后写入项目级 preset，并记录可撤销', async () => {
		const { home, cwd } = setupProject();
		try {
			const key = recordPreferenceEvidence(cwd, {
				project: cwd,
				source: 'named-preset',
				preset: 'plan',
				dimension: 'tools',
				item: 'read',
				direction: 'disable',
				sessionId: 's1',
			}).key;
			recordPreferenceEvidence(cwd, {
				project: cwd,
				source: 'named-preset',
				preset: 'plan',
				dimension: 'tools',
				item: 'read',
				direction: 'disable',
				sessionId: 's2',
			});
			recordPreferenceEvidence(cwd, {
				project: cwd,
				source: 'named-preset',
				preset: 'plan',
				dimension: 'tools',
				item: 'read',
				direction: 'disable',
				sessionId: 's3',
			});
			const { pi, handlers, commands } = makePi();
			presetExtension(pi as never);
			const { ctx } = makeCtx(cwd);
			await fire(handlers, 'session_start', ctx);
			await commands['preset']('plan', ctx);
			const driver = installCustom(ctx, [
				// 默认页是预设选择；顶部页签显示治理提示，Tab 进入治理
				(p) => {
					const out = p.render(80).join('\n');
					expect(out).toContain('[预设]');
					expect(out).toContain('治理 · 建议 1');
					p.handleInput(TAB);
				},
				// 治理面板（建议页）：选中偏好建议（默认第一项）
				(p) => p.handleInput(ENTER),
				// 作用域：默认项目级
				(p) => p.handleInput(ENTER),
				// 确认页：默认焦点在返回，下移到确认提升再 Enter
				(p) => {
					expect(p.render(80).join('\n')).toContain('> 返回修改');
					p.handleInput(DOWN);
					p.handleInput(ENTER);
				},
				// 写入后回到治理面板（建议已空），Esc 关闭
				(p) => p.handleInput(ESC),
			]);
			await commands['preset']('', ctx);
			expect(driver.calls).toBe(5);
			expect(key).toBeTruthy();
			const config = JSON.parse(
				readFileSync(join(cwd, '.pi/extensions-data/preset/config.json'), 'utf8'),
			);
			expect(config.plan.tools).toEqual([]);
			const evidence = JSON.parse(readFileSync(evidenceFilePath(cwd), 'utf8'));
			expect(evidence.undos).toHaveLength(1);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it('只有撤销记录时不强制进治理面板；`/preset governance` 才打开（撤销入口仍在）', async () => {
		const { home, cwd } = setupProject();
		try {
			const { pi, handlers, commands } = makePi();
			presetExtension(pi as never);
			const { ctx } = makeCtx(cwd);
			await fire(handlers, 'session_start', ctx);
			await commands['preset']('plan', ctx);
			// 造一条「已确认写入 + 撤销记录」的终态：候选已 ignored，只留 undo
			for (const sessionId of ['s1', 's2', 's3']) {
				recordPreferenceEvidence(cwd, {
					project: cwd,
					source: 'named-preset',
					preset: 'plan',
					dimension: 'tools',
					item: 'read',
					direction: 'disable',
					sessionId,
				});
			}
			const { commitConfigPlan, buildPreferencePromotionPlan, listPreferenceCandidates } =
				await import('../../../extensions/meta/preset/governance.js');
			const cand = listPreferenceCandidates(cwd)[0]!;
			const plan = buildPreferencePromotionPlan({
				cwd,
				candidate: cand,
				scope: 'project',
				basePreset: { tools: ['read'] },
				allItems: ['read', 'bash', 'edit', 'write'],
			});
			expect(plan.canApply).toBe(true);
			expect(commitConfigPlan(cwd, plan).ok).toBe(true);

			// 1) 空 args：不进治理面板，只打开预设选择面板（自定义面板返回 null = Esc）
			let customCalls = 0;
			(ctx.ui as { custom: unknown }).custom = async () => {
				customCalls++;
				return null;
			};
			await commands['preset']('', ctx);
			expect(customCalls).toBe(1);

			// 2) `/preset governance`：显式打开治理面板（其中列出撤销条目）
			let seen = '';
			const driver = installCustom(ctx, [
				(p) => {
					seen = p.render(80).join('\n');
					p.handleInput(ESC);
				},
			]);
			await commands['preset']('governance', ctx);
			expect(driver.calls).toBe(1);
			expect(seen).toContain('预设治理');
			expect(seen).toContain('预设  [治理]');
			expect(seen).toContain('建议(0)');
			expect(seen).toContain('漂移(0)');
			expect(seen).toContain('[撤销(1)]');
			expect(seen).toContain('Tab 主页面');
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
