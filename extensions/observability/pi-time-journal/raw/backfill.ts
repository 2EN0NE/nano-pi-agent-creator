/**
 * 历史回填（ADR-0113 D2）：从 journal 重建 prompt / 工具 / 生成跨度 / turn / 会话标题。
 *
 * 精度边界（必须如实标）：journal 里**没有**按键与焦点，所以回填只能给出
 * "prompt 点了火 + 工具跑了多久"，形式判定会偏向 autonomous/supervising。
 * 每条回填记录带 `origin:'backfill'`，派生层据此标 `precision`。
 *
 * prompt 的来源在 journal 里是不可分辨的（人手打字与插件注入同形）→ 记 `unknown`，不猜。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '@zenone/pi-logger';
import { parseSessionStartFromFilename, walkSessionFiles } from '@zenone/pi-analytics-export';
import { localDayKey, localDayStart, shiftDayStart } from '../collect/clock.ts';
import type { RawRecord } from '../collect/types.ts';
import { RawWriter } from '../collect/writer.ts';

const log = createLogger('pi-time-journal');

export interface BackfillOptions {
	sessionsRoot: string;
	/** 数据根目录（`…/extensions-data/pi-time-journal`）。 */
	root: string;
	/** 分片名（`backfill-<host>`）：与 live 分片分开，互不覆盖。 */
	writer: string;
	days: number;
	now?: number;
	/** 上限（测试/排障用）。 */
	maxFiles?: number;
}

export interface BackfillResult {
	files: number;
	sessions: number;
	records: number;
	genMissing: number;
	/** 因 `session id` 重复而跳过的文件数（测试克隆/复制副本）。 */
	duplicateSessions: number;
}

/** 从文件名取会话起始日（取不到就用 mtime）。 */
export function sessionDay(name: string, mtimeMs: number): string {
	const started = parseSessionStartFromFilename(name);
	return started ? localDayKey(started.getTime()) : localDayKey(mtimeMs);
}

function textOf(content: unknown): string {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block === 'string') parts.push(block);
		else if (
			block &&
			typeof block === 'object' &&
			(block as { type?: string }).type === 'text'
		) {
			const t = (block as { text?: unknown }).text;
			if (typeof t === 'string') parts.push(t);
		}
	}
	return parts.join('');
}

interface ParsedSession {
	cwd: string;
	sid: string;
	records: RawRecord[];
	genMissing: number;
}

export function parseSessionText(text: string): ParsedSession | null {
	const lines = text.split('\n');
	let cwd = '';
	let sid = '';
	let turnSeq = 0;
	const records: RawRecord[] = [];
	let genMissing = 0;

	for (const line of lines) {
		if (!line) continue;
		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		const type = entry.type;
		const tsRaw = entry.timestamp;
		const ts = typeof tsRaw === 'string' ? Date.parse(tsRaw) : Number.NaN;

		if (type === 'session') {
			cwd = typeof entry.cwd === 'string' ? entry.cwd : '';
			sid = typeof entry.id === 'string' ? entry.id : '';
			// 缺 cwd 就是缺（老/异常 journal）：**不拿日期字符串冒充路径**——
			// 那会让 git 解析失败、把记录倒进 __ungrouped__，还在 worktree 视图里
			// 造出以日期命名的假条目。整份会话跳过，与 readRaw 的纪律一致。
			continue;
		}
		if (!cwd || !Number.isFinite(ts)) continue;

		if (type === 'turn_end') {
			records.push({ t: 'turn', ts, idx: turnSeq++, cwd, origin: 'backfill' });
			continue;
		}
		if (type === 'session_info') {
			const name = entry.name;
			if (typeof name === 'string' && name.length > 0) {
				records.push({ t: 'label', ts, sid, name, cwd, origin: 'backfill' });
			}
			continue;
		}
		if (type !== 'message') continue;

		const message = entry.message as Record<string, unknown> | undefined;
		if (!message) continue;
		const role = message.role;

		if (role === 'user') {
			const text = textOf(message.content).trim();
			if (!text) continue;
			records.push({
				t: 'prompt',
				ts,
				src: 'unknown',
				len: text.length,
				cwd,
				origin: 'backfill',
			});
			// 显式技能标记：`<skill name="…">`（pi 在 user 消息里注入）。只取名字，不落正文。
			for (const m of text.matchAll(/<skill\s+name="([^"]+)"/g)) {
				records.push({ t: 'skill', ts, name: m[1], cwd, origin: 'backfill' });
			}
			continue;
		}

		if (role === 'toolResult') {
			const ms = typeof message.durationMs === 'number' ? message.durationMs : 0;
			const name = typeof message.toolName === 'string' ? message.toolName : 'unknown';
			records.push({
				t: 'tool',
				ts: ts - ms,
				name,
				ms,
				err: message.isError === true,
				cwd,
				origin: 'backfill',
			});
			continue;
		}

		if (role === 'assistant') {
			const startedAt = typeof message.timestamp === 'number' ? message.timestamp : ts;
			const durationMs =
				typeof message.durationMs === 'number' ? message.durationMs : undefined;
			if (durationMs === undefined) {
				// 老会话没有这个字段就是没有（ADR-0113 D7）：不退化、不编造，只计数
				genMissing++;
				continue;
			}
			const provider = typeof message.provider === 'string' ? message.provider : 'unknown';
			const model = typeof message.model === 'string' ? message.model : 'unknown';
			const usage = message.usage as
				{ totalTokens?: number; cost?: { total?: number } } | undefined;
			const tokens = typeof usage?.totalTokens === 'number' ? usage.totalTokens : undefined;
			const cost = typeof usage?.cost?.total === 'number' ? usage.cost.total : undefined;
			records.push({
				t: 'gen',
				ts: startedAt,
				ms: durationMs,
				model: `${provider}/${model}`,
				stop: String(message.stopReason ?? 'unknown'),
				cwd,
				...(tokens === undefined ? {} : { tokens }),
				...(cost === undefined ? {} : { cost }),
				origin: 'backfill',
			});
		}
	}

	if (!cwd) return null;
	return { cwd, sid, records, genMissing };
}

