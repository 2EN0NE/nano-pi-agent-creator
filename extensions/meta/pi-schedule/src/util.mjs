import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const PLUGIN_NAME = 'pi-schedule';
export const SAFE_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function assertTaskId(taskId) {
	if (typeof taskId !== 'string' || !SAFE_TASK_ID.test(taskId) || taskId.includes('..'))
		throw new Error(`unsafe task id: ${String(taskId)}`);
	return taskId;
}

/**
 * 用户级数据根目录；测试与独立进程可用 PI_SCHEDULE_HOME 覆盖。
 * `plugin` / `envVar` / `home` / `env` 供消费方按同一规则推导自己的根目录，
 * 避免各插件复刻路径推导导致漂移。
 */
export function defaultRoot(options = {}) {
	const env = options.env ?? process.env;
	const envVar = options.envVar ?? 'PI_SCHEDULE_HOME';
	const plugin = options.plugin ?? PLUGIN_NAME;
	const explicit = (env[envVar] || '').trim();
	if (explicit) return resolve(explicit);
	const home = options.home ?? (env.HOME || homedir());
	return join(home, '.pi', 'agent', 'extensions-data', plugin);
}

export function paths(root = defaultRoot()) {
	const base = resolve(root);
	return {
		root: base,
		config: join(base, 'config.json'),
		registry: join(base, 'registry.json'),
		envDir: join(base, 'env'),
		logsDir: join(base, 'logs'),
		events: join(base, 'logs', 'events.jsonl'),
	};
}

/** 创建私有目录（仅对新目录收紧到 0700，不改共享父目录）。 */
export function ensurePrivateDir(dir) {
	const existed = existsSync(dir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!existed) {
		try {
			chmodSync(dir, 0o700);
		} catch {
			/* best effort on platforms without POSIX modes */
		}
	}
	return dir;
}

export function writePrivateFile(path, content) {
	ensurePrivateDir(dirname(path));
	const tmp = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
	writeFileSync(tmp, content, { mode: 0o600, encoding: 'utf8' });
	chmodSync(tmp, 0o600);
	renameSync(tmp, path);
	try {
		chmodSync(path, 0o600);
	} catch {
		/* ignore */
	}
}

/**
 * 跨进程写锁（`<file>.lock`，wx 创建）。返回释放函数；拿不到锁时抛出 'locked'。
 * 与 ui-decision 的写锁同哲学：不静默覆盖。
 */
export function withFileLock(file, fn) {
	const lock = `${file}.lock`;
	ensurePrivateDir(dirname(file));
	const started = Date.now();
	let fd;
	for (;;) {
		try {
			fd = openSync(lock, 'wx', 0o600);
			break;
		} catch (error) {
			if (!error || error.code !== 'EEXIST') throw error;
			try {
				if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock);
			} catch {
				/* 另一进程刚好释放或锁已被替换：继续重试 */
			}
			if (Date.now() - started > LOCK_WAIT_MS) {
				const locked = new Error('locked', { cause: error });
				locked.code = 'ELOCKED';
				throw locked;
			}
			sleepSync(LOCK_RETRY_MS);
		}
	}
	try {
		writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
	} catch (error) {
		// 写入锁元数据失败：立即释放锁再抛，避免残留锁把后续写入锁死
		try {
			unlinkSync(lock);
		} catch {
			/* ignore */
		}
		throw error;
	} finally {
		try {
			closeSync(fd);
		} catch {
			/* ignore */
		}
	}
	try {
		return fn();
	} finally {
		try {
			unlinkSync(lock);
		} catch {
			/* ignore */
		}
	}
}

export function readPrivateText(path) {
	if (!existsSync(path)) return undefined;
	return readFileSync(path, 'utf8');
}

export function fileMode(path) {
	try {
		return statSync(path).mode & 0o777;
	} catch {
		return null;
	}
}

const EVENT_LOG_LIMIT = 500;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 2_000;
const LOCK_RETRY_MS = 20;

function sleepSync(ms) {
	const buffer = new SharedArrayBuffer(4);
	Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

/** 追加有上限的 JSONL 事件日志（只含结构/计数，不含业务正文与密钥）。 */
export function appendEvent(root, event) {
	const p = paths(root);
	ensurePrivateDir(p.logsDir);
	const entry = `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`;
	appendFileSync(p.events, entry, { mode: 0o600 });
	try {
		const lines = readFileSync(p.events, 'utf8')
			.split('\n')
			.filter((line) => line.trim() !== '');
		if (lines.length > EVENT_LOG_LIMIT) {
			writePrivateFile(p.events, `${lines.slice(-EVENT_LOG_LIMIT).join('\n')}\n`);
		}
	} catch (error) {
		// 日志裁剪属于观测边界的尽力而为：裁剪失败不能反过来打断业务写入，但必须在 stderr
		// 留痕（cron/launchd 的日志会捕获），否则 events.jsonl 会静默突破 500 行上限。
		const reason = error instanceof Error ? error.message : String(error);
		process.stderr.write(`[pi-schedule] events log trim failed (${p.events}): ${reason}\n`);
	}
}

export function parseJsonFile(text) {
	return JSON.parse(text);
}
