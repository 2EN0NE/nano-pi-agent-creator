import { describe, it, expect } from 'vitest';
import { computeAnalytics } from '../../../extensions/security/permission-gate/analytics';
import type { AuditEntry } from '../../../extensions/security/permission-gate/audit-log';

function entry(over: Partial<AuditEntry> & { ts: string }): AuditEntry {
	return {
		id: over.id ?? 'id-' + Math.random(),
		ts: over.ts,
		tool: over.tool ?? 'bash',
		command: over.command ?? 'cmd',
		tier: over.tier ?? null,
		decision: over.decision ?? 'allow',
		...(over.denyCause ? { denyCause: over.denyCause } : {}),
		reasons: over.reasons ?? [],
		...(over.model ? { model: over.model } : {}),
		...(over.sessionId ? { sessionId: over.sessionId } : {}),
		...(over.projectPath ? { projectPath: over.projectPath } : {}),
	};
}

describe('computeAnalytics 审计分析聚合（T10）', () => {
	it('按级别分组计数（confirmed/auto/blocked）', () => {
		const entries: AuditEntry[] = [
			entry({
				ts: '2026-01-15T10:00:00Z',
				command: 'sudo rm /x',
				tier: 'critical',
				decision: 'ask',
			}),
			entry({
				ts: '2026-01-15T10:01:00Z',
				command: 'cat /etc/hosts',
				tier: 'warning',
				decision: 'auto',
			}),
			entry({
				ts: '2026-01-15T10:02:00Z',
				command: 'dd if=/dev/zero of=/dev/sda',
				tier: 'critical',
				decision: 'deny',
			}),
			entry({ ts: '2026-01-15T10:03:00Z', command: 'ls', tier: null, decision: 'allow' }),
		];

		const m = computeAnalytics(entries);
		expect(m.byTier.critical).toEqual({ confirmed: 1, auto: 0, blocked: 1 });
		expect(m.byTier.warning).toEqual({ confirmed: 0, auto: 1, blocked: 0 });
		expect(m.byTier.info).toEqual({ confirmed: 0, auto: 0, blocked: 0 });
		expect(m.totalIntercepted).toBe(3); // allow 不参与
	});

	it('critical 被 graduated 放行进入异常清单（去重）', () => {
		const entries: AuditEntry[] = [
			entry({
				ts: '2026-01-15T10:00:00Z',
				command: 'sudo systemctl restart x',
				tier: 'critical',
				decision: 'auto',
			}),
			entry({
				ts: '2026-01-15T10:01:00Z',
				command: 'sudo systemctl restart x',
				tier: 'critical',
				decision: 'auto',
			}),
			entry({
				ts: '2026-01-15T10:02:00Z',
				command: 'rm /etc/x',
				tier: 'critical',
				decision: 'auto',
			}),
		];

		const m = computeAnalytics(entries);
		expect(m.criticalGraduated).toHaveLength(2);
		expect(m.criticalGraduated).toContain('sudo systemctl restart x');
		expect(m.criticalGraduated).toContain('rm /etc/x');
	});

	it('allowed-unattended 计入 auto 桶，但不进 criticalGraduated', () => {
		const entries: AuditEntry[] = [
			entry({
				ts: '2026-01-15T10:00:00Z',
				command: 'rm -rf .scratch/tmp',
				tier: 'critical',
				decision: 'allowed-unattended',
			}),
		];

		const m = computeAnalytics(entries);
		// 「拦截总数」与三桶之和必须对得上：豁免放行不是拦截，但也不是「未命中」
		expect(m.byTier.critical).toEqual({ confirmed: 0, auto: 1, blocked: 0 });
		expect(m.totalIntercepted).toBe(1);
		// 显式许可 ≠ 策略沉淀（critical 只存 session），不得进异常清单
		expect(m.criticalGraduated).toHaveLength(0);
	});

	it('高频被确认命令 Top N（降序）', () => {
		const entries: AuditEntry[] = [
			entry({
				ts: '2026-01-15T10:00:00Z',
				command: 'rm -rf /tmp/x',
				tier: 'warning',
				decision: 'ask',
			}),
			entry({
				ts: '2026-01-15T10:01:00Z',
				command: 'rm -rf /tmp/x',
				tier: 'warning',
				decision: 'ask',
			}),
			entry({
				ts: '2026-01-15T10:02:00Z',
				command: 'rm -rf /tmp/x',
				tier: 'warning',
				decision: 'ask',
			}),
			entry({
				ts: '2026-01-15T10:03:00Z',
				command: 'chmod 777 /etc/a',
				tier: 'critical',
				decision: 'ask',
			}),
			entry({
				ts: '2026-01-15T10:04:00Z',
				command: 'chmod 777 /etc/a',
				tier: 'critical',
				decision: 'ask',
			}),
		];

		const m = computeAnalytics(entries, undefined, 5);
		expect(m.topConfirmed[0]).toEqual({ command: 'rm -rf /tmp/x', count: 3 });
		expect(m.topConfirmed[1]).toEqual({ command: 'chmod 777 /etc/a', count: 2 });
	});

	it('误拦比例 = 用户拒绝 / 拦截总数', () => {
		const entries: AuditEntry[] = [
			entry({ ts: '2026-01-15T10:00:00Z', command: 'a', tier: 'info', decision: 'ask' }),
			entry({ ts: '2026-01-15T10:01:00Z', command: 'b', tier: 'info', decision: 'ask' }),
			entry({
				ts: '2026-01-15T10:02:00Z',
				command: 'c',
				tier: 'info',
				decision: 'deny',
				denyCause: 'user',
				sessionId: 's1',
			}),
			entry({ ts: '2026-01-15T10:03:00Z', command: 'd', tier: 'info', decision: 'auto' }),
		];

		const m = computeAnalytics(entries);
		expect(m.falseBlockRate).toBeCloseTo(0.25); // 1 用户拒绝 / 4 拦截
	});

	it('误拦比例不计无界面自动拦截与历史迁移条目（不是用户意图）', () => {
		const entries: AuditEntry[] = [
			entry({ ts: '2026-01-15T10:00:00Z', command: 'a', tier: 'info', decision: 'ask' }),
			entry({
				ts: '2026-01-15T10:01:00Z',
				command: 'c',
				tier: 'info',
				decision: 'deny',
				denyCause: 'user',
				sessionId: 's1',
			}),
			entry({
				ts: '2026-01-15T10:02:00Z',
				command: 'e',
				tier: 'info',
				decision: 'blocked-no-ui',
			}),
			entry({
				ts: '2026-01-15T10:03:00Z',
				command: 'f',
				tier: 'info',
				decision: 'deny-legacy',
			}),
		];

		const m = computeAnalytics(entries);
		// 4 条拦截里只有 1 条是真拒绝；无界面拦截 1 条 + 迁移 1 条不得计入分子
		expect(m.byTier.info.blocked).toBe(3);
		expect(m.falseBlockRate).toBeCloseTo(0.25);
	});

	it('时间窗口过滤（7 天）', () => {
		const now = Date.now();
		const daysAgo = (d: number) => new Date(now - d * 86400000).toISOString();
		const entries: AuditEntry[] = [
			entry({ ts: daysAgo(1), command: 'recent', tier: 'info', decision: 'ask' }),
			entry({ ts: daysAgo(30), command: 'old', tier: 'info', decision: 'ask' }),
		];

		const m = computeAnalytics(entries, 7);
		expect(m.totalIntercepted).toBe(1);
		expect(m.byTier.info.confirmed).toBe(1);
	});

	it('空输入返回全零指标', () => {
		const m = computeAnalytics([]);
		expect(m.totalIntercepted).toBe(0);
		expect(m.falseBlockRate).toBe(0);
		expect(m.criticalGraduated).toEqual([]);
		expect(m.topConfirmed).toEqual([]);
	});
});

