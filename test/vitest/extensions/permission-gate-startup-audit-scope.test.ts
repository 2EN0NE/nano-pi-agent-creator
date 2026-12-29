/**
 * permission-gate — 启动审计扫描瘦身测试（作品单 03）
 *
 * 覆盖：分片窗口过滤（会话起始日 → 今天）、跨天/同日/无 sessionId 边界、
 * 以及 promotion 全场历史懒加载与全量 seed 的证据等价。
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	listAuditFilesFrom,
	resetAuditStore,
	type AuditEntry,
} from '../../../extensions/security/permission-gate/audit-log';
import {
	PromotionTracker,
	summarizePromotionHistory,
	type DetectInput,
} from '../../../extensions/security/permission-gate/promotion';
import { ProvenanceLedger } from '../../../extensions/security/permission-gate/provenance';
import {
	makeCommandKey,
	makeFolderKey,
	makeToolKey,
} from '../../../extensions/security/permission-gate/config';

const THRESHOLDS = { sameCommand: 2, sameTool: 3, sameFolder: 4 };

function entry(over: Partial<AuditEntry>): AuditEntry {
	return {
		id: 'id-' + Math.random(),
		ts: '2026-12-26T10:00:00.000Z',
		tool: 'bash',
		command: 'cmd',
		tier: 'warning',
		decision: 'allow',
		reasons: [],
		...over,
	};
}

function detectInput(over: Partial<DetectInput> = {}): DetectInput {
	return {
		tool: 'rm',
		command: 'rm -rf /tmp/probe',
		dir: '/tmp',
		tier: 'warning',
		thresholds: THRESHOLDS,
		...over,
	};
}

function approveManually(t: PromotionTracker, i: DetectInput): void {
	t.noteDecision('manual', [
		makeCommandKey(i.command),
		makeToolKey(i.tool),
		makeFolderKey(i.dir),
	]);
}

describe('audit-log 分片窗口过滤', () => {
	const ORIGINAL_HOME = process.env.HOME;
	let home = '';
	let auditDir = '';

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), 'pg-audit-floor-'));
		auditDir = join(home, '.pi', 'agent', 'extensions-data', 'permission-gate', 'audit');
		mkdirSync(auditDir, { recursive: true });
		writeFileSync(join(auditDir, 'not-a-shard.jsonl'), '');
		writeFileSync(join(auditDir, '2026-12-20.jsonl'), '');
		writeFileSync(join(auditDir, '2026-12-25.jsonl'), '');
		writeFileSync(join(auditDir, '2026-12-26.jsonl'), '');
		resetAuditStore(home);
	});

	afterAll(() => {
		resetAuditStore(ORIGINAL_HOME ?? tmpdir());
	});

	it('只返回起始日及之后的分片，并跳过非日期文件', () => {
		expect(listAuditFilesFrom('2026-12-25')).toEqual(['2026-12-25.jsonl', '2026-12-26.jsonl']);
		expect(listAuditFilesFrom('2026-12-26')).toEqual(['2026-12-26.jsonl']);
		expect(listAuditFilesFrom('2026-12-27')).toEqual([]);
	});

	it('同日重启只读当天分片（1 个文件）', () => {
		expect(listAuditFilesFrom('2026-12-26')).toHaveLength(1);
	});
});

describe('PromotionTracker 全场历史懒加载', () => {
	const fixture: AuditEntry[] = [
		entry({ decision: 'ask', projectPath: '/proj-a', sessionId: 's1' }),
		entry({ decision: 'auto', projectPath: '/proj-b', sessionId: 's2' }),
		entry({ decision: 'deny', denyCause: 'user', projectPath: '/proj-a', sessionId: 's3' }),
		entry({ decision: 'blocked-no-ui', projectPath: '/proj-c', sessionId: 's4' }),
		entry({ decision: 'deny-legacy' }),
		entry({
			decision: 'ask',
			projectPath: '/proj-a',
			sessionId: 's1',
			originalCommand: 'rm -rf /tmp/probe',
		}),
	];

	it('seedSession 不触发全场历史加载；首次 detect 时才调用 loader 并缓存', () => {
		let calls = 0;
		const t = new PromotionTracker();
		t.setHistoryLoader(() => {
			calls++;
			return summarizePromotionHistory(fixture);
		});
		t.seedSession(fixture, 's1');
		expect(calls).toBe(0);

		approveManually(t, detectInput());
		const c = t.detect(detectInput());
		expect(c).not.toBeNull();
		expect(calls).toBe(1);
		expect(c?.evidence.historyDirectories).toBe(2);
		expect(c?.evidence.historySessions).toBe(2);
		expect(c?.evidence.userDenials).toBe(1);

		// 第二次不同情境仍复用缓存
		t.detect(detectInput({ dir: '/tmp/other', command: 'rm -rf /tmp/other' }));
		expect(calls).toBe(1);
	});

	it('懒加载与全量 seed 的证据完全一致', () => {
		const full = new PromotionTracker();
		full.seed(fixture, 's1');
		const lazy = new PromotionTracker();
		lazy.seedSession(fixture, 's1');
		lazy.setHistoryLoader(() => summarizePromotionHistory(fixture));

		for (let i = 0; i < 1; i++) {
			approveManually(full, detectInput());
			approveManually(lazy, detectInput());
		}
		const a = full.detect(detectInput());
		const b = lazy.detect(detectInput());
		expect(b?.evidence).toEqual(a?.evidence);
	});

	it('缺 sessionId 时 seedSession 不回放任何命令级计数', () => {
		const t = new PromotionTracker();
		t.seedSession(fixture, undefined);
		expect(t.detect(detectInput())).toBeNull();
	});
});

describe('跨天会话的审计回放', () => {
	it('窗口内（起始日+后续分片）能完整重建跨天会话的创建记录', () => {
		const crossDayEntries: AuditEntry[] = [
			entry({
				ts: '2026-12-25T10:00:00.000Z',
				sessionId: 's-cross',
				originalCommand: 'mkdir -p /tmp/cross-a',
			}),
			entry({
				ts: '2026-12-26T10:00:00.000Z',
				sessionId: 's-cross',
				originalCommand: 'touch /tmp/cross-a/f',
			}),
		];
		const l = new ProvenanceLedger();
		l.rebuild(crossDayEntries, 's-cross', '/proj');
		expect(l.judge('rm -rf /tmp/cross-a/f', '/proj')).toBe('yes');
	});
});
