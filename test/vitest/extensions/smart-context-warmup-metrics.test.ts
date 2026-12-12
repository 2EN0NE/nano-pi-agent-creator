/**
 * 预热（issues/05）与轮次度量（issues/06）的纯逻辑契约。
 *
 * 两条最容易做错的地方在这里被钉住：
 *   ① 预热去重状态必须能从会话历史重建（否则 `/reload` 重复注入）；
 *   ② 主指标分量「全有或全无」：缺一个就只报 assembly_degraded，
 *      否则负权重分量缺失会让 composite_score 静默偏高（ADR-0130 D2）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
	WARMUP_ENTRY,
	generateWarmup,
	readWarmup,
	rebuildWarmupSeen,
	warmupKey,
	type WarmupUsage,
} from '../../../extensions/context/smart-context/src/assembly/warmup.js';
import type { Usage } from '@earendil-works/pi-ai';
import {
	ASSEMBLY_METRICS,
	isContinueOnly,
	buildTurnMetrics,
	MAIN_METRICS,
} from '../../../extensions/context/smart-context/src/assembly/metrics.js';
import type { Mapping } from '../../../extensions/context/smart-context/src/assembly/mapping.js';

let repo: string;
function write(rel: string, content: string): void {
	const abs = join(repo, 'docs/model-guidance', rel);
	mkdirSync(join(abs, '..'), { recursive: true });
	writeFileSync(abs, content, 'utf8');
}
const mapping = (warmupRel: string): Mapping => ({
	default: 'default.md',
	models: {},
	tasks: {},
	warmup: { default: warmupRel },
});

beforeEach(() => {
	repo = mkdtempSync(join(tmpdir(), 'warmup-'));
});
afterEach(() => {
	rmSync(repo, { recursive: true, force: true });
});

describe('预热（静态文件）', () => {
	it('读文件成功；缺失 → dangling-ref；超预算 → over-budget（不截断）', () => {
		write('warmup/map.md', '# 速览\n\n项目结构。');
		expect(readWarmup({ repoRoot: repo, mapping: mapping('warmup/map.md') })).toMatchObject({
			ok: true,
			file: 'warmup/map.md',
		});

		expect(readWarmup({ repoRoot: repo, mapping: mapping('warmup/missing.md') })).toMatchObject(
			{
				ok: false,
				failure: { kind: 'dangling-ref' },
			},
		);

		write('warmup/big.md', 'x'.repeat(2049));
		expect(readWarmup({ repoRoot: repo, mapping: mapping('warmup/big.md') })).toMatchObject({
			ok: false,
			failure: { kind: 'over-budget' },
		});
	});

	it('未声明预热文件 → no-mapping', () => {
		expect(
			readWarmup({
				repoRoot: repo,
				mapping: { default: 'd.md', models: {}, tasks: {}, warmup: {} },
			}),
		).toMatchObject({
			ok: false,
			failure: { kind: 'no-mapping' },
		});
	});

	it('去重键含 session/model/pack 三要素', () => {
		expect(
			warmupKey({ sessionId: 's1', provider: 'p', id: 'claude-x', packId: 'model/claude' }),
		).toBe('s1|p:claude-x|model/claude');
	});

	it('从会话历史重建去重集合（/reload 后不重复注入）', () => {
		const branch = [
			{ type: 'message' },
			{ type: 'custom', customType: WARMUP_ENTRY, data: { key: 'a' } },
			{ type: 'custom', customType: WARMUP_ENTRY, data: { key: 'b' } },
			{ type: 'custom', customType: 'other', data: { key: 'c' } },
		];
		expect([...rebuildWarmupSeen(branch)].sort()).toEqual(['a', 'b']);
	});
});

describe('轮次度量', () => {
	const base = {
		tools: { total: 4, failed: 1 },
		spinStreak: 0,
		rollbackAvailable: true,
		rolledBack: false,
		forkCount: 0,
		guidanceChars: 900,
		fallbackCount: 2,
		deciderLatencyMs: 311,
		applied: true,
	};

	it('主指标齐全时四项都上报，工具报错率按比例', () => {
		const out = buildTurnMetrics(base);
		expect(out.complete).toBe(true);
		expect(out.metrics).toMatchObject({
			good_baseline: 1,
			bad_rollback: 0,
			bad_spin: 0,
			tool_error_rate: 0.25,
		});
	});

	it('无工具调用时 tool_error_rate 记 0（不是缺采集）', () => {
		expect(
			buildTurnMetrics({ ...base, tools: { total: 0, failed: 0 } }).metrics.tool_error_rate,
		).toBe(0);
	});

	it('回退信号不可用 → 一项主指标都不报，只报 assembly_degraded 与护栏', () => {
		const out = buildTurnMetrics({ ...base, rollbackAvailable: false });
		expect(out.complete).toBe(false);
		for (const id of MAIN_METRICS) expect(out.metrics[id]).toBeUndefined();
		expect(out.metrics.assembly_degraded).toBe(1);
		expect(out.metrics.guidance_chars).toBe(900);
		expect(out.metrics.decider_latency_ms).toBe(311);
	});

	it('连续第 6 次「继续」才记 bad_spin=1', () => {
		expect(buildTurnMetrics({ ...base, spinStreak: 5 }).metrics.bad_spin).toBe(0);
		expect(buildTurnMetrics({ ...base, spinStreak: 6 }).metrics.bad_spin).toBe(1);
	});

	it('「继续」白名单：长度与用词都要满足，避免「继续实现 X」误报', () => {
		expect(isContinueOnly('继续')).toBe(true);
		expect(isContinueOnly(' 继续吧 ')).toBe(true);
		expect(isContinueOnly('继续实现登录页')).toBe(false);
		// 「continue」8 字符，超出 ≤6 的阈值：规则宁可不计数，也不要误把长句当打转
		expect(isContinueOnly('continue')).toBe(false);
		expect(isContinueOnly('go on')).toBe(true);
		expect(isContinueOnly('继续完成剩下的一堆重构任务')).toBe(false);
	});

	it('主指标定义冻结：composite 是派生 weighted-sum 且只含四个主分量', () => {
		const composite = ASSEMBLY_METRICS.find((m) => m.id === 'composite_score');
		expect(composite?.derived?.kind).toBe('weighted-sum');
		expect(composite?.derived?.components.map((c) => c.metricId)).toEqual([...MAIN_METRICS]);
		expect(ASSEMBLY_METRICS.filter((m) => m.isGuardrail).map((m) => m.id)).toEqual([
			'guidance_chars',
			'assembly_fallback',
			'assembly_degraded',
			'decider_latency_ms',
			'fork_count',
		]);
	});
});

describe('生成式预热的用量记账', () => {
	const usage: Usage = {
		input: 1200,
		output: 40,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 1240,
		cost: { input: 0.0036, output: 0.0006, cacheRead: 0, cacheWrite: 0, total: 0.0042 },
	};

	it('把 complete() 的用量原样交给 onUsage（provider/model 一并带出）', async () => {
		const seen: WarmupUsage[] = [];
		const out = await generateWarmup({
			complete: async () => ({
				content: [{ type: 'text', text: '做到哪：X\n下一步：Y' }],
				provider: 'anthropic',
				model: 'claude-sonnet-4-5',
				usage,
			}),
			model: {},
			transcript: 'user: hi',
			onUsage: (u) => seen.push(u),
		});
		expect(out.ok).toBe(true);
		expect(seen).toEqual([{ provider: 'anthropic', model: 'claude-sonnet-4-5', usage }]);
	});

	it('空文本判失败也要记账（费用已经产生）', async () => {
		const seen: WarmupUsage[] = [];
		const out = await generateWarmup({
			complete: async () => ({ content: [], provider: 'anthropic', model: 'm', usage }),
			model: {},
			transcript: 'x',
			onUsage: (u) => seen.push(u),
		});
		expect(out.ok).toBe(false);
		expect(seen.map((u) => u.usage)).toEqual([usage]);
	});

	it('响应没有 usage 时不回调（避免写一条零用量账）', async () => {
		const seen: WarmupUsage[] = [];
		const out = await generateWarmup({
			complete: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
			model: {},
			transcript: 'x',
			onUsage: (u) => seen.push(u),
		});
		expect(out.ok).toBe(true);
		expect(seen).toHaveLength(0);
	});

	it('complete() 抛错时无响应可记，不回调', async () => {
		const seen: WarmupUsage[] = [];
		const out = await generateWarmup({
			complete: async () => {
				throw new Error('boom');
			},
			model: {},
			transcript: 'x',
			onUsage: (u) => seen.push(u),
		});
		expect(out.ok).toBe(false);
		expect(seen).toHaveLength(0);
	});
});
