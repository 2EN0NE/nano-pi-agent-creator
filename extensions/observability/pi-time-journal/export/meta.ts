/**
 * `run-meta.json`（出处与指纹）：同样的数据 → 同样的 fingerprint。
 *
 * `scannedAt` 是窗口锚定时刻，`exportedAt` 是按下导出的时刻——两者不可合并
 * （面板可能开很久再导出，先看 exportedAt 会把"这份数字覆盖到什么时候"判错）。
 */

import { fingerprintOf } from '@zenone/pi-analytics-export';
import { localDayKey, localDayStart, shiftDayStart } from '../collect/clock.ts';
import { metricTaxonomy } from './csv.ts';
import { daysBetween, periodSlices } from './periods.ts';
import type { Snapshot, WindowSpec } from './snapshot.ts';

export interface RunMetaOptions {
	snapshot: Snapshot;
	scannedAt: number;
	exportedAt: number;
	plugin: { name: string; version: string };
	piVersion?: string;
	source: {
		sessionsRoot: string;
		filesScanned: number;
		sessionsParsed: number;
		rawFiles: number;
		rawRecords: number;
	};
	windows: readonly WindowSpec[];
	/**
	 * 历史覆盖自述（ADR-0122 `D6`）：horizon 天数与历史回填的**累计覆盖首日**（从未回填为 null）。
	 *
	 * 必填——未覆盖的部分必须可见，不得静默出空片（只回填 30 天时 shortfall 必然 > 0）。
	 * 用「覆盖首日」而不是「上次请求的天数」：任务跨日 / 回填失败时，后者会把
	 * 从未回填的那几天报成已覆盖（ADDR-0117 `D6`）。
	 */
	coverage: { horizonDays: number; coverageFromMs: number | null };
	gaps: { humanMinutes: number; agentSeconds: number };
	scope: { kind: 'global' | 'project'; root: string };
	gitIgnored?: boolean;
	labelNormalized: { applied: boolean; count: number };
	/** episode key 的 `#` 是否被替换（解码方据此判断能否按 `#` 切段）。 */
	episodeKeyEscaped: boolean;
	skillDetection?: 'marker-only';
	telemetry?: {
		contract: string;
		schema: string;
		conformance: string;
		spans?: number;
		tokens?: number;
		cost?: number;
		turns?: number;
	};
}

/** 口径 revision：不可加指标按段起点归片（ADR-0123 `D3`）。 */
export const REVISION_BUCKET_ATTRIBUTION = 'bucket-attribution-2026-11-22';

export function fingerprintSnapshot(snapshot: Snapshot): string {
	return fingerprintOf(snapshot);
}

function windowRange(scannedAt: number, days: number): { days: number; from: string; to: string } {
	const anchor = new Date(scannedAt);
	anchor.setHours(0, 0, 0, 0);
	const from = shiftDayStart(anchor.getTime(), -(days - 1));
	return { days, from: localDayKey(from), to: localDayKey(anchor.getTime()) };
}

/**
 * 覆盖自述（ADR-0122 `D6`）：历史回填覆盖到哪一天、距 horizon 首日还差多少天。
 *
 * `coverageFromMs = null` 表示从未成功回填（覆盖 0 天），缺口 = 整个 horizon。
 * 覆盖区间按核对：`coverageFrom` 是累计覆盖首日，不再假定「覆盖到今天就结束」——
 * 任务跨日常开时回填不会重跑，假定今天会把从未回填的那几天报成已覆盖。
 */
export function coverageFields(
	scannedAt: number,
	coverage: { horizonDays: number; coverageFromMs: number | null },
): { coverageFrom: string | null; coverageDays: number; coverageShortfallDays: number } {
	const today = localDayStart(scannedAt);
	if (coverage.coverageFromMs === null) {
		return { coverageFrom: null, coverageDays: 0, coverageShortfallDays: coverage.horizonDays };
	}
	const from = Math.min(localDayStart(coverage.coverageFromMs), today);
	const horizonStart = shiftDayStart(today, -(coverage.horizonDays - 1));
	return {
		coverageFrom: localDayKey(from),
		coverageDays: daysBetween(from, today) + 1,
		coverageShortfallDays: daysBetween(horizonStart, from),
	};
}

function ratios(snapshot: Snapshot, days = 7): { noiseRatio: number; ungroupedRatio: number } {
	const rows = snapshot.daily.filter((r) => r.window === days);
	let active = 0;
	let noise = 0;
	let ungrouped = 0;
	for (const r of rows) {
		active += r.active_minutes;
		noise += r.noise_minutes;
		ungrouped += r.ungrouped_minutes;
	}
	return {
		noiseRatio: active > 0 ? Number((noise / active).toFixed(4)) : 0,
		ungroupedRatio: active > 0 ? Number((ungrouped / active).toFixed(4)) : 0,
	};
}

export function buildRunMeta(opts: RunMetaOptions): Record<string, unknown> {
	const fingerprint = fingerprintSnapshot(opts.snapshot);
	const r = ratios(opts.snapshot);
	return {
		scannedAt: new Date(opts.scannedAt).toISOString(),
		exportedAt: new Date(opts.exportedAt).toISOString(),
		plugin: opts.plugin,
		piVersion: opts.piVersion ?? 'unknown',
		source: { ...opts.source, ...coverageFields(opts.scannedAt, opts.coverage) },
		// 滚动窗口与日历档分开自述（ADR-0122 D2/D4）：
		// `windows[]` = 滚动切片（天数 + 起止日）；`periods[]` = 周期片（键 + 起止日 + 是否走完）。
		windows: opts.windows
			.filter((w) => w.aligns === 'rolling')
			.map((w) => windowRange(opts.scannedAt, w.days)),
		periods: opts.windows
			.filter((w) => w.aligns === 'calendar')
			.flatMap((w) =>
				periodSlices(w, opts.scannedAt).map((s) => ({
					window: w.id,
					id: s.id,
					from: localDayKey(s.startMs),
					to: localDayKey(s.endMs - 1),
					complete: s.complete,
				})),
			),
		metricTaxonomy: metricTaxonomy(),
		files: ['daily.csv', 'breakdown.csv', 'run-meta.json', 'index.html'],
		// 口径 revision（ADR-0123 `D3`）：不可加指标改为「按段起点归片」后，历史 episodes 类数字下降约 3%。
		// 新旧导出靠这个字段区分，旧导出不追改。
		revision: REVISION_BUCKET_ATTRIBUTION,
		fingerprint,
		gaps: opts.gaps,
		scope: opts.scope,
		...(opts.gitIgnored === undefined ? {} : { gitIgnored: opts.gitIgnored }),
		labelNormalized: opts.labelNormalized,
		episodeKeyEscaped: opts.episodeKeyEscaped,
		noiseRatio: r.noiseRatio,
		ungroupedRatio: r.ungroupedRatio,
		...(opts.skillDetection ? { skillDetection: opts.skillDetection } : {}),
		telemetry: opts.telemetry ?? {
			contract: 'pi-telemetry',
			schema: 'pi.tj',
			conformance: 'not-run',
		},
	};
}
