/**
 * control — 服务端 socket 健壮性回归用例
 *
 * 事故：control 的 `createServer` 连接上没有 `socket.on('error')`，写响应时对端已断开
 * 会以异步 `'error'` 事件冒出 EPIPE，无人监听 → uncaughtException 带走整个 pi 进程。
 * 触发源：org 的 `isSocketAlive()` 发 `{type:'ping'}`，control 不认（回 Unsupported command），
 * 探活超时后客户端 destroy → 服务端回写撞上已断管道。
 *
 * 走真实扩展路径（真实连接处理 / handleCommand / writeResponse），HOME 隔离到临时目录。
 * 唯一替身是 `node:net.createServer`：沙箱里 unix socket `bind` 被拒（EPERM），
 * 故接管连接回调并喂入一个会异步抛 `'error'` 的假 socket（等价于写已断管道）。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

type AnyFn = (...args: unknown[]) => unknown;

const hoisted = vi.hoisted(() => ({
	onConnection: undefined as ((socket: unknown) => void) | undefined,
}));

vi.mock('node:net', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:net')>();
	return {
		...actual,
		createServer: (onConnection: (socket: unknown) => void) => {
			hoisted.onConnection = onConnection;
			return {
				once() {},
				on() {},
				removeListener() {},
				listen(_p: string, cb: () => void) {
					cb();
				},
				close(cb: () => void) {
					cb();
				},
			};
		},
	};
});

class FakeSocket extends EventEmitter {
	writable = true;
	destroyed = false;
	written: string[] = [];
	/** 模拟「对端已断开」：写之后异步抛 EPIPE 的 'error' 事件（Nod·socket 的真实行为） */
	failWritesWithEpipe = false;

	setEncoding() {}
	write(data: string) {
		this.written.push(data);
		if (this.failWritesWithEpipe) {
			const err = Object.assign(new Error('write EPIPE'), {
				code: 'EPIPE',
				syscall: 'write',
			});
			process.nextTick(() => this.emit('error', err));
		}
		return true;
	}
	end() {}
	destroy() {
		this.destroyed = true;
	}
}

const ORIGINAL_HOME = process.env.HOME;
const SESSION_ID = 'control-epipe-probe';

let home = '';
let shutdownHandler: AnyFn | undefined;
let uncaught: Error[] = [];
const onUncaught = (err: Error) => {
	uncaught.push(err);
};

function feed(socket: FakeSocket, command: Record<string, unknown>): void {
	socket.emit('data', `${JSON.stringify(command)}\n`);
}

beforeAll(async () => {
	home = fs.mkdtempSync(path.join(os.tmpdir(), 'control-epipe-'));
	process.env.HOME = home;
	vi.resetModules();

	const handlers = new Map<string, AnyFn[]>();
	const flags: Record<string, unknown> = { 'session-control': true };
	const pi = {
		registerFlag() {},
		getFlag: (name: string) => flags[name],
		registerCommand() {},
		registerMessageRenderer() {},
		registerTool() {},
		on: (event: string, handler: AnyFn) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		events: { on() {}, emit() {} },
		exec: async () => ({ stdout: '', stderr: '', code: 0 }),
	};

	const mod = await import('../../../extensions/auto/control/index.js');
	(mod.default as (p: unknown) => void)(pi);

	const ctx = {
		sessionManager: { getSessionId: () => SESSION_ID, getSessionName: () => null },
		hasUI: false,
		cwd: home,
		mode: 'print',
		ui: { setStatus() {}, notify() {}, theme: { fg: (_: string, s: string) => s } },
	};
	for (const h of handlers.get('session_start') ?? []) {
		await h({}, ctx);
	}
	shutdownHandler = (handlers.get('session_shutdown') ?? [])[0];

	process.on('uncaughtException', onUncaught);
});

afterAll(async () => {
	process.off('uncaughtException', onUncaught);
	await shutdownHandler?.({});
	process.env.HOME = ORIGINAL_HOME;
	if (home) fs.rmSync(home, { recursive: true, force: true });
});

describe('control socket server', () => {
	function newConnection(): FakeSocket {
		expect(hoisted.onConnection).toBeTypeOf('function');
		const socket = new FakeSocket();
		hoisted.onConnection!(socket);
		return socket;
	}

	it('answers ping with success', async () => {
		const socket = newConnection();
		feed(socket, { type: 'ping', id: 'p1' });
		await new Promise((r) => setTimeout(r, 50));
		const response = socket.written
			.map((line) => JSON.parse(line) as Record<string, unknown>)
			.find((m) => m.type === 'response' && m.command === 'ping');
		expect(response).toMatchObject({ success: true });
	});

	it('survives peer disconnecting before response write (org 探活超时形态)', async () => {
		uncaught = [];
		const socket = newConnection();
		socket.failWritesWithEpipe = true;
		feed(socket, { type: 'ping', id: 'probe' });
		await new Promise((r) => setTimeout(r, 100));
		expect(uncaught.map((e) => (e as NodeJS.ErrnoException).code ?? e.message)).toEqual([]);
	});
});
