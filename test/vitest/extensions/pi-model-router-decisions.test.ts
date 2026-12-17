/**
 * pi-model-router：决策记录口径（ADR-0171 D5 / SPEC-0006 C14）。
 *
 * 断言「bench 只读复算」所需的固定字段：ts / kind / tier / tierSource / model /
 * candidatePool / skipped[]，以及落点是用户级 runtime/decisions（与 cwd 无关）。
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
});
