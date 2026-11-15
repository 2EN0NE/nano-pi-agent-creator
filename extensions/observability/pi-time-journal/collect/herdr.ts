/**
 * herdr 看板信号（ADR-0113 D6）。
 *
 * 接入深度：`events.subscribe` 为主 → 断开/`events_lost` 重建 + snapshot 恢复 →
 * 10s snapshot 轮询 → 纯 pi 信号。每档转换都回调，由调用方写日志/状态栏。
 *
 * 线上协议（实测，见 `.scratch/pi-time-journal/research/04-herdr-integration-depth.md`）：
 * newline-delimited JSON、**无鉴权**、无强制握手；**除 subscribe 外一请求一连接**；
 * 事件帧形如 `{"event":"pane.focused","data":{...}}`。
 */

import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';

export type HerdrTier = 'subscribed' | 'polling' | 'absent';

export interface HerdrHandlers {
	/** 焦点是否落在本 pane（只报边沿）。 */
	onFocus(on: boolean): void;
	/** 本 pane 的滚动位置（`offset_from_bottom`）。 */
	onScroll(offsetFromBottom: number): void;
	/** 本 pane 的 agent 生命周期状态（idle/working/blocked/done）。 */
	onAgentStatus(status: string): void;
	onTier(tier: HerdrTier, reason: string): void;
}

/** 连续重订阅失败上限：超过才降级为 10s 快照轮询。 */
const MAX_RESUBSCRIBE_ATTEMPTS = 5;

export interface HerdrOptions {
	handlers: HerdrHandlers;
	env?: NodeJS.ProcessEnv;
	home?: string;
	socketPath?: string;
	paneId?: string;
	/** 当前 pi 会话文件（用于从 snapshot 反查自己的 pane）。 */
	sessionFile?: string;
	connectTimeoutMs?: number;
	pollIntervalMs?: number;
}

export interface HerdrClient {
	stop(): void;
	tier(): HerdrTier;
}

const DEFAULT_CONNECT_TIMEOUT = 5000;
const DEFAULT_POLL_MS = 10_000;

export function resolveSocketPath(env: NodeJS.ProcessEnv = process.env, home?: string): string {
	if (env.HERDR_SOCKET_PATH) return env.HERDR_SOCKET_PATH;
	const h = home ?? env.HOME ?? process.env.HOME ?? '';
	const session = env.HERDR_SESSION;
	if (session) return path.join(h, '.config', 'herdr', 'sessions', session, 'herdr.sock');
	return path.join(h, '.config', 'herdr', 'herdr.sock');
}

interface SnapshotPane {
	pane_id?: string;
	focused?: boolean;
	cwd?: string;
	/** herdr 的 agent 生命周期状态（`idle`/`working`/…）；老版本可能没有。 */
	agent_status?: string;
	agent_session?: { value?: string };
}

/** 从 snapshot 里认出"我自己"：显式 paneId → 会话文件 → 焦点 + 同 cwd。 */
export function pickPaneId(
	panes: readonly SnapshotPane[],
	opts: { paneId?: string; sessionFile?: string; cwd?: string },
): string | undefined {
	if (opts.paneId) {
		const hit = panes.find((p) => p.pane_id === opts.paneId);
		if (hit) return hit.pane_id;
	}
	if (opts.sessionFile) {
		const hit = panes.find((p) => p.agent_session?.value === opts.sessionFile);
		if (hit?.pane_id) return hit.pane_id;
	}
	const focused = panes.find((p) => p.focused && (!opts.cwd || p.cwd === opts.cwd));
	return focused?.pane_id;
}

export type HerdrSignal =
	| { kind: 'focus'; on: boolean }
	| { kind: 'scroll'; offsetFromBottom: number }
	| { kind: 'agent_status'; status: string };

/** 事件帧 → 归一化信号（只保留与本 pane 相关的）。 */
export function interpretEvent(
	msg: { event?: string; data?: Record<string, unknown> },
	paneId: string | undefined,
): HerdrSignal | null {
	const event = msg.event;
	const data = msg.data ?? {};
	if (!event) return null;
	if (event === 'pane.focused') {
		if (data.pane_id !== paneId) return { kind: 'focus', on: false };
		return { kind: 'focus', on: true };
	}
	if (event === 'pane.scroll_changed') {
		if (data.pane_id !== paneId) return null;
		const scroll = data.scroll as { offset_from_bottom?: number } | undefined;
		const offset =
			typeof scroll?.offset_from_bottom === 'number' ? scroll.offset_from_bottom : 0;
		return { kind: 'scroll', offsetFromBottom: offset };
	}
	if (event === 'pane.agent_status_changed') {
		if (data.pane_id !== paneId) return null;
		const status = typeof data.status === 'string' ? data.status : '';
		return status ? { kind: 'agent_status', status } : null;
	}
	return null;
}

