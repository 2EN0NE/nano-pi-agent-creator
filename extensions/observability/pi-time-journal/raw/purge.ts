/**
 * 删除原始账本（ADR-0113 D10：raw 永久保留 + 显式 purge，不做自动裁剪）。
 *
 * 派生结果不落盘（每次即时算），所以 purge 只需删 raw，不存在"派生是否要重算"的二级问题。
 * 已导出的 `exports/` 是独立快照，不受 purge 影响（手工删）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('pi-time-journal');

const SHARD = /^(\d{4}-\d{2}-\d{2})\.events-.*\.jsonl$/;

export interface PurgeOptions {
	/** 删掉该本地日之前的原始分片（`YYYY-MM-DD`，不含当日）。 */
	before?: string;
	/** 全清。 */
	all?: boolean;
}

export interface PurgeResult {
	removed: string[];
	kept: number;
}

export function purgeRaw(root: string, opts: PurgeOptions): PurgeResult {
	const rawDir = path.join(root, 'raw');
	let names: string[];
	try {
		names = fs.readdirSync(rawDir);
	} catch {
		return { removed: [], kept: 0 };
	}
	const removed: string[] = [];
	let kept = 0;
	for (const name of names) {
		const m = SHARD.exec(name);
		if (!m) continue;
		const day = m[1];
		const shouldRemove = opts.all === true || (opts.before !== undefined && day < opts.before);
		if (!shouldRemove) {
			kept++;
			continue;
		}
		try {
			fs.rmSync(path.join(rawDir, name), { force: true });
			removed.push(name);
		} catch (err) {
			log.warn('purge failed for %s: %s', name, String(err));
		}
	}
	log.info(
		'purge: removed %d shards, kept %d (before=%s all=%s)',
		removed.length,
		kept,
		opts.before ?? '-',
		String(opts.all === true),
	);
	return { removed, kept };
}
