/**
 * permission-gate — 状态栏「决策计数」（ADR-0101）
 *
 * 状态栏只回答一个问题：**这次会话里，人和模型各自拍板了多少次通过 / 拒绝**。
 *
 * 计数**由审计日志派生**而不是内存累加（ADR-0101 D3）：审计行本来就带 `sessionId`，
 * 会话头（`sessionManager.getHeader()` 里就有）给出起始时间，于是范围 = [会话起始 UTC 日 … 今天]。
 * 好处是 `/reload` 与 `-c` 续会话都不会把数字清零，而且与面板同源、不会互相矛盾；
 * 代价是每次刷新要读一次文件尾部，用**字节游标**把它压到「只读新增行」。
 *
 * 归因（ADR-0101 D2）按**最终拍板者**：倒计时到期自动执行算模型，被人按键抢回后由人按的算人。
 * `no-ui` / `unattended` 两种拒绝、以及 graduated 规则自动放行**都不进任何桶**——它们既不是
 * 人的决定也不是模型的判定，算进去只会让「人拒绝」这类指标失真（ADR-0100 D5 同源理由）。
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { auditDir, classifyDeny, listAuditFiles, type AuditEntry } from './audit-log.js';

/** 四桶之一；`null` = 该条审计不代表任何人/机拍板（见文件头） */
export type TallyBucket = 'human-approve' | 'human-deny' | 'model-approve' | 'model-deny';

export interface DecisionTally {
	humanApproved: number;
	humanDenied: number;
	modelApproved: number;
	modelDenied: number;
}

export function emptyTally(): DecisionTally {
	return { humanApproved: 0, humanDenied: 0, modelApproved: 0, modelDenied: 0 };
}

/**
 * 单条审计 → 归属桶（ADR-0101 D2）。
 *
 * 判据全部来自既有字段，不需要任何新埋点：
 *   - 拒绝类先看 `classifyDeny`（它是「人是否做过决定」的唯一判据）
 *   - 放行类看 `decision` + `reasons`：`ask` + `countdown` = 倒计时替人按的；`auto` + `model` = 模型裁决
 */
export function classifyTally(
	entry: Pick<AuditEntry, 'decision' | 'denyCause' | 'reasons'>,
): TallyBucket | null {
	const reasons = entry.reasons ?? [];
	const denyCause = classifyDeny(entry);
	if (denyCause === 'user') return 'human-deny';
	if (denyCause === 'model') return 'model-deny';
	// no-ui / unattended / unknown：不是人的决定，也不是模型的判定
	if (denyCause !== null) return null;

	if (entry.decision === 'ask') {
		// 倒计时到期放行写的是 ask + reasons 含 countdown（index.ts:1133）；人按键抢回后按 enter 的
		// 那一次 `countdownExpired` 为 false，reasons 不含 countdown → 天然落回「人」
		return reasons.includes('countdown') ? 'model-approve' : 'human-approve';
	}
	if (entry.decision === 'auto') {
		// 模型 auto 放行带 `model`；graduated 规则自动放行不带（ADR-0065/0078 的沉淀路径）
		return reasons.includes('model') ? 'model-approve' : null;
	}
	return null; // allow（未命中规则）/ allowed-unattended
}

/** 一批审计 → 四桶计数。`sessionId` 给定时只统计该会话（本会话口径） */
export function tallyDecisions(entries: Iterable<AuditEntry>, sessionId?: string): DecisionTally {
	const tally = emptyTally();
	for (const entry of entries) {
		if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
		const bucket = classifyTally(entry);
		if (bucket === 'human-approve') tally.humanApproved++;
		else if (bucket === 'human-deny') tally.humanDenied++;
		else if (bucket === 'model-approve') tally.modelApproved++;
		else if (bucket === 'model-deny') tally.modelDenied++;
	}
	return tally;
}

/** 今天的 UTC 日（与审计分片键 `ts.slice(0,10)` 同源，不做时区换算） */
export function todayUtcDay(now: Date = new Date()): string {
	return now.toISOString().slice(0, 10);
}

/**
 * 增量读取器：只消费新增的审计行。
 *
 * 每个分片各自记**字节游标**与**该分片的计数**——分开记是为了让「文件被清理/轮转后变短」
 * 能只重算那一个文件，而不必把整个会话重来一遍。
 */
export class TallyReader {
	private readonly perFile = new Map<string, DecisionTally>();
	private readonly offsets = new Map<string, number>();

	constructor(
		private readonly sessionId: string,
		private readonly startDay: string,
		private readonly endDay: () => string = todayUtcDay,
	) {}

