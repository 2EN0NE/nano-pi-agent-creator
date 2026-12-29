/**
 * pi-model-router：决策记录口径（ADR-0171 D5 / SPEC-0006 C14）。
 *
 * 断言「bench 只读复算」所需的固定字段：ts / kind / tier / tierSource / model /
 * candidatePool / skipped[]，以及落点是用户级 runtime/decisions（与 cwd 无关）。
 */
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RouteDecisionSummary } from '../../../extensions/auto/pi-model-router/upstream/classification-pipeline.js';

const sandbox = mkdtempSync(join(tmpdir(), 'router-decisions-'));
const agentDir = join(sandbox, 'agent');
const cwd = join(sandbox, 'cwd');
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousInCwd = process.env.PI_MODEL_ROUTER_RUNTIME_IN_CWD;

let decisions: typeof import('../../../extensions/auto/pi-model-router/upstream/router-decisions.js');

beforeAll(async () => {
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.PI_MODEL_ROUTER_RUNTIME_IN_CWD;
	decisions =
		await import('../../../extensions/auto/pi-model-router/upstream/router-decisions.js');
});

afterAll(() => {
	rmSync(sandbox, { recursive: true, force: true });
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	if (previousInCwd !== undefined) process.env.PI_MODEL_ROUTER_RUNTIME_IN_CWD = previousInCwd;
});

const summary = {
	version: 1,
	kind: 'route-decision',
	outcome: 'selected',
	classification: { source: 'regex', tier: 'general' },
	selectedTier: 'general',
	selected: 'fixture/model-a',
	requested: {
		tier: 'general',
		strategy: 'first',
		patterns: ['fixture/*'],
		candidates: [
			{ model: 'fixture/model-a', status: 'eligible' },
			{
				model: 'fixture/model-b',
				status: 'excluded',
				exclusion: 'reliability',
				exclusionEvidence: [{ source: 'reliability_state' }],
			},
		],
	},
} as unknown as RouteDecisionSummary;

describe('决策记录', () => {
	it('落在用户级 runtime/decisions，不进 cwd', () => {
		expect(decisions.decisionsDir(cwd)).toBe(
			join(agentDir, 'extensions-data', 'pi-model-router', 'runtime', 'decisions'),
		);
		expect(decisions.decisionsDir(cwd).startsWith(cwd)).toBe(false);
	});

	it('投影出 bench 需要的固定字段', () => {
		const record = decisions.projectDecision(summary);
		expect(record).toMatchObject({
			kind: 'dispatch',
			tier: 'general',
			tierSource: 'regex',
			model: 'fixture/model-a',
			candidatePool: ['fixture/model-a'],
			skipped: [
				{ model: 'fixture/model-b', reason: 'reliability', evidence: 'reliability_state' },
			],
			classifierCostUsd: null,
			promptTokens: null,
		});
		expect(new Date(record.ts).toISOString()).toBe(record.ts);
	});

	it('追加到按日分片的 jsonl，一行一条', () => {
		decisions.appendDecision(decisions.projectDecision(summary), cwd);
		decisions.appendDecision(
			{ ...decisions.projectDecision(summary), kind: 'paused-by-preset' },
			cwd,
		);
		const dir = decisions.decisionsDir(cwd);
		const file = join(dir, `${new Date().toISOString().slice(0, 10)}.jsonl`);
		const lines = readFileSync(file, 'utf8').trim().split('\n');
		expect(lines).toHaveLength(2);
		const parsed = lines.map((line) => JSON.parse(line));
		expect(parsed.map((r) => r.kind)).toEqual(['dispatch', 'paused-by-preset']);
		for (const record of parsed) {
			expect(record).toHaveProperty('ts');
			expect(record).toHaveProperty('candidatePool');
			expect(record).toHaveProperty('skipped');
		}
	});
});

