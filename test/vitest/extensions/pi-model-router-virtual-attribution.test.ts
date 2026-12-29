/**
 * 虚拟路由（router/auto）派发记录的归因字段回归（ADR-0193 / ADR-0194 D3）。
 *
 * 此前虚拟分支只写 budget，缺 taskSignal / experiment，导致 lab-wiring 归因退化为
 * 「signal=general + 原始分桶臂」，会污染探索臂统计。本用例锁定两字段在虚拟路径写出。
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import bifrostExtension from '../../../extensions/auto/pi-model-router/upstream/index.js';
import {
	BIFROST_AUTO_ID,
	BIFROST_AUTO_PROVIDER,
} from '../../../extensions/auto/pi-model-router/upstream/virtual-model.js';

function makeModel(provider: string, id: string) {
	return {
		provider,
		id,
		name: id,
		api: 'openai-completions',
		baseUrl: 'http://localhost:1234/v1',
		reasoning: false,
		input: ['text'],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
	};
}

describe('router/auto 虚拟派发的归因字段（ADR-0193/0189）', () => {
	it('dispatch 记录包含 taskSignal 与 experiment.arm（与物理路径同源）', async () => {
		const previousCwd = process.cwd();
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		const previousRuntimeDir = process.env.PI_MODEL_ROUTER_RUNTIME_DIR;
		const previousBridge = (globalThis as { __piModelRouterExperiment?: unknown })
			.__piModelRouterExperiment;
		const cwd = mkdtempSync(join(tmpdir(), 'router-virtual-attribution-'));
		const agentDir = join(cwd, 'agent');
		const runtimeDir = join(cwd, 'runtime');
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, '.pi'), { recursive: true });
		mkdirSync(runtimeDir, { recursive: true });
		writeFileSync(
			join(cwd, '.pi', 'bifrost.json'),
			JSON.stringify({
				enabled: true,
				default: 'general',
				strategy: 'first',
				classifier: { enabled: false },
				cache: { enabled: false },
				models: { quick: ['fixture/quick'], general: ['fixture/general'] },
				rules: [{ pattern: 'MATCH_QUICK', model: 'quick' }],
			}),
		);

		const quick = makeModel('fixture', 'quick');
		const general = makeModel('fixture', 'general');
		const models = [quick, general];
		const autoModel = {
			...makeModel(BIFROST_AUTO_PROVIDER, BIFROST_AUTO_ID),
			api: 'pi-virtual',
		};
		const branch: unknown[] = [];
		const withUser = (text: string) => {
			const message = { role: 'user', content: [{ type: 'text', text }] };
			branch.push({ type: 'message', id: `user-${branch.length}`, message });
			return message;
		};
		let definition:
			| {
					route: (
						request: unknown,
						ctx: unknown,
					) => Promise<{ model: { id: string; provider: string } }>;
			  }
			| undefined;
		const ctx = {
			cwd,
			mode: 'rpc',
			hasUI: false,
			model: autoModel,
			modelRegistry: {
				getAvailable: () => models,
				find: (provider: string, id: string) =>
					models.find((model) => model.provider === provider && model.id === id),
				getProviderAuthStatus: () => ({ configured: false }),
				getAvailableOfType: async () => [],
				refresh: async () => ({ refreshed: [], errors: new Map() }),
			},
			sessionManager: {
				getSessionId: () => 'virtual-attribution-session',
				getHeader: () => ({ id: 'virtual-attribution-session' }),
				getBranch: () => branch,
			},
			ui: {
				theme: { fg: (_color: string, text: string) => text },
				notify: () => {},
				setStatus: () => {},
				setWorkingMessage: () => {},
				setWorkingVisible: () => {},
			},
		};
		const pi = {
			registerVirtualModel: (registered: typeof definition) => {
				definition = registered;
			},
			registerCommand: () => {},
			on: () => () => {},
			setModel: async () => true,
		};

		try {
			process.chdir(cwd);
			process.env.PI_CODING_AGENT_DIR = agentDir;
			process.env.PI_MODEL_ROUTER_RUNTIME_DIR = runtimeDir;
			// 模拟 lab-wiring 挂载的实验臂桥：固定分配到 in-pool-explore 探索臂（不依赖 poolSelection 开关）
			(globalThis as { __piModelRouterExperiment?: unknown }).__piModelRouterExperiment = {
				armFor: () => 'in-pool-explore',
			};
			bifrostExtension(pi as never);
			const route = definition!.route;
			const request = {
				model: autoModel,
				reason: 'user',
				thinkingLevel: 'low',
				messages: [withUser('MATCH_QUICK fix the bug')],
			};
			const routed = await route(request, ctx);
			expect(routed.model.id).toBe('quick');

			const decisionsDir = join(runtimeDir, 'decisions');
			const files = readdirSync(decisionsDir).filter((name) => name.endsWith('.jsonl'));
			expect(files.length).toBeGreaterThan(0);
			const records = files
				.flatMap((name) =>
					readFileSync(join(decisionsDir, name), 'utf8').split('\n').filter(Boolean),
				)
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			const dispatch = records.find((record) => record.kind === 'dispatch');
			expect(dispatch).toBeDefined();
			// taskSignalFor 会按 model-profiles 的 promptSignals 匹配（默认可能命中 code 等），
			// 这里锁定虚拟路径确实写入了该字段（而不是缺省 undefined 退化为 general）。
			expect(typeof dispatch?.taskSignal).toBe('string');
			expect((dispatch?.taskSignal as string).length).toBeGreaterThan(0);
			expect(dispatch?.experiment).toEqual({ arm: 'in-pool-explore' });
		} finally {
			process.chdir(previousCwd);
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			if (previousRuntimeDir === undefined) delete process.env.PI_MODEL_ROUTER_RUNTIME_DIR;
			else process.env.PI_MODEL_ROUTER_RUNTIME_DIR = previousRuntimeDir;
			if (previousBridge === undefined) {
				delete (globalThis as { __piModelRouterExperiment?: unknown })
					.__piModelRouterExperiment;
			} else {
				(globalThis as { __piModelRouterExperiment?: unknown }).__piModelRouterExperiment =
					previousBridge;
			}
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
