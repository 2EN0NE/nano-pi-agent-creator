/**
 * 不可加指标的按片归属（票 12 / ADR-0123 `D1`/`D2`）。
 *
 * 判据：一段连续投入如果跨过午夜，只能计一次 episode——不能因为它被切成两天就算两次。
 * 分钟类指标则相反：跨桶的段两边都计入，不重不漏。
 */

import { describe, it, expect } from 'vitest';
import {
	localDayKey,
	localDayStart,
	shiftDayStart,
} from '../../../extensions/observability/pi-time-journal/collect/clock.js';
import type { RawRecord } from '../../../extensions/observability/pi-time-journal/collect/types.js';
import { DEFAULT_CONFIG } from '../../../extensions/observability/pi-time-journal/config/defaults.js';
import { createRepoRootResolver } from '../../../extensions/observability/pi-time-journal/derive/project.js';
import {
	buildSnapshot,
	sortSnapshot,
	WINDOWS,
} from '../../../extensions/observability/pi-time-journal/export/snapshot.js';
import {
	buildRunMeta,
	REVISION_BUCKET_ATTRIBUTION,
} from '../../../extensions/observability/pi-time-journal/export/meta.js';

const MINUTE = 60_000;
const group = {
	noisePatterns: ['/tmp/'],
	repoRootOf: createRepoRootResolver((cwd) => (cwd.startsWith('/repo') ? '/repo' : null)),
};

/** 本地时间构造（跨午夜 fixture 必须用本地日历，不能用 UTC 加减）。 */
function local(y: number, mo: number, d: number, h: number, mi: number): number {
	return new Date(y, mo - 1, d, h, mi, 0).getTime();
}

const scannedAt = local(2026, 11, 15, 10, 0);

/** 23:55 → 次日 00:03 连续敲键盘：同一个介入段被午夜切成两半。 */
function crossMidnight(): RawRecord[] {
	const out: RawRecord[] = [];
	const start = local(2026, 11, 14, 23, 55);
	for (let i = 0; i < 9; i++) {
		out.push({
			t: 'b',
			m: start + i * MINUTE,
			cwd: '/repo/wt/a',
			w: 'w',
			keys: 3,
			scroll: 0,
			output: 0,
		});
	}
	return out;
}

function snapshotOf(records: readonly RawRecord[]) {
	return sortSnapshot(
		buildSnapshot({
			records: [...records],
			group,
			config: DEFAULT_CONFIG,
			home: '/Users/me',
			scannedAt,
			windows: WINDOWS.filter((w) => w.id === '7'),
		}),
	);
}

describe('按段起点归片（票 12）', () => {
	it('跨午夜的段只计一次 episode，分钟两边都算', () => {
		const snap = snapshotOf(crossMidnight());
		const byDate = new Map(snap.daily.map((r) => [r.date, r]));
		const before = byDate.get(localDayKey(local(2026, 11, 14, 23, 55)));
		const after = byDate.get(localDayKey(local(2026, 11, 15, 0, 3)));

		expect(before?.episodes).toBe(1);
		expect(after?.episodes).toBe(0);
		// 分钟按分钟切分：23:55–23:59 = 5 分钟，00:00–00:03 = 4 分钟
		expect(before?.active_minutes).toBe(5);
		expect(after?.active_minutes).toBe(4);
	});

	it('daily 的 episodes 之和 == episode 视图的段数', () => {
		const snap = snapshotOf(crossMidnight());
		const dailySum = snap.daily.reduce((s, r) => s + r.episodes, 0);
		const episodeRows = snap.breakdown.filter((r) => r.view === 'episode');
		// 每段 4 个 metric（start_ms / end_ms / human_ms / agent_ms）
		expect(episodeRows.length % 4).toBe(0);
		expect(dailySum).toBe(episodeRows.length / 4);
		expect(dailySum).toBe(1);
	});

	it('daily 仍为 7 行且列不变（127 行不变量的单元版本）', () => {
		const snap = snapshotOf(crossMidnight());
		expect(snap.daily).toHaveLength(7);
		expect(Object.keys(snap.daily[0]).sort()).toEqual(
			[
				'active_minutes',
				'agent_minutes',
				'agent_runs',
				'agent_turns',
				'date',
				'episodes',
				'human_episodes',
				'human_minutes',
				'idle_suspect_minutes',
				'noise_minutes',
				'projects',
				'ungrouped_minutes',
				'window',
			].sort(),
		);
	});

	it('run-meta 记口径 revision', () => {
		const snap = snapshotOf(crossMidnight());
		const meta = buildRunMeta({
			snapshot: snap,
			scannedAt,
			exportedAt: scannedAt + 1000,
			plugin: { name: 'pi-time-journal', version: '0.0.0-test' },
			source: {
				sessionsRoot: '/s',
				filesScanned: 0,
				sessionsParsed: 0,
				rawFiles: 1,
				rawRecords: 9,
			},
			windows: WINDOWS.filter((w) => w.id === '7'),
			coverage: {
				horizonDays: 248,
				coverageFromMs: shiftDayStart(localDayStart(scannedAt), -29),
			},
			gaps: DEFAULT_CONFIG.gaps,
			scope: { kind: 'global', root: '/data' },
			labelNormalized: snap.labelNormalized,
			episodeKeyEscaped: snap.episodeKeyEscaped,
			skillDetection: 'marker-only',
		});
		expect(meta.revision).toBe(REVISION_BUCKET_ATTRIBUTION);
	});
});
