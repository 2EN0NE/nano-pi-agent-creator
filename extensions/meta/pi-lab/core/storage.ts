/**
 * 实验事件流持久化存储
 *
 * 每实验一个 JSONL 文件，路径：extensions-data/pi-lab/<experiment-name>.jsonl
 * 写入策略：append + debounced flush（2s）+ shutdown flush
 *
 * 有界留存：活跃文件只承载留存窗口（默认 90 天）内的事件；超期历史在启动加载时
 * 流式移入 <userDir>/archive/<experiment-name>.jsonl（不删除数据），启动加载
 * 只读活跃窗口（内存占用与活跃窗口同量级），归档文件按需显式查询（getArchivedEvents）。
 */

import { appendFile, writeFile } from 'node:fs/promises';
import {
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { resolveConfigPaths } from '@zenone/pi-config';
import { dirname, join } from 'node:path';
import type { ExperimentEvent } from '../types.js';
import { createLogger } from '@zenone/pi-logger';

const log = createLogger('pi-lab:storage');

/** flush 写盘失败后的有界重试次数（首次 + 重试 MAX_FLUSH_RETRIES 次） */
const MAX_FLUSH_RETRIES = 2;

/** 活跃窗口默认留存天数（超期事件惰性归档，不删除） */
export const DEFAULT_RETENTION_DAYS = 90;

export interface ExperimentStorageOptions {
	/** 活跃窗口留存天数（默认 DEFAULT_RETENTION_DAYS） */
	retentionDays?: number;
	/** 测试注入用当前时间（毫秒），缺省 Date.now() */
	now?: () => number;
}

function parseEventTime(ts: unknown): number | undefined {
	if (typeof ts !== 'string' || ts.length === 0) return undefined;
	// 仅可解析的 ISO 时间参与留存判定；测试/旧数据里不可解析的 ts 视为保留
	const parsed = Date.parse(ts);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** 从单行 JSON 里提前取 ts（正常写入 ts 是首键，避免为判定留存而全量 JSON.parse） */
function extractEventTsFromLine(line: string): string | undefined {
	const fast = /^\{"ts":"((?:\\.|[^"\\])*)"/.exec(line);
	if (fast) {
		try {
			const parsed: unknown = JSON.parse(`"${fast[1]}"`);
			return typeof parsed === 'string' ? parsed : undefined;
		} catch {
			return undefined;
		}
	}
	try {
		const ts = (JSON.parse(line) as { ts?: unknown })?.ts;
		return typeof ts === 'string' ? ts : undefined;
	} catch {
		return undefined;
	}
}

function writeAllSync(fd: number, text: string): void {
	const buf = Buffer.from(text, 'utf8');
	let offset = 0;
	while (offset < buf.length) offset += writeSync(fd, buf, offset, buf.length - offset);
}

/** 分块把 src 追加到 dest，避免整批历史行一次性读入内存 */
function appendFileFromPath(srcPath: string, destPath: string): void {
	const srcFd = openSync(srcPath, 'r');
	const destFd = openSync(destPath, 'a');
	try {
		const buf = Buffer.alloc(64 * 1024);
		for (;;) {
			const n = readSync(srcFd, buf, 0, buf.length, null);
			if (n === 0) break;
			let offset = 0;
			while (offset < n) offset += writeSync(destFd, buf, offset, n - offset);
		}
	} finally {
		closeSync(srcFd);
		closeSync(destFd);
	}
}

export class ExperimentStorage {
	private _experimentName: string;
	private _events: ExperimentEvent[] = [];
	private _flushedCount = 0;
	private _saveTimer: ReturnType<typeof setTimeout> | undefined;
	private _flushPromise: Promise<void> | undefined;
	private _loadWarning: string | null = null;
	private _retentionDays: number;
	private _now: () => number;

	constructor(experimentName: string, options: ExperimentStorageOptions = {}) {
		this._experimentName = experimentName;
		this._retentionDays =
			typeof options.retentionDays === 'number' && options.retentionDays > 0
				? options.retentionDays
				: DEFAULT_RETENTION_DAYS;
		this._now = options.now ?? Date.now;
		this._events = this._load();
		this._flushedCount = this._events.length;
	}

	// ── 读取 ──

	/** 读活跃窗口内的事件（含本次会话新增，不含已归档历史） */
	getEvents(): ExperimentEvent[] {
		return this._events;
	}

