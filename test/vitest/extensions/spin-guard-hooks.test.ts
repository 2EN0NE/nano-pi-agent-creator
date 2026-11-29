import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import spinGuard from '../../../extensions/auto/spin-guard/index.js';

const log = vi.hoisted(() => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@zenone/pi-logger', () => ({ createLogger: () => log }));

let cwd: string;
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), 'spin-guard-hooks-'));
	vi.stubEnv('HOME', cwd);
	vi.stubEnv('PI_JOURNAL', 'on');
	vi.clearAllMocks();
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(cwd, { force: true, recursive: true });
});

function boot() {
	const hooks = new Map<string, (event: object, ctx: object) => unknown>();
	const appendEntry = vi.fn();
	const notify = vi.fn();
	const ctx = { cwd, mode: 'tui', hasUI: true, ui: { notify } };
	const registerCommand = vi.fn();
	spinGuard({
		on: hooks.set.bind(hooks),
		appendEntry,
		registerCommand,
	} as unknown as ExtensionAPI);
	const emit = (name: string, event: object = {}) => hooks.get(name)?.(event, ctx);
	emit('session_start');
	let id = 0;
	function call(toolName: string, input: object, parentToolCallId?: string) {
		id++;
		return emit('tool_call', { toolCallId: String(id), toolName, input, parentToolCallId });
	}
	function end(result?: object) {
		emit('turn_end', {
			outcome: 'completed',
			toolResults: result ? [{ toolCallId: String(id), ...result }] : [],
		});
	}
	const status = () => registerCommand.mock.calls[0]![1].handler('status', ctx);
	return { call, end, emit, appendEntry, notify, status };
}

const output = (text: string, isError = false) => ({
	durationMs: 0,
	isError,
	content: [{ type: 'text', text }],
});

it.each([
	['bash', { command: 'echo CREDENTIAL_PLACEHOLDER' }],
	['write', { path: 'private.txt', content: 'FILE_PAYLOAD_PLACEHOLDER' }],
])('records a typed hold with no raw %s parameters in audit or status', async (tool, input) => {
	const { call, end, appendEntry, status, notify } = boot();
	for (let i = 0; i < 3; i++) {
		expect(call(tool, input)).toBeUndefined();
		end(output('failure', true));
	}
	expect(call(tool, input)).toMatchObject({ block: true, terminate: true });
	expect(appendEntry).toHaveBeenCalledTimes(1);
	expect(appendEntry.mock.calls[0]![1]).toMatchObject({
		kind: 'hold',
		writer: 'spin-guard',
		detail: {
			counter: 'repeat',
			toolName: tool,
			shape: 'B',
			count: 3,
			threshold: 3,
			fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
		},
	});
	await status();
	const emitted = JSON.stringify([
		appendEntry.mock.calls,
		log.warn.mock.calls,
		notify.mock.calls,
	]);
	expect(emitted).not.toMatch(/CREDENTIAL_PLACEHOLDER|FILE_PAYLOAD_PLACEHOLDER|private\.txt/);
});

it('never intervenes with journal disabled', () => {
	vi.stubEnv('PI_JOURNAL', 'off');
	const { call, end, appendEntry } = boot();
	for (let i = 0; i < 5; i++) {
		expect(call('bash', { command: 'echo ok' })).toBeUndefined();
		end(output('ok'));
	}
	expect(appendEntry).not.toHaveBeenCalled();
	expect(log.warn).not.toHaveBeenCalled();
});

it('reports invalid policy once and passes tool calls through', async () => {
	const config = join(cwd, '.pi/extensions-data/spin-guard/config.json');
	mkdirSync(dirname(config), { recursive: true });
	writeFileSync(config, '{invalid');
	const { call, end, appendEntry, notify, status } = boot();
	for (let i = 0; i < 5; i++) {
		expect(call('bash', { command: 'echo ok' })).toBeUndefined();
		end(output('ok'));
	}
	expect(log.error).toHaveBeenCalledTimes(1);
	expect(appendEntry).not.toHaveBeenCalled();
	await status();
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining('Invalid JSON'), 'warning');
});

