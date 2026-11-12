/**
 * 否决规则化：派生 + 解除 + 调窄（ADR-0078 D6/D7，票 04/05）
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	activeVetoRules,
	getVetoCacheStats,
	listVetoRules,
	matchVetoRule,
	removeVetoRule,
	resetVetoRulesStore,
	setVetoWidth,
} from '../../../extensions/security/permission-gate/veto-rules';
import {
	resetAuditStore,
	type AuditEntry,
} from '../../../extensions/security/permission-gate/audit-log';

const projectKey = 'path:abc123';

describe('否决规则：派生、解除、调窄', () => {
	let home: string;
	let cwd: string;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), 'pg-veto-rule-'));
		cwd = join(home, 'repo');
		mkdirSync(cwd, { recursive: true });
		resetAuditStore(home);
		resetVetoRulesStore({ homeDir: home, cwd });
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	function writeAudit(day: string, rows: Array<Record<string, unknown>>) {
		const dir = join(home, '.pi', 'agent', 'extensions-data', 'permission-gate', 'audit');
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, `${day}.jsonl`),
			rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
		);
	}

	/** 追加到**已有**分片（真实场景：每次拦截都往当天分片 append 一条审计） */
	function appendAuditRow(day: string, r: Record<string, unknown>) {
		const dir = join(home, '.pi', 'agent', 'extensions-data', 'permission-gate', 'audit');
		mkdirSync(dir, { recursive: true });
		appendFileSync(join(dir, `${day}.jsonl`), JSON.stringify(r) + '\n', 'utf-8');
	}

	const today = () => new Date().toISOString().slice(0, 10);

	/**
	 * 相对今天的审计分片名（`YYYY-MM-DD`）：派生默认走 365 天时间窗（`withinWindow`
	 * 按**文件名日期**过滤），写死日期会在窗口滑动后让整个文件集体变绿→变红，
	 * 与测试意图（派生/解除/调窄）无关。
	 */
	const daysAgo = (n: number) => {
		const d = new Date();
		d.setDate(d.getDate() - n);
		return d.toISOString().slice(0, 10);
	};

	/** 「历史分片」= 非当天（进签名缓存），故取昨天而非 today() */
	const historyShard = () => daysAgo(1);

	const row = (over: Record<string, unknown>) => ({
		id: `id-${Math.random()}`,
		ts: '2026-11-08T10:00:00.000Z',
		tool: 'bash',
		command: 'rm -rf ./tmp/build',
		tier: 'critical',
		decision: 'deny',
		denyCause: 'user',
		reasons: ['pattern'],
		projectPath: cwd,
		projectKey,
		...over,
	});

	const seed = () =>
		writeAudit(historyShard(), [
			row({ command: 'rm -rf ./tmp/build', originalCommand: 'rm -rf ./tmp/build' }),
		]);

	/** 同 row()，补上审计行类型（供注入的读取器直接返回） */
	const auditRow = (over: Record<string, unknown>): AuditEntry =>
		row(over) as unknown as AuditEntry;

	it('默认宽度 verb-target：同族另一条命令也命中', () => {
		seed();
		const rules = activeVetoRules({ projectKey, cwd });
		expect(rules).toHaveLength(1);
		expect(rules[0].width).toBe('verb-target');
		expect(matchVetoRule('rm -rf ./tmp/other', cwd, rules)?.key).toBe(rules[0].key);
		expect(matchVetoRule('rm -rf ./src/other', cwd, rules)).toBeNull();
	});

	it('解除后不再命中，且重新读取（刷新/重启）仍不复活', () => {
		seed();
		const key = activeVetoRules({ projectKey, cwd })[0].key;
		removeVetoRule(key);

		expect(
			matchVetoRule('rm -rf ./tmp/other', cwd, activeVetoRules({ projectKey, cwd })),
		).toBeNull();
		// 模拟重启：重建 store 后依然解除
		resetVetoRulesStore({ homeDir: home, cwd });
		expect(activeVetoRules({ projectKey, cwd })).toHaveLength(0);
		// 派生仍在（审计是事实源），只是被标为 removed
		expect(listVetoRules({ projectKey, cwd })[0].removed).toBe(true);
	});

	it('解除只对当时之前的拒绝有效：之后同形状的新拒绝重新生效', () => {
		seed();
		removeVetoRule(activeVetoRules({ projectKey, cwd })[0].key);
		expect(activeVetoRules({ projectKey, cwd })).toHaveLength(0);

		// 解除之后又拒绝了一条同形状命令（审计是 append-only，新行 ts 更晚）
		writeAudit(historyShard(), [
			row({
				ts: new Date(Date.now() + 60_000).toISOString(),
				command: 'rm -rf ./tmp/build-later',
				originalCommand: 'rm -rf ./tmp/build-later',
			}),
		]);
		const active = activeVetoRules({ projectKey, cwd });
		expect(active).toHaveLength(1);
		expect(matchVetoRule('rm -rf ./tmp/other', cwd, active)).not.toBeNull();
	});

	it('调窄到 exact：只否决当时那一条命令，同族其他命令恢复', () => {
		seed();
		const rule = activeVetoRules({ projectKey, cwd })[0];
		setVetoWidth(rule.key, 'exact', rule.command);

		const rules = activeVetoRules({ projectKey, cwd });
		expect(rules[0].width).toBe('exact');
		expect(matchVetoRule('rm -rf ./tmp/build', cwd, rules)).not.toBeNull();
		expect(matchVetoRule('rm -rf ./tmp/other', cwd, rules)).toBeNull();
	});

	it('派生缓存：向已有的历史分片追加后立即失效（不需要重启/手动清缓存）', () => {
		seed();
		expect(activeVetoRules({ projectKey, cwd })).toHaveLength(1);
		// 追加到**同一个**分片（真实写入路径就是 append，不是新建文件）：分片大小变化 → 签名变 → 重算
		appendAuditRow(
			historyShard(),
			row({
				ts: '2026-11-08T11:00:00.000Z',
				command: 'git clean -fdx ./dist',
				originalCommand: 'git clean -fdx ./dist',
			}),
		);
		expect(activeVetoRules({ projectKey, cwd })).toHaveLength(2);
	});

	it('缓存命中：两次派生之间没有审计变化时复用；当天分片的追加仍然即时生效', () => {
		seed(); // 历史分片 → 进缓存
		expect(activeVetoRules({ projectKey, cwd })).toHaveLength(1);
		const before = getVetoCacheStats();
		expect(activeVetoRules({ projectKey, cwd })).toHaveLength(1);
		// 没有审计写入 → 第二次必须走缓存（否则这个优化等于没做）
		expect(getVetoCacheStats().hits).toBe(before.hits + 1);

		// 每次拦截都会往**当天**分片追加一条审计：它不进签名、每次直读。
		// 把当天分片算进签名会让签名每次都变（命中率 0）——这个用例钉住那个回归。
		appendAuditRow(
			today(),
			row({
				ts: new Date().toISOString(),
				command: 'git clean -fdx ./dist',
				originalCommand: 'git clean -fdx ./dist',
			}),
		);
		expect(activeVetoRules({ projectKey, cwd })).toHaveLength(2);
		// 当天分片不进签名：这一条不只数条数（重建也能得到 2 条），而是钉住「仍然命中」
		expect(getVetoCacheStats().hits).toBe(before.hits + 2);
	});

	it('签名不可用（审计目录读不出来）时沿用上次的否决，不静默失效', () => {
		seed();
		expect(activeVetoRules({ projectKey, cwd })).toHaveLength(1);
		const before = getVetoCacheStats();

		// 目录换成同名文件 → readdirSync 抛 ENOTDIR：既算不出签名，宽松的 listAuditFiles() 也返回空集。
		const dir = join(home, '.pi', 'agent', 'extensions-data', 'permission-gate', 'audit');
		rmSync(dir, { recursive: true, force: true });
		writeFileSync(dir, '');

		const rules = activeVetoRules({ projectKey, cwd });
		expect(rules).toHaveLength(1);
		expect(matchVetoRule('rm -rf ./tmp/other', cwd, rules)).not.toBeNull();
		expect(getVetoCacheStats().bypasses).toBe(before.bypasses + 1);
	});

	it('注入的 rows 是唯一数据源：派生结果来自传入的行，而不是磁盘分片', () => {
		seed(); // 磁盘上有一条 rm 的拒绝；注入的读取器完全不返回它
		const rules = listVetoRules({
			projectKey,
			cwd,
			rows: () => [
				auditRow({ command: 'git gc --prune=now', originalCommand: 'git gc --prune=now' }),
			],
		});
		expect(rules).toHaveLength(1);
		expect(rules[0].command).toBe('git gc --prune=now');
	});

	it('注入的分片清单同样受时间窗约束：窗口外的分片被忽略', () => {
		// 降级路径传的是 listAuditFiles() 全量并集；若注入清单绕过 days，两条路径会给出不同结果。
		// 窗口边界与显式 `days` 都由本用例自己定（`daysAgo(400)` 一定在 365 天窗外），
		// 否则跑久了日期越过窗口边界，断言就会悄悄变成「全空」。
		const inside = daysAgo(1);
		const rules = listVetoRules({
			projectKey,
			cwd,
			days: 365,
			files: [`${daysAgo(400)}.jsonl`, `${inside}.jsonl`],
			rows: (file) => [auditRow({ command: `rm -rf ./tmp/${file.slice(0, 10)}` })],
		});
		expect(rules.map((r) => r.command)).toEqual([`rm -rf ./tmp/${inside}`]);
	});

	it('出处可见：时间、命令原文、cwd 都随规则给出', () => {
		seed();
		const [rule] = activeVetoRules({ projectKey, cwd });
		expect(rule.command).toBe('rm -rf ./tmp/build');
		expect(rule.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		expect(rule.cwd).toBe(cwd);
	});
});
