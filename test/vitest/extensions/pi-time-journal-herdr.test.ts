/**
 * herdr 接入（票 04）
 *
 * 用本地 unix socket 假装 herdr server（newline-delimited JSON、一请求一连接、
 * 除 subscribe 外回完即关），验证：订阅 → 事件归一化 → 只报焦点边沿 →
 * 订阅被拒时降到轮询 → 没有 socket 时快速判定 absent（不阻塞 pi）。
 */
import { describe, it, expect, afterEach } from 'vitest';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
	interpretEvent,
	pickPaneId,
	resolveSocketPath,
	startHerdr,
	type HerdrSignal,
	type HerdrTier,
} from '../../../extensions/observability/pi-time-journal/collect/herdr.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

function tmpSocketPath(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitj-herdr-'));
	cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
	return path.join(dir, 'herdr.sock');
}

interface FakeOptions {
	rejectSubscribe?: boolean;
	panes?: Array<Record<string, unknown>>;
	onSubscribe?: (push: (obj: unknown) => void) => void;
}

function fakeServer(sockPath: string, opts: FakeOptions = {}) {
	const panes = opts.panes ?? [{ pane_id: 'w1:p1', focused: true, cwd: '/repo' }];
	const server = net.createServer((sock) => {
		let buf = '';
		sock.on('data', (chunk) => {
			buf += chunk.toString();
			let idx = buf.indexOf('\n');
			while (idx >= 0) {
				const line = buf.slice(0, idx);
				buf = buf.slice(idx + 1);
				idx = buf.indexOf('\n');
				let req: { id?: string; method?: string; params?: unknown };
				try {
					req = JSON.parse(line);
				} catch {
					continue;
				}
				const send = (obj: unknown) => sock.write(`${JSON.stringify(obj)}\n`);
				if (req.method === 'session.snapshot') {
					send({ id: req.id, result: { snapshot: { panes } } });
					sock.end();
				} else if (req.method === 'events.subscribe') {
					if (opts.rejectSubscribe) {
						send({ id: req.id, error: { code: 'unsupported', message: 'nope' } });
						sock.end();
					} else {
						send({ id: req.id, result: {} });
						opts.onSubscribe?.(send);
					}
				}
			}
		});
		sock.on('error', () => {});
	});
	server.listen(sockPath);
	cleanups.push(() => {
		server.close();
	});
	return server;
}

async function waitFor(predicate: () => boolean, ms = 2000): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < ms) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error('waitFor timeout');
}

describe('resolveSocketPath', () => {
	it('HERDR_SOCKET_PATH 优先，其次具名会话，最后默认路径', () => {
		expect(
			resolveSocketPath({ HERDR_SOCKET_PATH: '/x/s.sock' } as NodeJS.ProcessEnv, '/h'),
		).toBe('/x/s.sock');
		expect(resolveSocketPath({ HERDR_SESSION: 'work' } as NodeJS.ProcessEnv, '/h')).toBe(
			'/h/.config/herdr/sessions/work/herdr.sock',
		);
		expect(resolveSocketPath({} as NodeJS.ProcessEnv, '/h')).toBe(
			'/h/.config/herdr/herdr.sock',
		);
	});
});

describe('pickPaneId', () => {
	const panes = [
		{ pane_id: 'a', cwd: '/repo', focused: false, agent_session: { value: '/s/1.jsonl' } },
		{ pane_id: 'b', cwd: '/repo', focused: true, agent_session: { value: '/s/2.jsonl' } },
	];

	it('显式 paneId 优先', () => {
		expect(pickPaneId(panes, { paneId: 'a' })).toBe('a');
	});
	it('会话文件次之', () => {
		expect(pickPaneId(panes, { sessionFile: '/s/2.jsonl' })).toBe('b');
	});
	it('最后退回"焦点 + 同 cwd"', () => {
		expect(pickPaneId(panes, { cwd: '/repo' })).toBe('b');
	});
	it('认不出来时返回 undefined', () => {
		expect(pickPaneId([], { cwd: '/repo' })).toBeUndefined();
	});
});

