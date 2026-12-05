/**
 * 设置面板的**编辑目标层**（ADR-0112 D7）回归用例。
 *
 * 修的是这样一类 bug：面板说"此后编辑写回该层"，实际却写回了生效层，
 * 于是「切到用户级再关自动压缩」改的是项目文件。这里固定目标层，直接断言落盘位置。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { makeMockTheme } from '../../../src/tui-testing/index.js';
import type { withPluginHelp } from '../../../extensions/meta/pi-tui-helpers/api.js';
import {
	buildPolicyPanelData,
	deleteMethod,
	editablePolicy,
	editPolicyMethod,
	openPolicyPanel,
	rowEditTarget,
	savePolicyWithNotify,
	setPanelWriteScope,
} from '../../../extensions/context/custom-compaction/settings-panel.js';
import {
	__setPolicyPathsForTest,
	createDefaultPolicyConfig,
	describeRow,
	normalizePolicy,
	reloadPolicy,
	type ConditionRow,
} from '../../../extensions/context/custom-compaction/policy.js';

import {
	createDeleteMethodMenu,
	deleteMethodCommand,
	parseDeleteMethodArgs,
} from '../../../extensions/context/custom-compaction/delete-method-menu.js';

let root: string;
let userFile: string;
let projectFile: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'cc-scope-'));
	const userDir = join(root, 'home', '.pi', 'agent', 'extensions-data', 'custom-compaction');
	const projectDir = join(root, 'cwd', '.pi', 'extensions-data', 'custom-compaction');
	mkdirSync(userDir, { recursive: true });
	userFile = join(userDir, 'config.json');
	projectFile = join(projectDir, 'config.json');
	__setPolicyPathsForTest({ userFile, projectFile, decisionsDir: join(root, 'decisions') });
});

afterEach(() => {
	__setPolicyPathsForTest(null);
	reloadPolicy();
	rmSync(root, { recursive: true, force: true });
});

function ctx(notify = vi.fn()): ExtensionCommandContext {
	return { ui: { notify } } as unknown as ExtensionCommandContext;
}

function writeUserPolicy(enabled: boolean): void {
	const cfg = normalizePolicy(createDefaultPolicyConfig());
	cfg.policy.gates.enabled = enabled;
	writeFileSync(userFile, JSON.stringify(cfg), 'utf-8');
	reloadPolicy();
}

describe('删除方法样板', () => {
	it('fallback-only requires confirmation and cancellation preserves the file', async () => {
		const config = createDefaultPolicyConfig();
		config.methods.custom = { ...config.methods.default, id: 'custom' };
		config.policy.rows = [];
		config.policy.fallback = 'custom';
		const before = JSON.stringify(config);
		writeFileSync(userFile, before);
		const select = vi.fn().mockResolvedValueOnce('取消').mockResolvedValueOnce('确认删除');
		const context = {
			hasUI: true,
			ui: { select, notify: vi.fn() },
		} as unknown as ExtensionCommandContext;
		expect(
			buildPolicyPanelData(undefined, 'user').methods.find(({ id }) => id === 'custom')
				?.usedBy,
		).toBe(1);
		await deleteMethod(context, 'custom', 'user');
		expect(select.mock.calls[0][0]).toContain('兜底引用');
		expect(readFileSync(userFile, 'utf8')).toBe(before);
		await deleteMethod(context, 'custom', 'user');
		const saved = JSON.parse(readFileSync(userFile, 'utf8'));
		expect(saved.methods.custom).toBeUndefined();
		expect(saved.policy.fallback).toBe('wait');
	});

	it.each([false, true])(
		'reopens with the current policy after stale deletion; edits recheck the base (%s)',
		async (changeAgain) => {
			const config = createDefaultPolicyConfig();
			config.methods.custom = { ...config.methods.default, id: 'custom', label: 'before' };
			config.policy.rows = [{ when: {}, use: 'custom' }];
			writeFileSync(userFile, JSON.stringify(config));
			const select = vi
				.fn()
				.mockResolvedValueOnce('删除方法（查看影响并确认）')
				.mockImplementationOnce(() => {
					config.methods.custom.label = 'external';
					config.policy.label = 'external policy';
					writeFileSync(userFile, JSON.stringify(config));
					return '确认删除';
				})
				.mockResolvedValueOnce('label（显示名）');
			const input = vi.fn().mockImplementation(() => {
				if (changeAgain) {
					config.policy.label = 'second external policy';
					writeFileSync(userFile, JSON.stringify(config));
				}
				return 'edited';
			});
			const notify = vi.fn();
			const context = {
				hasUI: true,
				ui: { select, input, notify },
			} as unknown as ExtensionCommandContext;
			await editPolicyMethod(context, 'custom');
			expect(input).toHaveBeenCalledWith(expect.stringContaining('external'), '');
			const saved = JSON.parse(readFileSync(userFile, 'utf8'));
			expect(saved.methods.custom.label).toBe(changeAgain ? 'external' : 'edited');
			expect(saved.policy.label).toBe(config.policy.label);
			if (changeAgain)
				expect(notify).toHaveBeenCalledWith(expect.stringContaining('未保存'), 'warning');
		},
	);
	it('方法库显示实际编辑层的同名方法、引用数和专有方法', async () => {
		const user = createDefaultPolicyConfig();
		user.methods['llm-2'] = { ...user.methods.default, id: 'llm-2', label: '用户摘要' };
		user.methods['llm-3'] = { ...user.methods.default, id: 'llm-3', label: '用户独有' };
		user.policy.rows = [{ when: {}, use: 'llm-2' }];
		const project = createDefaultPolicyConfig();
		project.methods['llm-2'] = { ...project.methods.default, id: 'llm-2', label: '项目摘要' };
		project.methods['project-only'] = {
			...project.methods.default,
			id: 'project-only',
			label: '项目独有',
		};
		project.policy.rows = [{ when: {}, use: 'project-only' }];
		const before = JSON.stringify(project);
		mkdirSync(join(projectFile, '..'), { recursive: true });
		writeFileSync(projectFile, before);
		writeFileSync(userFile, JSON.stringify(user));
		const methods = buildPolicyPanelData(undefined, 'user').methods;
		const target = methods.find(({ id }) => id === 'llm-2')!;
		expect(target).toMatchObject({ label: '用户摘要', usedBy: 1, deleteScope: 'user' });
		expect(methods).toContainEqual(expect.objectContaining({ id: 'llm-3', label: '用户独有' }));
		const located = buildPolicyPanelData(undefined, 'user', true);
		expect(located.methodsReadOnly).toBe(true);
		expect(located.rows[0]).toMatchObject({ use: 'project-only', methodLabel: '项目独有' });
		expect(located.methods.find(({ id }) => id === 'project-only')).toMatchObject({
			usedBy: 1,
			deleteScope: undefined,
		});
		expect(located.methods.some(({ id }) => id === 'llm-3')).toBe(false);
		const select = vi.fn().mockResolvedValue('确认删除');
		const context = {
			hasUI: true,
			ui: { select, notify: vi.fn() },
		} as unknown as ExtensionCommandContext;
		setPanelWriteScope(context, 'project');
		await deleteMethod(context, target.id, target.deleteScope);
		expect(select).toHaveBeenCalledWith(expect.stringContaining('用户摘要'), [
			'取消',
			'确认删除',
		]);
		expect(readFileSync(projectFile, 'utf8')).toBe(before);
		expect(JSON.parse(readFileSync(userFile, 'utf8')).methods['llm-2']).toBeUndefined();
	});
	it('编辑用户层时从项目规则定位到生效方法并返回该规则，且不改任何层', async () => {
		const project = createDefaultPolicyConfig();
		project.methods['project-only'] = {
			...project.methods.default,
			id: 'project-only',
			label: '项目独有',
		};
		project.policy.rows = [
			{ when: {}, use: 'wait' },
			{ when: { minPercent: 77 }, use: 'project-only' },
		];
		project.policy.candidates = ['project-only'];
		mkdirSync(join(projectFile, '..'), { recursive: true });
		const projectBefore = JSON.stringify(project);
		const userBefore = JSON.stringify(createDefaultPolicyConfig());
		writeFileSync(projectFile, projectBefore);
		writeFileSync(userFile, userBefore);
		const notify = vi.fn();
		let step = 0;
		const context = {
			mode: 'tui',
			ui: {
				notify,
				custom: async (factory: Function) => {
					let action: unknown;
					const panel: ReturnType<typeof withPluginHelp> = factory(
						{ terminal: { rows: 24 } },
						makeMockTheme(),
						{},
						(value: unknown) => {
							action = value;
						},
					);
					if (step === 0) {
						panel.handleInput('\x1b[B');
						panel.handleInput('m');
					} else if (step === 1) {
						expect(panel.render(100).join('\n')).toContain('生效层只读');
						for (const key of ['\r', ' ', 'a', 'c', 't']) panel.handleInput(key);
						expect(action).toBeUndefined();
						panel.handleInput('u');
					} else {
						expect(panel.render(100).join('\n')).toContain('77%');
						expect(panel.render(100).join('\n')).toContain('m 跳到该方法');
						panel.handleInput('q');
					}
					step++;
					return action;
				},
			},
		} as unknown as ExtensionCommandContext;
		setPanelWriteScope(context, 'user');
		await openPolicyPanel(context);
		expect(step).toBe(3);
		expect(notify).not.toHaveBeenCalled();
		expect(readFileSync(projectFile, 'utf8')).toBe(projectBefore);
		expect(readFileSync(userFile, 'utf8')).toBe(userBefore);
	});
	it.each(['llm.v2', '方法  A', '引号"和\\换行\n'])('命令和编号无损保留方法 ID %j', (id) => {
		const menu = createDeleteMethodMenu();
		const text = menu.show('session', 'project', id, '方法')!;
		const display = text.split('\n')[1].slice('展示：'.length);
		const command = menu.resolve('session', display, '1')!;
		expect(command).toBe(deleteMethodCommand('project', id));
		expect(parseDeleteMethodArgs(command.split('delete-method ')[1]!)).toEqual({
			scope: 'project',
			methodId: id,
		});
	});
	it('确认后原子保存失败不会回显成功，也不会改另一层', async () => {
		const config = createDefaultPolicyConfig();
		config.methods['llm-2'] = { ...config.methods.default, id: 'llm-2', label: '快速摘要' };
		config.policy.rows = [{ when: {}, use: 'llm-2' }];
		const before = JSON.stringify(config);
		mkdirSync(join(projectFile, '..'), { recursive: true });
		writeFileSync(projectFile, before);
		writeFileSync(userFile, before);
		// The config store deliberately uses a fixed sibling .tmp before rename.
		mkdirSync(`${projectFile}.${process.pid}.tmp`);
		const select = vi.fn().mockResolvedValue('确认删除');
		const notify = vi.fn();
		const context = {
			hasUI: true,
			ui: { select, notify },
		} as unknown as ExtensionCommandContext;
		await deleteMethod(context, 'llm-2', 'project');
		expect(select).toHaveBeenCalledOnce();
		expect(notify).toHaveBeenCalledWith('删除方法失败', 'error');
		expect(notify).not.toHaveBeenCalledWith(
			expect.stringContaining('已保存'),
			expect.anything(),
		);
		expect(readFileSync(projectFile, 'utf8')).toBe(before);
		expect(readFileSync(userFile, 'utf8')).toBe(before);
	});
	it('重新展示使旧编号失效；新展示锁定目标且到期不续期', () => {
		let now = 0;
		const menu = createDeleteMethodMenu(() => now);
		const show = (method: string) =>
			menu.show('one', 'project', method, method)!.split('\n')[1].slice('展示：'.length);
		expect(menu.show('one', 'project', 'llm-1', '\u001b[31m名称\u001b[0m\n第二行')).toContain(
			'名称 第二行',
		);
		expect(menu.show('one', 'project', 'llm-1', '\u001b[31m名称\u001b[0m')).not.toContain(
			'\u001b',
		);
		const other = show('llm-1');
		const old = show('llm-2');
		const current = show('llm-2');
		expect(menu.resolve('one', old, '1')).toBeUndefined();
		expect(menu.resolve('one', other, '1')).toBe(deleteMethodCommand('project', 'llm-1'));
		expect(menu.resolve('two', current, '1')).toBeUndefined();
		expect(menu.resolve('one', current, '2')).toBeUndefined();
		now = 299_999;
		expect(menu.resolve('one', current, '1')).toBe(
			'/custom-compaction-setting delete-method --scope project --id llm-2',
		);
		now = 300_000;
		expect(menu.resolve('one', current, '1')).toBeUndefined();
		now += 1;
		expect(menu.resolve('one', current, '1')).toBeUndefined();
		const next = show('llm-3');
		menu.clear(); // session_shutdown on leaving the owning session
		menu.show('two', 'project', 'llm-3', '其他会话');
		menu.clear(); // session_shutdown on returning to the original session
		expect(menu.resolve('one', next, '1')).toBeUndefined();
	});

	it('编号只返回显式命令；跨会话和过期不返回；两个执行入口共用确认', async () => {
		const config = createDefaultPolicyConfig();
		config.methods['llm-2'] = { ...config.methods.default, id: 'llm-2', label: '快速摘要' };
		config.policy.rows = [{ when: {}, use: 'llm-2' }];
		const before = JSON.stringify(config);
		mkdirSync(join(projectFile, '..'), { recursive: true });
		writeFileSync(projectFile, before);
		writeFileSync(userFile, before);
		const select = vi.fn().mockResolvedValueOnce('取消').mockResolvedValueOnce('确认删除');
		const c = {
			hasUI: true,
			ui: { select, notify: vi.fn() },
		} as unknown as ExtensionCommandContext;
		setPanelWriteScope(c, 'project');
		let now = 0;
		const menu = createDeleteMethodMenu(() => now);
		const display = menu.show('one', 'project', 'llm-2', '快速摘要')!;
		const id = display.match(/展示：(.*)/)![1];
		expect(menu.resolve('two', id, '1')).toBeUndefined();
		const command = menu.resolve('one', id, '1')!;
		expect(command).toContain('--scope project --id llm-2');
		expect(readFileSync(projectFile, 'utf8')).toBe(before);
		now = 300_000;
		expect(menu.resolve('one', id, '1')).toBeUndefined();
		await deleteMethod(c, 'llm-2');
		expect(readFileSync(projectFile, 'utf8')).toBe(before);
		const p = parseDeleteMethodArgs(command.split('delete-method ')[1])!;
		await deleteMethod(c, p.methodId, p.scope);
		expect(select).toHaveBeenCalledTimes(2);
		expect(JSON.parse(readFileSync(projectFile, 'utf8')).methods['llm-2']).toBeUndefined();
		expect(readFileSync(userFile, 'utf8')).toBe(before);
	});
});

describe('编辑目标层', () => {
	it('目标层是项目级时写项目文件，用户级逐字节不变', () => {
		writeUserPolicy(true);
		const before = readFileSync(userFile, 'utf-8');
		const c = ctx();
		setPanelWriteScope(c, 'project');
		const loaded = editablePolicy(c);
		expect(loaded?.scope).toBe('project');
		const next = normalizePolicy(structuredClone(loaded!.config));
		next.policy.gates.enabled = false;
		expect(savePolicyWithNotify(c, next)).toBe(true);
		expect(existsSync(projectFile)).toBe(true);
		expect(JSON.parse(readFileSync(projectFile, 'utf-8')).policy.gates.enabled).toBe(false);
		expect(readFileSync(userFile, 'utf-8')).toBe(before);
	});

	it('目标层被另一层覆盖时明确说明改动不会生效', () => {
		writeUserPolicy(true);
		// 项目级存在 → 生效层是 project；把编辑目标钉回用户级
		mkdirSync(join(projectFile, '..'), { recursive: true });
		const projectCfg = normalizePolicy(createDefaultPolicyConfig());
		projectCfg.policy.gates.cooldownMs = 5_000;
		writeFileSync(projectFile, JSON.stringify(projectCfg), 'utf-8');
		reloadPolicy();
		const c = ctx();
		setPanelWriteScope(c, 'user');
		const loaded = editablePolicy(c);
		expect(loaded?.scope).toBe('user');
		expect(savePolicyWithNotify(c, normalizePolicy(structuredClone(loaded!.config)))).toBe(
			true,
		);
		// 层序是“项目级覆盖用户级”：reload 不会让这层生效，文案不能暗示它有效。
		expect(c.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining('本次改动不会生效'),
			'info',
		);
	});

	it('设置页展示目标层的值：显示与实际写入的是同一层', () => {
		writeUserPolicy(true);
		mkdirSync(join(projectFile, '..'), { recursive: true });
		const projectCfg = normalizePolicy(createDefaultPolicyConfig());
		projectCfg.policy.gates.cooldownMs = 5_000;
		writeFileSync(projectFile, JSON.stringify(projectCfg), 'utf-8');
		const userCfg = normalizePolicy(createDefaultPolicyConfig());
		userCfg.policy.gates.enabled = false;
		userCfg.policy.gates.cooldownMs = 9_000;
		writeFileSync(userFile, JSON.stringify(userCfg), 'utf-8');
		reloadPolicy();
		const value = (scope?: 'user' | 'project', key = 'enabled') =>
			buildPolicyPanelData(undefined, scope).settings.find((s) => s.key === key)?.value;
		// 生效层（项目级）
		expect(value()).toBe('开');
		expect(value(undefined, 'cooldown')).toContain('5s');
		// 编辑目标层（用户级）：必须与 Space/Enter 实际修改的那份一致
		expect(value('user')).toBe('关');
		expect(value('user', 'cooldown')).toContain('9s');
	});

	it('目标层文件读不出来时拒绝编辑并报出路径（不静默用默认值覆盖）', () => {
		mkdirSync(join(userFile, '..'), { recursive: true });
		writeFileSync(userFile, '{ broken', 'utf-8');
		reloadPolicy();
		const c = ctx();
		expect(editablePolicy(c)).toBeUndefined();
		expect(c.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining('无法编辑用户级配置'),
			'error',
		);
		// 原文件未被改写
		expect(readFileSync(userFile, 'utf-8')).toBe('{ broken');
	});
});

describe('决策表行编辑的跨层保护', () => {
	/** 项目级（生效层）两行，用户级（编辑目标）一行且语义不同 */
	function twoLayers(): { shown: Array<{ text: string }>; c: ExtensionCommandContext } {
		const projectCfg = normalizePolicy(createDefaultPolicyConfig());
		const projectRows: ConditionRow[] = [
			{ when: { minPercent: 90 }, use: 'default' },
			{ when: { minPercent: 40 }, use: 'default' },
		];
		projectCfg.policy.rows = projectRows;
		mkdirSync(join(projectFile, '..'), { recursive: true });
		writeFileSync(projectFile, JSON.stringify(projectCfg), 'utf-8');

		const userCfg = normalizePolicy(createDefaultPolicyConfig());
		userCfg.policy.rows = [{ when: { minPercent: 10 }, use: 'default' }];
		writeFileSync(userFile, JSON.stringify(userCfg), 'utf-8');
		reloadPolicy();

		const c = ctx();
		setPanelWriteScope(c, 'user');
		return { shown: projectRows.map((row) => ({ text: describeRow(row) })), c };
	}

	it('目标层行数不足时拒绝，而不是静默无动作', () => {
		const { shown, c } = twoLayers();
		expect(rowEditTarget(c, shown, 1)).toBeUndefined();
		expect(c.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining('未做任何修改'),
			'warning',
		);
	});

	it('同一下标但语义不同（层里另一条规则）时也拒绝', () => {
		const { shown, c } = twoLayers();
		expect(rowEditTarget(c, shown, 0)).toBeUndefined();
		expect(c.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining('第 1 行不一致'),
			'warning',
		);
	});

	it('两层一致时放行（正常编辑路径不受影响）', () => {
		writeUserPolicy(true);
		const c = ctx();
		const loaded = editablePolicy(c)!;
		const shown = loaded.config.policy.rows.map((row) => ({ text: describeRow(row) }));
		expect(rowEditTarget(c, shown, 0)?.scope).toBe('user');
	});
});
