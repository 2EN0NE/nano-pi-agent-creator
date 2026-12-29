/**
 * ADR-0166 D5：首版默认不派发（opt-in）；两段 bench 证据通过后改为**默认开启**（opt-out）：
 * 没有标记 = 派发，只有 `/model-router off` 写了 `enabled:false` 才不派发（`opt-in.ts`）。
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	clearOptIn,
	hasOptInDecision,
	isOptedIn,
	optInMarkerPath,
	readOptIn,
	writeOptIn,
} from '../../../extensions/auto/pi-model-router/upstream/opt-in.js';
import {
	readRecentDecisions,
	recordNotOptedIn,
} from '../../../extensions/auto/pi-model-router/upstream/router-decisions.js';

const dirs: string[] = [];
const previousAgent = process.env.PI_CODING_AGENT_DIR;
const previousOptIn = process.env.PI_MODEL_ROUTER_OPT_IN;

function sandbox(): string {
	const dir = mkdtempSync(join(tmpdir(), 'router-optin-'));
	dirs.push(dir);
	process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
	return dir;
}

afterEach(() => {
	delete process.env.PI_MODEL_ROUTER_OPT_IN;
	if (previousOptIn !== undefined) process.env.PI_MODEL_ROUTER_OPT_IN = previousOptIn;
	if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgent;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('派发开关：证据通过后默认开启（ADR-0166 D5）', () => {
	it('没有标记时默认派发（opt-out）', () => {
		sandbox();
		expect(isOptedIn()).toBe(true);
		expect(hasOptInDecision()).toBe(false);
		expect(readOptIn()).toBeUndefined();
	});

	it('/model-router off 写 enabled:false 才关闭派发', () => {
		sandbox();
		expect(writeOptIn(false)).toBe(true);
		expect(isOptedIn()).toBe(false);
		expect(hasOptInDecision()).toBe(true);
		expect(readOptIn()).toMatchObject({ version: 1, enabled: false });
	});

	it('/model-router on 写回 enabled:true，回到派发', () => {
		sandbox();
		writeOptIn(false);
		expect(isOptedIn()).toBe(false);
		expect(writeOptIn(true)).toBe(true);
		expect(isOptedIn()).toBe(true);
		expect(readOptIn()).toMatchObject({ version: 1, enabled: true });
	});

	it('标记落在用户级 runtime，不进 cwd', () => {
		const cwd = sandbox();
		const path = optInMarkerPath(cwd);
		expect(path.startsWith(join(cwd, 'agent'))).toBe(true);
		expect(path.startsWith(join(cwd, '.pi'))).toBe(false);
	});

	it('标记损坏时等同没有标记（默认开启）', () => {
		sandbox();
		const path = optInMarkerPath();
		mkdirSync(join(path, '..'), { recursive: true });
		writeFileSync(path, '{"version":9}');
		expect(readOptIn()).toBeUndefined();
		expect(isOptedIn()).toBe(true);
	});

	it('clearOptIn 回到「没表过态」= 默认开启', () => {
		sandbox();
		writeOptIn(false);
		expect(isOptedIn()).toBe(false);
		clearOptIn();
		expect(isOptedIn()).toBe(true);
		expect(hasOptInDecision()).toBe(false);
	});

	it('测试钩子 PI_MODEL_ROUTER_OPT_IN=1 仍显式放行', () => {
		sandbox();
		process.env.PI_MODEL_ROUTER_OPT_IN = '1';
		expect(isOptedIn()).toBe(true);
	});
});

describe('被关闭时的决策记录（bench/NOTES.md B-001b）', () => {
	it('未启用记成 not-opted-in，而不是 paused-by-preset', () => {
		const dir = sandbox();
		recordNotOptedIn({ tier: 'general', requestedModel: 'p/m' }, dir);
		const [latest] = readRecentDecisions(dir, 1);
		expect(latest?.kind).toBe('not-opted-in');
		expect(latest?.tierSource).toBe('opt-in:none');
		expect(latest?.kind).not.toBe('paused-by-preset');
	});
});