describe('模型背书指标（ADR-0076）', () => {
	const modelRecord = (over: Partial<NonNullable<AuditEntry['model']>> = {}) => ({
		provider: 'typesafe',
		id: 'jev-latest',
		probability: 0.9,
		threshold: 0.8,
		passed: true,
		latencyMs: 300,
		stopReason: 'stop',
		...over,
	});

	it('没有 model 块 → hasData=false（不能显示为 0 次）', () => {
		const m = computeAnalytics([
			entry({ ts: '2026-01-15T10:00:00Z', decision: 'allow', tier: null }),
		]).model;
		expect(m.hasData).toBe(false);
		expect(m.consulted).toBe(0);
	});

	it('背书放行 / 退回确认 / 失败 分别计数，平均耗时只统计真调用', () => {
		const rows: AuditEntry[] = [
			// 背书放行
			entry({
				ts: '2026-01-15T10:00:00Z',
				tier: 'warning',
				decision: 'auto',
				reasons: ['model'],
				model: modelRecord({ probability: 0.93, latencyMs: 200 }),
			}),
			// 未达阈值 → 人放行（模型过严）
			entry({
				ts: '2026-01-15T10:01:00Z',
				tier: 'warning',
				decision: 'ask',
				model: modelRecord({ probability: 0.55, passed: false, latencyMs: 400 }),
			}),
			// 调用失败 → 退回确认后拒绝
			entry({
				ts: '2026-01-15T10:02:00Z',
				tier: 'warning',
				decision: 'deny',
				denyCause: 'user',
				model: modelRecord({
					probability: null,
					passed: false,
					latencyMs: 0,
					stopReason: 'error',
					error: '401',
				}),
			}),
			// 豁免类未参与（不调用）
			entry({
				ts: '2026-01-15T10:03:00Z',
				tier: 'critical',
				decision: 'deny',
				denyCause: 'user',
				model: modelRecord({
					probability: null,
					passed: false,
					skipped: 'carve-out',
					latencyMs: 0,
					stopReason: 'skipped',
				}),
			}),
		];
		const m = computeAnalytics(rows).model;
		expect(m.hasData).toBe(true);
		// 分母 = **真的问过模型**的次数：豁免类的 skipped 行不算参与（否则凭证流量污染分母）
		expect(m.consulted).toBe(3);
		expect(m.endorsed).toBe(1);
		expect(m.fallbacks).toBe(2);
		expect(m.failures).toBe(1); // 只有 error 那条；skipped 不是失败
		// 平均耗时只算取到概率的两条：(200+400)/2
		expect(m.avgLatencyMs).toBe(300);
		// 不一致率 = 模型未背书但人放行 / 参与数 = 1/3
		expect(m.disagreementRate).toBeCloseTo(1 / 3);
		// 有 model 块但未调用的记录单独计数：面板靠它区分「没记录」与「全部跳过」
		expect(m.skipped).toBe(1);
	});

	it('旧行（无 model）不影响既有指标', () => {
		const withOld = computeAnalytics([
			entry({ ts: '2026-01-15T10:00:00Z', tier: 'critical', decision: 'ask' }),
		]);
		expect(withOld.byTier.critical.confirmed).toBe(1);
		expect(withOld.model.hasData).toBe(false);
	});

	it('背书放行的 critical 不进 criticalGraduated（不是策略沉淀）', () => {
		const m = computeAnalytics([
			entry({
				ts: '2026-01-15T10:00:00Z',
				tier: 'critical',
				command: 'rm -rf build',
				decision: 'auto',
				reasons: ['model'],
				model: modelRecord({ probability: 0.93 }),
			}),
			entry({
				ts: '2026-01-15T10:01:00Z',
				tier: 'critical',
				command: 'rm -rf /etc/x',
				decision: 'auto',
				reasons: ['sameTool'],
			}),
		]);
		// 同一桶里只留真正 graduated 自动放行的那条，两种成因不得混在一起
		expect(m.criticalGraduated).toEqual(['rm -rf /etc/x']);
		expect(m.byTier.critical.auto).toBe(2);
		expect(m.model.endorsed).toBe(1);
	});
});

