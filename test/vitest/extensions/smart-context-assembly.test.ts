/**
 * 装配器（issues/01）：映射 → 机械决策 → 装载 → 送达。
 *
 * 这里锁的是 ADR-0127/0128/0129 的契约面：
 *   - `mapping.json` 是唯一真相，三条一致性约束 + 预算都在运行期生效；
 *   - `rule` 决策器零依赖，未命中回落 default；
 *   - 超预算**不截断**（装了半个包比不装更危险）；
 *   - 交接一次性消费，不拿上一请求兜底；pin 绕过决策器；
 *   - 送达双支：非 force 写 section（不整段重放），force 插组件（editable=false）。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	validateMapping,
	parseMapping,
} from '../../../extensions/context/smart-context/src/assembly/mapping.js';
import {
	assemblePack,
	modelPackId,
} from '../../../extensions/context/smart-context/src/assembly/pack.js';
import { createRuleDecider } from '../../../extensions/context/smart-context/src/assembly/deciders/rule.js';
import {
	createChainRunner,
	normalizeChain,
	parseDeciderSpec,
} from '../../../extensions/context/smart-context/src/assembly/deciders/chain.js';
import { createAssembler } from '../../../extensions/context/smart-context/src/assembly/runtime.js';
import { familyOf } from '../../../extensions/context/smart-context/src/assembly/paths.js';
import {
	applyModelGuidance,
	pullModelGuidance,
} from '../../../extensions/meta/preset/prompt-editor.js';
import type { AssemblyConfig } from '../../../extensions/context/smart-context/src/assembly/config.js';

let repo: string;

function write(rel: string, content: string): void {
	const abs = join(repo, 'docs/model-guidance', rel);
	mkdirSync(join(abs, '..'), { recursive: true });
	writeFileSync(abs, content, 'utf8');
}

function baseMapping(): void {
	write(
		'mapping.json',
		JSON.stringify({
			default: 'default.md',
			models: { claude: 'models/claude.md', deepseek: 'models/deepseek.md' },
			tasks: {},
			warmup: {},
		}),
	);
	write('default.md', '# 默认\n\n兜底指导。');
	write('models/claude.md', '# Claude\n\n只做被要求的那一件事。');
	write('models/deepseek.md', '# DeepSeek\n\n先给结论再给依据。');
}

beforeEach(() => {
	repo = mkdtempSync(join(tmpdir(), 'assembly-01-'));
});

afterEach(() => {
	rmSync(repo, { recursive: true, force: true });
	vi.restoreAllMocks();
});

describe('mapping 校验（三条一致性约束 + 预算）', () => {
	it('干净 mapping 无 findings', () => {
		baseMapping();
		const parsed = parseMapping(
			JSON.parse(
				'{"default":"default.md","models":{"claude":"models/claude.md","deepseek":"models/deepseek.md"},"tasks":{},"warmup":{}}',
			),
		);
		expect(parsed.findings).toEqual([]);
		const findings = validateMapping(parsed.mapping!, repo);
		expect(findings).toEqual([]);
	});

	it('悬空引用 / 孤儿文件 / default 缺失 都能被查出', () => {
		write(
			'mapping.json',
			JSON.stringify({
				default: '',
				models: { claude: 'models/missing.md' },
				tasks: {},
				warmup: {},
			}),
		);
		write('default.md', 'x');
		const parsed = parseMapping(
			JSON.parse(
				'{"default":"","models":{"claude":"models/missing.md"},"tasks":{},"warmup":{}}',
			),
		);
		expect(parsed.findings.map((f) => f.kind)).toContain('no-mapping');
		const findings = validateMapping(parsed.mapping!, repo);
		expect(findings.map((f) => f.kind)).toContain('dangling-ref');
		expect(findings.map((f) => f.kind)).toContain('orphan');
	});

	it('同一文件被模型层与任务层同时引用 → 重复装载', () => {
		write('mapping.json', '{}');
		write('shared.md', 'x');
		const parsed = parseMapping(
			JSON.parse(
				'{"default":"shared.md","models":{"claude":"shared.md"},"tasks":{"review":"shared.md"},"warmup":{}}',
			),
		);
		const findings = validateMapping(parsed.mapping!, repo);
		expect(
			findings.some((f) => f.kind === 'dangling-ref' && f.detail.includes('重复装载')),
		).toBe(true);
	});

	it('超过模型层预算 → over-budget', () => {
		write('mapping.json', '{}');
		write('big.md', 'x'.repeat(4096 + 1));
		const parsed = parseMapping(
			JSON.parse('{"default":"big.md","models":{},"tasks":{},"warmup":{}}'),
		);
		const findings = validateMapping(parsed.mapping!, repo);
		expect(findings.map((f) => f.kind)).toContain('over-budget');
	});
});

describe('rule 决策器', () => {
	it('家族命中 → model/<family>；未命中 → default', async () => {
		const rule = createRuleDecider();
		expect(rule.profile).toEqual({ cost: 'free', latency: 'instant' });
		await expect(
			rule.choose(
				{ model: { provider: 'p', id: 'claude-opus-4-8-v4-pro' }, family: 'claude' },
				{ families: ['claude'] },
			),
		).resolves.toMatchObject({ packId: 'model/claude' });
		await expect(
			rule.choose(
				{ model: { provider: 'p', id: 'kimi-k2' }, family: 'kimi' },
				{ families: ['claude'] },
			),
		).resolves.toMatchObject({ packId: 'default' });
	});

	it('模型 id → 家族键稳定（版本号不参与）', () => {
		expect(familyOf('claude-opus-4-8-v4-pro')).toBe('claude');
		expect(familyOf('deepseek-v4.1-flash')).toBe('deepseek');
		expect(familyOf('gpt-6-luna')).toBe('gpt');
		expect(familyOf('claude-opus-5-6')).toBe('claude');
		expect(familyOf('claude-sonnet-5-6')).toBe('claude');
		expect(familyOf('gemini-helium')).toBe('gemini');
		expect(familyOf('gpt-6.3-astra')).toBe('gpt');
	});

	it('仓库真实 guidance 覆盖 gemini 家族且能装配（gemini-helium / 新 Claude / GPT-6.3）', () => {
		const realRoot = fileURLToPath(new URL('../../..', import.meta.url));
		const raw = JSON.parse(
			readFileSync(join(realRoot, 'docs/model-guidance/mapping.json'), 'utf8'),
		);
		const parsed = parseMapping(raw);
		expect(parsed.findings).toEqual([]);
		expect(validateMapping(parsed.mapping!, realRoot)).toEqual([]);
		expect(parsed.mapping!.models.gemini).toBeTruthy();

		for (const [modelId, family] of [
			['gemini-helium', 'gemini'],
			['claude-opus-5-6', 'claude'],
			['claude-sonnet-5-6', 'claude'],
			['gpt-6.3-astra', 'gpt'],
		] as const) {
			const res = assemblePack({
				repoRoot: realRoot,
				mapping: parsed.mapping!,
				decision: { packId: modelPackId(familyOf(modelId)), reason: 't' },
			});
			expect(res.ok, modelId).toBe(true);
			expect(res.ok && res.pack.packId, modelId).toBe(`model/${family}`);
		}
	});
});

describe('包拼接', () => {
	it('模型层 + 标记行；找不到模型层时回落 default', () => {
		baseMapping();
		const parsed = parseMapping(
			JSON.parse(
				'{"default":"default.md","models":{"claude":"models/claude.md"},"tasks":{},"warmup":{}}',
			),
		);
		const hit = assemblePack({
			repoRoot: repo,
			mapping: parsed.mapping!,
			decision: { packId: modelPackId('claude'), reason: 't' },
		});
		expect(hit.ok && hit.pack.packId).toBe('model/claude');
		expect(
			hit.ok && hit.pack.content.startsWith('<!-- smart-context:pack=model/claude -->'),
		).toBe(true);

		const miss = assemblePack({
			repoRoot: repo,
			mapping: parsed.mapping!,
			decision: { packId: modelPackId('kimi'), reason: 't' },
		});
		expect(miss.ok && miss.pack.packId).toBe('default');
	});

	it('超预算不截断：直接返回 over-budget', () => {
		write('mapping.json', '{}');
		write('default.md', 'y'.repeat(6144));
		const parsed = parseMapping(
			JSON.parse('{"default":"default.md","models":{},"tasks":{},"warmup":{}}'),
		);
		const res = assemblePack({
			repoRoot: repo,
			mapping: parsed.mapping!,
			decision: { packId: 'default', reason: 't' },
		});
		expect(res.ok).toBe(false);
		expect(!res.ok && res.failure.kind).toBe('over-budget');
	});
});

describe('降级链', () => {
	it('链尾自动补 rule；非法 spec 被跳过而不是崩', () => {
		expect(normalizeChain(['rule'])).toEqual(['rule']);
		expect(normalizeChain(['classifier:typesafe/jev-latest'])).toEqual([
			'classifier:typesafe/jev-latest',
			'rule',
		]);
		expect(parseDeciderSpec('classifier:typesafe/jev-latest')).toMatchObject({
			kind: 'classifier',
			provider: 'typesafe',
			id: 'jev-latest',
		});
		expect(parseDeciderSpec('nonsense')).toMatchObject({ kind: 'unknown' });
	});

	it('前一环抛错/返回 null → 顺延；分配到的环与实际产出的环分开记', async () => {
		const rule = createRuleDecider();
		const boom = {
			id: 'boom',
			label: 'boom',
			profile: { cost: 'free' as const, latency: 'instant' as const },
			choose: async () => {
				throw new Error('nope');
			},
		};
		const run = createChainRunner({
			resolve: (s) => (s.kind === 'rule' ? rule : s.kind === 'adapter' ? boom : null),
		});
		const out = await run({
			specs: ['adapter:boom', 'rule'],
			input: { model: { provider: 'p', id: 'claude-x' }, family: 'claude' },
			ctx: { families: ['claude'] },
		});
		expect(out.decision).toMatchObject({ packId: 'model/claude' });
		expect(out.deciderId).toBe('adapter:boom');
		expect(out.effectiveDeciderId).toBe('rule');
		expect(out.failedOver).toHaveLength(1);
	});
});

describe('运行期：纯函数解析 + 一次性交接', () => {
	function fakePi() {
		const appended: unknown[] = [];
		const sink = {
			appendEntry: (type: string, data?: unknown) => appended.push({ type, data }),
		};
		return Object.assign(sink, { appended });
	}

	function config(over: Partial<AssemblyConfig> = {}): AssemblyConfig {
		return {
			enabled: true,
			deciders: ['rule'],
			minConfidence: 0.6,
			warmup: { enabled: false, mode: 'static' },
			notify: { perClassOnce: true },
			compression: { enabled: false },
			experiment: { taskLayer: false },
			pin: null,
			...over,
		};
	}

	it('两个模型解析出各自的包；交接只能被消费一次', async () => {
		baseMapping();
		const pi = fakePi();
		const assembler = createAssembler(pi, { root: repo, now: () => 1000 });

		const a = await assembler.resolve(
			{ cwd: repo, model: { provider: 'p', id: 'claude-opus-4-8-v4-pro' } },
			{ config: config() },
		);
		expect(a.ok && a.pack.packId).toBe('model/claude');
		expect(assembler.takeGuidance()).toMatchObject({ packId: 'model/claude' });
		expect(assembler.takeGuidance()).toBeNull(); // 一次性

		const b = await assembler.resolve(
			{ cwd: repo, model: { provider: 'p', id: 'deepseek-v4.1-flash' } },
			{ config: config() },
		);
		expect(b.ok && b.pack.packId).toBe('model/deepseek');
	});

	it('clearHandoff 后不得拿旧结果兜底', async () => {
		baseMapping();
		const assembler = createAssembler(fakePi(), { root: repo });
		await assembler.resolve(
			{ cwd: repo, model: { provider: 'p', id: 'claude-x' } },
			{ config: config() },
		);
		assembler.clearHandoff();
		expect(assembler.takeGuidance()).toBeNull();
	});

	it('pin 绕过决策器；关掉装配则不解析', async () => {
		baseMapping();
		const pi = fakePi();
		const assembler = createAssembler(pi, { root: repo });

		const pinned = await assembler.resolve(
			{ cwd: repo, model: { provider: 'p', id: 'claude-x' } },
			{ config: config({ pin: 'model/deepseek' }) },
		);
		expect(pinned.ok).toBe(true);
		expect(assembler.records().at(-1)).toMatchObject({ source: 'pin', deciderId: 'pin' });

		const off = await assembler.resolve(
			{ cwd: repo, model: { provider: 'p', id: 'claude-x' } },
			{ config: config({ enabled: false }) },
		);
		expect(off.ok).toBe(false);
	});

	it('每次解析都落一条决策记录（可从历史重建）', async () => {
		baseMapping();
		const pi = fakePi();
		const assembler = createAssembler(pi, { root: repo });
		await assembler.resolve(
			{ cwd: repo, model: { provider: 'p', id: 'claude-x' } },
			{ config: config() },
		);
		expect(pi.appended).toHaveLength(1);
		expect((pi.appended[0] as { type: string }).type).toBe('smart-context:decision');
	});
});

describe('送达双支（prompt-editor）', () => {
	const guidance = {
		packId: 'model/claude',
		label: 'claude 指导',
		content: '<!-- smart-context:pack=model/claude -->\n正文',
	};

	it('非 force：写 section 且不触发 rebuildPrompt', () => {
		const options: { sections?: Record<string, string> } = {};
		const components: never[] = [];
		const cont = applyModelGuidance(options, components, guidance, false);
		expect(cont).toBe(false);
		expect(options.sections?.model_guidance).toBe(guidance.content);
		expect(components).toHaveLength(0);
	});

	it('force：插在 preset_instructions 之后、footer 之前，且 editable=false', () => {
		const options: { sections?: Record<string, string> } = {};
		const components = [
			{ type: 'preset_instructions' as const },
			{ type: 'footer' as const },
		] as never[];
		const cont = applyModelGuidance(options, components, guidance, true);
		expect(cont).toBe(true);
		const types = (components as unknown as { type: string }[]).map((c) => c.type);
		expect(types).toEqual(['preset_instructions', 'model_guidance', 'footer']);
		const comp = (components as unknown as { editable: boolean; toggleable: boolean }[])[1];
		expect(comp.editable).toBe(false);
		expect(comp.toggleable).toBe(true);
	});

	it('/prompt 关掉条目 → 不送达；装配器缺失 → null', async () => {
		const g = (globalThis as Record<string, unknown>).__contextAssemblerApi;
		(globalThis as Record<string, unknown>).__contextAssemblerApi = {
			getGuidance: async () => guidance,
		};
		try {
			expect(await pullModelGuidance(() => ({ enabled: false }))).toBeNull();
			expect(await pullModelGuidance(() => undefined)).toMatchObject({
				packId: 'model/claude',
			});
			(globalThis as Record<string, unknown>).__contextAssemblerApi = {};
			expect(await pullModelGuidance(() => undefined)).toBeNull();
		} finally {
			(globalThis as Record<string, unknown>).__contextAssemblerApi = g;
		}
	});

	it('反序（prompt-editor 先跑）也能送达：拉取就地触发解析，handler 随后认领不重复决策', async () => {
		baseMapping();
		const appended: unknown[] = [];
		const assembler = createAssembler(
			{
				appendEntry: (type: string, data?: unknown) => appended.push({ type, data }),
			},
			{ root: repo },
		);
		const g = (globalThis as Record<string, unknown>).__contextAssemblerApi;
		(globalThis as Record<string, unknown>).__contextAssemblerApi = {
			getGuidance: (req?: { provider: string; id: string }) => assembler.pullGuidance(req!),
		};
		try {
			const guidance = await pullModelGuidance(() => undefined, {
				provider: 'p',
				id: 'claude-x',
			});
			expect(guidance?.packId).toBe('model/claude');
			expect(guidance?.content).toContain('smart-context:pack=model/claude');
			expect(appended).toHaveLength(1);
			expect(assembler.claimPulled()?.ok).toBe(true);
			expect(assembler.claimPulled()).toBeNull();
		} finally {
			(globalThis as Record<string, unknown>).__contextAssemblerApi = g;
		}
	});

	it('拉取式交接：送达方先跑也能拿到指导，且同一请求只解析一次（不依赖 handler 顺序）', async () => {
		baseMapping();
		const appended: unknown[] = [];
		const sink = {
			appendEntry: (type: string, data?: unknown) => appended.push({ type, data }),
		};
		const assembler = createAssembler(sink, { root: repo });

		// 送达方（prompt-editor）先跑：拉取必须自己触发解析（配置取仓库默认值）
		const pulled = await assembler.pullGuidance({ provider: 'p', id: 'claude-x' });
		expect(pulled?.packId).toBe('model/claude');
		expect(appended).toHaveLength(1);

		// 装配器自己的 handler 随后跑：认领这次解析，不得再落一条决策
		const claimed = assembler.claimPulled();
		expect(claimed?.ok).toBe(true);
		expect(appended).toHaveLength(1);
		expect(assembler.claimPulled()).toBeNull();
	});

	it('缺 mapping.json → no-mapping（不是 dangling-ref）', async () => {
		// 沙箱里没有任何 docs/model-guidance
		const appended: unknown[] = [];
		const sink = {
			appendEntry: (type: string, data?: unknown) => appended.push({ type, data }),
		};
		const assembler = createAssembler(sink, { root: repo });
		const out = await assembler.resolve(
			{ cwd: repo, model: { provider: 'p', id: 'claude-x' } },
			{
				config: {
					enabled: true,
					deciders: ['rule'],
					minConfidence: 0.6,
					warmup: { enabled: false, mode: 'static' },
					notify: { perClassOnce: true },
					compression: { enabled: false },
					experiment: { taskLayer: false },
					pin: null,
				},
			},
		);
		expect(out.ok).toBe(false);
		expect(!out.ok && out.failure.kind).toBe('no-mapping');
		expect(assembler.failureCounts()).toEqual({ 'no-mapping': 1 });
	});

	it('链尾不是 rule → 告警并回退内置单环 rule（面板可见）', async () => {
		baseMapping();
		const assembler = createAssembler({ appendEntry: () => {} }, { root: repo });
		const out = await assembler.resolve(
			{ cwd: repo, model: { provider: 'p', id: 'claude-x' } },
			{
				config: {
					enabled: true,
					deciders: ['rule', 'adapter:not-registered'],
					minConfidence: 0.6,
					warmup: { enabled: false, mode: 'static' },
					notify: { perClassOnce: true },
					compression: { enabled: false },
					experiment: { taskLayer: false },
					pin: null,
				},
			},
		);
		expect(assembler.chainFallback).toBe(true);
		expect(out.ok).toBe(true);
		expect(out.ok && out.deciderId).toBe('rule');
	});
});
