import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	abSummaryLines,
	collectAbSummaries,
	confirmSuggestion,
	dismissSuggestion,
	emptyTuningState,
	generateTuningSuggestions,
	previewSuggestion,
	undoSuggestion,
} from '../../../extensions/auto/pi-model-router/upstream/ab-insights.js';

function fakeManager(
	results: Record<
		string,
		{
			keys: string[];
			arms: Array<{ armId: string; n: number; mean: number; winProbability: number }>;
		}
	>,
) {
	return {
		getExperiment(name: string) {
			const data = results[name];
			if (!data) return undefined;
			return {
				getContextKeys: async () => data.keys,
				queryByCtxKey: async () => ({
					metricId: 'task_success',
					arms: data.arms.map((a) => ({ ...a, credibleInterval: { low: 0, high: 1 } })),
				}),
			};
		},
	};
}

const strategyArms = [
	{
		armId: 'weighted',
		n: 30,
		mean: 0.9,
		credibleInterval: { low: 0.8, high: 1 },
		winProbability: 0.95,
	},
	{
		armId: 'pool-judgment',
		n: 30,
		mean: 0.3,
		credibleInterval: { low: 0.1, high: 0.5 },
		winProbability: 0.02,
	},
];

describe('pi-model-router A/B 摘要与人工确认调优（T10）', () => {
	it('pi-lab 缺失时优雅降级为中文提示', async () => {
		const lines = await abSummaryLines({ manager: {} });
		expect(lines.join('\n')).toContain('pi-lab');
	});

	it('样本不足时显式标注「样本不足，暂不下结论」', async () => {
		const manager = fakeManager({
			'router-strategy': {
				keys: ['general'],
				arms: [{ armId: 'weighted', n: 2, mean: 1, winProbability: 0.9 }],
			},
		});
		const sections = await collectAbSummaries({ manager });
		expect(sections[0]?.insufficient).toBe(true);
		expect(sections[0]?.lines.join('\n')).toContain('样本不足');
	});

	it('strategy 摘要只对已取样臂判样本不足，0 样本臂单独标注（pool-judgment 未启用时不拖累）', async () => {
		const manager = fakeManager({
			'router-strategy': {
				keys: ['general'],
				arms: [
					{ armId: 'weighted', n: 30, mean: 0.9, winProbability: 0.7 },
					{ armId: 'in-pool-explore', n: 30, mean: 0.8, winProbability: 0.3 },
					{ armId: 'pool-judgment', n: 0, mean: 0, winProbability: 0 },
				],
			},
		});
		const sections = await collectAbSummaries({ manager });
		expect(sections).toHaveLength(1);
		expect(sections[0]?.insufficient).toBe(false);
		const text = sections[0]?.lines.join('\n') ?? '';
		expect(text).not.toContain('样本不足');
		expect(text).toContain('pool-judgment：暂无样本');
	});

	it('effectiveness 摘要只对实际有样本的臂判样本不足（0 样本未派发臂不拖累）', async () => {
		const manager = fakeManager({
			'router-model-effectiveness': {
				keys: ['general:code'],
				arms: [
					{ armId: 'm1', n: 25, mean: 0.8, winProbability: 0.9 },
					{ armId: 'm2', n: 25, mean: 0.6, winProbability: 0.1 },
					{ armId: 'm-never-dispatched', n: 0, mean: 0, winProbability: 0 },
				],
			},
		});
		const sections = await collectAbSummaries({ manager });
		expect(sections).toHaveLength(1);
		expect(sections[0]?.insufficient).toBe(false);
		expect(sections[0]?.lines.join('\n')).not.toContain('样本不足');
	});

	it('全 0 样本的伪分桶（TurnAttributor 的 global）不出摘要', async () => {
		const manager = {
			getExperiment(name: string) {
				if (name !== 'router-strategy') return undefined;
				return {
					getContextKeys: async () => ['general', 'global'],
					queryByCtxKey: async (_metricId: string, ctxKey: string) => ({
						metricId: 'task_success',
						arms:
							ctxKey === 'general'
								? strategyArms.map((a) => ({ ...a }))
								: [
										{
											armId: 'weighted',
											n: 0,
											mean: 0,
											credibleInterval: { low: 0, high: 1 },
											winProbability: 0,
										},
									],
					}),
				};
			},
		};
		const sections = await collectAbSummaries({ manager });
		expect(sections.map((section) => section.key)).toEqual(['strategy:general']);
	});

	it('池内选模显著负收益且已有足够样本时生成关停建议，且拒绝后不重提', async () => {
		const suggestions = generateTuningSuggestions({
			summaries: [{ key: 'strategy:general', title: '', lines: [], insufficient: false }],
			strategyResult: {
				key: 'general',
				result: { metricId: 'task_success', arms: strategyArms },
			},
			profilesFile: '/tmp/none.json',
			configFile: '/tmp/config.json',
			config: { poolSelection: { enabled: true } },
			evidenceSince: '2026-12-27T00:00:00.000Z',
		});
		expect(suggestions).toHaveLength(1);
		expect(suggestions[0]?.kind).toBe('disable-pool-selection');
		const first = suggestions[0];
		if (!first) throw new Error('missing suggestion');
		const dismissed = dismissSuggestion(emptyTuningState(), first.id);
		const again = generateTuningSuggestions({
			summaries: [{ key: 'strategy:general', title: '', lines: [], insufficient: false }],
			strategyResult: {
				key: 'general',
				result: { metricId: 'task_success', arms: strategyArms },
			},
			profilesFile: '/tmp/none.json',
			configFile: '/tmp/config.json',
			config: { poolSelection: { enabled: true } },
			evidenceSince: '2026-12-27T00:00:00.000Z',
			state: dismissed,
		});
		expect(again).toHaveLength(0);
	});

	it('确认前预览 diff；确认校验目标未陈旧并原子落盘；撤销保留无关后续编辑', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ab-tuning-'));
		const configFile = join(dir, 'config.json');
		writeFileSync(
			configFile,
			JSON.stringify({ poolSelection: { enabled: true }, keep: 'x' }, null, 2) + '\n',
		);
		const [suggestion] = generateTuningSuggestions({
			summaries: [{ key: 's', title: '', lines: [], insufficient: false }],
			strategyResult: {
				key: 'general',
				result: { metricId: 'task_success', arms: strategyArms },
			},
			profilesFile: join(dir, 'profiles.json'),
			configFile,
			config: { poolSelection: { enabled: true } },
		});
		if (!suggestion) throw new Error('missing suggestion');
		const preview = previewSuggestion(suggestion);
		expect(preview.diff.join('\n')).toContain('poolSelection.enabled');
		const applied = confirmSuggestion(suggestion);
		expect(applied.ok).toBe(true);
		const afterApply = JSON.parse(readFileSync(configFile, 'utf8'));
		expect(afterApply.poolSelection.enabled).toBe(false);
		expect(afterApply.keep).toBe('x');

		const undo = undoSuggestion(suggestion);
		expect(undo.ok).toBe(true);
		expect(JSON.parse(readFileSync(configFile, 'utf8')).poolSelection.enabled).toBe(true);

		expect(confirmSuggestion(suggestion).ok).toBe(true);
		const doc = JSON.parse(readFileSync(configFile, 'utf8'));
		doc.unrelated = 1;
		writeFileSync(configFile, JSON.stringify(doc, null, 2) + '\n');
		expect(undoSuggestion(suggestion).ok).toBe(true);
		const afterUndo = JSON.parse(readFileSync(configFile, 'utf8'));
		expect(afterUndo.poolSelection.enabled).toBe(true);
		expect(afterUndo.unrelated).toBe(1);

		expect(confirmSuggestion(suggestion).ok).toBe(true);
		const changed = JSON.parse(readFileSync(configFile, 'utf8'));
		changed.poolSelection.enabled = 'manual';
		writeFileSync(configFile, JSON.stringify(changed, null, 2) + '\n');
		const rejected = undoSuggestion(suggestion);
		expect(rejected.ok).toBe(false);
		expect(rejected.message).toContain('拒绝覆盖无关编辑');
		rmSync(dir, { recursive: true, force: true });
	});

	it('目标陈旧时拒绝确认', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ab-stale-'));
		const configFile = join(dir, 'config.json');
		writeFileSync(configFile, JSON.stringify({ poolSelection: { enabled: false } }, null, 2));
		const stale = {
			id: 'x',
			kind: 'disable-pool-selection' as const,
			title: '',
			reason: '',
			target: {
				file: configFile,
				configPath: ['poolSelection', 'enabled'],
				value: false,
				previous: true,
			},
		};
		const res = confirmSuggestion(stale);
		expect(res.ok).toBe(false);
		expect(res.message).toContain('目标');
		rmSync(dir, { recursive: true, force: true });
	});
});