function writeRequest(sock: net.Socket, id: string, method: string, params: unknown): void {
	sock.write(`${JSON.stringify({ id, method, params })}\n`);
}

export function startHerdr(opts: HerdrOptions): HerdrClient {
	const env = opts.env ?? process.env;
	const socketPath = opts.socketPath ?? resolveSocketPath(env, opts.home);
	const timeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT;
	const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_MS;
	const h = opts.handlers;

	let stopped = false;
	let tier: HerdrTier = 'absent';
	let tierAnnounced = false;
	let paneId = opts.paneId ?? env.HERDR_PANE_ID;
	let focused = false;
	let sub: net.Socket | null = null;
	let pollTimer: NodeJS.Timeout | null = null;
	let pollBusy = false;

	const setTier = (next: HerdrTier, reason: string): void => {
		if (tierAnnounced && tier === next) return;
		tier = next;
		tierAnnounced = true;
		h.onTier(next, reason);
	};

	const oneShot = (method: string, params: unknown): Promise<Record<string, unknown>> =>
		new Promise((resolve, reject) => {
			const sock = net.connect(socketPath);
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				sock.destroy();
				reject(new Error(`${method} timeout`));
			}, timeoutMs);
			timer.unref?.();
			const rl = createInterface({ input: sock, crlfDelay: Infinity });
			rl.on('error', () => {});
			rl.on('line', (line) => {
				if (settled) return;
				let msg: Record<string, unknown>;
				try {
					msg = JSON.parse(line) as Record<string, unknown>;
				} catch {
					return;
				}
				settled = true;
				clearTimeout(timer);
				sock.destroy();
				if (msg.error) reject(new Error(JSON.stringify(msg.error)));
				else resolve(msg);
			});
			sock.on('error', (err) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(err);
			});
			sock.on('connect', () => writeRequest(sock, `${method}_1`, method, params));
		});

	const applySignal = (signal: HerdrSignal | null): void => {
		if (!signal) return;
		if (signal.kind === 'focus') {
			if (signal.on === focused) return; // 只报边沿
			focused = signal.on;
			h.onFocus(signal.on);
			return;
		}
		if (signal.kind === 'scroll') {
			if (signal.offsetFromBottom > 0) h.onScroll(signal.offsetFromBottom);
			return;
		}
		h.onAgentStatus(signal.status);
	};

	const stopSubscription = (): void => {
		if (!sub) return;
		sub.removeAllListeners();
		sub.destroy();
		sub = null;
	};

	/** 连续重订阅失败次数（成功 ack 后清零）；达上限才降级为轮询。 */
	let resubscribeAttempts = 0;
	let resubscribeTimer: NodeJS.Timeout | null = null;

	/** 退避重订阅：0.5s → 1s → 2s → 4s → 8s（封顶 8s）；超上限降级轮询。 */
	const scheduleResubscribe = (reason: string): void => {
		if (stopped) return;
		stopSubscription();
		if (resubscribeAttempts >= MAX_RESUBSCRIBE_ATTEMPTS) {
			startPolling(`resubscribe gave up (${reason})`);
			return;
		}
		const delay = Math.min(500 * 2 ** resubscribeAttempts, 8000);
		resubscribeAttempts++;
		setTier('polling', `resubscribe in ${delay}ms (${reason})`);
		if (resubscribeTimer) return;
		resubscribeTimer = setTimeout(() => {
			resubscribeTimer = null;
			subscribe();
		}, delay);
		resubscribeTimer.unref?.();
	};

	/** 重订阅成功后的状态补齐：订阅只推进沿，断连窗口里的状态要靠快照拿回。 */
	const resyncFromSnapshot = async (): Promise<void> => {
		try {
			const msg = await oneShot('session.snapshot', {});
			const panes =
				(msg.result as { snapshot?: { panes?: SnapshotPane[] } })?.snapshot?.panes ?? [];
			if (!paneId) paneId = pickPaneId(panes, { sessionFile: opts.sessionFile });
			const me = panes.find((p) => p.pane_id === paneId);
			if (!me) return;
			applySignal({ kind: 'focus', on: me.focused === true });
			if (typeof me.agent_status === 'string') {
				applySignal({ kind: 'agent_status', status: me.agent_status });
			}
		} catch (err) {
			// 补状态失败不影响订阅本身（下一条边沿仍会被推）
			setTier('subscribed', `resync failed: ${String(err)}`);
		}
	};

	const startPolling = (reason: string): void => {
		if (stopped) return;
		setTier('polling', reason);
		stopSubscription();
		if (pollTimer) return;
		pollTimer = setInterval(async () => {
			if (stopped || pollBusy) return;
			pollBusy = true;
			try {
				const msg = await oneShot('session.snapshot', {});
				const snapshot = (msg.result as { snapshot?: { panes?: SnapshotPane[] } })
					?.snapshot;
				const panes = snapshot?.panes ?? [];
				if (!paneId) paneId = pickPaneId(panes, { sessionFile: opts.sessionFile });
				const me = panes.find((p) => p.pane_id === paneId);
				if (!me) return;
				applySignal({ kind: 'focus', on: me.focused === true });
				// 轮询路径也要恢复 agent 生命周期：否则降级后 agent_status 永远缺失
				if (typeof me.agent_status === 'string') {
					applySignal({ kind: 'agent_status', status: me.agent_status });
				}
			} catch (err) {
				if (stopped) return;
				setTier('absent', `poll failed: ${String(err)}`);
				if (pollTimer) {
					clearInterval(pollTimer);
					pollTimer = null;
				}
			} finally {
				pollBusy = false;
			}
		}, pollMs);
		pollTimer.unref?.();
	};

	const subscribe = (): void => {
		if (stopped) return;
		const sock = net.connect(socketPath);
		sub = sock;
		let acked = false;
		const timer = setTimeout(() => {
			if (acked) return;
			sock.destroy();
			scheduleResubscribe('subscribe timeout');
		}, timeoutMs);
		timer.unref?.();
		const rl = createInterface({ input: sock, crlfDelay: Infinity });
		rl.on('error', () => {});

		rl.on('line', (line) => {
			let msg: Record<string, unknown>;
			try {
				msg = JSON.parse(line) as Record<string, unknown>;
			} catch {
				return;
			}
			if (!acked) {
				if (msg.error) {
					clearTimeout(timer);
					startPolling(`subscribe rejected: ${JSON.stringify(msg.error)}`);
					return;
				}
				acked = true;
				clearTimeout(timer);
				resubscribeAttempts = 0;
				if (pollTimer) {
					clearInterval(pollTimer);
					pollTimer = null;
				}
				setTier('subscribed', 'events.subscribe ack');
				// 断连期间丢掉的状态用一次 snapshot 补回（订阅只推进沿）
				void resyncFromSnapshot();
				return;
			}
			if (msg.error) {
				// `events_lost` 等：**重建订阅**（不是直接降级轮询——一次瞬时断连不该永久降级）
				scheduleResubscribe(`event stream error: ${JSON.stringify(msg.error)}`);
				return;
			}
			applySignal(
				interpretEvent(msg as { event?: string; data?: Record<string, unknown> }, paneId),
			);
		});

		sock.on('error', (err) => {
			if (stopped || !acked) {
				if (!stopped) scheduleResubscribe(`subscribe error: ${String(err)}`);
				return;
			}
			scheduleResubscribe(`stream error: ${String(err)}`);
		});
		sock.on('close', () => {
			if (stopped) return;
			scheduleResubscribe('subscribe closed');
		});
		sock.on('connect', () => {
			const subscriptions: Array<Record<string, unknown>> = [{ type: 'pane.focused' }];
			if (paneId) {
				subscriptions.push({ type: 'pane.scroll_changed', pane_id: paneId });
				subscriptions.push({ type: 'pane.agent_status_changed', pane_id: paneId });
			}
			writeRequest(sock, 'subscribe_1', 'events.subscribe', { subscriptions });
		});
	};

	// bootstrap：先 snapshot 一次拿 paneId（拿不到就仍可订阅全局焦点）
	void (async () => {
		try {
			const msg = await oneShot('session.snapshot', {});
			const snapshot = (msg.result as { snapshot?: { panes?: SnapshotPane[] } })?.snapshot;
			const panes = snapshot?.panes ?? [];
			paneId = pickPaneId(panes, { paneId, sessionFile: opts.sessionFile });
			const me = panes.find((p) => p.pane_id === paneId);
			if (me) focused = me.focused === true;
		} catch (err) {
			// herdr 未运行/未安装：直接降级为 absent（不阻塞 pi）
			setTier('absent', `snapshot failed: ${String(err)}`);
			return;
		}
		if (stopped) return;
		subscribe();
	})();

	return {
		tier: () => tier,
		stop: () => {
			stopped = true;
			stopSubscription();
			if (resubscribeTimer) {
				clearTimeout(resubscribeTimer);
				resubscribeTimer = null;
			}
			if (pollTimer) {
				clearInterval(pollTimer);
				pollTimer = null;
			}
		},
	};
}