	/** 显式读取归档历史事件（按需查询；逐行解析后将全部归档事件作为数组返回） */
	getArchivedEvents(): ExperimentEvent[] {
		const archivePath = this._getArchivePath();
		if (!existsSync(archivePath)) return [];
		const events: ExperimentEvent[] = [];
		const fd = openSync(archivePath, 'r');
		try {
			const decoder = new StringDecoder('utf8');
			const chunk = Buffer.alloc(64 * 1024);
			let carry = '';
			let lineNo = 0;
			const handle = (raw: string): void => {
				const line = raw.trim();
				if (line.length === 0) return;
				lineNo += 1;
				try {
					events.push(JSON.parse(line) as ExperimentEvent);
				} catch (err) {
					log.warn('Skipping corrupted archived event line', {
						experiment: this._experimentName,
						line: lineNo,
						error: err instanceof Error ? err.message : String(err),
					});
				}
			};
			for (;;) {
				const n = readSync(fd, chunk, 0, chunk.length, null);
				if (n === 0) break;
				carry += decoder.write(chunk.subarray(0, n));
				let start = 0;
				let nl: number;
				while ((nl = carry.indexOf('\n', start)) !== -1) {
					handle(carry.slice(start, nl));
					start = nl + 1;
				}
				if (start > 0) carry = carry.slice(start);
			}
			carry += decoder.end();
			if (carry.length > 0) handle(carry);
			return events;
		} finally {
			closeSync(fd);
		}
	}

	/** 加载警告（整体读取失败时非空），供面板提示「历史数据加载失败」而非静默空态 */
	getLoadWarning(): string | null {
		return this._loadWarning;
	}

	/** 按上下文键过滤事件 */
	getEventsByContext(ctxKey: string): ExperimentEvent[] {
		return this._events.filter((e) => e.ctxKey === ctxKey);
	}

	// ── 写入 ──

	appendEvent(event: ExperimentEvent): void {
		this._events.push(event);
		this._debouncedSave();
	}

	/** 清空全部事件（reset）。写盘失败会抛错，内存态保持不变（避免假成功）。 */
	async reset(): Promise<void> {
		if (this._saveTimer) clearTimeout(this._saveTimer);
		// 等待在途 flush 完成，避免其把旧事件 append 回已清空的文件
		if (this._flushPromise) await this._flushPromise;
		// 先写盘清空，成功后再清内存——写失败时内存态保持，磁盘旧数据可下次加载，
		// 不会出现「内存已清、磁盘未清」的静默假成功。
		const filePath = this._getFilePath();
		mkdirSync(dirname(filePath), { recursive: true });
		await writeFile(filePath, '', 'utf8');
		// reset = 清空全部事件：归档历史一并删除（否则 reset 后旧数据仍可读出，
		// 且后续超期事件会继续追加进同一归档文件，与新基线混淆）。
		rmSync(this._getArchivePath(), { force: true });
		// 清掉归档跳过标记：活跃文件已清空，旧 marker 的 skipLines 不再适用
		// （否则未来的超期行会被当成已归档而跳过，既不归档也不保留）。
		rmSync(this._getArchiveMarkerPath(), { force: true });
		this._events = [];
		this._flushedCount = 0;
	}

	// ── 持久化 ──

	/** 把尚未落盘的事件增量 append 到 JSONL */
	async flush(): Promise<void> {
		// 循环直到全部落盘：覆盖「在途 flush 期间又有新事件 append」的竞态，
		// 避免 session_shutdown 前追加的事件因 debounce 定时器未触发而丢失。
		while (this._events.length > this._flushedCount) {
			if (this._flushPromise) {
				await this._flushPromise;
				continue;
			}
			this._flushPromise = this._doFlush().finally(() => {
				this._flushPromise = undefined;
			});
			await this._flushPromise;
		}
	}

	private _debouncedSave(): void {
		clearTimeout(this._saveTimer);
		this._saveTimer = setTimeout(() => {
			void this.flush();
		}, 2000);
	}

