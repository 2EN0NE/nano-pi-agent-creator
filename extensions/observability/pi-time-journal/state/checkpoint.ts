/**
 * 回填检查点（`state.json`，pi-state 的 user scope）。
 *
 * 记「回填到哪一天为止」与「累计覆盖首日」，避免每次启动重扫 8 个月（约 24k 个会话文件）的会话目录：
 * 日常只补上次回填之后的缺口（`planBackfill`），覆盖自述也按累计覆盖首日算（ADR-0122 `D6`）。
 * 派生结果不落盘（每次即时算），所以这里没有"派生游标"。
 */

import { readJsonFile, resolvePaths, writeJsonAtomic } from '@zenone/pi-state';

export interface Checkpoint {
	/** 最近一次成功回填的本地日 `YYYY-MM-DD`。 */
	lastBackfillDay?: string;
	/** 累计覆盖的最早本地日 `YYYY-MM-DD`（跨日保留；`days` 是它的派生值）。 */
	coverageFrom?: string;
	/** 最近一次回填覆盖的天数。 */
	days?: number;
	/** 最近一次回填统计（诊断用）。 */
	lastResult?: { files: number; sessions: number; records: number; genMissing: number };
}

const FILE_NAME = 'state.json';

export function checkpointFile(plugin: string, homeDir?: string): string {
	return resolvePaths(plugin, { homeDir, fileName: FILE_NAME }).userFile;
}

export function loadCheckpoint(plugin: string, homeDir?: string): Checkpoint {
	const raw = readJsonFile(checkpointFile(plugin, homeDir));
	if (!raw) return {};
	const out: Checkpoint = {};
	if (typeof raw.lastBackfillDay === 'string') out.lastBackfillDay = raw.lastBackfillDay;
	if (typeof raw.coverageFrom === 'string') out.coverageFrom = raw.coverageFrom;
	if (typeof raw.days === 'number') out.days = raw.days;
	const lr = raw.lastResult;
	if (typeof lr === 'object' && lr !== null) {
		const rec = lr as Record<string, unknown>;
		out.lastResult = {
			files: Number(rec.files ?? 0),
			sessions: Number(rec.sessions ?? 0),
			records: Number(rec.records ?? 0),
			genMissing: Number(rec.genMissing ?? 0),
		};
	}
	return out;
}

export function saveCheckpoint(plugin: string, cp: Checkpoint, homeDir?: string): void {
	writeJsonAtomic(checkpointFile(plugin, homeDir), cp);
}
