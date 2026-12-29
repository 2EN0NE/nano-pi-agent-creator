/**
 * pi-model-router ticket 02：损坏的可靠性 sidecar 自动隔离（`.corrupt-<日期>`）。
 *
 * 隔离只在安全的重建时机做（建 store / 打开面板前）：坏文件改名归档，之后读取按空状态继续。
 * 路由进行中（store 已建好）损坏仍按上游契约 fail-closed 抛 `corrupt_state`，不读路径顺手删文件。
 */
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	createProviderCooldownStore,
	createReliabilityV2Store,
	healCorruptReliabilityV2,
	providerReliabilityPath,
	reliabilityV2Path,
	resetQuarantineWarnings,
} from '../../../extensions/auto/pi-model-router/upstream/runtime-reliability-v2.js';
import { reliabilityViewWithIssue } from '../../../extensions/auto/pi-model-router/upstream/reliability.js';

const previousAgent = process.env.PI_CODING_AGENT_DIR;
const previousInCwd = process.env.PI_MODEL_ROUTER_RUNTIME_IN_CWD;
const dirs: string[] = [];

function sandbox(): { cwd: string } {
	const dir = mkdtempSync(join(tmpdir(), 'router-quarantine-'));
	dirs.push(dir);
	const agent = join(dir, 'agent');
	const cwd = join(dir, 'cwd');
	mkdirSync(agent, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agent;
	delete process.env.PI_MODEL_ROUTER_RUNTIME_IN_CWD;
	return { cwd };
}

beforeEach(() => {
	resetQuarantineWarnings();
});

afterEach(() => {
	if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgent;
	if (previousInCwd !== undefined) process.env.PI_MODEL_ROUTER_RUNTIME_IN_CWD = previousInCwd;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('损坏 sidecar 自动隔离', () => {
	it('建 store 时坏 JSON 被隔离：读取按空状态继续、面板无 issue、之后写入重建', async () => {
		const { cwd } = sandbox();
		const path = reliabilityV2Path(cwd);
		mkdirSync(join(path, '..'), { recursive: true });
		writeFileSync(path, '{invalid sidecar', 'utf8');

		const store = createReliabilityV2Store(cwd);
		expect(existsSync(path)).toBe(false);
		const archives = readdirSync(join(path, '..')).filter((name) =>
			name.startsWith('reliability-v2.json.corrupt-'),
		);
		expect(archives).toHaveLength(1);
		expect(archives[0]).toMatch(/^reliability-v2\.json\.corrupt-\d{4}-\d{2}-\d{2}$/);

		const snapshot = store.readSnapshot();
		expect(snapshot.version).toBe(2);
		expect(snapshot.revision).toBe(0);
		expect(Object.keys(snapshot.scopes)).toEqual([]);

		const { view, issue } = reliabilityViewWithIssue(store, undefined);
		expect(issue).toBeUndefined();
		expect(view.models).toEqual({});

		const result = await store.setScopeCooldown('fixture/a', Date.now() + 60_000);
		expect(result.status).not.toBe('invalid');
		expect(existsSync(path)).toBe(true);
	});

	it('store 建好之后才损坏：读路径 fail-closed 抛错且不动文件；显式 heal 才隔离', () => {
		const { cwd } = sandbox();
		const path = reliabilityV2Path(cwd);
		const store = createReliabilityV2Store(cwd);
		mkdirSync(join(path, '..'), { recursive: true });
		writeFileSync(path, '{invalid sidecar', 'utf8');

		expect(() => store.readSnapshot()).toThrow(/invalid JSON/i);
		expect(existsSync(path)).toBe(true);
		expect(reliabilityViewWithIssue(store, undefined).issue).toContain('invalid JSON');

		const moved = healCorruptReliabilityV2(cwd);
		expect(moved).toMatch(/reliability-v2\.json\.corrupt-\d{4}-\d{2}-\d{2}$/);
		expect(existsSync(path)).toBe(false);
		expect(store.readSnapshot().revision).toBe(0);
	});

	it('合法 JSON 但 schema 不符同样隔离；归档重名不覆盖', () => {
		const { cwd } = sandbox();
		const path = reliabilityV2Path(cwd);
		mkdirSync(join(path, '..'), { recursive: true });
		writeFileSync(path, '{}', 'utf8');
		const day = new Date().toISOString().slice(0, 10);
		writeFileSync(`${path}.corrupt-${day}`, 'earlier quarantine', 'utf8');

		const store = createReliabilityV2Store(cwd);
		expect(store.readSnapshot().revision).toBe(0);
		expect(existsSync(path)).toBe(false);
		expect(readFileSync(`${path}.corrupt-${day}`, 'utf8')).toBe('earlier quarantine');
		expect(existsSync(`${path}.corrupt-${day}-1`)).toBe(true);
	});

	it('非损坏目标（目录）不误隔离，仍抛错', () => {
		const { cwd } = sandbox();
		const path = reliabilityV2Path(cwd);
		mkdirSync(path, { recursive: true });
		const store = createReliabilityV2Store(cwd);
		expect(() => store.readSnapshot()).toThrow();
		expect(lstatSync(path).isDirectory()).toBe(true);
	});

	it('provider 冷却 sidecar 损坏在创建时隔离', () => {
		const { cwd } = sandbox();
		const path = providerReliabilityPath(cwd);
		mkdirSync(join(path, '..'), { recursive: true });
		writeFileSync(path, 'not json', 'utf8');
		const store = createProviderCooldownStore(cwd);
		expect(existsSync(path)).toBe(false);
		expect(() => store.read('fixture', true)).not.toThrow();
		expect(
			readdirSync(join(path, '..')).some((name) =>
				name.startsWith('provider-reliability.json.corrupt-'),
			),
		).toBe(true);
	});
});
