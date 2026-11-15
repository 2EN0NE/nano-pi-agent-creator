/**
 * 回填检查点（`state.json`，pi-state 的 user scope）。
 *
 * 只记"回填到哪一天为止"，避免每次启动重扫 1GB+ 的会话目录（全量约 5s，但不是免费的）。
 * 派生结果不落盘（每次即时算），所以这里没有"派生游标"。
 */

import { readJsonFile, resolvePaths, writeJsonAtomic } from '@zenone/pi-state';

export interface Checkpoint {
	/** 最近一次成功回填的本地日 `YYYY-MM-DD`。 */
	lastBackfillDay?: string;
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
