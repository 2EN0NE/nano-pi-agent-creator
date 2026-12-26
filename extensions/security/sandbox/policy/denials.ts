/**
 * 会话内拦截计数（`/sandbox` 与状态栏的「拦:N」来源）。
 *
 * 只统计**本扩展主动拒绝**的操作（应用层判定 + 受控写入口的内核拒绝）。
 * 内核在 bash 里自己拒绝的写/网络访问看不到（命令直接以非零码失败），
 * 因此这个数字是**下限**，不是全部违规企图——README「已知边界」有说明。
 *
 * 会话级：`session_start` 重置。不落盘、不进 entry（不是审计流水，审计看日志）。
 */

export type DenialKind = 'read' | 'write' | 'exec';

export interface DenialRecord {
	kind: DenialKind;
	/** 可读原因（直接取拒绝消息，已含路径/规则来源）。 */
	detail: string;
	/** 毫秒时间戳。 */
	at: number;
	/** 是否属于 `failed` 态下的 fail-closed 连带拒绝（非策略违规）。 */
	failClosed?: boolean;
}

const KIND_LABEL: Record<DenialKind, string> = {
	read: '读',
	write: '写',
	exec: '执行',
};

export { KIND_LABEL };

/** 历史最多留这么多条（够 `/sandbox` 展示最近几次，不无界增长）。 */
const MAX_HISTORY = 20;

export interface RecordDenialOptions {
	at?: number;
	failClosed?: boolean;
}

export class DenialCounter {
	private total = 0;
	private history: DenialRecord[] = [];

	record(kind: DenialKind, detail: string, options?: number | RecordDenialOptions): void {
		const at = typeof options === 'number' ? options : (options?.at ?? Date.now());
		const failClosed = typeof options === 'object' ? options?.failClosed : undefined;
		this.total += 1;
		this.history.push(failClosed ? { kind, detail, at, failClosed } : { kind, detail, at });
		if (this.history.length > MAX_HISTORY) this.history.shift();
	}

	get count(): number {
		return this.total;
	}

	/** 最近一次（无拦截时 undefined）。 */
	get last(): DenialRecord | undefined {
		return this.history[this.history.length - 1];
	}

	/** 最近 n 条，最新在前。 */
	recent(n = 3): DenialRecord[] {
		return this.history.slice(-n).reverse();
	}

	reset(): void {
		this.total = 0;
		this.history = [];
	}
}