describe('读回（面板 / bench 只读复算）', () => {
	it('按时间倒序返回最近 N 条，并容忍坏行', () => {
		const dir = decisions.decisionsDir(cwd);
		const day = new Date().toISOString().slice(0, 10);
		appendFileSync(join(dir, `${day}.jsonl`), '{not json}\n');
		const recent = decisions.readRecentDecisions(cwd, 2);
		expect(recent.length).toBe(2);
		expect(recent[0]!.ts >= recent[1]!.ts).toBe(true);
		expect(recent.map((r) => r.kind)).toEqual(['paused-by-preset', 'dispatch']);
	});

	it('跨零点：今日记录不会被昨日分片挤掉', () => {
		const dir = decisions.decisionsDir(cwd);
		const yesterday = '2026-03-01';
		const today = '2026-03-02';
		const at = (ts: string) => JSON.stringify({ ...decisions.projectDecision(summary), ts });
		appendFileSync(
			join(dir, `${yesterday}.jsonl`),
			['2026-03-01T23:01:00.000Z', '2026-03-01T23:02:00.000Z', '2026-03-01T23:03:00.000Z']
				.map(at)
				.join('\n') + '\n',
		);
		appendFileSync(join(dir, `${today}.jsonl`), `${at('2026-03-02T00:01:00.000Z')}\n`);
		const recent = decisions.readRecentDecisions(cwd, 1, new Date('2026-03-02T00:05:00.000Z'));
		expect(recent).toHaveLength(1);
		expect(recent[0]!.ts).toBe('2026-03-02T00:01:00.000Z');
	});

	it('形态不符的记录行（缺 ts / skipped）跳过并点名，不交给面板', () => {
		const freshAgent = join(sandbox, 'shape-agent');
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = freshAgent;
		try {
			const dir = decisions.decisionsDir(cwd);
			mkdirSync(dir, { recursive: true });
			const day = new Date().toISOString().slice(0, 10);
			const good = decisions.projectDecision(summary);
			appendFileSync(
				join(dir, `${day}.jsonl`),
				[
					'{"kind":"dispatch"}', // 缺 ts / candidatePool / skipped
					'{"ts":"2026-01-01T00:00:00.000Z","kind":"dispatch","candidatePool":[],"skipped":[{"model":"m"}]}', // skipped 缺 reason/evidence
					JSON.stringify(good),
				].join('\n') + '\n',
			);
			const recent = decisions.readRecentDecisions(cwd, 10);
			expect(recent).toEqual([good]);
		} finally {
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});

	it('没有任何分片时返回空数组而不是抛错', () => {
		const freshAgent = join(sandbox, 'fresh-agent');
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = freshAgent;
		try {
			expect(decisions.readRecentDecisions(cwd, 5)).toEqual([]);
		} finally {
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});

	it('tailBytes 尾读只读末尾字节且丢弃被截断的首行', () => {
		const freshAgent = join(sandbox, 'tail-agent');
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = freshAgent;
		try {
			const dir = decisions.decisionsDir(cwd);
			mkdirSync(dir, { recursive: true });
			const day = new Date().toISOString().slice(0, 10);
			const record = (ts: string, model: string) =>
				JSON.stringify({ ...decisions.projectDecision(summary), ts, model });
			const lines = [
				record('2026-01-01T00:00:01.000Z', 'p/old'),
				record('2026-01-01T00:00:02.000Z', 'p/first-full'),
				record('2026-01-01T00:00:03.000Z', 'p/tail'),
			];
			appendFileSync(join(dir, `${day}.jsonl`), `${lines.join('\n')}\n`);
			const tail = `${lines[2]}\n`.length;
			const recent = decisions.readRecentDecisions(
				cwd,
				10,
				new Date(),
				undefined,
				undefined,
				{
					tailBytes: tail,
				},
			);
			expect(recent.map((r) => r.model)).toEqual(['p/tail']);
			// 尾读上限覆盖全部分片时等价于整文件读取
			const all = decisions.readRecentDecisions(cwd, 10, new Date(), undefined, undefined, {
				tailBytes: 1024 * 1024,
			});
			expect(all.map((r) => r.model)).toEqual(['p/tail', 'p/first-full', 'p/old']);
		} finally {
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});
});

describe('状态转换去重（ADR-0177 D2）', () => {
	it('同一不派发状态连续多轮只写一条；离开后再进入才再写', () => {
		const freshAgent = join(sandbox, 'transition-agent');
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = freshAgent;
		try {
			decisions.resetStateTransitions();
			expect(decisions.recordNotOptedIn({ requestedModel: 'fixture/m' }, cwd)).toBe(true);
			expect(decisions.recordNotOptedIn({ requestedModel: 'fixture/m' }, cwd)).toBe(false);
			expect(decisions.recordNotOptedIn({ requestedModel: 'fixture/m' }, cwd)).toBe(false);
			const first = decisions.readRecentDecisions(cwd, 10, new Date(), ['not-opted-in']);
			expect(first).toHaveLength(1);
			// 一次派发 = 离开不派发状态
			decisions.recordRouteDecision(summary, cwd);
			expect(decisions.recordNotOptedIn({ requestedModel: 'fixture/m' }, cwd)).toBe(true);
			const after = decisions.readRecentDecisions(cwd, 10, new Date(), ['not-opted-in']);
			expect(after).toHaveLength(2);
		} finally {
			decisions.resetStateTransitions();
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});

	it('派发不清 pinned 标记（session-local：别的进程派发不得抹掉本会话的钉住）', () => {
		const freshAgent = join(sandbox, 'transition-pinned-agent');
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = freshAgent;
		try {
			decisions.resetStateTransitions();
			expect(
				decisions.recordStateTransition('pinned', { requestedModel: 'fixture/m' }, cwd),
			).toBe(true);
			// 另一会话的一次派发只清全局状态（not-opted-in / disabled / paused-by-preset）
			decisions.recordRouteDecision(summary, cwd);
			expect(
				decisions.recordStateTransition('pinned', { requestedModel: 'fixture/m' }, cwd),
			).toBe(false);
			// 真正离开 pinned（unpin / 切回 virtual auto / session_start）显式清标记后才能再写
			decisions.resetStateTransitions(['pinned']);
			expect(
				decisions.recordStateTransition('pinned', { requestedModel: 'fixture/m' }, cwd),
			).toBe(true);
		} finally {
			decisions.resetStateTransitions();
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});

	it('空标记时不落盘：派发在无 pending 状态时既不创建也不改写 state-transitions.json', () => {
		const freshAgent = join(sandbox, 'transition-nowrite-agent');
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = freshAgent;
		try {
			decisions.resetStateTransitions();
			decisions.recordRouteDecision(summary, cwd);
			expect(existsSync(decisions.stateTransitionMarkerPath(cwd))).toBe(false);
			// 进入过状态后才有东西要清：此时派发会把标记清成空数组并落盘。
			expect(decisions.recordNotOptedIn({ requestedModel: 'fixture/m' }, cwd)).toBe(true);
			decisions.recordRouteDecision(summary, cwd);
			const marker = JSON.parse(
				readFileSync(decisions.stateTransitionMarkerPath(cwd), 'utf8'),
			);
			expect(marker).toEqual({ version: 1, active: [] });
		} finally {
			decisions.resetStateTransitions();
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});

	it('preset 退避同样去重，pinned/disabled 有独立 kind', () => {
		const freshAgent = join(sandbox, 'transition-kinds-agent');
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = freshAgent;
		try {
			decisions.resetStateTransitions();
			expect(decisions.recordPausedByPreset({ preset: 'plan' }, cwd)).toBe(true);
			expect(decisions.recordPausedByPreset({ preset: 'plan' }, cwd)).toBe(false);
			expect(
				decisions.recordStateTransition('pinned', { requestedModel: 'fixture/m' }, cwd),
			).toBe(true);
			expect(
				decisions.recordStateTransition('disabled', { requestedModel: 'fixture/m' }, cwd),
			).toBe(true);
			const recent = decisions.readRecentDecisions(cwd, 10);
			expect(new Set(recent.map((r) => r.kind))).toEqual(
				new Set(['paused-by-preset', 'pinned', 'disabled']),
			);
		} finally {
			decisions.resetStateTransitions();
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});
});

describe('outcome 与 decisionId（ADR-0177 D3）', () => {
	it('dispatch 带 decisionId，outcome 引用同一 id；旧 judgmentId 读侧兼容', () => {
		const freshAgent = join(sandbox, 'outcome-agent');
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = freshAgent;
		try {
			decisions.resetStateTransitions();
			const id = decisions.recordRouteDecision(summary, cwd);
			expect(typeof id).toBe('string');
			decisions.recordOutcome(
				{
					decisionId: id,
					model: 'fixture/model-a',
					outcome: 'success',
					durationMs: 1200,
					stopReason: 'stop',
					usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 },
				},
				cwd,
			);
			expect(decisions.decisionIdOf({ decisionId: id })).toBe(id);
			expect(decisions.decisionIdOf({ judgmentId: 'legacy-id' })).toBe('legacy-id');
			const recent = decisions.readRecentDecisions(cwd, 10);
			const dispatch = recent.find((r) => r.kind === 'dispatch');
			const outcome = recent.find((r) => r.kind === 'outcome');
			expect(outcome?.decisionId).toBe(dispatch?.decisionId);
			expect(outcome?.outcome).toBe('success');
			expect(outcome?.usage?.costUsd).toBe(0.01);
		} finally {
			decisions.resetStateTransitions();
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});
});

describe('读取窗口参数与 90 天归档（ADR-0177 D5）', () => {
	it('lookbackDays 可放大窗口，读得到 20 天前的分片', () => {
		const freshAgent = join(sandbox, 'lookback-days-agent');
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = freshAgent;
		try {
			const dir = decisions.decisionsDir(cwd);
			mkdirSync(dir, { recursive: true });
			const ts = '2026-11-30T09:00:00.000Z';
			appendFileSync(
				join(dir, '2026-11-30.jsonl'),
				`${JSON.stringify({ ...decisions.projectDecision(summary), ts })}\n`,
			);
			const now = new Date('2026-12-20T10:00:00.000Z');
			expect(decisions.readRecentDecisions(cwd, 5, now)).toHaveLength(0);
			expect(
				decisions.readRecentDecisions(cwd, 5, now, undefined, 30).map((r) => r.ts),
			).toEqual([ts]);
		} finally {
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});

	it('写入时惰性把超过 90 天的分片移入 archive/<年>/，不删数据', () => {
		const freshAgent = join(sandbox, 'archive-agent');
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = freshAgent;
		try {
			const dir = decisions.decisionsDir(cwd);
			mkdirSync(dir, { recursive: true });
			appendFileSync(join(dir, '2020-01-01.jsonl'), '{"ts":"2020-01-01T00:00:00.000Z"}\n');
			decisions.appendDecision(decisions.projectDecision(summary), cwd);
			const archived = join(dir, 'archive', '2020', '2020-01-01.jsonl');
			expect(existsSync(archived)).toBe(true);
			expect(existsSync(join(dir, '2020-01-01.jsonl'))).toBe(false);
		} finally {
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});
});

describe('读取窗口与 kind 过滤（面板审计可见性）', () => {
	it('回溯 7 天：4 天前的派发记录仍在窗口内（原先只读今天+昨天）', () => {
		const freshAgent = join(sandbox, 'lookback-agent');
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = freshAgent;
		try {
			const dir = decisions.decisionsDir(cwd);
			mkdirSync(dir, { recursive: true });
			const ts = '2026-12-16T15:24:30.000Z';
			appendFileSync(
				join(dir, '2026-12-16.jsonl'),
				`${JSON.stringify({ ...decisions.projectDecision(summary), ts })}\n`,
			);
			const recent = decisions.readRecentDecisions(
				cwd,
				5,
				new Date('2026-12-20T10:00:00.000Z'),
			);
			expect(recent.map((r) => r.ts)).toEqual([ts]);
		} finally {
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});

	it('kinds 过滤：逐请求的 not-opted-in 不会把真实派发挤出窗口', () => {
		const freshAgent = join(sandbox, 'kinds-agent');
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = freshAgent;
		try {
			const dir = decisions.decisionsDir(cwd);
			mkdirSync(dir, { recursive: true });
			const now = new Date('2026-12-20T10:00:00.000Z');
			const dispatch = {
				...decisions.projectDecision(summary),
				ts: '2026-12-18T09:00:00.000Z',
			};
			appendFileSync(join(dir, '2026-12-18.jsonl'), `${JSON.stringify(dispatch)}\n`);
			const noise = [
				'2026-12-20T01:00:00.000Z',
				'2026-12-20T02:00:00.000Z',
				'2026-12-20T03:00:00.000Z',
			]
				.map((ts) =>
					JSON.stringify({
						...decisions.projectDecision(summary),
						kind: 'not-opted-in',
						ts,
					}),
				)
				.join('\n');
			appendFileSync(join(dir, '2026-12-20.jsonl'), `${noise}\n`);
			// 不传 kinds：窗口被状态噪音占满，派发记录看不到
			expect(
				decisions.readRecentDecisions(cwd, 2, now).every((r) => r.kind === 'not-opted-in'),
			).toBe(true);
			// 传 kinds 过滤：只取派发，不被状态噪音挤出
			const dispatches = decisions.readRecentDecisions(cwd, 2, now, ['dispatch']);
			expect(dispatches.map((r) => r.kind)).toEqual(['dispatch']);
			// 面板列表 kinds 包含状态转换（现在状态转换只在变化时写一条）
			expect(decisions.ROUTING_DECISION_KINDS).toContain('not-opted-in');
			expect(decisions.ROUTING_DECISION_KINDS).not.toContain('outcome');
		} finally {
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});
});

describe('状态转换去重跨进程持久化（ticket 01）', () => {
	it('标记落盘，第二个进程对同一状态不再写；dispatch 后又可再写', () => {
		const freshAgent = join(sandbox, 'persist-agent');
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = freshAgent;
		try {
			decisions.resetStateTransitions();
			expect(decisions.recordNotOptedIn({ requestedModel: 'fixture/m' }, cwd)).toBe(true);
			expect(existsSync(decisions.stateTransitionMarkerPath(cwd))).toBe(true);
			expect(readFileSync(decisions.stateTransitionMarkerPath(cwd), 'utf8')).toContain(
				'not-opted-in',
			);

			const moduleUrl = pathToFileURL(
				join(process.cwd(), 'extensions/auto/pi-model-router/upstream/router-decisions.ts'),
			).href;
			const child = spawnSync(
				process.execPath,
				[
					'--experimental-strip-types',
					'--input-type=module',
					'-e',
					`import { recordNotOptedIn } from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(recordNotOptedIn({ requestedModel: 'fixture/m' }, undefined)));`,
				],
				{
					cwd: sandbox,
					env: { ...process.env, PI_CODING_AGENT_DIR: freshAgent },
					encoding: 'utf8',
				},
			);
			expect(child.status, child.stderr).toBe(0);
			expect(child.stdout.trim()).toBe('false');
			expect(
				decisions.readRecentDecisions(cwd, 10, new Date(), ['not-opted-in']),
			).toHaveLength(1);

			// 离开状态（dispatch）清标记，之后可再次写
			decisions.recordRouteDecision(summary, cwd);
			expect(decisions.recordNotOptedIn({ requestedModel: 'fixture/m' }, cwd)).toBe(true);
		} finally {
			decisions.resetStateTransitions();
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});

	it('pinned / disabled 进出：resetStateTransitions(kind) 清掉后再次进入能再写', () => {
		const freshAgent = join(sandbox, 'persist-kinds-agent');
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = freshAgent;
		try {
			decisions.resetStateTransitions();
			expect(
				decisions.recordStateTransition('pinned', { requestedModel: 'fixture/m' }, cwd),
			).toBe(true);
			expect(
				decisions.recordStateTransition('pinned', { requestedModel: 'fixture/m' }, cwd),
			).toBe(false);
			decisions.resetStateTransitions(['pinned']);
			expect(
				decisions.recordStateTransition('pinned', { requestedModel: 'fixture/m' }, cwd),
			).toBe(true);
			expect(
				decisions.recordStateTransition('disabled', { requestedModel: 'fixture/m' }, cwd),
			).toBe(true);
			expect(
				decisions.recordStateTransition('disabled', { requestedModel: 'fixture/m' }, cwd),
			).toBe(false);
		} finally {
			decisions.resetStateTransitions();
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});
});

describe('跨归档分片读取（ticket 03）', () => {
	it('分片在 archive/<年>/ 时默认窗口读不到，放大窗口读到', () => {
		const freshAgent = join(sandbox, 'archive-read-agent');
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = freshAgent;
		try {
			const dir = decisions.decisionsDir(cwd);
			const archiveDir = join(dir, 'archive', '2026');
			mkdirSync(archiveDir, { recursive: true });
			const ts = '2026-09-15T09:00:00.000Z';
			const record = { ...decisions.projectDecision(summary), ts };
			appendFileSync(join(archiveDir, '2026-09-15.jsonl'), `${JSON.stringify(record)}\n`);
			const now = new Date('2026-12-20T10:00:00.000Z');
			expect(decisions.readRecentDecisions(cwd, 5, now)).toHaveLength(0);
			expect(
				decisions.readRecentDecisions(cwd, 5, now, undefined, 120).map((r) => r.ts),
			).toEqual([ts]);
			// 当日分片存在时仍优先读未归档路径
			renameSync(join(archiveDir, '2026-09-15.jsonl'), join(dir, '2026-09-15.jsonl'));
			expect(
				decisions.readRecentDecisions(cwd, 5, now, undefined, 120).map((r) => r.ts),
			).toEqual([ts]);
		} finally {
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});
});