import {
	renderPanel,
	costLines,
	type PanelState,
} from '../../../extensions/auto/pi-model-router/upstream/router-panel.js';

const theme = { fg: (_t: string, text: string) => text, bold: (text: string) => text };

function panelWithAb(abSummary?: readonly string[]): PanelState {
	return {
		view: 'cost',
		selected: 0,
		expanded: false,
		data: {
			status: {
				enabled: true,
				takeover: 'auto',
				model: 'm',
				tier: 'general',
				tierSource: 'config',
				strategy: 'weighted',
				classifier: 'on',
				pinned: null,
			},
			pool: [],
			decisions: [],
			cost: {
				execution: { cost: null, unknown: 0 },
				classifier: { cost: null, unknown: 0 },
				total: { cost: null, unknown: 0 },
			},
			...(abSummary ? { abSummary } : {}),
		},
	};
}

describe('pi-model-router 面板 A/B 摘要（T10）', () => {
	it('成本视图渲染 A/B 效果摘要，且每行不超宽', () => {
		const state = panelWithAb([
			'选模策略对照 · general',
			'  weighted：n=30，胜出概率 95%，均值 0.90',
		]);
		const text = costLines(state).join('\n');
		expect(text).toContain('A/B 效果摘要');
		expect(text).toContain('选模策略对照');
		const rendered = renderPanel(state, 80, theme);
		for (const line of rendered) expect(line.length).toBeLessThanOrEqual(80);
	});

	it('pi-lab 缺失时显示降级提示，不崩溃', () => {
		const state = panelWithAb(['实验数据不可用（未安装或未加载 pi-lab），暂无 A/B 摘要。']);
		expect(costLines(state).join('\n')).toContain('pi-lab');
		expect(renderPanel(state, 80, theme).length).toBeGreaterThan(0);
	});
});