	private async _doFlush(): Promise<void> {
		const filePath = this._getFilePath();
		// 记录本次 flush 的起点，只推进到「本次实际写入」的数量——
		// 若 appendEvent 在 await appendFile 期间并发 push，新事件不在 pending 内，
		// 不能把它们标记为已落盘（否则下一次 flush 会因长度相等而跳过，导致丢事件）。
		const startCount = this._flushedCount;
		// 有界重试：写失败可能是瞬时错误（磁盘满、句柄竞争等），先重试 MAX_FLUSH_RETRIES 次。
		// 每次重试重新 slice，把重试期间并发新增的事件一并写入，推进口径始终一致。
		let lastError: unknown;
		for (let attempt = 0; attempt <= MAX_FLUSH_RETRIES; attempt++) {
			try {
				// 确保目录存在：首次使用 pi-lab 时 extensions-data/pi-lab/ 尚未创建，
				// appendFile 会因 ENOENT 抛错；若不推进 _flushedCount，flush() 的
				// while 循环会无限重试同一批事件导致死循环（pi 进程卡死不退出）。
				mkdirSync(dirname(filePath), { recursive: true });

				const pending = this._events.slice(startCount);
				const lines = pending.map((e) => JSON.stringify(e)).join('\n');
				const content = lines.length > 0 ? lines + '\n' : '';
				await appendFile(filePath, content, 'utf8');
				this._flushedCount = startCount + pending.length;
				return;
			} catch (err) {
				lastError = err;
			}
		}
		// 重试耗尽仍失败：丢弃本批事件（fail-open 遥测语义——实验数据可接受丢失）。
		// 必须推进 _flushedCount，否则 flush() 的 while 循环会永久重试、进程卡死；
		// 被丢弃的事件未落盘、下次会话无法重载，属不可恢复。
		log.error('Failed to flush events (dropping unsaved events after retries)', {
			experiment: this._experimentName,
			dropped: this._events.length - startCount,
			attempts: MAX_FLUSH_RETRIES + 1,
			error: lastError instanceof Error ? lastError.message : String(lastError),
		});
		this._flushedCount = this._events.length;
	}

	private _getFilePath(): string {
		const paths = resolveConfigPaths('pi-lab');
		return join(paths.userDir, `${this._experimentName}.jsonl`);
	}

	private _getArchivePath(): string {
		const paths = resolveConfigPaths('pi-lab');
		return join(paths.userDir, 'archive', `${this._experimentName}.jsonl`);
	}

	/** 归档 sidecar：记录「已进入归档、但仍留在活跃文件头部的超期行数」（上次重写被跳过时非 0），避免重复追加 */
	private _getArchiveMarkerPath(): string {
		const paths = resolveConfigPaths('pi-lab');
		return join(paths.userDir, 'archive', `${this._experimentName}.jsonl.marker.json`);
	}

	/** 读 marker：返回仍需跳过的已归档超期行数（旧版 sha256 摘要/损坏文件按 0 处理并告警，最坏重复归档一次） */
	private _readArchiveMarker(): number {
		const markerPath = this._getArchiveMarkerPath();
		if (!existsSync(markerPath)) return 0;
		try {
			const doc = JSON.parse(readFileSync(markerPath, 'utf8')) as { skipLines?: unknown };
			const value = doc?.skipLines;
			return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;
		} catch (error) {
			log.warn('Ignoring unreadable archive marker (treating as 0 skipped lines)', {
				experiment: this._experimentName,
				error: error instanceof Error ? error.message : String(error),
			});
			return 0;
		}
	}

	/** 原子写 marker；skipLines=0 表示活跃文件已重写、无已归档行残留 */
	private _writeArchiveMarker(skipLines: number): void {
		const markerPath = this._getArchiveMarkerPath();
		mkdirSync(dirname(markerPath), { recursive: true });
		const tmp = `${markerPath}.${process.pid}.tmp`;
		try {
			writeFileSync(tmp, JSON.stringify({ skipLines }) + '\n', 'utf8');
			renameSync(tmp, markerPath);
		} finally {
			try {
				rmSync(tmp, { force: true });
			} catch {
				// 临时文件清理失败无副作用
			}
		}
	}

	/**
	 * 检测旧版本化 JSON 存储（<name>.json）。存储已切换为 append-only JSONL，
	 * 旧 .json 历史数据不再读取——若存在则告警，避免历史实验数据被静默丢弃。
	 */
	private _warnLegacyJson(): void {
		const paths = resolveConfigPaths('pi-lab');
		for (const dir of [paths.userDir, paths.projectDir]) {
			const legacyPath = join(dir, `${this._experimentName}.json`);
			if (existsSync(legacyPath)) {
				log.warn('Legacy JSON experiment data detected (not migrated)', {
					experiment: this._experimentName,
					legacyPath,
					hint: '存储已切换为 append-only JSONL，旧 .json 历史数据不再读取，如需保留请手动迁移',
				});
			}
		}
	}

