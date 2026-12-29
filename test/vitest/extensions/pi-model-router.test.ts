/**
 * pi-model-router：运行态落点（ADR-0172 D5 / SPEC-0006 C9）。
 *
 * 断言的是**生产模式**：不设测试钩子时，运行态文件一律落在 agent 目录下的
 * `extensions-data/pi-model-router/runtime/`，与 cwd 无关；旧 `cwd/.pi/bifrost-*`
 * 只 warn 一次、不再读写。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const sandbox = mkdtempSync(join(tmpdir(), 'pi-model-router-runtime-'));
const agentDir = join(sandbox, 'agent');
const cwd = join(sandbox, 'cwd');
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousInCwd = process.env.PI_MODEL_ROUTER_RUNTIME_IN_CWD;
const previousRuntimeDir = process.env.PI_MODEL_ROUTER_RUNTIME_DIR;

let resolveStoragePath: (
	cwd: string,
	configuredPath: string | undefined,
	fallback: string,
) => string;

beforeAll(async () => {
	sandboxSetup();
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.PI_MODEL_ROUTER_RUNTIME_IN_CWD;
	delete process.env.PI_MODEL_ROUTER_RUNTIME_DIR;
	({ resolveStoragePath } =
		await import('../../../extensions/auto/pi-model-router/upstream/storage.js'));
});

function sandboxSetup(): void {
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
}

afterAll(() => {
	rmSync(sandbox, { recursive: true, force: true });
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	if (previousInCwd === undefined) delete process.env.PI_MODEL_ROUTER_RUNTIME_IN_CWD;
	else process.env.PI_MODEL_ROUTER_RUNTIME_IN_CWD = previousInCwd;
	if (previousRuntimeDir === undefined) delete process.env.PI_MODEL_ROUTER_RUNTIME_DIR;
	else process.env.PI_MODEL_ROUTER_RUNTIME_DIR = previousRuntimeDir;
});

const runtimeFile = (name: string): string =>
	join(agentDir, 'extensions-data', 'pi-model-router', 'runtime', name);

describe('运行态落点', () => {
	it('缓存文件落在 agent 目录，不进 cwd', () => {
		const path = resolveStoragePath(cwd, undefined, '.pi/bifrost-cache.jsonl');
		expect(path).toBe(runtimeFile('cache.jsonl'));
		expect(path.startsWith(cwd)).toBe(false);
	});

	it('状态文件同理，且保留扩展名', () => {
		expect(resolveStoragePath(cwd, undefined, '.pi/bifrost-state.json')).toBe(
			runtimeFile('state.json'),
		);
		expect(resolveStoragePath(cwd, undefined, '.pi/bifrost-reliability-v2.json')).toBe(
			runtimeFile('reliability-v2.json'),
		);
	});

	it('旧 cwd 文件只 warn 一次，且不被采用为读写目标', () => {
		mkdirSync(join(cwd, '.pi'), { recursive: true });
		writeFileSync(join(cwd, '.pi', 'bifrost-state.json'), '{"enabled":true}');
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

		const first = resolveStoragePath(cwd, undefined, '.pi/bifrost-state.json');
		const second = resolveStoragePath(cwd, undefined, '.pi/bifrost-state.json');

		expect(first).toBe(runtimeFile('state.json'));
		expect(second).toBe(first);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(String(warn.mock.calls[0]?.[0])).toContain('bifrost-state.json');
		warn.mockRestore();
	});

	it('用户显式配置的路径仍然优先（不被重定向）', () => {
		const custom = join(sandbox, 'custom', 'state.json');
		expect(resolveStoragePath(cwd, custom, '.pi/bifrost-state.json')).toBe(custom);
	});

	it('接线层由 pi-config 产出路径，且与上游兜底推导一致（PI_CODING_AGENT_DIR）', async () => {
		// 接线层（`index.ts`）不拼 `extensions-data`：把 `PI_CODING_AGENT_DIR` 交给
		// `@zenone/pi-config` 的 `agentDir` 选项（AGENTS.md：路径单点归 pi-config）。
		// 这条锁的是「注入值与上游兜底同形」——两者不一致会让真实运行读 A 写 B。
		await import('../../../extensions/auto/pi-model-router/index.js');
		const bridge = (
			globalThis as {
				__piModelRouterPaths?: {
					plugin: string;
					userFile: string;
					projectFile: string;
					runtimeDir: string;
				};
			}
		).__piModelRouterPaths;
		expect(bridge).toBeDefined();
		expect(bridge!.plugin).toBe('pi-model-router');
		expect(bridge!.userFile).toBe(
			join(agentDir, 'extensions-data', 'pi-model-router', 'config.json'),
		);
		expect(bridge!.runtimeDir).toBe(
			join(agentDir, 'extensions-data', 'pi-model-router', 'runtime'),
		);
		expect(bridge!.projectFile).toBe(
			join(process.cwd(), '.pi', 'extensions-data', 'pi-model-router', 'config.json'),
		);

		const { routerConfigFiles, runtimeDir } =
			await import('../../../extensions/auto/pi-model-router/upstream/router-paths.js');
		// 桥在场：上游直接用注入值
		expect(routerConfigFiles(cwd).userFile).toBe(bridge!.userFile);
		expect(runtimeDir()).toBe(bridge!.runtimeDir);
		// 桥缺席（上游套件直接 import 本模块）：本地兜底推导必须给出同一个路径
		delete (globalThis as { __piModelRouterPaths?: unknown }).__piModelRouterPaths;
		try {
			expect(routerConfigFiles(cwd).userFile).toBe(bridge!.userFile);
			expect(runtimeDir()).toBe(bridge!.runtimeDir);
		} finally {
			(globalThis as { __piModelRouterPaths?: unknown }).__piModelRouterPaths = bridge;
		}
	});
});

describe('命令注册面（ADR-0170 D2）', () => {
	it('注册名是 router，不是上游的 bifrost', () => {
		// 这条守的是一个真实出现过的漏改：改名正则只匹配了带斜杠的 `/bifrost`，
		// 而 `pi.registerCommand("bifrost")` 没有斜杠，于是对外命令名仍是旧名。
		const source = readFileSync(
			new URL('../../../extensions/auto/pi-model-router/upstream/index.ts', import.meta.url),
			'utf8',
		);
		expect(source).toMatch(/registerCommand\("model-router"/);
		expect(source).not.toMatch(/registerCommand\("bifrost"/);
	});
});