async function listSessionFiles(
	root: string,
	cutoffMs: number,
	maxFiles?: number,
): Promise<string[]> {
	// 共享 walker 负责"递归 + 文件名时间戳 + 窗口裁剪"这段纯 I/O（决策票 06 的 S2）；
	// 语义投影（怎么理解 entry）留在本文件。
	const files = await walkSessionFiles(root, { sinceLocalMidnight: new Date(cutoffMs) });
	return maxFiles ? files.slice(0, maxFiles) : files;
}

/** 扫描并写盘（异步读、同步 append；同一 writer 分片可重复运行而不互相覆盖）。 */
export async function runBackfill(opts: BackfillOptions): Promise<BackfillResult> {
	const now = opts.now ?? Date.now();
	const cutoff = shiftDayStart(localDayStart(now), -(opts.days - 1));
	const files = await listSessionFiles(opts.sessionsRoot, cutoff, opts.maxFiles);
	const writer = new RawWriter({ root: opts.root, writer: opts.writer });

	let sessions = 0;
	let records = 0;
	let genMissing = 0;
	let duplicateSessions = 0;
	const collected: RawRecord[] = [];
	// 同一 session id 的多个文件是**副本**（测试克隆、手工复制），不是两次真实会话。
	// 不去重会让 token/cost/calls 成倍放大（实测源目录有 220 组内容完全相同的文件）。
	const seenSids = new Set<string>();

	for (const file of files) {
		let text: string;
		try {
			text = await fs.promises.readFile(file, 'utf8');
		} catch (err) {
			log.warn('backfill read failed: %s (%s)', path.basename(file), String(err));
			continue;
		}
		const parsed = parseSessionText(text);
		if (!parsed) continue;
		if (parsed.sid) {
			if (seenSids.has(parsed.sid)) {
				duplicateSessions++;
				continue;
			}
			seenSids.add(parsed.sid);
		}
		sessions++;
		genMissing += parsed.genMissing;
		collected.push(...parsed.records);
	}

	// 幂等：整日覆盖而不是追加（重复运行 = 同一份分片，不会让 token/cost 翻倍）
	records += writer.replace(collected);

	log.info(
		'backfill done: files=%d sessions=%d records=%d genMissing=%d duplicates=%d days=%d',
		files.length,
		sessions,
		records,
		genMissing,
		duplicateSessions,
		opts.days,
	);
	return { files: files.length, sessions, records, genMissing, duplicateSessions };
}

/** 供测试：不落盘，只解析。 */
export async function parseSessionFile(file: string): Promise<ParsedSession | null> {
	const text = await fs.promises.readFile(file, 'utf8');
	return parseSessionText(text);
}