	/**
	 * 启动加载：流式按行扫描，仅把窗口内事件解析入内存；超期行分块写临时文件后归档，
	 * 活跃文件原子重写为「窗口内事件 + 损坏行原文」（不丢历史数据）。
	 */
	private _load(): ExperimentEvent[] {
		this._warnLegacyJson();
		const filePath = this._getFilePath();
		if (!existsSync(filePath)) return [];
		const cutoff = this._now() - this._retentionDays * 24 * 60 * 60 * 1000;
		const events: ExperimentEvent[] = [];
		const retainedRawLines: string[] = [];
		// 上次归档已追加、但因活跃文件重写被跳过而仍留在文件头部的超期行数
		const archiveSkip = this._readArchiveMarker();
		let expiredSeen = 0;
		let expiredTmpPath: string | undefined;
		let expiredFd: number | undefined;
		let sourceFd: number | undefined;
		try {
			sourceFd = openSync(filePath, 'r');
			const initialSize = fstatSync(sourceFd).size;
			const decoder = new StringDecoder('utf8');
			const chunk = Buffer.alloc(64 * 1024);
			let carry = '';
			let lineNo = 0;
			const handleLine = (rawLine: string): void => {
				lineNo += 1;
				const line = rawLine.trim();
				if (line.length === 0) return;
				// 快速取 ts 判定留存，避免为判定历史行而全量 JSON.parse
				const at = parseEventTime(extractEventTsFromLine(line));
				if (at !== undefined && at < cutoff) {
					const seenIndex = expiredSeen;
					expiredSeen += 1;
					// 头部这些超期行已在上次启动写入归档（重写被跳过），跳过重复追加。
					if (seenIndex < archiveSkip) return;
					if (expiredFd === undefined) {
						mkdirSync(dirname(filePath), { recursive: true });
						expiredTmpPath = `${filePath}.${process.pid}.${Date.now()}.archive.tmp`;
						expiredFd = openSync(expiredTmpPath, 'w');
					}
					writeAllSync(expiredFd, line + '\n');
					return;
				}
				let parsed: ExperimentEvent;
				try {
					parsed = JSON.parse(line) as ExperimentEvent;
				} catch (err) {
					// 逐行容错是刻意决策（非静默回退）：JSONL 单行损坏时保留其余有效事件，
					// 好过整文件丢弃历史数据。损坏行原文保留在活跃文件中，重写时不丢。
					log.warn('Skipping corrupted event line', {
						experiment: this._experimentName,
						line: lineNo,
						error: err instanceof Error ? err.message : String(err),
					});
					retainedRawLines.push(line);
					return;
				}
				events.push(parsed);
				retainedRawLines.push(line);
			};
			for (;;) {
				const n = readSync(sourceFd, chunk, 0, chunk.length, null);
				if (n === 0) break;
				carry += decoder.write(chunk.subarray(0, n));
				let start = 0;
				let nl: number;
				while ((nl = carry.indexOf('\n', start)) !== -1) {
					handleLine(carry.slice(start, nl));
					start = nl + 1;
				}
				if (start > 0) carry = carry.slice(start);
			}
			carry += decoder.end();
			if (carry.length > 0) handleLine(carry);
			if (expiredFd !== undefined) {
				closeSync(expiredFd);
				expiredFd = undefined;
			}
			if (expiredSeen > 0) {
				// 多进程并发保护：共享用户级存储目录下，别的 pi 进程可能同时追加/归档。
				// 只在拿到锁且活跃文件自扫描起未变更时才归档并重写（否则本次跳过，下次启动重试）。
				const lockPath = this._acquireArchiveLock(filePath);
				if (!lockPath) {
					log.warn(
						'Another process is archiving this experiment; skipping archive/rewrite this startup',
						{
							experiment: this._experimentName,
							expiredLines: expiredSeen,
						},
					);
				} else {
					try {
						const currentSize = statSync(filePath).size;
						if (currentSize !== initialSize) {
							log.warn(
								'Active event file changed during load; skipping archive/rewrite this startup',
								{
									experiment: this._experimentName,
									expiredLines: expiredSeen,
								},
							);
						} else {
							this._archiveExpiredBatch(
								expiredTmpPath,
								filePath,
								retainedRawLines,
								initialSize,
								expiredSeen,
							);
						}
					} catch (err) {
						// 归档失败：活跃文件保持原样（未重写），下次启动重试；窗口内事件仍可用
						log.error('Failed to archive expired events; active file left untouched', {
							experiment: this._experimentName,
							expiredLines: expiredSeen,
							error: err instanceof Error ? err.message : String(err),
						});
					} finally {
						try {
							rmSync(lockPath, { force: true });
						} catch {
							// 锁清理失败无副作用（陈旧锁会被下次启动按时间判定清理）
						}
					}
				}
			}
			return events;
		} catch (err) {
			// 文件整体读取失败（权限/编码）：记录告警供面板提示，返回空态继续运行。
			// 历史事件在本次会话不可见，但磁盘旧数据仍保留，下次可重试加载。
			const message = err instanceof Error ? err.message : String(err);
			this._loadWarning = message;
			log.error('Failed to load events', {
				experiment: this._experimentName,
				error: message,
			});
			return [];
		} finally {
			if (expiredFd !== undefined) {
				try {
					closeSync(expiredFd);
				} catch {
					// 清理失败不阻塞加载
				}
			}
			if (sourceFd !== undefined) {
				try {
					closeSync(sourceFd);
				} catch {
					// 清理失败不阻塞加载
				}
			}
			if (expiredTmpPath) {
				try {
					rmSync(expiredTmpPath, { force: true });
				} catch {
					// 临时文件清理失败无副作用
				}
			}
		}
	}

