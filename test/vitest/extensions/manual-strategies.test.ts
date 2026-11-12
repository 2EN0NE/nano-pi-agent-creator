/**
 * permission-gate — 手动策略存储 Vitest 测试（ADR-0030）
 *
 * 覆盖：三层持久化、会话级清除、分层读取、跨层迁移、判定辅助。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import {
	resetManualStrategiesStore,
	setManualStrategiesSessionId,
	clearSessionManualStrategies,
	addManualStrategy,
	getManualStrategies,
	getManualStrategiesByLayer,
	removeManualStrategy,
	listManualRules,
	removeManualStrategyScoped,
	moveManualStrategy,
	hasManualStrategy,
	getManualStrategyScope,
} from '../../../extensions/security/permission-gate/manual-strategies';

let tmpDir: string;
let tmpHome: string;
let tmpCwd: string;

beforeEach(() => {
	tmpDir = join(tmpdir(), `manual-strategies-test-${randomBytes(4).toString('hex')}`);
	tmpHome = join(tmpDir, 'home');
	tmpCwd = join(tmpDir, 'cwd');
	mkdirSync(tmpHome, { recursive: true });
	mkdirSync(tmpCwd, { recursive: true });
	resetManualStrategiesStore({ homeDir: tmpHome, cwd: tmpCwd });
	setManualStrategiesSessionId('sess-1');
});

afterEach(() => {
	rmSync(tmpDir, { recursive: true, force: true });
});

describe('手动策略三级持久化', () => {
	it('会话级手动策略 clearSession 后失效', () => {
		setManualStrategiesSessionId('sess-1');
		addManualStrategy('cmd:abc', 'rm -rf dist/', 'session');
		expect(hasManualStrategy('cmd:abc')).toBe(true);

		clearSessionManualStrategies();
		expect(hasManualStrategy('cmd:abc')).toBe(false);
	});

	it('项目级手动策略跨会话保留', () => {
		setManualStrategiesSessionId('sess-1');
		addManualStrategy('cmd:abc', 'rm -rf dist/', 'project');
		clearSessionManualStrategies();
		expect(hasManualStrategy('cmd:abc')).toBe(true);
	});

	it('用户级手动策略跨项目保留', () => {
		addManualStrategy('cmd:abc', 'rm -rf dist/', 'user');
		expect(hasManualStrategy('cmd:abc')).toBe(true);
	});

	it('getManualStrategiesByLayer 分层返回，同名 key 可同时存在于多层', () => {
		addManualStrategy('cmd:abc', 'rm -rf dist/', 'session');
		addManualStrategy('cmd:abc', 'rm -rf dist/', 'project');
		const byLayer = getManualStrategiesByLayer();
		expect(byLayer.session['cmd:abc']).toBeDefined();
		expect(byLayer.project['cmd:abc']).toBeDefined();
		expect(byLayer.session['cmd:abc']).not.toBe(byLayer.project['cmd:abc']);
	});

	it('getManualStrategies 合并读取，高层覆盖低层', () => {
		addManualStrategy('cmd:abc', 'rm -rf dist/', 'user');
		addManualStrategy('cmd:abc', 'rm -rf other/', 'session');
		const merged = getManualStrategies();
		// session 层覆盖 user 层
		expect(merged['cmd:abc'].command).toBe('rm -rf other/');
		expect(merged['cmd:abc'].scope).toBe('session');
	});

	it('moveManualStrategy 可同时更新宽度（界面显示的范围必须与落盘一致）', () => {
		addManualStrategy('cmd:mvw', 'rm -rf x', 'user', { width: 'exact', tier: 'warning' });
		const moved = moveManualStrategy('cmd:mvw', 'user', 'project', { width: 'verb-target' });
		expect(moved.ok).toBe(true);
		const entry = listManualRules().find((e) => e.key === 'cmd:mvw');
		expect(entry?.scope).toBe('project');
		expect(entry?.width).toBe('verb-target');
	});

	it('moveManualStrategy 迁移：源层删、目标层加', () => {
		addManualStrategy('cmd:abc', 'rm -rf dist/', 'project');
		const moved = moveManualStrategy('cmd:abc', 'project', 'user');
		expect(moved).toEqual({ ok: true });

		const byLayer = getManualStrategiesByLayer();
		expect(byLayer.project['cmd:abc']).toBeUndefined();
		expect(byLayer.user['cmd:abc']).toBeDefined();
	});

	it('removeManualStrategyScoped 只删目标层，其余层保留', () => {
		addManualStrategy('cmd:abc', 'rm -rf dist/', 'session');
		addManualStrategy('cmd:abc', 'rm -rf dist/', 'project');
		removeManualStrategyScoped('cmd:abc', 'session');

		const byLayer = getManualStrategiesByLayer();
		expect(byLayer.session['cmd:abc']).toBeUndefined();
		expect(byLayer.project['cmd:abc']).toBeDefined();
	});

	it('removeManualStrategy 跨层全删', () => {
		addManualStrategy('cmd:abc', 'rm -rf dist/', 'session');
		addManualStrategy('cmd:abc', 'rm -rf dist/', 'project');
		expect(removeManualStrategy('cmd:abc')).toBe(true);
		expect(hasManualStrategy('cmd:abc')).toBe(false);
	});
});

describe('写入结果可被 UI 取到（ADR-0085 补充）', () => {
	it('成功返回 ok=true + scope', () => {
		const res = addManualStrategy('cmd:ok', 'rm -rf dist/', 'project');
		expect(res).toEqual({ ok: true, scope: 'project' });
		expect(hasManualStrategy('cmd:ok')).toBe(true);
	});

	it('会话级无 session id 时返回 ok=false + 人话原因（不再静默）', () => {
		setManualStrategiesSessionId(null);
		const res = addManualStrategy('cmd:nosess', 'rm -rf dist/', 'session');
		expect(res.ok).toBe(false);
		expect(res.error).toContain('会话 ID');
		expect(hasManualStrategy('cmd:nosess')).toBe(false);
	});

	it('getManualStrategyScope 按 session > project > user 合并优先级返回', () => {
		addManualStrategy('cmd:k', 'rm -rf x', 'user');
		expect(getManualStrategyScope('cmd:k')).toBe('user');
		addManualStrategy('cmd:k', 'rm -rf x', 'project');
		expect(getManualStrategyScope('cmd:k')).toBe('project');
		addManualStrategy('cmd:k', 'rm -rf x', 'session');
		expect(getManualStrategyScope('cmd:k')).toBe('session');
		expect(getManualStrategyScope('cmd:missing')).toBeNull();
	});

	it('移动失败（目标层写不进去）不得删源层，也不能报成功', () => {
		addManualStrategy('cmd:mv', 'rm -rf dist/', 'user');
		// 无 session id → 会话级写失败（--no-session / 会话未落盘的真实场景）
		setManualStrategiesSessionId(null);
		const moved = moveManualStrategy('cmd:mv', 'user', 'session');
		expect(moved.ok).toBe(false);
		expect(moved.partial).toBeUndefined();
		// 失败原因会原样展示在确认树结果页：只能是中文层级名，不能漏裸 scope id
		expect(moved.error).toContain('会话级'); // 目标层（写失败的那一层）
		expect(moved.error).not.toMatch(/\b(user|project|session)\b/);
		// 关键：源层原样保留（否则这条信任凭空消失，UI 却显示一样）
		expect(getManualStrategyScope('cmd:mv')).toBe('user');
	});

	it('移动成功时源层删除、目标层生效', () => {
		addManualStrategy('cmd:mv2', 'rm -rf dist/', 'user');
		setManualStrategiesSessionId('sess-1');
		expect(moveManualStrategy('cmd:mv2', 'user', 'project')).toEqual({ ok: true });
		expect(getManualStrategyScope('cmd:mv2')).toBe('project');
		expect(getManualStrategiesByLayer().user['cmd:mv2']).toBeUndefined();
	});
});
