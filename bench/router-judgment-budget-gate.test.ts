import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import gate, { boundMicroUsd } from './router-judgment-budget-gate.ts';

const ROOT = resolve(import.meta.dirname, '..');
const GATE_PY = join(ROOT, 'bench/router_judgment_gate.py');
const PAIR = '["test", "task", 0]';
const MODEL = {
	id: 'fixture/model',
	maxTokens: 131_072,
	cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
};
type Model = typeof MODEL;
type Context = Record<string, unknown>;
type Options = { maxTokens?: number; [key: string]: unknown };
type Call = { kind: string; model: Model; context: Context; options?: Options };
type Runtime = {
	__routerBudgetGated?: boolean;
	classify: (model: Model, context: Context, options?: Options) => Promise<object>;
	streamSimple: (model: Model, context: Context, options?: Options) => object;
};
type Start = (event: unknown, ctx: { modelRegistry: { runtime: Runtime } }) => Promise<void>;

function reserve(path: string, ceiling: number): void {
	const code = `from pathlib import Path\nfrom router_judgment_budget import JudgmentBudget\nJudgmentBudget(Path(${JSON.stringify(path)})).reserve(${JSON.stringify(PAIR)}, {a: {"tier": ${ceiling} // 3, "pool": 0 if a == "control" else ${ceiling} // 3, "execution": ${ceiling} // 3} for a in ("control", "v1", "v2", "v3")})`;
	const result = spawnSync('/usr/bin/python3', ['-c', code], {
		cwd: join(ROOT, 'bench'),
		encoding: 'utf8',
	});
	assert.equal(result.status, 0, result.stderr);
}

function statement(path: string): {
	v1: Record<string, { sendCount: number; authorized: number }>;
} {
	const code = `import json,sys\nfrom pathlib import Path\nfrom router_judgment_budget import JudgmentBudget\nprint(json.dumps(JudgmentBudget(Path(sys.argv[1]), read_only=True).statement(sys.argv[2])))`;
	const result = spawnSync('/usr/bin/python3', ['-c', code, path, PAIR], {
		cwd: join(ROOT, 'bench'),
		encoding: 'utf8',
	});
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout) as {
		v1: Record<string, { sendCount: number; authorized: number }>;
	};
}

function install(ledger: string, maxOutput = 8192): { runtime: Runtime; calls: Call[] } {
	Object.assign(process.env, {
		ROUTER_BENCH_LEDGER: ledger,
		ROUTER_BENCH_PAIR: PAIR,
		ROUTER_BENCH_ARM: 'v1',
		ROUTER_BENCH_GATE_SCRIPT: GATE_PY,
		ROUTER_BENCH_PYTHON: '/usr/bin/python3',
		ROUTER_BENCH_MAX_OUTPUT_TOKENS: String(maxOutput),
	});
	let start: Start | undefined;
	const fakePi = {
		on: (name: string, handler: Start) => {
			if (name === 'session_start') start = handler;
			return () => {};
		},
	};
	// SAFETY: fake ExtensionAPI implements only session_start registration used by the gate.
	gate(fakePi as unknown as Parameters<typeof gate>[0]);
	assert.equal(typeof start, 'function');
	const calls: Call[] = [];
	const runtime: Runtime = {
		classify: async (model, context) => {
			calls.push({ kind: 'classify', model, context });
			return { answers: {} };
		},
		streamSimple: (model, context, options) => {
			calls.push({ kind: 'streamSimple', model, context, options });
			return { stream: true };
		},
	};
	start?.({}, { modelRegistry: { runtime } });
	return { runtime, calls };
}

test('worst-case bound scales with retries and catalog prices', () => {
	const context = { messages: [{ role: 'user', content: 'x'.repeat(2000) }] };
	const one = boundMicroUsd(MODEL, context, 4096);
	assert.ok(one > 4096 * 10);
	assert.equal(boundMicroUsd(MODEL, context, 4096, 2), one * 3);
});

test('execution and classifier calls pass the ledger before reaching the original transport', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'router-budget-gate-'));
	const ledger = join(dir, 'budget.sqlite3');
	reserve(ledger, 5_000_000);
	const { calls, runtime } = install(ledger, 4096);
	assert.deepEqual(
		runtime.streamSimple(MODEL, { messages: [{ role: 'user', content: 'task' }] }),
		{ stream: true },
	);
	assert.equal(calls[0]?.options?.maxTokens, 4096);
	await runtime.classify(MODEL, { questions: { tier: {} } });
	await runtime.classify(MODEL, { questions: { model: {} } });
	const rows = statement(ledger).v1;
	assert.equal(rows.execution?.sendCount, 1);
	assert.equal(rows.tier?.sendCount, 1);
	assert.equal(rows.pool?.sendCount, 1);
	assert.ok((rows.execution?.authorized ?? 0) > 0);
});

test('exhausted limits never call the original transport', () => {
	const dir = mkdtempSync(join(tmpdir(), 'router-budget-denied-'));
	const ledger = join(dir, 'budget.sqlite3');
	reserve(ledger, 3);
	const { calls, runtime } = install(ledger, 4096);
	assert.throws(
		() => runtime.streamSimple(MODEL, { messages: [] }),
		/Local budget gate rejected/,
	);
	assert.equal(calls.length, 0);
	assert.equal(statement(ledger).v1?.execution?.sendCount, 0);
});

test('missing experiment identity refuses to wrap or send', () => {
	delete process.env.ROUTER_BENCH_LEDGER;
	let registered = false;
	const fakePi = {
		on: () => {
			registered = true;
			return () => {};
		},
	};
	// SAFETY: fake ExtensionAPI only checks whether the gate registers a handler.
	gate(fakePi as unknown as Parameters<typeof gate>[0]);
	assert.equal(registered, false);
});
