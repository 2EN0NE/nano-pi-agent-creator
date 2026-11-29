import { describe, expect, it } from 'vitest';
import {
	createState,
	discardOutcome,
	fingerprintOf,
	invalidateFile,
	observeToolCall,
	observeTurnEnd,
	recordOutcome,
	releaseRunScope,
	snapshot,
} from '../../../extensions/auto/spin-guard/counters.js';
import { DEFAULT_SPIN_GUARD_CONFIG as cfg } from '../../../extensions/auto/spin-guard/config.js';

const bash = (command: string) => ({
	toolName: 'bash',
	fingerprint: fingerprintOf('bash', { command }),
});
function read(start: number, limit: number, fileKey = 'file-a') {
	return {
		toolName: 'read',
		fileKey,
		read: { start, end: start + limit },
		fingerprint: fingerprintOf('read', { fileKey, start, limit }),
	};
}
const cmd = bash('npm test');
const success = { digest: 'same', isError: false };
const failure = { digest: 'failure', isError: true };

describe('fingerprintOf', () => {
	it('ignores key order, including nested arguments, and does not include data verbatim', () => {
		const first = fingerprintOf('write', {
			path: 'secret-file',
			content: 'private-content',
			x: { a: 1, b: 2 },
		});
		expect(first).toMatch(/^[0-9a-f]{64}$/);
		expect(first).toBe(
			fingerprintOf('write', {
				x: { b: 2, a: 1 },
				content: 'private-content',
				path: 'secret-file',
			}),
		);
	});

	it.each([
		["printf '%s' 'a  b'", "printf '%s' 'a b'"],
		['printf a\nprintf b', 'printf a printf b'],
	])('does not merge different Bash commands', (a, b) => {
		expect(bash(a).fingerprint).not.toBe(bash(b).fingerprint);
	});
});

describe('repeat counter', () => {
	it('allows three matching results, then blocks the fourth call and freezes it until run end', () => {
		const s = createState();
		for (let i = 0; i < 3; i++) {
			expect(observeToolCall(s, cmd, cfg).block).toBe(false);
			recordOutcome(s, cmd, failure, cfg);
		}
		expect(observeToolCall(s, cmd, cfg)).toMatchObject({
			block: true,
			terminate: true,
			record: { counter: 'repeat', shape: 'B', count: 3 },
		});
		discardOutcome(s); // the blocked call does not count as an executed result
		expect(observeToolCall(s, cmd, cfg).block).toBe(true);
		releaseRunScope(s);
		expect(observeToolCall(s, cmd, cfg).block).toBe(false);
	});

	it('does not infer repeat from missing, truncated or empty evidence', () => {
		const s = createState();
		recordOutcome(s, cmd, success, cfg);
		discardOutcome(s, cmd);
		recordOutcome(s, cmd, { digest: '', isError: false }, cfg);
		expect(observeToolCall(s, cmd, cfg).block).toBe(false);
		expect(snapshot(s).repeatStreak).toBe(0);
	});

	it('starts over when results or calls differ and can still detect a newly stable result', () => {
		const s = createState();
		recordOutcome(s, cmd, failure, cfg);
		for (let i = 0; i < 3; i++) recordOutcome(s, cmd, success, cfg);
		expect(observeToolCall(s, cmd, cfg, false).block).toBe(false);
		expect(observeToolCall(s, cmd, cfg)).toMatchObject({
			record: { counter: 'repeat', shape: 'C' },
		});
		releaseRunScope(s);
		for (let i = 0; i < 4; i++) {
			recordOutcome(s, cmd, success, cfg);
			recordOutcome(s, bash('git status'), success, cfg);
		}
		expect(observeToolCall(s, cmd, cfg).block).toBe(false);
		for (let i = 0; i < 4; i++) {
			recordOutcome(s, cmd, success, cfg);
			releaseRunScope(s);
		}
		expect(observeToolCall(s, cmd, cfg).block).toBe(false);
	});
});

describe('coverage counter', () => {
	const window = read(1, 40);
	const record = (
		s: ReturnType<typeof createState>,
		call: ReturnType<typeof read>,
		actual = call.read,
	) => recordOutcome(s, call, { ...success, read: actual }, cfg);

	it('does not count unexecuted or missing reads but blocks proven repeats', () => {
		const s = createState();
		for (let i = 0; i < 4; i++) expect(observeToolCall(s, window, cfg).block).toBe(false);
		for (let i = 0; i < 3; i++) {
			expect(observeToolCall(s, window, cfg).block).toBe(false);
			record(s, window);
		}
		expect(snapshot(s).coverageRepeat).toBe(2);
		expect(observeToolCall(s, window, cfg)).toMatchObject({
			record: { counter: 'coverage:repeat' },
		});
		expect(observeToolCall(s, read(50, 40), cfg).block).toBe(false);
		expect(observeToolCall(s, read(1, 40, 'file-b'), cfg).block).toBe(false);
	});

	it('does not count the blocked fragment as covered', () => {
		const s = createState();
		for (let i = 0; i < 5; i++) {
			const call = read(1 + i * 2, 2);
			expect(observeToolCall(s, call, cfg).block).toBe(false);
			record(s, call);
		}
		expect(snapshot(s).coverageBabystep).toBe(4);
		expect(observeToolCall(s, read(11, 2), cfg)).toMatchObject({
			record: { counter: 'coverage:babystep' },
		});
		expect(s.reads.get('file-a')?.intervals).toEqual([{ start: 1, end: 11 }]);
		releaseRunScope(s);
		expect(observeToolCall(s, read(11, 2), cfg).block).toBe(false);
	});

	it('counts actual lines only and resets on insufficient or failed read evidence', () => {
		const s = createState();
		record(s, window, { start: 1, end: 3 });
		expect(s.reads.get('file-a')?.intervals).toEqual([{ start: 1, end: 3 }]);
		discardOutcome(s, window);
		expect(s.reads.has('file-a')).toBe(false);
		record(s, window);
		recordOutcome(s, window, failure, cfg);
		expect(s.reads.has('file-a')).toBe(false);
	});

	it('clears both counters and frozen reads when the file is changed', () => {
		const s = createState();
		for (let i = 0; i < 3; i++) record(s, window);
		expect(observeToolCall(s, window, cfg).block).toBe(true);
		invalidateFile(s, 'file-a');
		expect(observeToolCall(s, window, cfg).block).toBe(false);
	});

	it('allows large disjoint windows in the same file', () => {
		const s = createState();
		for (let i = 0; i < 8; i++) {
			const call = read(1 + i * 200, 200);
			expect(observeToolCall(s, call, cfg).block).toBe(false);
			record(s, call);
		}
	});
});

describe('stall counter', () => {
	it('blocks once without terminating after three consecutive no-tool turns', () => {
		const s = createState();
		for (let i = 0; i < 3; i++) observeTurnEnd(s, false);
		expect(observeToolCall(s, cmd, cfg)).toMatchObject({
			block: true,
			terminate: false,
			record: { counter: 'stall', shape: 'D' },
		});
		expect(observeToolCall(s, cmd, cfg).block).toBe(false);
	});

	it('resets when any tool actually executes', () => {
		const s = createState();
		for (let i = 0; i < 3; i++) observeTurnEnd(s, false);
		observeTurnEnd(s, true);
		expect(observeToolCall(s, cmd, cfg).block).toBe(false);
	});
});
