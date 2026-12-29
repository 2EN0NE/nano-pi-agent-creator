/**
 * 票 26/27/28/29/30：model-profiles 持久层 + weighted 策略核心（ADR-0168 D2–D7）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	MODEL_PROFILE_DIMENSIONS,
	defaultPromptSignals,
	defaultWeightsForTier,
	emptyProfiles,
	generateClassifierCriteria,
	loadModelProfiles,
	matchedPromptBoosts,
	modelProfilesPath,
	neutralModelScores,
	saveModelProfiles,
	scoresForModel,
	validateModelProfiles,
	weightsForTier,
	type DimensionScores,
	type ModelProfiles,
} from '../../../extensions/auto/pi-model-router/upstream/model-profiles.js';
import {
	estimatePromptTokens,
	selectWeightedModel,
	weightedTotal,
} from '../../../extensions/auto/pi-model-router/upstream/modules/strategies/weighted.js';
import { projectDecision } from '../../../extensions/auto/pi-model-router/upstream/router-decisions.js';
import { resolveConfiguredTier } from '../../../extensions/auto/pi-model-router/upstream/routing.js';
import { buildRouteDecisionSummary } from '../../../extensions/auto/pi-model-router/upstream/classification-pipeline.js';
import type { RouteDecisionSummary } from '../../../extensions/auto/pi-model-router/upstream/classification-pipeline.js';

const dirs: string[] = [];
const previousAgent = process.env.PI_CODING_AGENT_DIR;
const previousBridge = (globalThis as { __piModelRouterPaths?: unknown }).__piModelRouterPaths;

function sandbox(): { cwd: string; agent: string } {
	const dir = mkdtempSync(join(tmpdir(), 'router-weighted-'));
	dirs.push(dir);
	const cwd = join(dir, 'cwd');
	const agent = join(dir, 'agent');
	process.env.PI_CODING_AGENT_DIR = agent;
	delete (globalThis as { __piModelRouterPaths?: unknown }).__piModelRouterPaths;
	return { cwd, agent };
}

afterEach(() => {
	if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgent;
	if (previousBridge === undefined)
		delete (globalThis as { __piModelRouterPaths?: unknown }).__piModelRouterPaths;
	else (globalThis as { __piModelRouterPaths?: unknown }).__piModelRouterPaths = previousBridge;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scores(value: Partial<DimensionScores> = {}): DimensionScores {
	return { ...neutralModelScores(), ...value };
}

function withModel(
	profiles: ModelProfiles,
	model: string,
	value: Partial<DimensionScores>,
	note?: string,
): ModelProfiles {
	profiles.models[model] = {
		scores: scores(value),
		...(note ? { note } : {}),
		updatedAt: '2026-12-15T00:00:00.000Z',
	};
	return profiles;
}

function candidate(provider: string, id: string, contextWindow = 100_000) {
	return { provider, id, contextWindow };
}

describe('model-profiles 持久层（票 26）', () => {
	it('默认档案 7 维、内置 3 条信号；用户级路径、不读写项目级', () => {
		const { cwd, agent } = sandbox();
		const profiles = emptyProfiles();
		expect(profiles.dimensions).toEqual([...MODEL_PROFILE_DIMENSIONS]);
		expect(profiles.promptSignals.map((signal) => signal.match)).toEqual([
			'code',
			'long_context',
			'short_query',
		]);
		expect(profiles.promptSignals.every((signal) => signal.enabled)).toBe(true);
		expect(modelProfilesPath(cwd)).toBe(
			join(agent, 'extensions-data', 'pi-model-router', 'model-profiles.json'),
		);
		expect(validateModelProfiles(profiles)).toBeUndefined();
	});

	it('保存/读回：评分与备注落盘；不产生项目级文件', () => {
		const { cwd } = sandbox();
		const profiles = emptyProfiles();
		withModel(profiles, 'fixture/a', { reasoning: 5, coding: 4 }, '适合算法与调试');
		profiles.tiers.general = { weights: { ...defaultWeightsForTier('general'), coding: 4 } };
		profiles.promptSignals[0]!.enabled = false;
		expect(saveModelProfiles(cwd, profiles)).toEqual({ ok: true });
		const file = modelProfilesPath(cwd);
		expect(existsSync(file)).toBe(true);
		expect(
			existsSync(
				join(cwd, '.pi', 'extensions-data', 'pi-model-router', 'model-profiles.json'),
			),
		).toBe(false);
		const loaded = loadModelProfiles(cwd);
		expect(loaded.models['fixture/a']?.scores.reasoning).toBe(5);
		expect(loaded.models['fixture/a']?.note).toBe('适合算法与调试');
		expect(loaded.tiers.general?.weights.coding).toBe(4);
		expect(loaded.promptSignals[0]?.enabled).toBe(false);
	});

	it('校验拒绝越界分数、全 0 权重与未知 match；失败不破坏原文件', () => {
		const { cwd } = sandbox();
		const badScore = emptyProfiles();
		withModel(badScore, 'fixture/a', { reasoning: 6 });
		expect(validateModelProfiles(badScore)).toContain('1–5');
		const zeroTier = emptyProfiles();
		zeroTier.tiers.general = {
			weights: {
				reasoning: 0,
				coding: 0,
				longContext: 0,
				contextWindow: 0,
				toolUse: 0,
				cost: 0,
				speed: 0,
			},
		};
		expect(validateModelProfiles(zeroTier)).toContain('不能全为 0');
		const badSignal = emptyProfiles();
		(badSignal.promptSignals[0] as { match: string }).match = 'arbitrary-regex';
		expect(validateModelProfiles(badSignal)).toContain('match 不受支持');

		const good = emptyProfiles();
		withModel(good, 'fixture/a', { reasoning: 4 });
		expect(saveModelProfiles(cwd, good)).toEqual({ ok: true });
		const before = readFileSync(modelProfilesPath(cwd), 'utf8');
		expect(saveModelProfiles(cwd, zeroTier).ok).toBe(false);
		expect(readFileSync(modelProfilesPath(cwd), 'utf8')).toBe(before);
	});

	it('文件损坏/非对象时读取按空档案处理且不崩溃；保存拒绝覆盖损坏档案', () => {
		const { cwd } = sandbox();
		const file = modelProfilesPath(cwd);
		mkdirSync(join(file, '..'), { recursive: true });
		writeFileSync(file, '{broken');
		expect(loadModelProfiles(cwd).models).toEqual({});
		writeFileSync(file, '[]');
		expect(loadModelProfiles(cwd).models).toEqual({});

		// 损坏档案不能被「读成空档案 → 写回默认值」抹掉
		writeFileSync(file, '{broken');
		const saved = saveModelProfiles(
			cwd,
			withModel(emptyProfiles(), 'fixture/a', { reasoning: 5 }),
		);
		expect(saved.ok).toBe(false);
		expect(saved.ok === false && saved.message).toContain('已损坏');
		expect(readFileSync(file, 'utf8')).toBe('{broken');
	});

	it('用户自定义 promptSignal 读取时保留（不被静默丢弃），未知 match 才告警跳过', () => {
		const { cwd } = sandbox();
		const file = modelProfilesPath(cwd);
		mkdirSync(join(file, '..'), { recursive: true });
		writeFileSync(
			file,
			JSON.stringify({
				version: 1,
				models: {},
				tiers: {},
				promptSignals: [
					{
						id: 'my-signal',
						label: '我的信号',
						enabled: true,
						match: 'code',
						boost: { ...neutralModelScores(), coding: 4 },
					},
					{
						id: 'bad-signal',
						label: '坏信号',
						enabled: true,
						match: 'arbitrary-regex',
						boost: neutralModelScores(),
					},
				],
			}),
		);
		const loaded = loadModelProfiles(cwd);
		expect(loaded.promptSignals.map((s) => s.id)).toContain('my-signal');
		expect(loaded.promptSignals.find((s) => s.id === 'my-signal')?.boost.coding).toBe(4);
		expect(loaded.promptSignals.map((s) => s.id)).not.toContain('bad-signal');
		// 保留的条目要能通过保存前校验，否则「改一条评分」会被整体拒绝
		expect(validateModelProfiles(loaded)).toBeUndefined();
	});

	it('未评分按中性 3 处理并标记 rated=false；档位未配置权重用默认模板', () => {
		const { cwd } = sandbox();
		const profiles = withModel(emptyProfiles(), 'fixture/a', { reasoning: 5 });
		const unrated = scoresForModel(profiles, 'fixture/missing');
		expect(unrated.rated).toBe(false);
		expect(Object.values(unrated.scores)).toEqual([3, 3, 3, 3, 3, 3, 3]);
		expect(scoresForModel(profiles, 'fixture/a').rated).toBe(true);
		expect(weightsForTier(profiles, 'quick')).toEqual(defaultWeightsForTier('quick'));
		expect(loadModelProfiles(cwd).models).toEqual({});
	});

	it('promptSignals 匹配与 boost 累加：代码/长文/简短问答', () => {
		const signals = defaultPromptSignals();
		expect(matchedPromptBoosts('帮我 debug 这个 TypeScript 函数', signals).matched).toContain(
			'code',
		);
		expect(matchedPromptBoosts('帮我 debug 这个 TypeScript 函数', signals).boosts.coding).toBe(
			2,
		);
		const long = matchedPromptBoosts('大海捞针：请分析这段长文', signals);
		expect(long.matched).toContain('long-context');
		expect(long.boosts.longContext).toBe(2);
		expect(long.boosts.contextWindow).toBe(1);
		const short = matchedPromptBoosts('你好', signals);
		expect(short.matched).toContain('short-query');
		expect(short.boosts.cost).toBe(1);
		signals[0]!.enabled = false;
		expect(matchedPromptBoosts('debug 代码', signals).matched).not.toContain('code');
	});

	it('criteria 从档位权重与模型备注生成中文模板', () => {
		const profiles = withModel(emptyProfiles(), 'fixture/a', { reasoning: 5 }, '推理模型');
		profiles.tiers.frontier = { weights: defaultWeightsForTier('frontier') };
		const criteria = generateClassifierCriteria(profiles, { frontier: ['fixture/a'] });
		expect(criteria.frontier).toContain('档位「frontier」');
		expect(criteria.frontier).toContain('推理');
		expect(criteria.frontier).toContain('推理模型');
	});
});

describe('weighted 纯策略（票 28/29/30）', () => {
	it('加权平均公式、同分按池序、未评分中性 3', () => {
		const profiles = emptyProfiles();
		withModel(profiles, 'fixture/a', { reasoning: 5, coding: 5 });
		withModel(profiles, 'fixture/b', { reasoning: 1, coding: 1 });
		const weights = scores({
			reasoning: 3,
			coding: 0,
			longContext: 0,
			contextWindow: 0,
			toolUse: 0,
			cost: 0,
			speed: 0,
		});
		profiles.tiers.general = { weights };
		const a = candidate('fixture', 'a');
		const b = candidate('fixture', 'b');
		const result = selectWeightedModel([a, b], { tier: 'general', profiles });
		expect(result.selected).toBe(a);
		expect(result.selection.strategy).toBe('weighted');
		expect(result.selection.scores['fixture/a']?.coding).toBe(5);
		expect(result.skipped).toEqual([
			{ model: 'fixture/b', reason: 'weighted_score', evidence: '1.0 < 5.0' },
		]);

		const tieProfiles = emptyProfiles();
		const tieResult = selectWeightedModel([a, b], { tier: 'general', profiles: tieProfiles });
		const unrated = weightedTotal(neutralModelScores(), defaultWeightsForTier('general'));
		expect(unrated).toBe(3);
		expect(tieResult.selected).toBe(a);
		expect(tieResult.selection.scores['fixture/a']).toEqual(neutralModelScores());
		// 同分按池序保留前者：evidence 不能写成 `3.0 < 3.0` 这种自相矛盾的比较
		expect(tieResult.skipped).toEqual([
			{
				model: 'fixture/b',
				reason: 'weighted_score',
				evidence: '3.0 tied with fixture/a (pool order)',
			},
		]);
	});

	it('promptSignals boost 改变有效权重并可复算；关闭后回基础权重', () => {
		const profiles = emptyProfiles();
		withModel(profiles, 'fixture/code', { reasoning: 1, coding: 5 });
		withModel(profiles, 'fixture/reason', { reasoning: 3, coding: 1 });
		profiles.tiers.general = {
			weights: scores({
				reasoning: 5,
				coding: 1,
				longContext: 0,
				contextWindow: 0,
				toolUse: 0,
				cost: 0,
				speed: 0,
			}),
		};
		const code = candidate('fixture', 'code');
		const reason = candidate('fixture', 'reason');
		profiles.promptSignals = [
			{
				id: 'code',
				label: '代码/调试',
				enabled: false,
				match: 'code',
				boost: scores({
					reasoning: 0,
					coding: 5,
					longContext: 0,
					contextWindow: 0,
					toolUse: 0,
					cost: 0,
					speed: 0,
				}),
			},
		];
		const base = selectWeightedModel([code, reason], {
			tier: 'general',
			profiles,
			prompt: '帮我 debug 这个函数',
		});
		expect(base.selected).toBe(reason);
		profiles.promptSignals[0]!.enabled = true;
		const boosted = selectWeightedModel([code, reason], {
			tier: 'general',
			profiles,
			prompt: '帮我 debug 这个函数',
		});
		expect(boosted.selected).toBe(code);
		expect(boosted.selection.boosts.coding).toBe(5);
		const effective = scores({ ...profiles.tiers.general!.weights });
		effective.coding += boosted.selection.boosts.coding;
		expect(weightedTotal(boosted.selection.scores['fixture/code']!, effective)).toBeGreaterThan(
			weightedTotal(boosted.selection.scores['fixture/reason']!, effective)!,
		);
		profiles.promptSignals[0]!.enabled = false;
		const disabled = selectWeightedModel([code, reason], {
			tier: 'general',
			profiles,
			prompt: '帮我 debug 这个函数',
		});
		expect(disabled.selected).toBe(reason);
		expect(disabled.selection.boosts.coding).toBe(0);
	});

	it('上下文窗口硬过滤：超窗剔除并留 evidence；未知窗口不滤', () => {
		const profiles = emptyProfiles();
		withModel(profiles, 'fixture/small', { reasoning: 5 });
		withModel(profiles, 'fixture/large', { reasoning: 1 });
		const small = candidate('fixture', 'small', 2_000);
		const large = candidate('fixture', 'large', 100_000);
		const prompt = '长文'.repeat(5_000);
		expect(estimatePromptTokens(prompt)).toBeGreaterThan(2_000);
		const result = selectWeightedModel([small, large], { tier: 'general', profiles, prompt });
		expect(result.selected).toBe(large);
		expect(result.skipped).toContainEqual(
			expect.objectContaining({ model: 'fixture/small', reason: 'context_window' }),
		);
		expect(result.skipped.find((skip) => skip.model === 'fixture/small')?.evidence).toContain(
			'window 2000',
		);
		const unknown = selectWeightedModel([candidate('fixture', 'small', 0)], {
			tier: 'general',
			profiles,
			prompt,
		});
		expect(unknown.selected?.id).toBe('small');
	});

	it('全部候选超窗时回退未过滤池并标记 contextWindowFallback', () => {
		const profiles = emptyProfiles();
		const a = candidate('fixture', 'a', 1_000);
		const b = candidate('fixture', 'b', 1_000);
		const prompt = 'x'.repeat(10_000);
		const result = selectWeightedModel([a, b], { tier: 'general', profiles, prompt });
		expect(result.selected).toBe(a);
		expect(result.selection.contextWindowFallback).toBe(true);
		// 回退后两者都参与了加权打分：不能再给同一个模型标 `context_window`（会与
		// `weighted_score` 矛盾，也不会出现同一模型的重复 skipped 记录）。
		const skippedModels = result.skipped.map((entry) => entry.model);
		expect(new Set(skippedModels).size).toBe(skippedModels.length);
		expect(result.skipped).toEqual([
			expect.objectContaining({ model: 'fixture/b', reason: 'weighted_score' }),
		]);
	});

	it('token 估算按字符一半 + 10% + 1024 预留', () => {
		expect(estimatePromptTokens('')).toBe(1024);
		expect(estimatePromptTokens('1234')).toBe(Math.ceil(2 * 1.1) + 1024);
	});
});

describe('决策记录 selection 归因（票 28）', () => {
	it('summary.selection 写入记录；旧记录无 selection 兼容', () => {
		const selection = {
			strategy: 'weighted' as const,
			tier: 'general',
			weights: scores({ reasoning: 3 }),
			boosts: scores({ coding: 0 }),
			scores: { 'fixture/a': scores({ reasoning: 5 }) },
		};
		const summary = {
			version: 1,
			kind: 'route-decision',
			outcome: 'selected',
			classification: { source: 'regex', tier: 'general' },
			selectedTier: 'general',
			selected: 'fixture/a',
			selection,
			requested: {
				tier: 'general',
				strategy: 'weighted',
				patterns: ['fixture/a'],
				candidates: [
					{ model: 'fixture/a', status: 'eligible' },
					{
						model: 'fixture/b',
						status: 'excluded',
						exclusion: 'weighted_score',
						evidence: '3.0 < 4.0',
						exclusionEvidence: [{ code: 'weighted_score', source: 'profile_snapshot' }],
					},
				],
			},
		} as unknown as RouteDecisionSummary;
		const record = projectDecision(summary);
		expect(record.selection).toEqual(selection);
		expect(record.skipped[0]).toEqual({
			model: 'fixture/b',
			reason: 'weighted_score',
			evidence: '3.0 < 4.0',
		});
	});
});

describe('weighted 策略接入路由与决策投影（票 28）', () => {
	it('resolveConfiguredTier 按 profiles+prompt 选出模型，summary/decision 带 selection 与 weighted_score evidence', () => {
		const profiles = emptyProfiles();
		withModel(profiles, 'fixture/a', { reasoning: 1 });
		withModel(profiles, 'fixture/b', { reasoning: 5 });
		profiles.tiers.general = {
			weights: scores({
				reasoning: 5,
				coding: 0,
				longContext: 0,
				contextWindow: 0,
				toolUse: 0,
				cost: 0,
				speed: 0,
			}),
		};
		const a = {
			provider: 'fixture',
			id: 'a',
			cost: { input: 0, output: 0 },
			contextWindow: 100_000,
		};
		const b = {
			provider: 'fixture',
			id: 'b',
			cost: { input: 0, output: 0 },
			contextWindow: 100_000,
		};
		const ctx = {
			modelRegistry: {
				getAvailable: () => [a, b],
				find: (provider: string, id: string) =>
					[a, b].find((m) => m.provider === provider && m.id === id),
			},
		};
		const config = {
			models: { general: ['fixture/a', 'fixture/b'] },
			default: 'general',
			strategy: 'weighted',
		};
		const { options, resolution } = resolveConfiguredTier(
			ctx as never,
			'general',
			config as never,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{ profiles, prompt: '普通问题' },
		);
		expect(resolution.selected?.id).toBe('b');
		expect(resolution.weighted?.strategy).toBe('weighted');
		const summary = buildRouteDecisionSummary(
			{ kind: 'fallback', tier: 'general' },
			{ resolution, options },
		);
		expect(summary.selection?.scores['fixture/b']?.reasoning).toBe(5);
		expect(summary.selection?.weights.reasoning).toBe(5);
		const record = projectDecision(summary);
		expect(record.model).toBe('fixture/b');
		expect(record.selection?.scores['fixture/a']?.reasoning).toBe(1);
		expect(record.skipped).toContainEqual(
			expect.objectContaining({ model: 'fixture/a', reason: 'weighted_score' }),
		);
	});
});

describe('weighted 信号与上下文窗口接入路由（票 29/30）', () => {
	const ctxFor = (
		models: Array<{
			provider: string;
			id: string;
			cost: { input: number; output: number };
			contextWindow: number;
		}>,
	) => ({
		modelRegistry: {
			getAvailable: () => models,
			find: (provider: string, id: string) =>
				models.find((m) => m.provider === provider && m.id === id),
		},
	});
	const config = {
		models: { general: ['fixture/a', 'fixture/b'] },
		default: 'general',
		strategy: 'weighted',
	};

	it('promptSignals 命中把 boost 计入有效权重并写 selection.boosts', () => {
		const profiles = emptyProfiles();
		withModel(profiles, 'fixture/a', { reasoning: 1, coding: 5 });
		withModel(profiles, 'fixture/b', { reasoning: 3, coding: 1 });
		profiles.tiers.general = {
			weights: scores({
				reasoning: 5,
				coding: 1,
				longContext: 0,
				contextWindow: 0,
				toolUse: 0,
				cost: 0,
				speed: 0,
			}),
		};
		profiles.promptSignals = [
			{
				id: 'code',
				label: '代码/调试',
				enabled: true,
				match: 'code',
				boost: scores({
					reasoning: 0,
					coding: 5,
					longContext: 0,
					contextWindow: 0,
					toolUse: 0,
					cost: 0,
					speed: 0,
				}),
			},
		];
		const a = {
			provider: 'fixture',
			id: 'a',
			cost: { input: 0, output: 0 },
			contextWindow: 100_000,
		};
		const b = {
			provider: 'fixture',
			id: 'b',
			cost: { input: 0, output: 0 },
			contextWindow: 100_000,
		};
		const { resolution } = resolveConfiguredTier(
			ctxFor([a, b]) as never,
			'general',
			config as never,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{ profiles, prompt: '帮我 debug 这个函数' },
		);
		expect(resolution.selected?.id).toBe('a');
		expect(resolution.weighted?.boosts.coding).toBe(5);
	});

	it('registry contextWindow 硬过滤超窗候选并记 context_window evidence', () => {
		const profiles = emptyProfiles();
		const a = {
			provider: 'fixture',
			id: 'a',
			cost: { input: 0, output: 0 },
			contextWindow: 1_000,
		};
		const b = {
			provider: 'fixture',
			id: 'b',
			cost: { input: 0, output: 0 },
			contextWindow: 100_000,
		};
		const { resolution } = resolveConfiguredTier(
			ctxFor([a, b]) as never,
			'general',
			config as never,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{ profiles, prompt: '长文'.repeat(5_000) },
		);
		expect(resolution.selected?.id).toBe('b');
		expect(resolution.skipped).toContainEqual(
			expect.objectContaining({ key: 'fixture/a', reason: 'context_window' }),
		);
	});
});

describe('档位权重默认模板差异（T01 根因修复）', () => {
	it('未配置 tiers 时 general 与 frontier 生成的 criteria 不再逐字相同', () => {
		const profiles = emptyProfiles();
		const criteria = generateClassifierCriteria(profiles, {
			general: ['fixture/a'],
			frontier: ['fixture/b'],
		});
		expect(criteria.general).toBeTruthy();
		expect(criteria.frontier).toBeTruthy();
		expect(criteria.general).not.toBe(criteria.frontier);
		// general 默认偏成本/速度，frontier 默认偏推理/编码
		expect(criteria.general).toContain('成本');
		expect(criteria.frontier).toContain('推理');
	});

	it('general 默认模板与 frontier 模板权重向量不同', () => {
		const g = defaultWeightsForTier('general');
		const f = defaultWeightsForTier('frontier');
		expect(g).not.toEqual(f);
		expect(g.cost).toBeGreaterThan(f.cost);
		expect(f.reasoning).toBeGreaterThan(g.reasoning);
	});
});

describe('档内探索抽样（T08 in-pool-explore 臂）', () => {
	const profiles: ModelProfiles = {
		...emptyProfiles(),
		models: {
			'fixture/a': {
				scores: scores({ coding: 5, cost: 5 }),
				updatedAt: '2026-12-27T00:00:00.000Z',
			},
			'fixture/b': {
				scores: scores({ coding: 4, cost: 4 }),
				updatedAt: '2026-12-27T00:00:00.000Z',
			},
		},
		tiers: {
			general: {
				weights: {
					reasoning: 1,
					coding: 5,
					longContext: 1,
					contextWindow: 1,
					toolUse: 1,
					cost: 5,
					speed: 1,
				},
			},
		},
	};
	const a = {
		provider: 'fixture',
		id: 'a',
		cost: { input: 0, output: 0 },
		contextWindow: 100_000,
	};
	const b = {
		provider: 'fixture',
		id: 'b',
		cost: { input: 0, output: 0 },
		contextWindow: 100_000,
	};

	it('确定性选择取最高分，给 sample 时按有效权重概率可抽到次高分', () => {
		const deterministic = selectWeightedModel([a, b], { tier: 'general', profiles });
		expect(deterministic.selected?.id).toBe('a');
		expect(deterministic.selection.sampled).toBeUndefined();

		const sampled = selectWeightedModel([a, b], {
			tier: 'general',
			profiles,
			sample: () => 0.99,
		});
		expect(sampled.selected?.id).toBe('b');
		expect(sampled.selection.sampled).toBe(true);
		const skipped = sampled.skipped.find((s) => s.model === 'fixture/a');
		expect(skipped?.evidence).toContain('not sampled');
	});

	it('sample 值落回低位时仍可选最高分', () => {
		const sampled = selectWeightedModel([a, b], {
			tier: 'general',
			profiles,
			sample: () => 0.001,
		});
		expect(sampled.selected?.id).toBe('a');
		expect(sampled.selection.sampled).toBe(true);
	});
});
