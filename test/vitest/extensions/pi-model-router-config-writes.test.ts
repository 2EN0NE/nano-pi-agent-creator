/**
 * 票 07 写入侧：config-agent 的 source→路径映射走 pi-config 双层（ADR-0172 D4）。
 *
 * 生产（未设测试钩子）：user → 用户级 extensions-data/.../config.json；project → 项目级同名文件。
 * 上游单测用 `PI_MODEL_ROUTER_LEGACY_CONFIG_WRITES=1` 保持旧三层布局（它们测审批/回滚语义，不是路径选择）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	checkConfigCandidate,
	configAgentSourcePaths,
} from '../../../extensions/auto/pi-model-router/upstream/config-agent.js';
import {
	classifierConfigPath,
	reconciliationPaths,
} from '../../../extensions/auto/pi-model-router/upstream/modules/pi/commands/config.js';

const dirs: string[] = [];
const previousAgent = process.env.PI_CODING_AGENT_DIR;
const previousLegacy = process.env.PI_MODEL_ROUTER_LEGACY_CONFIG_WRITES;

function sandbox(): { cwd: string; agent: string; extensionDir: string } {
	const dir = mkdtempSync(join(tmpdir(), 'router-cfg-writes-'));
	dirs.push(dir);
	const agent = join(dir, 'agent');
	process.env.PI_CODING_AGENT_DIR = agent;
	return { cwd: join(dir, 'cwd'), agent, extensionDir: join(dir, 'ext') };
}

afterEach(() => {
	delete process.env.PI_MODEL_ROUTER_LEGACY_CONFIG_WRITES;
	if (previousLegacy !== undefined) {
		process.env.PI_MODEL_ROUTER_LEGACY_CONFIG_WRITES = previousLegacy;
	}
	if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgent;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('config-agent 写入目标（票 07）', () => {
	it('生产：user 落用户级 extensions-data，project 落项目级 extensions-data', () => {
		const { cwd, agent, extensionDir } = sandbox();
		const paths = configAgentSourcePaths(cwd, extensionDir);

		expect(paths.user).toBe(join(agent, 'extensions-data', 'pi-model-router', 'config.json'));
		expect(paths.project).toBe(
			join(cwd, '.pi', 'extensions-data', 'pi-model-router', 'config.json'),
		);
	});

	it('生产：不再把旧的 .pi/bifrost.json 当写入目标', () => {
		const { cwd, agent, extensionDir } = sandbox();
		const paths = configAgentSourcePaths(cwd, extensionDir);

		expect(paths.user).not.toBe(join(agent, 'bifrost.json'));
		expect(paths.project).not.toBe(join(cwd, '.pi', 'bifrost.json'));
	});

	it('测试钩子 PI_MODEL_ROUTER_LEGACY_CONFIG_WRITES=1 恢复旧三层布局', () => {
		const { cwd, agent, extensionDir } = sandbox();
		process.env.PI_MODEL_ROUTER_LEGACY_CONFIG_WRITES = '1';
		const paths = configAgentSourcePaths(cwd, extensionDir);

		expect(paths.user).toBe(join(agent, 'bifrost.json'));
		expect(paths.project).toBe(join(cwd, '.pi', 'bifrost.json'));
	});

	it('三个 source 都有确定路径（workspace 保留旧中间层）', () => {
		const { cwd, extensionDir } = sandbox();
		const paths = configAgentSourcePaths(cwd, extensionDir);
		expect(paths.workspace).toBe(join(cwd, 'bifrost.json'));
		expect(Object.values(paths).every((p) => typeof p === 'string' && p.length > 0)).toBe(true);
	});
});

describe('上游 init/reconcile/classifier 写入路径统一（票 25 / ADR-0168 D11）', () => {
	it('生产：user/project 的 reconcile 参数落在 router 双层 config.json，元数据同目录', () => {
		const { cwd, agent } = sandbox();
		const user = reconciliationPaths('user', cwd);
		const project = reconciliationPaths('project', cwd);
		expect(user.configPath).toBe(
			join(agent, 'extensions-data', 'pi-model-router', 'config.json'),
		);
		expect(project.configPath).toBe(
			join(cwd, '.pi', 'extensions-data', 'pi-model-router', 'config.json'),
		);
		expect(
			user.ownershipPath.startsWith(join(agent, 'extensions-data', 'pi-model-router')),
		).toBe(true);
		expect(
			project.ownershipPath.startsWith(
				join(cwd, '.pi', 'extensions-data', 'pi-model-router'),
			),
		).toBe(true);
		expect(user.configPath).not.toBe(join(agent, 'bifrost.json'));
		expect(project.configPath).not.toBe(join(cwd, '.pi', 'bifrost.json'));
	});

	it('生产：classifier 命令写入项目级 router config.json', () => {
		const { cwd } = sandbox();
		expect(classifierConfigPath(cwd)).toBe(
			join(cwd, '.pi', 'extensions-data', 'pi-model-router', 'config.json'),
		);
	});

	it('测试钩子 PI_MODEL_ROUTER_LEGACY_CONFIG_WRITES=1 保持旧路径', () => {
		const { cwd, agent } = sandbox();
		process.env.PI_MODEL_ROUTER_LEGACY_CONFIG_WRITES = '1';
		expect(reconciliationPaths('user', cwd).configPath).toBe(join(agent, 'bifrost.json'));
		expect(reconciliationPaths('project', cwd).configPath).toBe(
			join(cwd, '.pi', 'bifrost.json'),
		);
		expect(classifierConfigPath(cwd)).toBe(join(cwd, '.pi', 'bifrost.json'));
	});
});

describe('项目级只放偏好（票 07 第 2 条）', () => {
	const catalog = { available: [], known: [], knownKeys: [], metadataIncomplete: [] };

	it('项目级写入 models 被拒，并指引用 source "user"', () => {
		const { cwd, extensionDir } = sandbox();
		const result = checkConfigCandidate({
			request: { source: 'project', patch: { models: { general: ['p/m'] } } },
			catalog,
			cwd,
			extensionDir,
		});
		expect(result.status).toBe('usage');
		expect(result.notes.join('\n')).toContain('用户级池字段');
		expect(result.notes.join('\n')).toContain('source 设为 "user"');
	});

	it('项目级写偏好字段不受该限制', () => {
		const { cwd, extensionDir } = sandbox();
		const result = checkConfigCandidate({
			request: { source: 'project', patch: { default: 'quick' } },
			catalog,
			cwd,
			extensionDir,
		});
		expect(result.notes.join('\n')).not.toContain('用户级池字段');
	});

	it('用户级写 models 允许（池归用户级）', () => {
		const { cwd, extensionDir } = sandbox();
		const result = checkConfigCandidate({
			request: { source: 'user', patch: { models: { general: ['p/m'] } } },
			catalog,
			cwd,
			extensionDir,
		});
		expect(result.notes.join('\n')).not.toContain('用户级池字段');
	});

	it('workspace 写入被拒（会往用户仓库根写 bifrost.json），并指引到双层', () => {
		const { cwd, extensionDir } = sandbox();
		const result = checkConfigCandidate({
			request: { source: 'workspace', patch: { default: 'quick' } },
			catalog,
			cwd,
			extensionDir,
		});
		expect(result.status).toBe('usage');
		const notes = result.notes.join('\n');
		expect(notes).toContain('不再是写入目标');
		expect(notes).toContain('source "project"');
	});
});
