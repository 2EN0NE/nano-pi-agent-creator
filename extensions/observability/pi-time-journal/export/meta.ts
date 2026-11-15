/**
 * `run-meta.json`（出处与指纹）：同样的数据 → 同样的 fingerprint。
 *
 * `scannedAt` 是窗口锚定时刻，`exportedAt` 是按下导出的时刻——两者不可合并
 * （面板可能开很久再导出，先看 exportedAt 会把"这份数字覆盖到什么时候"判错）。
 */

import { fingerprintOf } from '@zenone/pi-analytics-export';
import { localDayKey, shiftDayStart } from '../collect/clock.ts';
import { metricTaxonomy } from './csv.ts';
import type { Snapshot } from './snapshot.ts';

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
	windows: readonly number[];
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

export function fingerprintSnapshot(snapshot: Snapshot): string {
	return fingerprintOf(snapshot);
}

function windowRange(scannedAt: number, days: number): { days: number; from: string; to: string } {
	const anchor = new Date(scannedAt);
	anchor.setHours(0, 0, 0, 0);
	const from = shiftDayStart(anchor.getTime(), -(days - 1));
	return { days, from: localDayKey(from), to: localDayKey(anchor.getTime()) };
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
		source: opts.source,
		windows: opts.windows.map((d) => windowRange(opts.scannedAt, d)),
		metricTaxonomy: metricTaxonomy(),
		files: ['daily.csv', 'breakdown.csv', 'run-meta.json', 'index.html'],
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
