import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
	mkdtempSync,
	rmSync,
	writeFileSync,
	appendFileSync,
	mkdirSync,
	truncateSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	appendAudit,
	resetAuditStore,
	type AuditEntry,
} from '../../../extensions/security/permission-gate/audit-log';
import {
	classifyTally,
	tallyDecisions,
	emptyTally,
	formatTallyText,
	renderTallyText,
	TallyReader,
	todayUtcDay,
} from '../../../extensions/security/permission-gate/decision-tally';

let homeDir: string;

beforeEach(() => {
	homeDir = mkdtempSync(join(tmpdir(), 'pg-tally-'));
	resetAuditStore(homeDir);
});

afterEach(() => {
	rmSync(homeDir, { recursive: true, force: true });
});

function auditDir(): string {
	return join(homeDir, '.pi', 'agent', 'extensions-data', 'permission-gate', 'audit');
}

/** 只给判别所需的三个字段，其余用默认值补齐 */
function entry(partial: Partial<AuditEntry>): AuditEntry {
	return {
		id: 'id',
		ts: '2026-11-12T00:00:00.000Z',
		tool: 'bash',
		command: 'rm -rf /tmp/x',
		tier: 'warning',
		decision: 'ask',
		reasons: [],
		...partial,
	};
}

describe('classifyTally —— 人机归因四桶（ADR-0101 D2）', () => {
	it('人按的放行 = 人通过', () => {
		expect(classifyTally(entry({ decision: 'ask', reasons: ['dangerous'] }))).toBe(
			'human-approve',
		);
	});

	it('倒计时到期放行 = 机通过（人没按）', () => {
		expect(classifyTally(entry({ decision: 'ask', reasons: ['countdown'] }))).toBe(
			'model-approve',
		);
	});

	it('模型 auto 放行 = 机通过', () => {
		expect(classifyTally(entry({ decision: 'auto', reasons: ['model'] }))).toBe(
			'model-approve',
		);
	});

	it('graduated 规则自动放行不入桶（既不是人也不是模型拍板）', () => {
		expect(classifyTally(entry({ decision: 'auto', reasons: ['cmd'] }))).toBeNull();
	});

	it('用户拒绝 = 人拒绝', () => {
		expect(classifyTally(entry({ decision: 'deny', denyCause: 'user' }))).toBe('human-deny');
	});

	it('模型 auto 拒绝 = 机拒绝', () => {
		expect(classifyTally(entry({ decision: 'deny', denyCause: 'model' }))).toBe('model-deny');
	});

	it('倒计时到期拒绝 = 机拒绝（reasons 同时带 countdown 与 model）', () => {
		expect(
			classifyTally(
				entry({ decision: 'deny', denyCause: 'model', reasons: ['countdown', 'model'] }),
			),
		).toBe('model-deny');
	});

	it('无界面拦截不入桶（不是人的意图）', () => {
		expect(classifyTally(entry({ decision: 'blocked-no-ui' }))).toBeNull();
	});

	it('远端豁免自动拒绝不入桶', () => {
		expect(classifyTally(entry({ decision: 'deny', denyCause: 'unattended' }))).toBeNull();
	});

	it('历史迁移条目（成因不可判定）不入桶', () => {
		expect(classifyTally(entry({ decision: 'deny' }))).toBeNull();
		expect(classifyTally(entry({ decision: 'deny-legacy' }))).toBeNull();
	});

	it('未命中规则直接放行不进桶', () => {
		expect(classifyTally(entry({ decision: 'allow', tier: null }))).toBeNull();
		expect(classifyTally(entry({ decision: 'allowed-unattended' }))).toBeNull();
	});

	it('reasons 缺失（老行）不抛错', () => {
		const legacy = { decision: 'ask' } as unknown as AuditEntry;
		expect(classifyTally(legacy)).toBe('human-approve');
	});
});

