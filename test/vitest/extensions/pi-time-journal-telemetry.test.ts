/**
 * 官方契约适配（票 08）
 *
 * 覆盖：我们的投影跑在官方 `pi-telemetry` 契约上（一致性套件通过）、
 * 命名空间是 `pi.tj.*` 而非 `pi.ai.*`、字段/单位对齐、
 * 以及「与 session-analytics 同源同值」的 token/cost 对账。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTelemetryAdapterConformance } from '@earendil-works/pi-telemetry/testing';
import {
	__setTelemetryContractUnavailableForTest,
	recordTelemetry,
	splitModel,
} from '../../../extensions/observability/pi-time-journal/derive/telemetry.js';
import {
	TJ_TELEMETRY_SCHEMA,
	createConformanceFixture,
} from '../../../extensions/observability/pi-time-journal/derive/telemetry-contract.js';
import {
	buildSnapshot,
	sortSnapshot,
} from '../../../extensions/observability/pi-time-journal/export/snapshot.js';
import { buildTimelines } from '../../../extensions/observability/pi-time-journal/derive/episodes.js';
import { createRepoRootResolver } from '../../../extensions/observability/pi-time-journal/derive/project.js';
import { DEFAULT_CONFIG } from '../../../extensions/observability/pi-time-journal/config/defaults.js';
import { parseSessionFile } from '../../../extensions/observability/session-analytics/index.js';
import { parseSessionText } from '../../../extensions/observability/pi-time-journal/raw/backfill.js';
import {
	localDayKey,
	localDayStart,
	minuteStart,
} from '../../../extensions/observability/pi-time-journal/collect/clock.js';
import type { RawRecord } from '../../../extensions/observability/pi-time-journal/collect/types.js';

const group = { noisePatterns: [], repoRootOf: createRepoRootResolver(() => '/repo') };
const scannedAt = new Date(2026, 10, 15, 18, 0, 0).getTime();

describe('契约一致性', () => {
	const cases = createTelemetryAdapterConformance(createConformanceFixture);
	it('官方套件覆盖了 adapter 的核心行为（非空）', () => {
		expect(cases.length).toBeGreaterThan(0);
	});
	for (const c of cases) {
		it(`${c.group} · ${c.name}`, async () => {
			await c.run();
		});
	}
});

describe('schema 命名空间', () => {
	it('span 与 metric 都用 pi.tj.*，不冒用 pi.ai.*', () => {
		const spans = Object.keys(TJ_TELEMETRY_SCHEMA.spans);
		const metrics = Object.keys(TJ_TELEMETRY_SCHEMA.metrics ?? {});
		expect(spans.every((n) => n.startsWith('pi.tj.'))).toBe(true);
		expect(metrics.every((n) => n.startsWith('pi.tj.'))).toBe(true);
		expect([...spans, ...metrics].some((n) => n.startsWith('pi.ai.'))).toBe(false);
	});

	it('字段与单位对齐 pi.ai.*（stop / usage.* / cost.total；token / USD）', () => {
		const gen = TJ_TELEMETRY_SCHEMA.spans['pi.tj.gen'];
		expect(Object.keys(gen.endAttributes)).toEqual(
			expect.arrayContaining(['stop', 'usage.input', 'usage.output', 'cost.total']),
		);
		expect(TJ_TELEMETRY_SCHEMA.metrics?.['pi.tj.tokens'].unit).toBe('token');
		expect(TJ_TELEMETRY_SCHEMA.metrics?.['pi.tj.cost'].unit).toBe('USD');
	});

	it('model 字符串拆成 provider / model 两个属性', () => {
		expect(splitModel('cli-proxy/deepseek-v4')).toEqual({
			provider: 'cli-proxy',
			model: 'deepseek-v4',
		});
		expect(splitModel('weird')).toEqual({ provider: 'unknown', model: 'weird' });
	});
});

function records(): RawRecord[] {
	const t0 = minuteStart(localDayStart(scannedAt) + 10 * 3_600_000);
	return [
		{ t: 'tool', ts: t0, name: 'bash', ms: 90_000, err: false, cwd: '/repo/a' },
		{ t: 'tool', ts: t0 + 100_000, name: 'read', ms: 1000, err: true, cwd: '/repo/a' },
		{
			t: 'gen',
			ts: t0 + 200_000,
			ms: 5000,
			model: 'p/m',
			stop: 'stop',
			cwd: '/repo/a',
			tokens: 321,
			cost: 0.0123,
		},
		{ t: 'turn', ts: t0 + 300_000, idx: 0, cwd: '/repo/a' },
		{ t: 'turn', ts: t0 + 400_000, idx: 1, cwd: '/repo/a' },
	];
}

describe('投影', () => {
	it('产出 episode / tool / gen span 与 token/cost/turn 指标', async () => {
		const recs = records();
		const timelines = buildTimelines(recs, { group, config: DEFAULT_CONFIG });
		const result = await recordTelemetry({ records: recs, timelines });

		expect(result.spans).toBe(timelines.reduce((n, t) => n + t.episodes.length, 0) + 3);
		expect(result.tokens).toBe(321);
		expect(result.cost).toBeCloseTo(0.0123, 6);
		expect(result.turns).toBe(2);
	});

	it('契约包缺失 → 降级：spans=0、contract 自述 unavailable，聚合值仍正确', async () => {
		const recs = records();
		const timelines = buildTimelines(recs, { group, config: DEFAULT_CONFIG });
		try {
			__setTelemetryContractUnavailableForTest(true);
			const degraded = await recordTelemetry({ records: recs, timelines });
			expect(degraded.contract).toBe('unavailable');
			expect(degraded.spans).toBe(0);
			// 数字不因缺包退化成 0（tokens/cost/turns 只依赖 records）
			expect(degraded.tokens).toBe(321);
			expect(degraded.cost).toBeCloseTo(0.0123, 6);
			expect(degraded.turns).toBe(2);
		} finally {
			__setTelemetryContractUnavailableForTest(false);
		}
	});

	it('契约包可用时自述 pi-telemetry（降级开关不会粘住）', async () => {
		const recs = records();
		const timelines = buildTimelines(recs, { group, config: DEFAULT_CONFIG });
		const result = await recordTelemetry({ records: recs, timelines });
		expect(result.contract).toBe('pi-telemetry');
	});

	it('与 CSV 的 model 视图逐值相等（同一份 records、两个投影）', async () => {
		const recs = records();
		const timelines = buildTimelines(recs, { group, config: DEFAULT_CONFIG });
		const telemetry = await recordTelemetry({ records: recs, timelines });
		const snap = sortSnapshot(
			buildSnapshot({
				records: recs,
				group,
				config: DEFAULT_CONFIG,
				home: '/Users/me',
				scannedAt,
			}),
		);

		const modelTokens = snap.breakdown
			.filter((r) => r.view === 'model' && r.metric === 'tokens' && r.window === 7)
			.reduce((s, r) => s + r.value, 0);
		const modelCost = snap.breakdown
			.filter((r) => r.view === 'model' && r.metric === 'cost' && r.window === 7)
			.reduce((s, r) => s + r.value, 0);
		const turnRows = snap.breakdown
			.filter((r) => r.view === 'project' && r.metric === 'agent_turns' && r.window === 7)
			.reduce((s, r) => s + r.value, 0);

		expect(modelTokens).toBe(telemetry.tokens);
		expect(Number(modelCost.toFixed(6))).toBe(Number(telemetry.cost.toFixed(6)));
		expect(turnRows).toBe(telemetry.turns);
	});
});

describe('与 session-analytics 同源同值', () => {
	it('同一份 journal：token 与成本合计一致', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitj-xcheck-'));
		const day = localDayKey(scannedAt);
		const file = path.join(dir, `${day}T09-00-00-000Z_x.jsonl`);
		const iso = (h: number, m = 0): string =>
			new Date(
				`${day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`,
			).toISOString();
		const tms = (h: number, m = 0): number =>
			new Date(
				`${day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`,
			).getTime();
		const usage = {
			input: 100,
			output: 20,
			cacheRead: 10,
			cacheWrite: 0,
			totalTokens: 130,
			cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
		};
		const lines = [
			{ type: 'session', id: 'x1', timestamp: iso(9), cwd: '/repo/a' },
			{ type: 'message', timestamp: iso(9, 1), message: { role: 'user', content: 'hi' } },
			{
				type: 'message',
				timestamp: iso(9, 2),
				message: {
					role: 'assistant',
					provider: 'p',
					model: 'm',
					timestamp: tms(9, 2),
					durationMs: 4000,
					stopReason: 'stop',
					usage,
				},
			},
		];
		fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);

		const parsed = await parseSessionFile(file);
		expect(parsed).not.toBeNull();

		const text = fs.readFileSync(file, 'utf8');
		const backfill = parseSessionText(text);
		const recs = backfill!.records;
		const timelines = buildTimelines(recs, { group, config: DEFAULT_CONFIG });
		const telemetry = await recordTelemetry({ records: recs, timelines });

		expect(telemetry.tokens).toBe(parsed!.tokens);
		expect(Number(telemetry.cost.toFixed(6))).toBe(Number(parsed!.totalCost.toFixed(6)));

		fs.rmSync(dir, { recursive: true, force: true });
	});
});
