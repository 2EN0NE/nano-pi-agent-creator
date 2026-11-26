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
import {
	buildPolicyPanelData,
	editablePolicy,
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