describe('tallyDecisions', () => {
	it('按会话过滤', () => {
		const entries = [
			entry({ decision: 'ask', sessionId: 's1' }),
			entry({ decision: 'ask', sessionId: 's2' }),
			entry({ decision: 'deny', denyCause: 'user', sessionId: 's1' }),
		];
		expect(tallyDecisions(entries, 's1')).toEqual({
			humanApproved: 1,
			humanDenied: 1,
			modelApproved: 0,
			modelDenied: 0,
		});
	});

	it('不给 sessionId 时统计全部', () => {
		const entries = [entry({ decision: 'ask', sessionId: 's1' }), entry({ decision: 'ask' })];
		expect(tallyDecisions(entries).humanApproved).toBe(2);
	});

	it('空输入 = 全零', () => {
		expect(tallyDecisions([])).toEqual(emptyTally());
	});
});

describe('formatTallyText —— 两态（ADR-0101 D1）', () => {
	it('网关关闭只有 off', () => {
		expect(formatTallyText(false, emptyTally())).toBe('|gate: off');
	});

	it('网关开启显示四桶，零值保留', () => {
		expect(formatTallyText(true, emptyTally())).toBe('|gate: 人0/0 机0/0');
	});

	it('有计数时按 通过/拒绝 排列', () => {
		expect(
			formatTallyText(true, {
				humanApproved: 3,
				humanDenied: 1,
				modelApproved: 12,
				modelDenied: 2,
			}),
		).toBe('|gate: 人3/1 机12/0'.replace('机12/0', '机12/2'));
	});
});

describe('renderTallyText —— 着色（ADR-0101 D6）', () => {
	const paint = (tone: string, text: string) => `<${tone}>${text}</>`;
	const tally = {
		humanApproved: 3,
		humanDenied: 1,
		modelApproved: 12,
		modelDenied: 0,
	};

	it('无着色器时退回纯文本', () => {
		expect(renderTallyText(true, tally)).toBe('|gate: 人3/1 机12/0');
	});

	it('前缀与模型放行用 accent，拒绝位按侧上色', () => {
		expect(renderTallyText(true, tally, paint)).toBe(
			'<accent>|gate: </>人3<warning>/1</> <accent>机12</>/0',
		);
	});

	it('拒绝数为 0 不上色（不长期挂红）', () => {
		expect(renderTallyText(true, { ...tally, humanDenied: 0, modelDenied: 0 }, paint)).toBe(
			'<accent>|gate: </>人3/0 <accent>机12</>/0',
		);
	});

	it('网关关闭整体 dim', () => {
		expect(renderTallyText(false, tally, paint)).toBe('<dim>|gate: off</>');
	});
});

