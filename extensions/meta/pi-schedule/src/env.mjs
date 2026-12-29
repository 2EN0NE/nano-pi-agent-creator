import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
	assertTaskId,
	ENV_NAME,
	ensurePrivateDir,
	defaultRoot,
	paths,
	writePrivateFile,
	fileMode,
} from './util.mjs';

/**
 * 私有调度环境（ADR-0187 D4）：0600 的 `<root>/env/<taskId>.env`，
 * plist 与 crontab 中不出现密钥明文。值按 JSON 字符串编码，避免特殊字符破坏行格式。
 */
export function taskEnvPath(taskId, root = defaultRoot()) {
	return join(paths(root).envDir, `${assertTaskId(taskId)}.env`);
}

function encodeValue(value) {
	return JSON.stringify(String(value));
}

function decodeValue(raw) {
	const value = raw.trim();
	if (!value.startsWith('"')) return value;
	return JSON.parse(value);
}

export function writeTaskEnv(taskId, envNames, sourceEnv = process.env, root = defaultRoot()) {
	const names = [...new Set(envNames ?? [])];
	const invalid = names.filter((name) => !ENV_NAME.test(name));
	if (invalid.length) return { ok: false, reason: 'invalid-env-name', written: [], missing: [] };
	const path = taskEnvPath(taskId, root);
	// 缺失变量保留已保存的旧值：否则从缺少该变量的 shell 同步一次就会把既有凭证抹掉。
	const current = readTaskEnvState(taskId, root);
	const previous = current.exists && current.secure && !current.invalid ? current.values : {};
	const written = [];
	const missing = [];
	const preserved = [];
	const entries = [];
	for (const name of names) {
		const value = sourceEnv?.[name];
		if (value !== undefined) {
			written.push(name);
			entries.push([name, String(value)]);
			continue;
		}
		const old = previous[name];
		if (old !== undefined) {
			preserved.push(name);
			entries.push([name, old]);
			continue;
		}
		missing.push(name);
	}
	const lines = ['# pi-schedule private env'];
	for (const [name, value] of entries) lines.push(`${name}=${encodeValue(value)}`);
	ensurePrivateDir(paths(root).envDir);
	// 没有任何可写（或可保留）变量时不创建空 env 文件：否则会掩盖「从未同步凭证」，
	// 让消费方的 no-env-file 入口跳过分支失效。
	if (entries.length === 0) return { ok: true, reason: 'missing', written, missing, preserved };
	writePrivateFile(path, `${lines.join('\n')}\n`);
	return { ok: true, reason: 'written', written, missing, preserved, path };
}

function parseEnvText(text) {
	const entries = {};
	for (const [index, line] of text.split('\n').entries()) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;
		const eq = trimmed.indexOf('=');
		if (eq <= 0) throw new Error(`invalid env line ${index + 1}`);
		const name = trimmed.slice(0, eq).trim();
		if (!ENV_NAME.test(name)) throw new Error(`invalid env name at line ${index + 1}`);
		entries[name] = decodeValue(trimmed.slice(eq + 1));
	}
	return entries;
}

/** 宽松权限的 env 文件拒绝加载（fail-closed）。 */
export function readTaskEnvState(taskId, root = defaultRoot()) {
	const path = taskEnvPath(taskId, root);
	if (!existsSync(path)) return { exists: false, secure: true, names: [], values: {} };
	// 权限放宽或读不到权限（stat 失败）一律 fail-closed，不把未知权限折叠成 0。
	const mode = fileMode(path);
	if (mode === null || (mode & 0o077) !== 0)
		return { exists: true, secure: false, names: [], values: {}, mode: mode ?? undefined };
	try {
		const values = parseEnvText(readFileSync(path, 'utf8'));
		return { exists: true, secure: true, names: Object.keys(values), values, mode };
	} catch {
		return { exists: true, secure: true, invalid: true, names: [], values: {}, mode };
	}
}

export function loadTaskEnv(taskId, options = {}) {
	const root = options.root ?? defaultRoot();
	const env = options.env ?? process.env;
	const state = readTaskEnvState(taskId, root);
	if (!state.exists) return { ok: true, loaded: [], reason: 'no-env-file' };
	if (!state.secure) return { ok: false, loaded: [], reason: 'env-file-insecure' };
	if (state.invalid) return { ok: false, loaded: [], reason: 'env-file-invalid' };
	const loaded = [];
	for (const [name, value] of Object.entries(state.values)) {
		// 不覆盖进程已传入的同名变量（便于手工测试与显式覆盖）。
		if (env[name] !== undefined) continue;
		env[name] = value;
		loaded.push(name);
	}
	return { ok: true, loaded, reason: 'loaded' };
}

export function clearTaskEnv(taskId, root = defaultRoot()) {
	const path = taskEnvPath(taskId, root);
	if (!existsSync(path)) return { ok: true, reason: 'absent' };
	try {
		unlinkSync(path);
		return { ok: true, reason: 'cleared' };
	} catch {
		return { ok: false, reason: 'remove-failed' };
	}
}

/**
 * 凭证就绪度展示文案（`/schedule` 总控面板与消费方面板共用一份，避免两处同形分支漂移）。
 * `readiness` 未提供（例如任务尚未登记/探测）时返回「未知」。
 */
export function describeTaskEnv(envNames, readiness) {
	if (!envNames.length) return '无需凭证';
	if (!readiness) return '未知';
	if (readiness.problem) return `异常(${readiness.problem})`;
	if (readiness.ready) return `就绪(${readiness.names.map((item) => item.name).join(',')})`;
	const missing = readiness.names
		.filter((item) => item.source === 'missing')
		.map((item) => item.name);
	const processOnly = readiness.names
		.filter((item) => item.source === 'process')
		.map((item) => item.name);
	const parts = [];
	if (missing.length) parts.push(`缺 ${missing.join(',')}`);
	if (processOnly.length) parts.push(`仅进程环境 ${processOnly.join(',')}`);
	return parts.length ? parts.join('；') : '未就绪';
}

export function taskEnvReadiness(taskId, envNames, options = {}) {
	const root = options.root ?? defaultRoot();
	const env = options.env ?? process.env;
	const state = readTaskEnvState(taskId, root);
	const names = (envNames ?? []).map((name) => {
		// 调度独立进程只读 0600 私有 env 文件（launchd/cron 不继承交互 shell 环境），
		// 因此 file 优先；process 仅作提示，不能算作调度就绪。
		let source = 'missing';
		if (state.secure && state.values[name] !== undefined) source = 'file';
		else if (env[name] !== undefined) source = 'process';
		return { name, source };
	});
	const problem =
		state.exists && !state.secure
			? 'env-file-insecure'
			: state.invalid
				? 'env-file-invalid'
				: undefined;
	return {
		ready: names.every((entry) => entry.source === 'file'),
		names,
		problem,
		exists: state.exists,
	};
}