describe('pi-model-router A/B 时间窗过滤（T10）', () => {
	it('since 选项透传给 pi-lab 公共查询接口（只消费新窗口样本）', async () => {
		const received: Array<{ metric: string; key: string; options: unknown }> = [];
		const manager = {
			getExperiment(name: string) {
				return {
					getContextKeys: async () => ['general'],
					queryByCtxKey: async (metricId: string, ctxKey: string, options?: unknown) => {
						received.push({ metric: metricId, key: ctxKey, options });
						return {
							metricId,
							arms: [
								{
									armId: name.includes('strategy') ? 'weighted' : 'm1',
									n: 25,
									mean: 0.8,
									credibleInterval: { low: 0.7, high: 0.9 },
									winProbability: 0.9,
								},
							],
						};
					},
				};
			},
		};
		await collectAbSummaries({ manager, since: '2026-12-27T00:00:00.000Z' });
		expect(received.length).toBeGreaterThan(0);
		expect(
			received.every(
				(r) => (r.options as { since?: string })?.since === '2026-12-27T00:00:00.000Z',
			),
		).toBe(true);
	});
});

import {
	collectTuningSuggestions,
	loadTuningState,
	markApplied,
	markUndone,
	saveTuningState,
	tuningSuggestionLines,
} from '../../../extensions/auto/pi-model-router/upstream/ab-insights.js';