describe('TallyReader —— 审计派生与会话范围（ADR-0101 D3/D4）', () => {
	const SESSION = 'sess-A';

	function writeDay(day: string, entries: Partial<AuditEntry>[]): void {
		mkdirSync(auditDir(), { recursive: true });
		const lines = entries.map((e) =>
			JSON.stringify(entry({ sessionId: SESSION, ts: `${day}T01:00:00.000Z`, ...e })),
		);
		writeFileSync(
			join(auditDir(), `${day}.jsonl`),
			lines.map((l) => l + '\n').join(''),
			'utf-8',
		);
	}

	it('只统计范围内、本会话的条目', () => {
		writeDay('2026-11-10', [{ decision: 'ask' }, { decision: 'ask', sessionId: 'other' }]);
		writeDay('2026-11-12', [
			{ decision: 'deny', denyCause: 'user' },
			{ decision: 'auto', reasons: ['model'] },
			{ decision: 'deny', denyCause: 'model' },
		]);
		writeDay('2026-11-01', [{ decision: 'ask' }]); // 范围外（会话之前）

		const reader = new TallyReader(SESSION, '2026-11-11', () => '2026-11-12');
		expect(reader.refresh()).toEqual({
			humanApproved: 0,
			humanDenied: 1,
			modelApproved: 1,
			modelDenied: 1,
		});
	});

	it('增量：重复刷新不重复计数', () => {
		writeDay('2026-11-12', [{ decision: 'ask' }]);
		const reader = new TallyReader(SESSION, '2026-11-12', () => '2026-11-12');
		expect(reader.refresh().humanApproved).toBe(1);
		expect(reader.refresh().humanApproved).toBe(1);
	});

	it('增量：新追加的行被下一次刷新吃到', () => {
		writeDay('2026-11-12', [{ decision: 'ask' }]);
		const reader = new TallyReader(SESSION, '2026-11-12', () => '2026-11-12');
		expect(reader.refresh().humanApproved).toBe(1);
		appendAudit(entry({ decision: 'ask', sessionId: SESSION, ts: '2026-11-12T02:00:00.000Z' }));
		expect(reader.refresh().humanApproved).toBe(2);
	});

	it('半行（没有换行结尾）留到写完再计', () => {
		mkdirSync(auditDir(), { recursive: true });
		const file = join(auditDir(), '2026-11-12.jsonl');
		writeFileSync(file, '', 'utf-8');
		const reader = new TallyReader(SESSION, '2026-11-12', () => '2026-11-12');
		expect(reader.refresh().humanApproved).toBe(0);

		const line = JSON.stringify(
			entry({ decision: 'ask', sessionId: SESSION, ts: '2026-11-12T03:00:00.000Z' }),
		);
		appendFileSync(file, line.slice(0, 20), 'utf-8'); // 写一半
		expect(reader.refresh().humanApproved).toBe(0);

		appendFileSync(file, line.slice(20) + '\n', 'utf-8'); // 写完
		expect(reader.refresh().humanApproved).toBe(1);
	});

	it('文件变短（被清理/截断）时该分片重算，不残留旧值', () => {
		writeDay('2026-11-12', [{ decision: 'ask' }, { decision: 'ask' }]);
		const reader = new TallyReader(SESSION, '2026-11-12', () => '2026-11-12');
		expect(reader.refresh().humanApproved).toBe(2);

		truncateSync(join(auditDir(), '2026-11-12.jsonl'), 0);
		expect(reader.refresh().humanApproved).toBe(0);
	});

	it('跨午夜：起始日与今天之间每天都算', () => {
		writeDay('2026-11-11', [{ decision: 'ask' }]);
		writeDay('2026-11-12', [{ decision: 'ask' }]);
		const reader = new TallyReader(SESSION, '2026-11-11', () => '2026-11-12');
		expect(reader.refresh().humanApproved).toBe(2);
	});

	it('分片掉出范围后其计数被摘掉', () => {
		writeDay('2026-11-11', [{ decision: 'ask' }]);
		const reader = new TallyReader(SESSION, '2026-11-11', () => '2026-11-11');
		expect(reader.refresh().humanApproved).toBe(1);
		// 起始日推进到 11-12 后，11-11 的分片不再参与
		const strict = new TallyReader(SESSION, '2026-11-12', () => '2026-11-12');
		expect(strict.refresh().humanApproved).toBe(0);
	});

	it('reader 重建（等价 /reload）后计数不变——来源是文件，不是内存', () => {
		writeDay('2026-11-12', [{ decision: 'ask' }, { decision: 'deny', denyCause: 'user' }]);
		const before = new TallyReader(SESSION, '2026-11-12', () => '2026-11-12').refresh();
		// /reload 会丢掉进程内的一切，session_start 用同一 sessionId + 同一会话头重建 reader
		const after = new TallyReader(SESSION, '2026-11-12', () => '2026-11-12').refresh();
		expect(after).toEqual(before);
		expect(after.humanApproved).toBe(1);
	});

	it('todayUtcDay 与审计分片键同源（UTC 日）', () => {
		expect(todayUtcDay(new Date('2026-11-12T23:30:00.000Z'))).toBe('2026-11-12');
	});
});