describe('interpretEvent', () => {
	it('焦点：别的 pane 也算"我离开了"，自己的 pane 才算"我在"', () => {
		expect(interpretEvent({ event: 'pane.focused', data: { pane_id: 'x' } }, 'me')).toEqual({
			kind: 'focus',
			on: false,
		});
		expect(interpretEvent({ event: 'pane.focused', data: { pane_id: 'me' } }, 'me')).toEqual({
			kind: 'focus',
			on: true,
		});
	});

	it('滚动只认自己的 pane，并抽出 offset_from_bottom', () => {
		expect(
			interpretEvent(
				{
					event: 'pane.scroll_changed',
					data: { pane_id: 'me', scroll: { offset_from_bottom: 12 } },
				},
				'me',
			),
		).toEqual({ kind: 'scroll', offsetFromBottom: 12 });
		expect(
			interpretEvent(
				{ event: 'pane.scroll_changed', data: { pane_id: 'other', scroll: {} } },
				'me',
			),
		).toBeNull();
	});

	it('agent 状态只认自己的 pane', () => {
		expect(
			interpretEvent(
				{ event: 'pane.agent_status_changed', data: { pane_id: 'me', status: 'blocked' } },
				'me',
			),
		).toEqual({ kind: 'agent_status', status: 'blocked' });
	});

	it('未知事件返回 null（封闭集）', () => {
		expect(interpretEvent({ event: 'layout.updated', data: {} }, 'me')).toBeNull();
	});
});

