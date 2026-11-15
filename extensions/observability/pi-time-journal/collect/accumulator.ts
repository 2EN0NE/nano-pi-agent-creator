/**
 * 分钟桶累加器 —— 输入路径上唯一允许做的事。
 *
 * 硬约束（ADR-0113 D1 + 实测）：handler 内**零 I/O**，只自增内存计数。
 * 三类信号分列累加，绝不合成"在场"布尔（合成发生在派生层）。
 */

import { minuteStart } from './clock.ts';
import type { BucketRecord } from './types.ts';

type Signal = 'keys' | 'scroll' | 'output';

export class MinuteAccumulator {
	private buckets = new Map<string, BucketRecord>();

	constructor(private readonly writer: string) {}

	private bucketFor(cwd: string, ts: number): BucketRecord {
		const m = minuteStart(ts);
		const key = `${m}\u0000${cwd}`;
		let b = this.buckets.get(key);
		if (!b) {
			b = { t: 'b', m, cwd, w: this.writer, keys: 0, scroll: 0, output: 0 };
			this.buckets.set(key, b);
		}
		return b;
	}

	bump(cwd: string, signal: Signal, ts = Date.now(), by = 1): void {
		this.bucketFor(cwd, ts)[signal] += by;
	}

	/** 按键：最热路径，只做一次 Map 查找 + 自增。 */
	onKey(cwd: string, ts = Date.now()): void {
		const m = minuteStart(ts);
		const key = `${m}\u0000${cwd}`;
		const b = this.buckets.get(key);
		if (b) b.keys++;
		else
			this.buckets.set(key, {
				t: 'b',
				m,
				cwd,
				w: this.writer,
				keys: 1,
				scroll: 0,
				output: 0,
			});
	}

	onScroll(cwd: string, ts = Date.now()): void {
		this.bump(cwd, 'scroll', ts);
	}

	onOutput(cwd: string, ts = Date.now()): void {
		this.bump(cwd, 'output', ts);
	}

	/** 取出并清空（flush 用）。返回顺序按分钟升序，便于日志可读。 */
	drain(): BucketRecord[] {
		if (this.buckets.size === 0) return [];
		const out = [...this.buckets.values()].sort(
			(a, b) => a.m - b.m || a.cwd.localeCompare(b.cwd),
		);
		this.buckets.clear();
		return out;
	}

	get pending(): number {
		return this.buckets.size;
	}

	/**
	 * 回灌桶（purge 用）：把"需要保留的"缓冲放回去。
	 *
	 * purge 删掉磁盘分片后，若内存缓冲里还留着那些天/那些条，下一次 flush 会把它们
	 * 原样写回来——那等于"删了又复活"。所以 purge 之后必须丢弃或回灌。
	 */
	addBuckets(records: readonly BucketRecord[]): void {
		for (const b of records) {
			const key = `${b.m}\u0000${b.cwd}`;
			const existing = this.buckets.get(key);
			if (!existing) {
				this.buckets.set(key, { ...b });
				continue;
			}
			existing.keys += b.keys;
			existing.scroll += b.scroll;
			existing.output += b.output;
		}
	}
}