describe('倒计时放行计数（ADR-0077）', () => {
	it('reasons 含 countdown 的 auto/ask 行计入 countdown，且让 hasData 为真', () => {
		const rows: AuditEntry[] = [
			entry({
				ts: '2026-01-15T10:00:00Z',
				tier: 'warning',
				decision: 'ask',
				reasons: ['pattern', 'countdown'],
				model: {
					provider: 'typesafe',
					id: 'jev-latest',
					probability: 0.93,
					threshold: 0.8,
					passed: true,
					latencyMs: 300,
					stopReason: 'stop',
				},
			}),
			entry({
				ts: '2026-01-15T10:01:00Z',
				tier: 'warning',
				decision: 'ask',
				reasons: ['pattern'],
			}),
		];
		const m = computeAnalytics(rows).model;
		expect(m.countdown).toBe(1);
		expect(m.hasData).toBe(true);
	});

	it('没有倒计时记录时为 0', () => {
		const m = computeAnalytics([
			entry({ ts: '2026-01-15T10:00:00Z', decision: 'allow' }),
		]).model;
		expect(m.countdown).toBe(0);
	});

	// 倒计时放行行写 decision='ask'（ADR-0077 D4）：背书数若仍要求 decision='auto'，
	// 它会进 consulted 却既不进 endorsed 也不进 fallbacks → 面板三个数不可加和。
	it('倒计时放行只计背书：参与 = 背书 + 退回', () => {
		const m = computeAnalytics([
			entry({
				ts: '2026-01-15T10:00:00Z',
				tier: 'warning',
				decision: 'ask',
				reasons: ['pattern', 'countdown'],
				model: {
					provider: 'typesafe',
					id: 'jev-latest',
					probability: 0.93,
					threshold: 0.8,
					passed: true,
					latencyMs: 300,
					stopReason: 'stop',
				},
			}),
		]).model;
		expect(m.countdown).toBe(1);
		expect(m.consulted).toBe(1);
		expect(m.endorsed).toBe(1);
		expect(m.fallbacks).toBe(0);
		expect(m.endorsed + m.fallbacks).toBe(m.consulted);
	});
});
