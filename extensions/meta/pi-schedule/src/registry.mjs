import {
	assertTaskId,
	defaultRoot,
	paths,
	readPrivateText,
	withFileLock,
	writePrivateFile,
	appendEvent,
} from './util.mjs';
import { appendTaskHistory } from './history.mjs';

/**
 * 任务登记表（ADR-0187 D6）：只存元数据与最近一次运行的轻量摘要（不含业务正文）。
 * 用于让总控面板在插件当前未加载时仍能看到并管理残留系统任务。
 */
const EMPTY = { readable: true, version: 1, tasks: {} };

function validate(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const tasksRaw = raw.tasks;
	if (!tasksRaw || typeof tasksRaw !== 'object' || Array.isArray(tasksRaw)) return null;
	const tasks = {};
	for (const [taskId, record] of Object.entries(tasksRaw)) {
		if (typeof taskId !== 'string' || !taskId) return null;
		if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
		tasks[taskId] = record;
	}
	return { version: 1, tasks };
}

export function readRegistry(root = defaultRoot()) {
	const file = paths(root).registry;
	let text;
	try {
		text = readPrivateText(file);
	} catch {
		return { readable: false, version: 1, tasks: {} };
	}
	if (text === undefined) return { ...EMPTY, tasks: {} };
	try {
		const parsed = validate(JSON.parse(text));
		if (!parsed) return { readable: false, version: 1, tasks: {} };
		return { readable: true, ...parsed };
	} catch {
		return { readable: false, version: 1, tasks: {} };
	}
}

function updateRegistry(root, mutate) {
	const file = paths(root).registry;
	try {
		return withFileLock(file, () => {
			const current = readRegistry(root);
			if (!current.readable) return { ok: false, reason: 'registry-unreadable' };
			const next = mutate({ ...current, tasks: { ...current.tasks } });
			writePrivateFile(
				file,
				`${JSON.stringify({ version: 1, tasks: next.tasks }, null, 2)}\n`,
			);
			return { ok: true, reason: 'saved' };
		});
	} catch (error) {
		const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
		const message = error instanceof Error ? error.message : String(error);
		try {
			appendEvent(root, {
				event: 'registry-save-failed',
				reason: code === 'ELOCKED' ? 'locked' : 'write-failed',
				message,
			});
		} catch {
			/* 记录失败不掩盖原始保存失败 */
		}
		if (code === 'ELOCKED') return { ok: false, reason: 'locked' };
		return { ok: false, reason: 'write-failed' };
	}
}

export function upsertTask(task, root = defaultRoot()) {
	assertTaskId(task.taskId);
	const record = {
		taskId: task.taskId,
		plugin: task.plugin ?? '',
		label: task.label ?? task.taskId,
		description: task.description ?? '',
		spec: task.spec,
		envNames: Array.isArray(task.envNames) ? [...task.envNames] : [],
		osLabel: task.osLabel,
		entry: task.entry,
		...(Array.isArray(task.allowedSpecKinds)
			? { allowedSpecKinds: [...task.allowedSpecKinds] }
			: {}),
		...(task.staticEnv ? { staticEnv: { ...task.staticEnv } } : {}),
		...(task.logDir ? { logDir: task.logDir } : {}),
		osRegistered: task.osRegistered === true,
	};
	return updateRegistry(root, (reg) => {
		// lastRun 在锁内从当前记录合并，避免锁外读快照覆盖并发 recordTaskRun 的结果。
		const existing = reg.tasks[task.taskId];
		reg.tasks[task.taskId] =
			existing?.lastRun && record.lastRun === undefined
				? { ...record, lastRun: existing.lastRun }
				: record;
		return reg;
	});
}

export function removeTask(taskId, root = defaultRoot()) {
	assertTaskId(taskId);
	return updateRegistry(root, (reg) => {
		delete reg.tasks[taskId];
		return reg;
	});
}

export function setOsRegistered(taskId, registered, root = defaultRoot()) {
	assertTaskId(taskId);
	return updateRegistry(root, (reg) => {
		const record = reg.tasks[taskId];
		if (record) reg.tasks[taskId] = { ...record, osRegistered: registered === true };
		return reg;
	});
}

export function recordTaskRun(taskId, summary, root = defaultRoot()) {
	assertTaskId(taskId);
	const at = summary.at ?? new Date().toISOString();
	const lastRun = {
		at,
		status: String(summary.status ?? 'unknown'),
		reason: String(summary.reason ?? ''),
		...(typeof summary.durationMs === 'number' ? { durationMs: summary.durationMs } : {}),
	};
	let recorded = false;
	const result = updateRegistry(root, (reg) => {
		const record = reg.tasks[taskId];
		if (!record) return reg;
		recorded = true;
		reg.tasks[taskId] = { ...record, lastRun };
		return reg;
	});
	if (!result.ok) return result;
	if (!recorded) return { ok: false, reason: 'task-not-registered' };
	// 独立历史文件（按任务隔离，不与控制态/登记表争锁）；历史写入失败不反打断登记表快照。
	const history = appendTaskHistory(taskId, { ...summary, at }, root);
	appendEvent(root, {
		event: 'task-run-recorded',
		taskId,
		status: lastRun.status,
		reason: lastRun.reason,
	});
	return { ...result, history };
}