describe('pi-model-router 调优闭环状态与命令预览（T10）', () => {
	it('状态持久化：应用记录时间窗起点，撤销后移出 applied 且加入 dismissed', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ab-state-'));
		const file = join(dir, 'state.json');
		const suggestion = {
			id: 'disable-pool-selection:general:all',
			kind: 'disable-pool-selection' as const,
			title: '建议关停池内选模（负收益）',
			reason: 'weighted 胜出概率 95%',
			evidenceSince: '2026-12-27T00:00:00.000Z',
			target: {
				file: join(dir, 'config.json'),
				configPath: ['poolSelection', 'enabled'],
				value: false,
				previous: true,
			},
		};
		const applied = markApplied(emptyTuningState(), suggestion, '2026-12-27T12:00:00.000Z');
		saveTuningState(applied, file);
		const loaded = loadTuningState(file);
		expect(loaded.since).toBe('2026-12-27T12:00:00.000Z');
		expect(loaded.applied?.length).toBe(1);
		const undone = markUndone(loaded, suggestion.id);
		expect(undone.applied?.length ?? 0).toBe(0);
		expect(undone.dismissed).toContain(suggestion.id);
		const lines = tuningSuggestionLines([suggestion]).join('\n');
		expect(lines).toContain('目标文件');
		expect(lines).toContain('证据时间窗');
		expect(lines).toContain('/model-router ab apply <id>');
		rmSync(dir, { recursive: true, force: true });
	});

	it('lower-model-score 的 previous 取原始档案值（缺失维度不被归一化默认值伪造）', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ab-raw-profiles-'));
		const profilesFile = join(dir, 'model-profiles.json');
		const configFile = join(dir, 'config.json');
		const effectivenessArms = [
			{
				armId: 'm1',
				n: 25,
				mean: 0.9,
				credibleInterval: { low: 0.8, high: 1 },
				winProbability: 0.95,
			},
			{
				armId: 'm2',
				n: 25,
				mean: 0.3,
				credibleInterval: { low: 0.1, high: 0.5 },
				winProbability: 0.02,
			},
		];
		const base = {
			summaries: [{ key: 'eff', title: '', lines: [], insufficient: false }],
			effectiveness: {
				key: 'general:code',
				result: { metricId: 'task_success', arms: effectivenessArms },
			},
			profilesFile,
			configFile,
			config: {},
		};
		// 原始档案缺少 coding：不得用归一化默认值 3 伪造 previous（否则生成的建议永远无法 apply）
		expect(
			generateTuningSuggestions({
				...base,
				rawProfiles: { models: { m2: { scores: { reasoning: 4 } } } },
			}).filter((s) => s.kind === 'lower-model-score'),
		).toHaveLength(0);
		// 原始档案不可用（rawProfiles 缺省）：不得回退归一化评分伪造 previous，直接跳过
		expect(
			generateTuningSuggestions(base).filter((s) => s.kind === 'lower-model-score'),
		).toHaveLength(0);
		// 原始档案确有 coding=4：previous 必须为 4，apply 才能通过未陈旧校验
		writeFileSync(
			profilesFile,
			JSON.stringify({ models: { m2: { scores: { reasoning: 4, coding: 4 } } } }) + '\n',
		);
		const rawProfiles = JSON.parse(readFileSync(profilesFile, 'utf8'));
		const [suggestion] = generateTuningSuggestions({ ...base, rawProfiles }).filter(
			(s) => s.kind === 'lower-model-score',
		);
		expect(suggestion?.target.previous).toBe(4);
		if (!suggestion) throw new Error('missing suggestion');
		const res = confirmSuggestion(suggestion);
		expect(res.ok).toBe(true);
		expect(JSON.parse(readFileSync(profilesFile, 'utf8')).models.m2.scores.coding).toBe(3);
		rmSync(dir, { recursive: true, force: true });
	});

	it('collectTuningSuggestions 读取实时 pi-lab 后验与配置档案并产出建议', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'ab-live-'));
		const configFile = join(dir, 'config.json');
		const profilesFile = join(dir, 'model-profiles.json');
		writeFileSync(
			configFile,
			JSON.stringify({ poolSelection: { enabled: true } }, null, 2) + '\n',
		);
		writeFileSync(profilesFile, JSON.stringify({ version: 1, models: {}, tiers: {} }) + '\n');
		const suggestions = await collectTuningSuggestions({
			manager: fakeManager({
				'router-strategy': { keys: ['general'], arms: strategyArms },
			}),
			configFile,
			profilesFile,
			state: emptyTuningState(),
		});
		expect(suggestions.length).toBe(1);
		expect(suggestions[0]?.kind).toBe('disable-pool-selection');
		rmSync(dir, { recursive: true, force: true });
	});

	it('collectTuningSuggestions 对同一配置目标按分桶 key 去重（避免多条必然陈旧的候选）', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'ab-dedupe-target-'));
		const configFile = join(dir, 'config.json');
		const profilesFile = join(dir, 'model-profiles.json');
		writeFileSync(
			configFile,
			JSON.stringify({ poolSelection: { enabled: true } }, null, 2) + '\n',
		);
		writeFileSync(profilesFile, JSON.stringify({ version: 1, models: {}, tiers: {} }) + '\n');
		const suggestions = await collectTuningSuggestions({
			manager: fakeManager({
				'router-strategy': { keys: ['general', 'frontier'], arms: strategyArms },
			}),
			configFile,
			profilesFile,
			state: emptyTuningState(),
		});
		expect(suggestions.length).toBe(1);
		expect(suggestions[0]?.target.configPath).toEqual(['poolSelection', 'enabled']);
		rmSync(dir, { recursive: true, force: true });
	});
});