	/** 归档互斥锁（`wx` 独占创建）；已有新鲜锁则返回 undefined 跳过本次归档 */
	private _acquireArchiveLock(filePath: string): string | undefined {
		const lockPath = `${filePath}.archive.lock`;
		const STALE_LOCK_MS = 60_000;
		try {
			mkdirSync(dirname(filePath), { recursive: true });
			const fd = openSync(lockPath, 'wx');
			closeSync(fd);
			return lockPath;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
		}
		try {
			const age = Date.now() - statSync(lockPath).mtimeMs;
			if (age <= STALE_LOCK_MS) return undefined;
			rmSync(lockPath, { force: true });
			const fd = openSync(lockPath, 'wx');
			closeSync(fd);
			return lockPath;
		} catch {
			// 竞争失败：不归档，留待下次启动
			return undefined;
		}
	}

	/** 把本次收集的超期行追加到归档，并原子重写活跃文件；重写被并发变更跳过时用 marker 记下已归档行数防重复 */
	private _archiveExpiredBatch(
		expiredTmpPath: string | undefined,
		filePath: string,
		retainedRawLines: string[],
		expectedSize: number,
		expiredSeen: number,
	): void {
		const archivePath = this._getArchivePath();
		mkdirSync(dirname(archivePath), { recursive: true });
		if (expiredTmpPath !== undefined) appendFileFromPath(expiredTmpPath, archivePath);
		const retained = retainedRawLines.join('\n');
		const activeTmpPath = `${filePath}.${process.pid}.${Date.now()}.active.tmp`;
		try {
			try {
				writeFileSync(activeTmpPath, retained.length > 0 ? retained + '\n' : '', 'utf8');
				// 二次校验（TOCTOU）：写完临时文件后若活跃文件被其他进程追加（大小变化），
				// 放弃本次重写，避免覆盖并丢失刚写入的事件；归档已追加，marker 记下待跳过行数，
				// 下次启动头部这些超期行不再重复追加。
				const sizeNow = statSync(filePath).size;
				if (sizeNow !== expectedSize) {
					log.warn(
						'Active event file changed during archive rewrite; skipping active rewrite this startup',
						{
							experiment: this._experimentName,
							expectedSize,
							currentSize: sizeNow,
						},
					);
					this._writeArchiveMarker(expiredSeen);
					return;
				}
				renameSync(activeTmpPath, filePath);
				// 活跃文件已重写（不再含超期行）：清掉待跳过标记
				this._writeArchiveMarker(0);
			} catch (err) {
				// 归档已追加成功：失败也要写 marker 记下已归档行数，
				// 否则下次启动会把同一批超期行再次追加进归档（重复事件）。
				try {
					this._writeArchiveMarker(expiredSeen);
				} catch (markerErr) {
					log.error('Failed to record archive marker after active rewrite failure', {
						experiment: this._experimentName,
						expiredLines: expiredSeen,
						error: markerErr instanceof Error ? markerErr.message : String(markerErr),
					});
				}
				throw err;
			}
		} finally {
			try {
				rmSync(activeTmpPath, { force: true });
			} catch {
				// 临时文件清理失败无副作用
			}
		}
	}
}
