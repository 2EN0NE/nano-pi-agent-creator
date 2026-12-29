import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	appendEvent,
	assertTaskId,
	defaultRoot,
	ensurePrivateDir,
	paths,
	withFileLock,
	writePrivateFile,
} from './util.mjs';

/** 每任务运行历史上限（ADR-0187 D6）。 */
export const HISTORY_LIMIT = 20;
/** 单行纯指标摘要长度上限（禁止业务正文）。 */
export const SUMMARY_MAX = 80;

export function historyDir(root = defaultRoot()) {
	return join(paths(root).root, 'history');
}

export function historyPath(taskId, root = defaultRoot()) {
	return join(historyDir(root), `${assertTaskId(taskId)}.jsonl`);
}

/** 单行纯指标摘要：清除换行、压缩空白并限长；空串返回 undefined。 */
export function sanitizeSummary(summary) {
	if (summary === undefined || summary === null) return undefined;
	const text = String(summary)
		.replace(/[\r\n]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	if (!text) return undefined;
	if (text.length <= SUMMARY_MAX) return text;
	return `${text.slice(0, SUMMARY_MAX - 1)}…`;
}

function isEntry(value) {
	return (
		value &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		typeof value.at === 'string' &&
		typeof value.status === 'string'
	);
}

/** 读取某任务运行历史（倒序：最新在前）。文件缺失或损坏行被安全跳过，不影响总控门。 */
export function readTaskHistory(taskId, root = defaultRoot()) {
	const file = historyPath(taskId, root);
	if (!existsSync(file)) return { readable: true, entries: [] };
	let text;
	try {
		text = readFileSync(file, 'utf8');
	} catch {
		return { readable: false, entries: [] };
	}
	const entries = [];
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line);
			if (isEntry(parsed)) entries.push(parsed);
		} catch {
			/* 损坏行安全跳过：历史不影响总控门/规则 */
		}
	}
	entries.reverse();
	return { readable: true, entries: entries.slice(0, HISTORY_LIMIT) };
}

function appendLineLocked(file, entry) {
	let lines = [];
	if (existsSync(file)) {
		try {
			lines = readFileSync(file, 'utf8')
				.split('\n')
				.filter((line) => line.trim() !== '');
		} catch {
			lines = [];
		}
	}
	lines.push(JSON.stringify(entry));
	const kept = lines.slice(-HISTORY_LIMIT);
	writePrivateFile(file, `${kept.join('\n')}\n`);
}

/**
 * 追加一条运行历史（按任务独立文件与独立锁，不与控制态争锁）。
 * 写入失败只记事件日志并返回失败原因，不反向打断调用方业务。
 */
export function appendTaskHistory(taskId, entry, root = defaultRoot()) {
	assertTaskId(taskId);
	const file = historyPath(taskId, root);
	const record = {
		at: typeof entry.at === 'string' && entry.at ? entry.at : new Date().toISOString(),
		trigger: entry.trigger === 'manual' ? 'manual' : 'scheduled',
		status: String(entry.status ?? 'unknown'),
		reason: String(entry.reason ?? ''),
		...(entry.reasonText ? { reasonText: String(entry.reasonText) } : {}),
		...(typeof entry.durationMs === 'number' ? { durationMs: entry.durationMs } : {}),
		...(sanitizeSummary(entry.summary) ? { summary: sanitizeSummary(entry.summary) } : {}),
	};
	try {
		return withFileLock(file, () => {
			ensurePrivateDir(historyDir(root));
			appendLineLocked(file, record);
			return { ok: true, reason: 'recorded' };
		});
	} catch (error) {
		const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
		try {
			appendEvent(root, {
				event: 'task-history-save-failed',
				taskId,
				reason: code === 'ELOCKED' ? 'locked' : 'write-failed',
			});
		} catch {
			/* 记录失败不掩盖原始失败 */
		}
		return { ok: false, reason: code === 'ELOCKED' ? 'locked' : 'write-failed' };
	}
}
