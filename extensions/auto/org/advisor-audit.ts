// org — 派活顾问的**判定审计**（ADR-0132 D8：独立、append-only、永久保留）
//
// 设计对照 permission-gate 的工具调用审计（ADR-0027）：写 `~/.pi/agent/extensions-data/org/audit/`
// 下的按天 JSONL，一行一条、O(1) 追加、无第二份真相。
//
// **唯一实质差异：永久保留，不做滚动清理。** permission-gate 是每次工具调用一条（一天成千上万），
// 顾问只在每条人类消息判一次（一天几条到几十条），而这份日志是标签词表与置信度阈值唯一的标定依据——
// 回看「三个月前那次为什么没提醒」正是它的用途。所以这里**故意没有 cleanup 函数**：
// 想加清理的人必须先改 ADR-0132 D8，而不是顺手写一个"和 permission-gate 一致"的轮转。
//
// 写入失败**不得静默**：连续失败升级为 error 级日志（审计缺一条，就有一条判定永远无法复现）。

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '@zenone/pi-logger';
import type { AdvisorAction } from './advisor.js';

const log = createLogger('org:advisor-audit');

/** 连续失败多少条升级为 error 级告警 */
const WARN_ESCALATION = 3;

export interface AdvisorAuditEntry {
	/** ISO 时间 */
	ts: string;
	org: string;
	/** 判定者（成员名） */
	member: string;
	/** 门槛结论：`pass` 或 `skip:<reason>`（被挡也要记，否则"没有记录"无法区分"没判"与"没记"） */
	gate: string;
	/** 两级是否各自调用（未调用的级别为 undefined） */
	levels?: { tag?: LevelRecord; route?: LevelRecord };
	/** 题面摘要：标签候选集 / 成员候选集（只记 id 与名，不记正文） */
	prompt?: { tags?: string[]; members?: string[] };
	/** 最终动作 */
	action: AdvisorAction;
	/** 动作原因（`degraded: tools-masked` / `fail-open: timeout` / `below-min-confidence` …） */
	reason?: string;
	/** 命中的标签 id */
	tag?: string;
	/** 候选成员名（提醒里给出的全部候选） */
	candidates?: string[];
	/** 总延迟 */
	latencyMs?: number;
	/** 使用的判定模型 */
	model?: { provider: string; id: string };
}

export interface LevelRecord {
	picked?: string;
	p?: number;
	latencyMs?: number;
	stopReason?: string;
	error?: string;
	probabilities?: Record<string, number>;
}

interface AuditHealth {
	consecutiveFailures: number;
	totalFailures: number;
	lastError?: string;
	escalated: boolean;
	ok: boolean;
}

const health: AuditHealth = {
	consecutiveFailures: 0,
	totalFailures: 0,
	escalated: false,
	ok: true,
};

/** 测试专用：查询写入健康（生产由日志体现，不上面板） */
export function getAuditHealth(): AuditHealth {
	return { ...health };
}

/** 测试专用：重置健康计数 */
export function resetAuditHealth(): void {
	health.consecutiveFailures = 0;
	health.totalFailures = 0;
	health.lastError = undefined;
	health.escalated = false;
	health.ok = true;
}

let auditHome = (): string => homedir();

/** 测试专用：把审计目录指到临时 HOME（生产路径固定为 `~/.pi/agent/extensions-data/org/audit`） */
export function resetAuditStore(homeDir?: string): void {
	auditHome = homeDir ? () => homeDir : () => homedir();
}

export function auditDir(): string {
	return join(auditHome(), '.pi', 'agent', 'extensions-data', 'org', 'audit');
}

function dayFile(ts: string): string {
	return join(auditDir(), `${ts.slice(0, 10)}.jsonl`);
}

/** 追加一条判定记录；失败只影响可观测性，不影响本轮对话 */
export function appendAuditEntry(entry: AdvisorAuditEntry): void {
	const file = dayFile(entry.ts);
	try {
		mkdirSync(auditDir(), { recursive: true });
		appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf-8');
		health.consecutiveFailures = 0;
		health.escalated = false;
		health.ok = true;
	} catch (err) {
		const msg = String((err as Error)?.message ?? err);
		health.consecutiveFailures++;
		health.totalFailures++;
		health.lastError = msg;
		health.ok = false;
		if (health.consecutiveFailures >= WARN_ESCALATION && !health.escalated) {
			health.escalated = true;
			log.error(
				'审计写入连续失败 (%d 次): %s —— 判定审计不完整，检查 %s 的磁盘空间/权限',
				health.consecutiveFailures,
				msg,
				file,
			);
		} else {
			log.warn('判定审计写入失败: %s', msg);
		}
	}
}

/**
 * 审计分片（按日期升序）；看板的「最近判定」读它，不另存一份。
 *
 * 目录不存在 = 还没判过（正常，返回空）；目录**读不了** = 故障（权限/IO），直接抛——
 * 把故障伪装成「还没有判定记录」会让人以为顾问没跑过，比报错更难查。
 */
export function listAuditFiles(): string[] {
	if (!existsSync(auditDir())) return [];
	return readdirSync(auditDir())
		.filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
		.sort();
}

/**
 * 读最近 `limit` 条判定记录（**最新在前**）。
 *
 * 从最新的分片往回读，凑够就停：审计是永久积累的，不能每次把全部历史读进内存。
 * 坏**行**跳过（半行写入 / 手工编辑）；分片**读不了**（权限 / IO）直接抛——与 `listAuditFiles`
 * 同口径：把故障伪装成「记录更少」会让人以为顾问没判过，比报错更难查。
 */
export function readRecentAudit(limit: number): AdvisorAuditEntry[] {
	const files = listAuditFiles();
	const out: AdvisorAuditEntry[] = [];
	for (let i = files.length - 1; i >= 0 && out.length < limit; i--) {
		const path = join(auditDir(), files[i] as string);
		const lines = readFileSync(path, 'utf-8').split('\n');
		for (let j = lines.length - 1; j >= 0 && out.length < limit; j--) {
			const line = (lines[j] ?? '').trim();
			if (!line) continue;
			try {
				out.push(JSON.parse(line) as AdvisorAuditEntry);
			} catch {
				// 跳过坏行（一行脏数据不该把整页看板打成空）
			}
		}
	}
	return out;
}
