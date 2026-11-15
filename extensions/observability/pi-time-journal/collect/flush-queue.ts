/**
 * 落盘重试队列（P2：失败不得静默丢数据）。
 *
 * 策略：写盘失败时把**整批**放回缓冲，下一次 flush 重试；连续失败达上限后**停采**
 * （不再缓冲），由调用方把状态显示给用户。ENOSPC / EACCES 通常是一次性的，
 * 而无限重试会让每 60s 刷一条同样的错误日志 —— 所以是"重试有限次 + 停采"，
 * 不是"永不放弃"，也不是"一次失败就丢"。
 */

import type { RawRecord } from './types.ts';

export interface FlushQueueOptions {
	/** 写盘；抛错即视为失败。 */
	write: (records: readonly RawRecord[]) => number;
	/** 连续失败上限（默认 3）。 */
	maxFailures?: number;
	onFailure?: (info: { failures: number; error: unknown; records: number }) => void;
	onGiveUp?: (info: { failures: number }) => void;
	onSuccess?: (info: { written: number }) => void;
}

export class FlushQueue {
	private pending: RawRecord[] = [];
	private failures = 0;
	private gaveUp = false;
	private readonly maxFailures: number;

	constructor(private readonly opts: FlushQueueOptions) {
		this.maxFailures = opts.maxFailures ?? 3;
	}

	/** 停采后不再缓冲（避免无界增长）。 */
	push(record: RawRecord): void {
		if (this.gaveUp) return;
		this.pending.push(record);
	}

	get buffered(): number {
		return this.pending.length;
	}

	get stopped(): boolean {
		return this.gaveUp;
	}

	get consecutiveFailures(): number {
		return this.failures;
	}

	/** 丢弃不满足条件的缓冲（purge 用；不影响写盘重试状态）。 */
	retain(keep: (record: RawRecord) => boolean): void {
		this.pending = this.pending.filter(keep);
	}

	/**
	 * 尝试写盘：`extra` 是调用方刚积累的记录（如分钟桶），与缓冲合并后一次写出。
	 * 失败时整批回到缓冲队首（顺序保持），等下次重试。
	 */
	flush(extra: readonly RawRecord[] = []): void {
		const records = [...extra, ...this.pending];
		if (records.length === 0) return;
		this.pending = [];
		try {
			const written = this.opts.write(records);
			this.failures = 0;
			this.opts.onSuccess?.({ written });
		} catch (error) {
			this.failures++;
			this.pending = [...records, ...this.pending];
			this.opts.onFailure?.({ failures: this.failures, error, records: records.length });
			if (this.failures >= this.maxFailures && !this.gaveUp) {
				this.gaveUp = true;
				this.opts.onGiveUp?.({ failures: this.failures });
			}
		}
	}
}
