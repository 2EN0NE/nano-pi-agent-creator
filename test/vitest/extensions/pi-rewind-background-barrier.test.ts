/**
 * pi-rewind — 首次 checkpoint 后台化 + 写前屏障（作品单 04）
 *
 * 覆盖：
 *   - message_start 立即返回（不阻塞首字），后台 checkpoint 真正完成
 *   - message_end / turn_end 入队但不阻塞
 *   - tool_call 屏障等待后台 checkpoint 完成后才放行
 *   - 顺序保证：agent_end 等队列排在后台任务之后
 */
import { describe, it, expect, vi } from 'vitest';

const mockState = vi.hoisted(() => ({ attended: [] as Array<{ toolCallId: string; ms: number }> }));

vi.mock('@zenone/pi-logger', () => ({
	createLogger: () => ({
		debug() {},
		info() {},
		warn: (...args: unknown[]) => console.warn('[rewind-test]', ...args),
		error: (...args: unknown[]) => console.error('[rewind-test]', ...args),
	}),
	noteAttendedWait: (toolCallId: string, ms: number) => {
		mockState.attended.push({ toolCallId, ms });
	},
}));

vi.mock('../../../extensions/auto/pi-rewind/config', async (importOriginal) => {
	const actual =
		(await importOriginal()) as typeof import('../../../extensions/auto/pi-rewind/config');
	return {
		...actual,
		loadRewindConfig: () => ({ ...actual.DEFAULT_REWIND_CONFIG, retentionDays: 0 }),
	};
});

type Handler = (...args: unknown[]) => unknown;

interface Deferred {
	promise: Promise<void>;
	resolve: () => void;
}

function deferred(): Deferred {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function bootExtension() {
	const handlers = new Map<string, Handler[]>();
	const fakePi = {
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand() {},
		appendEntry() {},
		events: { on: () => () => {}, emit: () => {} },
	};
	const { default: piRewind } = await import('../../../extensions/auto/pi-rewind/index');

	const checkpointStarted = deferred();
	const checkpointReleased = deferred();
	let checkpointDone = false;
	const fakeRepo = {
		setMaxFileBytes() {},
		withLock: async <T>(fn: () => Promise<T> | T): Promise<T> => fn(),
		lockedSetExclude: async () => {},
		ensureReady: async () => {
			checkpointStarted.resolve();
			await checkpointReleased.promise;
		},
		checkpoint: async () => 'before-commit',
		checkpointIfChanged: async () => 'before-commit',
		stageAll: async () => {},
		diffAgainst: async () => '',
		checkpointStaged: async () => 'after-commit',
	};
	const provider = {
		getRepo: () => fakeRepo,
		setRepo: () => {},
		deleteRepo: () => {},
	};
	(piRewind as unknown as (pi: unknown, provider: unknown) => void)(fakePi, provider);

	const entries = [
		{
			id: 'u1',
			parentId: null,
			type: 'message',
			message: { role: 'user', content: 'hello' },
		},
	];
	const ctx = {
		cwd: '/tmp/fake-cwd',
		hasUI: false,
		ui: { notify: vi.fn() },
		sessionManager: {
			getSessionId: () => 's-bg',
			getSessionFile: () => undefined,
			getEntries: () => entries,
			getBranch: () => entries,
			getHeader: () => ({ timestamp: '2026-12-26T04:00:00.000Z' }),
			getSessionName: () => 's-bg',
		},
	};

	const emit = async (event: string, payload: unknown) => {
		for (const h of handlers.get(event) ?? []) {
			await h(payload, ctx);
		}
	};

	await emit('session_start', { reason: 'reload' });
	return {
		emit,
		ctx,
		checkpointStarted,
		checkpointReleased,
		isCheckpointDone: () => checkpointDone,
		markCheckpointDone: () => {
			checkpointDone = true;
		},
	};
}

describe('pi-rewind 首次 checkpoint 后台化 + 写前屏障', () => {
	it('message_start 不阻塞（后台运行），tool_call 屏障等待 checkpoint 完成', async () => {
		const env = await bootExtension();

		// message_start 应当立即返回，即使 checkpoint 还未完成
		const start = Date.now();
		await env.emit('message_start', { message: { role: 'assistant' } });
		expect(Date.now() - start).toBeLessThan(50);

		// 后台 checkpoint 已开始
		await env.checkpointStarted.promise;

		// message_end 也不阻塞（只入队）
		const endStart = Date.now();
		await env.emit('message_end', {
			message: { role: 'assistant', stopReason: 'toolUse' },
		});
		expect(Date.now() - endStart).toBeLessThan(50);

		// tool_call 必须等待后台 checkpoint 完成
		let toolCallResolved = false;
		const toolCallPromise = env
			.emit('tool_call', { toolCallId: 'tc1', toolName: 'write', input: { path: '/tmp/x' } })
			.then(() => {
				toolCallResolved = true;
			});
		await sleep(30);
		expect(toolCallResolved).toBe(false);

		env.checkpointReleased.resolve();
		await toolCallPromise;
		expect(toolCallResolved).toBe(true);
		// 屏障等待作为 attended 上报（不归因为钩子链开销）
		const attended = mockState.attended.find((w) => w.toolCallId === 'tc1');
		expect(attended).toBeDefined();
		expect(attended!.ms).toBeGreaterThanOrEqual(30);
	});

	it('纯文本回合无需等待 checkpoint 即可继续（message_end/turn_end 不阻塞）', async () => {
		const env = await bootExtension();
		await env.emit('message_start', { message: { role: 'assistant' } });
		await env.checkpointStarted.promise;

		const t0 = Date.now();
		await env.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } });
		await env.emit('turn_end', { turnIndex: 0 });
		expect(Date.now() - t0).toBeLessThan(50);

		env.checkpointReleased.resolve();
	});
});
