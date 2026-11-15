/** 读取 raw 分片并解析（未知记录类型只 warn 跳过）。 */

import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '@zenone/pi-logger';
import { KNOWN_TYPES, type RawRecord } from '../collect/types.ts';

const log = createLogger('pi-time-journal');

export interface ReadResult {
	records: RawRecord[];
	files: number;
	lines: number;
	unknown: number;
}

function isRecord(v: unknown): v is RawRecord {
	if (typeof v !== 'object' || v === null) return false;
	const t = (v as { t?: unknown }).t;
	return typeof t === 'string' && KNOWN_TYPES.has(t);
}

/** 读取 `root/raw` 下所有分片（可选按日键前缀过滤）。 */
export function readRaw(root: string, opts: { dayKeys?: readonly string[] } = {}): ReadResult {
	const rawDir = path.join(root, 'raw');
	const out: RawRecord[] = [];
	let files = 0;
	let lines = 0;
	let unknown = 0;

	let names: string[];
	try {
		names = fs
			.readdirSync(rawDir)
			.filter((n) => n.endsWith('.jsonl'))
			.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	} catch {
		return { records: out, files: 0, lines: 0, unknown: 0 };
	}

	const prefixes = opts.dayKeys?.map((k) => `${k}.`) ?? null;
	for (const name of names) {
		if (prefixes && !prefixes.some((p) => name.startsWith(p))) continue;
		files++;
		let text: string;
		try {
			text = fs.readFileSync(path.join(rawDir, name), 'utf8');
		} catch (err) {
			log.warn('read raw shard failed: %s (%s)', name, String(err));
			continue;
		}
		for (const line of text.split('\n')) {
			if (!line) continue;
			lines++;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				unknown++;
				continue;
			}
			if (!isRecord(parsed)) {
				unknown++;
				continue;
			}
			out.push(parsed);
		}
	}
	if (unknown > 0) log.warn('raw: %d unrecognized lines skipped', unknown);
	return { records: out, files, lines, unknown };
}
