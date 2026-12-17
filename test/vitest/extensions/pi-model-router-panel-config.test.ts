/**
 * 配置视图写入的安全边界：校验失败/坏 JSON 时**不改坏用户级 config.json**。
 * 成功路径的真实扩展接线落在 pi-model-router-panel-actions.test.ts；
 * 这里只锁失败恢复（applyPanelConfigMutation 在 reload 前就拒绝并还原）。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyPanelConfigMutation } from '../../../extensions/auto/pi-model-router/upstream/modules/pi/commands/panel-config.js';

const dirs: string[] = [];
const previousAgent = process.env.PI_CODING_AGENT_DIR;

function sandbox(fileText: string): { cwd: string; agent: string; userConfigPath: string } {
	const dir = mkdtempSync(join(tmpdir(), 'router-panel-config-'));
	dirs.push(dir);
	const agent = join(dir, 'agent');
	const cwd = join(dir, 'cwd');
	mkdirSync(join(agent, 'extensions-data', 'pi-model-router'), { recursive: true });
	mkdirSync(cwd, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agent;
	const userConfigPath = join(agent, 'extensions-data', 'pi-model-router', 'config.json');
	writeFileSync(userConfigPath, fileText);
	return { cwd, agent, userConfigPath };
}

afterEach(() => {
	if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgent;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('配置视图写入失败恢复', () => {
	it('写出的配置过不了校验（schemaVersion 3 保留键冲突）时恢复原文件并返回中文原因', () => {
		const original = `${JSON.stringify({ schemaVersion: 3, models: { general: ['fixture/a'] }, default: 'general' }, null, 2)}\n`;
		const { cwd, userConfigPath } = sandbox(original);
		const previousCwd = process.cwd();
		process.chdir(cwd);
		try {
			const result = applyPanelConfigMutation(
				{ modelRegistry: { getAvailable: () => [] } } as never,
				{ extensionDir: join(cwd, 'no-extension') } as never,
				{ kind: 'create-tier', tier: 'description' },
			);
			expect(result.ok).toBe(false);
			expect(result.message).toContain('保存被拒');
			expect(result.message).toContain('description');
			expect(readFileSync(userConfigPath, 'utf8')).toBe(original);
		} finally {
			process.chdir(previousCwd);
		}
	});

	/** 项目级 config.json（`/model-router classifier on` 等入口会写它）压过用户级。 */
	function withProjectConfig(cwd: string, value: unknown): string {
		const projectFile = join(cwd, '.pi', 'extensions-data', 'pi-model-router', 'config.json');
		mkdirSync(join(projectFile, '..'), { recursive: true });
		writeFileSync(projectFile, `${JSON.stringify(value, null, 2)}\n`);
		return projectFile;
	}

	it('项目级声明了不同值时拒写并点名该键（不能报一个不生效的「已关闭」）', () => {
		const original = `${JSON.stringify({ models: { general: ['fixture/a'] }, default: 'general' }, null, 2)}\n`;
		const { cwd, userConfigPath } = sandbox(original);
		const projectFile = withProjectConfig(cwd, {
			schemaVersion: 2,
			models: { general: ['fixture/a'] },
			default: 'general',
			classifier: { enabled: true },
		});
		const previousCwd = process.cwd();
		process.chdir(cwd);
		try {
			const res = applyPanelConfigMutation(
				{ modelRegistry: { getAvailable: () => [] } } as never,
				{ extensionDir: join(cwd, 'no-extension') } as never,
				{ kind: 'set-classifier-enabled', enabled: false },
			);
			expect(res.ok).toBe(false);
			expect(res.message).toContain('保存被拒');
			expect(res.message).toContain('classifier.enabled');
			expect(res.message).toContain(projectFile);
			expect(readFileSync(userConfigPath, 'utf8')).toBe(original);
		} finally {
			process.chdir(previousCwd);
		}
	});

	it('项目级声明但值相同则不拦（避免过度封掉合法写入）', () => {
		const original = `${JSON.stringify({ models: { general: ['fixture/a'] }, default: 'general' }, null, 2)}\n`;
		const { cwd, userConfigPath } = sandbox(original);
		withProjectConfig(cwd, {
			schemaVersion: 2,
			models: { general: ['fixture/a'] },
			default: 'general',
			classifier: { enabled: false },
		});
		const previousCwd = process.cwd();
		process.chdir(cwd);
		try {
			// 本用例只锁「没被项目层压过判据拦下」。替身给不出完整 BifrostState（缓存/metrics/
			// extensionDir）→ `reloadBifrostConfig` 之后的宿主回调必然抛错，因此只接受两条具体出路：
			// ① 返回 `{ ok: true }`（替身补齐了宿主）；② 抛**这一个**具名错（`state.invalidatePipeline
			// is not a function`，此时配置已写盘）。任何其它返回（含 `保存被拒`）或其它异常都算回归——
			// 不允许「除了某文案以外什么都行」。
			let result: { ok: boolean; message?: string } | undefined;
			let thrown: string | undefined;
			try {
				result = applyPanelConfigMutation(
					{ modelRegistry: { getAvailable: () => [] } } as never,
					{ extensionDir: join(cwd, 'no-extension') } as never,
					{ kind: 'set-classifier-enabled', enabled: false },
				);
			} catch (error) {
				thrown = error instanceof Error ? error.message : String(error);
			}
			if (thrown === undefined) expect(result).toEqual({ ok: true });
			else expect(thrown).toBe('state.invalidatePipeline is not a function');
			expect(JSON.parse(readFileSync(userConfigPath, 'utf8')).classifier.enabled).toBe(false);
		} finally {
			process.chdir(previousCwd);
		}
	});

	it('现有用户配置不是合法 JSON 时拒绝修改并保持原样', () => {
		const broken = '{ not json';
		const { cwd, userConfigPath } = sandbox(broken);
		const previousCwd = process.cwd();
		process.chdir(cwd);
		try {
			const result = applyPanelConfigMutation(
				{ modelRegistry: { getAvailable: () => [] } } as never,
				{ extensionDir: join(cwd, 'no-extension') } as never,
				{ kind: 'generate-from-catalog' },
			);
			expect(result).toEqual({ ok: false, message: '用户配置不是合法 JSON，未做修改' });
			expect(readFileSync(userConfigPath, 'utf8')).toBe(broken);
		} finally {
			process.chdir(previousCwd);
		}
	});
});