	/** 读到最新并返回累计计数（每次刷新调用） */
	refresh(): DecisionTally {
		const endDay = this.endDay();
		const files = listAuditFiles().filter((f) => {
			const day = f.slice(0, 10);
			if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
			return day >= this.startDay && day <= endDay;
		});

		// 掉出范围（或已被滚动清理）的分片要摘掉，否则它们的计数会永久留在总数里
		const live = new Set(files);
		for (const file of [...this.perFile.keys()]) {
			if (live.has(file)) continue;
			this.perFile.delete(file);
			this.offsets.delete(file);
		}

		for (const file of files) this.consume(file);
		return this.snapshot();
	}

	private consume(file: string): void {
		let size: number;
		try {
			size = statSync(join(auditDir(), file)).size;
		} catch {
			return; // 刚被清理掉，下一轮会摘掉
		}

		let offset = this.offsets.get(file) ?? 0;
		if (size < offset) {
			// 文件变短 = 被替换/截断，游标失效，该分片重算
			offset = 0;
			this.offsets.set(file, 0);
			this.perFile.set(file, emptyTally());
		}
		if (size === offset) return;

		const buffer = Buffer.alloc(size - offset);
		const fd = openSync(join(auditDir(), file), 'r');
		try {
			readSync(fd, buffer, 0, buffer.length, offset);
		} finally {
			closeSync(fd);
		}

		// 只消费完整的行：追加写入可能留下没有换行结尾的半行，留到下次再读
		const text = buffer.toString('utf-8');
		const lastNewline = text.lastIndexOf('\n');
		if (lastNewline < 0) return;
		const usable = text.slice(0, lastNewline + 1);
		this.offsets.set(file, offset + Buffer.byteLength(usable, 'utf-8'));

		const tally = this.perFile.get(file) ?? emptyTally();
		for (const line of usable.split('\n')) {
			if (!line.trim()) continue;
			let entry: AuditEntry;
			try {
				entry = JSON.parse(line) as AuditEntry;
			} catch {
				continue; // 损坏行跳过（与 readAuditFile 一致）
			}
			const partial = tallyDecisions([entry], this.sessionId);
			tally.humanApproved += partial.humanApproved;
			tally.humanDenied += partial.humanDenied;
			tally.modelApproved += partial.modelApproved;
			tally.modelDenied += partial.modelDenied;
		}
		this.perFile.set(file, tally);
	}

	private snapshot(): DecisionTally {
		const total = emptyTally();
		for (const tally of this.perFile.values()) {
			total.humanApproved += tally.humanApproved;
			total.humanDenied += tally.humanDenied;
			total.modelApproved += tally.modelApproved;
			total.modelDenied += tally.modelDenied;
		}
		return total;
	}
}

/**
 * 纯文本形态（无 ANSI，供单元测试与 `--no-color` 场景）：
 *
 *   |gate: off                网关关闭
 *   |gate: 人3/1 机12/0       网关开启：人 通过/拒绝  机 通过/拒绝
 */
export function formatTallyText(enabled: boolean, tally: DecisionTally): string {
	if (!enabled) return '|gate: off';
	return `|gate: 人${tally.humanApproved}/${tally.humanDenied} 机${tally.modelApproved}/${tally.modelDenied}`;
}

/** 着色器签名：`tone` 由本模块给出，具体色值由调用方主题决定 */
export type TallyPainter = (tone: 'accent' | 'warning' | 'error' | 'dim', text: string) => string;

/**
 * 带色形态（ADR-0101 D6）：前缀 accent、模型那半 accent、**拒绝位上色**——人拒 warning、
 * 机拒 error，且只在 > 0 时上色（0 也染红会让状态栏长期挂着「有拒绝」的错觉）。
 */
export function renderTallyText(
	enabled: boolean,
	tally: DecisionTally,
	paint?: TallyPainter,
): string {
	const text = formatTallyText(enabled, tally);
	if (!paint) return text;
	if (!enabled) return paint('dim', text);

	const humanDeny =
		tally.humanDenied > 0 ? paint('warning', `/${tally.humanDenied}`) : `/${tally.humanDenied}`;
	const modelDeny =
		tally.modelDenied > 0 ? paint('error', `/${tally.modelDenied}`) : `/${tally.modelDenied}`;
	return [
		paint('accent', '|gate: '),
		`人${tally.humanApproved}`,
		humanDeny,
		' ',
		paint('accent', `机${tally.modelApproved}`),
		modelDeny,
	].join('');
}