describe('startHerdr', () => {
	it('订阅成功：焦点只报边沿、滚动 >0 才算、agent 状态透传', async () => {
		const sockPath = tmpSocketPath();
		const focus: boolean[] = [];
		const scrolls: number[] = [];
		const statuses: string[] = [];
		const tiers: HerdrTier[] = [];
		let push: (o: unknown) => void = () => {};

		fakeServer(sockPath, {
			panes: [{ pane_id: 'me', focused: true, cwd: '/repo' }],
			onSubscribe: (send) => {
				push = send;
			},
		});

		const client = startHerdr({
			socketPath: sockPath,
			paneId: 'me',
			handlers: {
				onFocus: (on) => focus.push(on),
				onScroll: (o) => scrolls.push(o),
				onAgentStatus: (s) => statuses.push(s),
				onTier: (t) => tiers.push(t),
			},
		});
		cleanups.push(() => client.stop());

		await waitFor(() => tiers.includes('subscribed'));
		push({ event: 'pane.focused', data: { pane_id: 'me' } }); // 无变化 → 不报
		push({ event: 'pane.focused', data: { pane_id: 'other' } }); // 离开 → false
		push({ event: 'pane.focused', data: { pane_id: 'me' } }); // 回来 → true
		push({
			event: 'pane.scroll_changed',
			data: { pane_id: 'me', scroll: { offset_from_bottom: 0 } },
		});
		push({
			event: 'pane.scroll_changed',
			data: { pane_id: 'me', scroll: { offset_from_bottom: 7 } },
		});
		push({ event: 'pane.agent_status_changed', data: { pane_id: 'me', status: 'working' } });

		await waitFor(() => statuses.length === 1);
		expect(focus).toEqual([false, true]);
		expect(scrolls).toEqual([7]);
		expect(statuses).toEqual(['working']);
		expect(client.tier()).toBe('subscribed');
	});

	it('订阅被拒 → 降级为轮询，焦点仍能通过 snapshot 更新', async () => {
		const sockPath = tmpSocketPath();
		const tiers: HerdrTier[] = [];
		const focus: boolean[] = [];
		// 初始不聚焦 → 轮询期间把它改成聚焦，应产生一次 true 的边沿
		const panes: Array<Record<string, unknown>> = [
			{ pane_id: 'me', focused: false, cwd: '/repo' },
		];
		fakeServer(sockPath, { rejectSubscribe: true, panes });

		const client = startHerdr({
			socketPath: sockPath,
			paneId: 'me',
			pollIntervalMs: 50,
			handlers: {
				onFocus: (on) => focus.push(on),
				onScroll: () => {},
				onAgentStatus: () => {},
				onTier: (t) => tiers.push(t),
			},
		});
		cleanups.push(() => client.stop());

		await waitFor(() => tiers.includes('polling'));
		panes[0].focused = true;
		await waitFor(() => focus.includes(true));
		expect(focus).toEqual([true]);
		expect(client.tier()).toBe('polling');
	});

	it('订阅超时（server 收了连接但不 ack）→ 降级为轮询', async () => {
		const sockPath = tmpSocketPath();
		// 收下连接、读完请求，但**永不应答**：模拟 server 挂起
		const server = net.createServer((sock) => {
			sock.on('data', () => {});
			sock.on('error', () => {});
		});
		server.listen(sockPath);
		cleanups.push(() => server.close());

		const tiers: HerdrTier[] = [];
		const client = startHerdr({
			socketPath: sockPath,
			paneId: 'me',
			connectTimeoutMs: 60,
			pollIntervalMs: 60,
			handlers: {
				onFocus: () => {},
				onScroll: () => {},
				onAgentStatus: () => {},
				onTier: (t) => tiers.push(t),
			},
		});
		cleanups.push(() => client.stop());

		// bootstrap 的 snapshot 也会超时 → absent；若 bootstrap 成功但 ack 超时 → polling。
		// 本用例断言"不会卡住"：无论落到哪一档，都必须在有限时间内给出确定档位。
		await waitFor(() => tiers.includes('polling') || tiers.includes('absent'), 3000);
		expect(['polling', 'absent']).toContain(client.tier());
	});

	it('订阅流断开 → 带退避重订阅（不是一次断连就永久降级轮询）', async () => {
		const sockPath = tmpSocketPath();
		let connects = 0;
		let dropFirst = true;
		const server = net.createServer((sock) => {
			connects++;
			let buf = '';
			sock.on('data', (chunk) => {
				buf += chunk.toString();
				let idx = buf.indexOf('\n');
				while (idx >= 0) {
					const line = buf.slice(0, idx);
					buf = buf.slice(idx + 1);
					idx = buf.indexOf('\n');
					let req: { id?: string; method?: string };
					try {
						req = JSON.parse(line);
					} catch {
						continue;
					}
					const send = (obj: unknown) => sock.write(`${JSON.stringify(obj)}\n`);
					if (req.method === 'session.snapshot') {
						send({
							id: req.id,
							result: {
								snapshot: {
									panes: [
										{
											pane_id: 'w1:p1',
											focused: true,
											cwd: '/repo',
											agent_status: 'working',
										},
									],
								},
							},
						});
						sock.end();
					} else if (req.method === 'events.subscribe') {
						send({ id: req.id, result: {} });
						// 第一次订阅后立刻断开连接 → 触发重订阅路径
						if (dropFirst) {
							dropFirst = false;
							setTimeout(() => sock.destroy(), 20);
						}
					}
				}
			});
			sock.on('error', () => {});
		});
		server.listen(sockPath);
		cleanups.push(() => server.close());

		const tiers: HerdrTier[] = [];
		const statuses: string[] = [];
		const client = startHerdr({
			socketPath: sockPath,
			paneId: 'w1:p1',
			pollIntervalMs: 5_000,
			handlers: {
				onFocus: () => {},
				onScroll: () => {},
				onAgentStatus: (st) => statuses.push(st),
				onTier: (t) => tiers.push(t),
			},
		});
		cleanups.push(() => client.stop());

		await waitFor(() => connects >= 2 && client.tier() === 'subscribed', 4000);
		expect(connects).toBeGreaterThanOrEqual(2); // 重订阅发生了
		expect(client.tier()).toBe('subscribed'); // 而不是停在 polling
		// 重订阅后用 snapshot 补回 agent 状态
		await waitFor(() => statuses.includes('working'), 2000);
		expect(statuses).toContain('working');
	});

	it('没有 socket → 快速判定 absent（不抛、不阻塞）', async () => {
		const sockPath = path.join(os.tmpdir(), `pitj-missing-${Date.now()}.sock`);
		const tiers: HerdrTier[] = [];
		const client = startHerdr({
			socketPath: sockPath,
			paneId: 'me',
			handlers: {
				onFocus: () => {},
				onScroll: () => {},
				onAgentStatus: () => {},
				onTier: (t) => tiers.push(t),
			},
		});
		cleanups.push(() => client.stop());
		await waitFor(() => tiers.includes('absent'));
		expect(client.tier()).toBe('absent');
	});
});
