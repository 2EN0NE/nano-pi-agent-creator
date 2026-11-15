/**
 * 会话目录遍历（共享）。
 *
 * 两个 observability 成员都要「递归读会话目录下的所有 jsonl 并按开始时间裁窗口」，
 * 这段 I/O 与框架是纯的；**语义投影**（怎么理解 entry）不在这里共享——那是各自的职责。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Dirent } from 'node:fs';

/** 从文件名解析会话开始时刻（`2026-02-02T21-52-28-774Z_<uuid>.jsonl`）。 */
export function parseSessionStartFromFilename(name: string): Date | null {
	const m = name.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/);
	if (!m) return null;
	const d = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
	return Number.isFinite(d.getTime()) ? d : null;
}

export interface WalkOptions {
	/** 只收「本地日零点 >= sinceLocalMidnight」的会话。 */
	sinceLocalMidnight?: Date;
	signal?: AbortSignal;
	onFound?: (count: number) => void;
}

/** 递归收集会话文件（优先用文件名时间戳，缺失时退回 mtime）。 */
export async function walkSessionFiles(root: string, opts: WalkOptions = {}): Promise<string[]> {
	const out: string[] = [];
	const stack: string[] = [root];
	const cutoff = opts.sinceLocalMidnight;
	while (stack.length) {
		if (opts.signal?.aborted) break;
		const dir = stack.pop();
		if (!dir) break;
		let entries: Dirent[] = [];
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const ent of entries) {
			const p = path.join(dir, ent.name);
			if (ent.isDirectory()) {
				stack.push(p);
				continue;
			}
			if (!ent.isFile() || !ent.name.endsWith('.jsonl')) continue;
			const startedAt = parseSessionStartFromFilename(ent.name);
			if (startedAt) {
				if (!cutoff || localMidnight(startedAt) >= cutoff) {
					out.push(p);
					if (opts.onFound && out.length % 10 === 0) opts.onFound(out.length);
				}
				continue;
			}
			try {
				const st = await fs.stat(p);
				if (!cutoff || localMidnight(new Date(st.mtimeMs)) >= cutoff) {
					out.push(p);
					if (opts.onFound && out.length % 10 === 0) opts.onFound(out.length);
				}
			} catch {
				// 读不到 mtime 的文件跳过：不能凭猜测纳入窗口
			}
		}
	}
	opts.onFound?.(out.length);
	return out;
}

export function localMidnight(at: Date): Date {
	const d = new Date(at);
	d.setHours(0, 0, 0, 0);
	return d;
}