it('does not count a downstream refusal as execution; a zero-ms execution does count', () => {
	const { call, end, appendEntry } = boot();
	for (let i = 0; i < 3; i++) {
		expect(call('bash', { command: 'echo denied' })).toBeUndefined();
		end({ isError: true, content: [{ type: 'text', text: 'denied' }] });
	}
	expect(call('bash', { command: 'echo allowed' })).toMatchObject({
		block: true,
		terminate: false,
	});
	expect(appendEntry.mock.calls[0]![1]).toMatchObject({
		detail: { counter: 'stall', shape: 'D' },
	});
	end();
	end();
	call('bash', { command: 'echo allowed' });
	end(output('allowed'));
	expect(call('bash', { command: 'echo next' })).toBeUndefined();
});

it('neither unpaired, truncated nor nested reads seed a repeat/coverage block', () => {
	writeFileSync(join(cwd, 'a.txt'), 'a\nb');
	const { call, end } = boot();
	const args = { path: 'a.txt', limit: 2 };
	for (let i = 0; i < 4; i++) expect(call('read', args, 'parent')).toBeUndefined();
	end();
	// Outcomes which executed still count as tool progress for stall, but not for read progress.
	for (let i = 0; i < 4; i++) {
		expect(call('read', args)).toBeUndefined();
		end({ ...output('a'), details: { truncation: { truncated: true } } });
	}
	expect(call('read', args)).toBeUndefined();
	end();
	expect(call('read', args)).toBeUndefined();
});

it('detects short-file coverage even when another tool breaks repeat', () => {
	writeFileSync(join(cwd, 'short.txt'), 'a\nb');
	const { call, end, appendEntry } = boot();
	for (let i = 0; i < 3; i++) {
		expect(call('read', { path: 'short.txt' })).toBeUndefined();
		end(output('a\nb'));
		call('bash', { command: 'pwd' });
		end(output(cwd));
	}
	expect(call('read', { path: 'short.txt' })).toMatchObject({ block: true, terminate: true });
	expect(appendEntry.mock.calls[0]?.[1]).toMatchObject({
		detail: { counter: 'coverage:repeat' },
	});
});

it('counts repeated successful writes even when they invalidate read coverage', () => {
	const { call, end } = boot();
	const input = { path: 'out.txt', content: 'x' };
	for (let i = 0; i < 3; i++) {
		expect(call('write', input)).toBeUndefined();
		writeFileSync(join(cwd, input.path), input.content);
		end(output('Successfully wrote to out.txt'));
	}
	expect(call('write', input)).toMatchObject({ block: true, terminate: true });
});

it.each([false, true])(
	'counts repeated executed read failures (has file identity: %s)',
	(exists) => {
		const path = 'failed-read.txt';
		if (exists) writeFileSync(join(cwd, path), 'one line');
		const { call, end } = boot();
		for (let i = 0; i < 3; i++) {
			expect(call('read', { path, offset: 9 })).toBeUndefined();
			end(output(exists ? 'Offset is beyond end of file' : 'ENOENT: missing file', true));
		}
		expect(call('read', { path, offset: 9 })).toMatchObject({ block: true, terminate: true });
	},
);

it('does not carry stall across independent user prompts', () => {
	const { call, end, emit, appendEntry } = boot();
	for (let i = 0; i < 3; i++) {
		emit('message_start', { message: { role: 'user' } });
		end();
		emit('agent_settled');
	}
	emit('message_start', { message: { role: 'user' } });
	expect(call('write', { path: 'out.txt', content: 'x' })).toBeUndefined();
	expect(appendEntry).not.toHaveBeenCalled();
});

it('starts a fresh read after a successful write using a different path to the same file', () => {
	const file = join(cwd, 'a.txt');
	const alias = join(cwd, 'alias.txt');
	writeFileSync(file, 'a\nb');
	symlinkSync(file, alias);
	const { call, end } = boot();
	const args = { path: 'a.txt', limit: 2 };
	for (let i = 0; i < 3; i++) {
		expect(call('read', args)).toBeUndefined();
		end(output('a\nb'));
	}
	expect(call('read', args)).toMatchObject({ block: true });
	end();
	expect(call('write', { path: alias, content: 'c\nd' })).toBeUndefined();
	writeFileSync(alias, 'c\nd');
	end(output('wrote'));
	expect(call('read', args)).toBeUndefined();
});
