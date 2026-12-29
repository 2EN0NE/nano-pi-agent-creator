/**
 * review — 会话忙竞态修复回归（pass 5 提示词被吞 + 收尾落点 busy 跳过返回主线）
 *
 * 线上事故（worktree tool 会话 01a2b2d7）：
 *   修复轮结束 → 循环立即发起下一轮审查 → 此时会话刚结束 settle / 仍有自动续跑，
 *   `sendUserMessage` 被静默丢弃（`Review branch label deferred: session busy`）→
 *   15s 后误报「审查轮次未在超时时间内启动」；收尾时 `isIdle=false` 又让落点判定为 busy，
 *   跳过返回主线，报告落在旁支（主线上的旧总结因此「不可见」）。
 *
 * 断言口径：
 *   1. `waitForSessionIdle` 要求空闲稳定一小段窗口，瞬时空闲不算就绪；超时给出回调与日志；
 *   2. 修复轮后会话忙：循环等待空闲再发下一轮提示词并收敛，报告落在主线（祖先链仍含旧总结）；
 *   3. 提示词被吞一次：等会话空闲后重试送达并收敛；
 *   4. 提示词始终未送达：显式报错（不是 15s 超时误报）；
 *   5. 收尾撞上 busy：等待空闲后返回主线，报告写在主线，旧总结保留；
 *   6. `waitForPromptLanded` 的三种判据（新 user / pending / 超时）。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@zenone/pi-logger', () => {
	const push =
		(level: string) =>
		(...args: unknown[]) => {
			const g = globalThis as { __reviewLogs?: Array<{ level: string; args: unknown[] }> };
			(g.__reviewLogs ??= []).push({ level, args });
		};
	return {
		createLogger: () => ({
			debug: push('debug'),
			info: push('info'),
			warn: push('warn'),
			error: push('error'),
		}),
	};
});

interface Entry {
	id: string;
	parentId: string | null;
	type: string;
	customType?: string;
	data?: unknown;
	message?: { role?: string; content?: unknown; stopReason?: string; errorMessage?: string };
}

function getLogs(): Array<{ level: string; args: unknown[] }> {
	return (
		(globalThis as { __reviewLogs?: Array<{ level: string; args: unknown[] }> }).__reviewLogs ??
		[]
	);
}

function allLogText(): string {
	return getLogs()
		.map((l) => l.args.map(String).join(' '))
		.join('\n');
}

function blockingReplyText(): string {
	return ['## 结论', 'needs attention', '', '## 发现项', '- [P1] 未校验读取结果'].join('\n');
}

type Reply = { text: string; stopReason?: string; errorMessage?: string };

interface SendHelpers {
	appendUser: (text: string) => void;
	appendAssistant: (text: string, extra?: { stopReason?: string; errorMessage?: string }) => void;
}

interface HarnessOptions {
	sessionId: string;
	seedOldReport?: boolean;
	/** 自定义发送逻辑；缺省为「落 user 消息 + 按顺序取脚本化回复」 */
	sender?: (text: string, helpers: SendHelpers) => void;
	replies?: Reply[];
	isIdle?: () => boolean;
	onAfterSend?: (kind: 'review' | 'fix', text: string) => void;
	onWaitForIdle?: () => void;
	onAbort?: () => void;
	/** 模拟导航入口被并发压缩拒绝（返回错误文案即抛错） */
	navigateError?: (targetId: string) => string | undefined;
	/** 编辑器当前内容（缺省为空；用于模拟等待期间用户输入草稿） */
	getEditorText?: () => string;
}

async function createLoopHarness(opts: HarnessOptions) {
	const indexMod = await import('../../../extensions/verification/review/index.js');
	const entries: Entry[] = [];
	let leafId: string | null = null;
	const terminalInputListeners = new Set<(data: string) => unknown>();
	const getEntry = (id: string) => entries.find((e) => e.id === id);
	const session = {
		entries,
		getEntries: () => entries,
		getLeafId: () => leafId,
		setLeaf: (id: string | null) => {
			leafId = id;
		},
		getEntry,
		getBranch: () => {
			const path: Entry[] = [];
			let cur = leafId ? getEntry(leafId) : undefined;
			while (cur) {
				path.unshift(cur);
				cur = cur.parentId ? getEntry(cur.parentId) : undefined;
			}
			return path;
		},
		getSessionId: () => opts.sessionId,
		getLabel: () => undefined,
		append: (entry: Entry) => {
			entries.push(entry);
			leafId = entry.id;
		},
		nextId: () => `e${entries.length + 1}`,
	};

	const handlers: Record<string, Array<(...a: any[]) => unknown>> = {};
	const commands: Record<string, { handler: (args: string, ctx: any) => Promise<void> }> = {};
	const prompts: Array<{ text: string; at: number }> = [];
	const notifications: Array<{ message: string; type?: string }> = [];
	const statusHistory: Array<string | undefined> = [];
	const statusBar = new Map<string, string | undefined>();
	const navigations: Array<{ targetId: string; options?: unknown }> = [];

	const appendUser = (text: string) => {
		session.append({
			id: session.nextId(),
			parentId: session.getLeafId(),
			type: 'message',
			message: { role: 'user', content: text },
		});
	};
	const appendAssistant = (
		text: string,
		extra: { stopReason?: string; errorMessage?: string } = {},
	) => {
		session.append({
			id: session.nextId(),
			parentId: session.getLeafId(),
			type: 'message',
			message: {
				role: 'assistant',
				content: [{ type: 'text', text }],
				...(extra.stopReason ? { stopReason: extra.stopReason } : {}),
				...(extra.errorMessage ? { errorMessage: extra.errorMessage } : {}),
			},
		});
	};

	const replies: Reply[] = opts.replies ?? [
		{ text: blockingReplyText() },
		{ text: '已修复 P1。' },
		{ text: '## 结论\ncorrect' },
	];
	let replyIdx = 0;

	let ctx: any;
	const emitSessionTree = () => {
		for (const h of handlers.session_tree ?? []) h({}, ctx);
	};

	const pi: any = {
		on(event: string, handler: (...a: any[]) => unknown) {
			(handlers[event] ??= []).push(handler);
		},
		events: (() => {
			const listeners = new Map<string, Array<(data: unknown) => void>>();
			return {
				on(channel: string, handler: (data: unknown) => void) {
					const list = listeners.get(channel) ?? [];
					list.push(handler);
					listeners.set(channel, list);
					return () => {};
				},
				emit(channel: string, data: unknown) {
					for (const h of listeners.get(channel) ?? []) h(data);
				},
			};
		})(),
		registerCommand(name: string, def: { handler: (args: string, ctx: any) => Promise<void> }) {
			commands[name] = def;
		},
		registerEntryRenderer() {},
		appendEntry(customType: string, data: unknown) {
			session.append({
				id: session.nextId(),
				parentId: session.getLeafId(),
				type: 'custom',
				customType,
				data,
			});
		},
		setLabel() {},
		sendUserMessage(text: string) {
			prompts.push({ text, at: Date.now() });
			const kind = text.includes('<review-report>') ? 'fix' : 'review';
			if (opts.sender) {
				opts.sender(text, { appendUser, appendAssistant });
			} else {
				appendUser(text);
				const reply = replies[replyIdx++] ?? { text: '## 结论\ncorrect' };
				appendAssistant(reply.text, reply);
			}
			opts.onAfterSend?.(kind, text);
		},
		async exec(_cmd: string, args: string[]) {
			const key = args.join(' ');
			if (key === 'rev-parse --git-dir') return { code: 0, stdout: '.git\n', stderr: '' };
			if (key === 'branch --show-current') return { code: 0, stdout: 'main\n', stderr: '' };
			if (key === 'rev-parse HEAD') return { code: 0, stdout: 'sha-1\n', stderr: '' };
			return { code: 0, stdout: '', stderr: '' };
		},
	};

	ctx = {
		hasUI: true,
		mode: 'tui',
		cwd: process.cwd(),
		sessionManager: session,
		isIdle: opts.isIdle ?? (() => true),
		hasPendingMessages: () => false,
		waitForIdle: async () => {
			opts.onWaitForIdle?.();
		},
		abort: () => {
			opts.onAbort?.();
		},
		navigateTree: async (targetId: string, options?: unknown) => {
			const navErr = opts.navigateError?.(targetId);
			if (navErr) throw new Error(navErr);
			const entry = session.getEntry(targetId);
			if (!entry) throw new Error(`Entry ${targetId} not found`);
			const newLeaf =
				entry.type === 'message' && entry.message?.role === 'user'
					? (entry.parentId ?? null)
					: targetId;
			session.setLeaf(newLeaf);
			navigations.push({ targetId, options });
			emitSessionTree();
			return { cancelled: false };
		},
		ui: {
			notify(message: string, type?: string) {
				notifications.push({ message, type });
			},
			setStatus(key: string, text: string | undefined) {
				statusHistory.push(text);
				if (text === undefined) statusBar.delete(key);
				else statusBar.set(key, text);
			},
			setWidget() {},
			setEditorText() {},
			getEditorText: () => opts.getEditorText?.() ?? '',
			onTerminalInput(handler: (data: string) => unknown) {
				terminalInputListeners.add(handler);
				return () => {
					terminalInputListeners.delete(handler);
				};
			},
		},
	};

	indexMod.default(pi);

	// 种子会话：hello / world / 循环设置（分支修复）
	session.append({
		id: session.nextId(),
		parentId: null,
		type: 'message',
		message: { role: 'user', content: 'hello' },
	});
	session.append({
		id: session.nextId(),
		parentId: session.getLeafId(),
		type: 'message',
		message: { role: 'assistant', content: [{ type: 'text', text: 'world' }] },
	});
	session.append({
		id: session.nextId(),
		parentId: session.getLeafId(),
		type: 'custom',
		customType: 'review-settings',
		data: {
			lastProfileId: 'code-review',
			profiles: {
				'code-review': { loopFixingMode: 'branch', loopFixingModeExplicit: true },
			},
		},
	});
	let originId = session.getLeafId()!;
	let oldReportId: string | undefined;
	if (opts.seedOldReport) {
		oldReportId = session.nextId();
		session.append({
			id: oldReportId,
			parentId: session.getLeafId(),
			type: 'custom',
			customType: 'review-loop-report',
			data: {
				profileId: 'code-review',
				mode: 'branch',
				outcome: 'converged',
				passesUsed: 1,
				maxPasses: 5,
				passes: [],
				remaining: [],
				targetDegrades: [],
				branchLabels: [],
			},
		});
		originId = session.getLeafId()!;
	}

	for (const h of handlers.session_start ?? []) await h({ reason: 'startup' }, ctx);

	return {
		session,
		ctx,
		piEvents: pi.events as {
			emit: (channel: string, data: unknown) => void;
			on: (channel: string, handler: (data: unknown) => void) => () => void;
		},
		prompts,
		notifications,
		statusHistory,
		statusBar,
		navigations,
		originId,
		oldReportId,
		emitEvent(event: string, payload: unknown = {}) {
			for (const h of handlers[event] ?? []) h(payload, ctx);
		},
		emitTerminalInput(data: string) {
			for (const listener of [...terminalInputListeners]) listener(data);
		},
		async runReview(args = 'uncommitted') {
			await commands['review']!.handler(args, ctx);
		},
		getReports() {
			return entries.filter(
				(e) => e.type === 'custom' && e.customType === 'review-loop-report',
			);
		},
		ancestorsOf(entry: Entry): Set<string> {
			const ancestors = new Set<string>();
			let cur = entry.parentId ? getEntry(entry.parentId) : undefined;
			while (cur) {
				ancestors.add(cur.id);
				cur = cur.parentId ? getEntry(cur.parentId) : undefined;
			}
			return ancestors;
		},
	};
}

describe('waitForSessionIdle / waitForPromptLanded 原语', () => {
	it('要求空闲稳定窗口：瞬时空闲不算就绪，busy 后重新稳定才算', async () => {
		const turn = await import('../../../extensions/verification/review/turn.js');
		const t0 = Date.now();
		const ctx: any = {
			isIdle: () => {
				const t = Date.now() - t0;
				return t < 40 || t >= 120;
			},
			hasPendingMessages: () => false,
		};
		let started = 0;
		let ended = 0;
		const res = await turn.waitForSessionIdle(ctx, {
			pollMs: 10,
			stableMs: 60,
			timeoutMs: 2000,
			logLabel: 'unit-stable',
			onWaitStart: () => {
				started++;
			},
			onWaitEnd: () => {
				ended++;
			},
		});
		expect(res.waited).toBe(true);
		expect(res.timedOut).toBe(false);
		expect(res.elapsedMs).toBeGreaterThanOrEqual(150);
		expect(started).toBe(1);
		expect(ended).toBe(1);
		const logs = allLogText();
		expect(logs).toContain('Waiting for session to become idle before continuing');
		expect(logs).toContain('Session idle again; continuing');
	});

	it('等待会话空闲超时：返回 timedOut 并调用回调', async () => {
		const turn = await import('../../../extensions/verification/review/turn.js');
		const ctx: any = { isIdle: () => false, hasPendingMessages: () => false };
		let started = 0;
		let ended = 0;
		const res = await turn.waitForSessionIdle(ctx, {
			pollMs: 10,
			stableMs: 20,
			timeoutMs: 80,
			onWaitStart: () => {
				started++;
			},
			onWaitEnd: (r) => {
				ended++;
				expect(r.timedOut).toBe(true);
			},
		});
		expect(res.waited).toBe(true);
		expect(res.timedOut).toBe(true);
		expect(started).toBe(1);
		expect(ended).toBe(1);
		expect(allLogText()).toContain('Waiting for session idle timed out');
	});

	it('探针抛错按「忙」处理（fail-closed）：不直接放行，超时返回 timedOut', async () => {
		const turn = await import('../../../extensions/verification/review/turn.js');
		const ctx: any = {
			isIdle: () => {
				throw new Error('stale extension context');
			},
			hasPendingMessages: () => false,
		};
		const res = await turn.waitForSessionIdle(ctx, {
			pollMs: 5,
			stableMs: 10,
			timeoutMs: 30,
		});
		expect(res.timedOut).toBe(true);
	});

	it('waitForPromptLanded：新 user 节点 / pending 都视为已送达，否则超时 false', async () => {
		const turn = await import('../../../extensions/verification/review/turn.js');
		const ctxIdle: any = { hasPendingMessages: () => false };
		expect(await turn.waitForPromptLanded(ctxIdle, () => 'u1', { timeoutMs: 50 })).toBe(true);
		const ctxPending: any = { hasPendingMessages: () => true };
		expect(await turn.waitForPromptLanded(ctxPending, () => undefined, { timeoutMs: 50 })).toBe(
			true,
		);
		const ctxNone: any = { hasPendingMessages: () => false };
		expect(
			await turn.waitForPromptLanded(ctxNone, () => undefined, { timeoutMs: 40, pollMs: 5 }),
		).toBe(false);
	});
});

describe('review 循环会话忙竞态修复', () => {
	const prevRetryDelays = process.env.PI_REVIEW_ERROR_RETRY_DELAYS_MS;

	beforeEach(async () => {
		// 既有落点忙用例只关注「最终报错回主线时撞上忙」，关闭同分支退避避免引入 90s 等待；
		// 同分支报错退避与原地重试行为由下方专用 describe 独立验证。
		process.env.PI_REVIEW_ERROR_RETRY_DELAYS_MS = 'off';
		(globalThis as { __reviewLogs?: unknown[] }).__reviewLogs = [];
		const compaction = await import('../../../extensions/verification/review/compaction.js');
		compaction.resetCompactionTracking();
	});

	afterEach(() => {
		if (prevRetryDelays === undefined) delete process.env.PI_REVIEW_ERROR_RETRY_DELAYS_MS;
		else process.env.PI_REVIEW_ERROR_RETRY_DELAYS_MS = prevRetryDelays;
	});

	it('修复轮后会话仍忙：等空闲再发下一轮提示词并收敛，报告落在主线（旧总结保留）', async () => {
		let busyUntil = 0;
		const h = await createLoopHarness({
			sessionId: 'busy-loop-session',
			seedOldReport: true,
			isIdle: () => Date.now() >= busyUntil,
			onAfterSend: (kind) => {
				if (kind === 'fix') busyUntil = Date.now() + 300;
			},
		});

		await h.runReview();

		const reports = h.getReports();
		expect(reports).toHaveLength(2); // 旧总结 + 新报告
		const newReport = reports[1]!;
		expect((newReport.data as { outcome?: string }).outcome).toBe('converged');
		// 报告落在主线：祖先链包含旧总结节点
		expect(h.ancestorsOf(newReport).has(h.oldReportId!)).toBe(true);
		expect(h.navigations.some((n) => n.targetId === h.originId)).toBe(true);
		// 第二轮审查提示词在忙窗口结束后才发出
		const reviewPrompts = h.prompts.filter((p) => !p.text.includes('<review-report>'));
		expect(reviewPrompts).toHaveLength(2);
		expect(reviewPrompts[1]!.at).toBeGreaterThanOrEqual(busyUntil);
		// 等待进度提示出现
		expect(
			h.statusHistory.some(
				(text) => typeof text === 'string' && text.includes('等待会话空闲'),
			),
		).toBe(true);
		expect(h.notifications.some((n) => n.message.includes('循环修复失败'))).toBe(false);
		const logs = allLogText();
		expect(logs).toContain('Waiting for session to become idle before continuing');
		expect(logs).toContain('Session idle again; continuing');
	}, 15000);

	it('提示词被吞一次：等会话空闲后重试送达并收敛', async () => {
		let dropsLeft = 1;
		const h = await createLoopHarness({
			sessionId: 'retry-prompt-session',
			sender: (text, { appendUser, appendAssistant }) => {
				if (dropsLeft > 0 && !text.includes('<review-report>')) {
					dropsLeft--;
					return;
				}
				appendUser(text);
				appendAssistant('## 结论\ncorrect');
			},
		});

		await h.runReview();

		expect(h.prompts).toHaveLength(2);
		const reports = h.getReports();
		expect(reports).toHaveLength(1);
		expect((reports[0]!.data as { outcome?: string }).outcome).toBe('converged');
		const logs = allLogText();
		expect(logs).toContain('did not land within timeout');
		expect(logs).toContain('retrying send');
		expect(logs).toContain('Review prompt sent');
	}, 15000);

	it('提示词始终未能送达：显式报错（不是 15s 超时误报），报告落在主线', async () => {
		const h = await createLoopHarness({
			sessionId: 'drop-all-session',
			seedOldReport: true,
			sender: () => {},
		});

		await h.runReview();

		expect(h.prompts).toHaveLength(2);
		const reports = h.getReports();
		expect(reports).toHaveLength(2);
		const newReport = reports[1]!;
		const data = newReport.data as { outcome?: string; failureDetail?: string };
		expect(data.outcome).toBe('infra-error');
		expect(data.failureDetail).toBe('审查未能启动');
		expect(h.notifications.some((n) => n.message.includes('评审提示词未能送达'))).toBe(true);
		const logs = allLogText();
		expect(logs).toContain('not landed after');
		expect(logs).toContain('评审提示词');
		// 未误报 15s 超时
		expect(h.notifications.some((n) => n.message.includes('审查轮次未在超时时间内启动'))).toBe(
			false,
		);
	}, 20000);

	it('循环收尾撞上会话忙：等空闲后返回主线，报告写在主线（旧总结保留）', async () => {
		let busyUntil = 0;
		const h = await createLoopHarness({
			sessionId: 'landing-busy-session',
			seedOldReport: true,
			replies: [{ text: '审查失败', stopReason: 'error', errorMessage: 'boom' }],
			isIdle: () => Date.now() >= busyUntil,
			onAfterSend: () => {
				busyUntil = Date.now() + 300;
			},
		});

		await h.runReview();

		const reports = h.getReports();
		expect(reports).toHaveLength(2);
		const newReport = reports[1]!;
		const data = newReport.data as { outcome?: string; failureDetail?: string };
		expect(data.outcome).toBe('infra-error');
		expect(data.failureDetail).toContain('boom');
		expect(h.ancestorsOf(newReport).has(h.oldReportId!)).toBe(true);
		expect(h.navigations.some((n) => n.targetId === h.originId)).toBe(true);
		expect(
			h.statusHistory.some(
				(text) => typeof text === 'string' && text.includes('等待会话空闲以返回主分支'),
			),
		).toBe(true);
		expect(h.notifications.some((n) => n.message.includes('循环修复失败'))).toBe(true);
		expect(h.notifications.some((n) => n.message.includes('未自动返回'))).toBe(false);
		const logs = allLogText();
		expect(logs).toContain('loop-landing');
		expect(logs).toContain('Session idle again; continuing');
	}, 15000);

	it('循环收尾撞上长时间忙（压缩/自动续跑）：确认压缩中才 abort，随后返回主线并落报告', async () => {
		let busy = false;
		let compactionStarted = false;
		let abortCount = 0;
		let h: Awaited<ReturnType<typeof createLoopHarness>>;
		h = await createLoopHarness({
			sessionId: 'landing-long-busy-session',
			seedOldReport: true,
			replies: [{ text: '审查失败', stopReason: 'error', errorMessage: 'boom' }],
			isIdle: () => !busy,
			onWaitForIdle: () => {
				// 模拟旁支上由 custom-compaction 在 agent_end 触发的主动压缩：
				// 审查轮结束后压缩开始，会话进入长时间忙。
				if (compactionStarted) return;
				compactionStarted = true;
				busy = true;
				h.emitEvent('session_before_compact', { reason: 'threshold', willRetry: false });
			},
			onAbort: () => {
				abortCount++;
				busy = false;
				h.emitEvent('session_compact_failed', {
					reason: 'threshold',
					aborted: true,
					errorMessage: undefined,
				});
			},
		});

		await h.runReview();

		const reports = h.getReports();
		expect(reports).toHaveLength(2);
		const newReport = reports[1]!;
		const data = newReport.data as { outcome?: string; failureDetail?: string };
		expect(data.outcome).toBe('infra-error');
		expect(data.failureDetail).toContain('boom');
		expect(abortCount).toBe(1);
		expect(h.ancestorsOf(newReport).has(h.oldReportId!)).toBe(true);
		expect(h.navigations.some((n) => n.targetId === h.originId)).toBe(true);
		expect(h.notifications.some((n) => n.message.includes('未自动返回'))).toBe(false);
		expect(allLogText()).toContain('aborting stray branch compaction');
	}, 15000);

	it('真实加载顺序（custom-compaction handler 阻塞本扩展 session_before_compact）：事件总线信号仍点亮压缩态并 abort', async () => {
		// pi 的 ExtensionRunner.emit 按扩展加载顺序串行 await handler：custom-compaction 先加载
		// 时会阻塞到摘要结束，本扩展自己的 session_before_compact handler 在摘要期间不会被调用。
		// 这里只发事件总线信号（不发 session_before_compact），复现真实顺序。
		let busy = false;
		let compactionStarted = false;
		let abortCount = 0;
		const h = await createLoopHarness({
			sessionId: 'landing-long-busy-event-bus-session',
			seedOldReport: true,
			replies: [{ text: '审查失败', stopReason: 'error', errorMessage: 'boom' }],
			isIdle: () => !busy,
			onWaitForIdle: () => {
				if (compactionStarted) return;
				compactionStarted = true;
				busy = true;
				h.piEvents.emit('custom-compaction:state', {
					active: true,
					reason: 'threshold',
				});
			},
			onAbort: () => {
				abortCount++;
				busy = false;
				h.piEvents.emit('custom-compaction:state', { active: false });
				h.emitEvent('session_compact_failed', {
					reason: 'threshold',
					aborted: true,
					errorMessage: undefined,
				});
			},
		});

		await h.runReview();

		const reports = h.getReports();
		expect(reports).toHaveLength(2);
		const newReport = reports[1]!;
		expect(abortCount).toBe(1);
		expect(h.ancestorsOf(newReport).has(h.oldReportId!)).toBe(true);
		expect(h.navigations.some((n) => n.targetId === h.originId)).toBe(true);
		expect(allLogText()).toContain('aborting stray branch compaction');
	}, 15000);

	it('循环收尾忙但非压缩（用户轮次等合法在途工作）：不 abort，等自然空闲后返回主线', async () => {
		let busy = false;
		let abortCount = 0;
		const h = await createLoopHarness({
			sessionId: 'landing-long-busy-not-compacting-session',
			seedOldReport: true,
			replies: [{ text: '审查失败', stopReason: 'error', errorMessage: 'boom' }],
			isIdle: () => !busy,
			onAfterSend: () => {
				busy = true;
				// 非压缩：稍后自然结束
				setTimeout(() => {
					busy = false;
				}, 1000);
			},
			onAbort: () => {
				abortCount++;
				busy = false;
			},
		});

		await h.runReview();

		expect(abortCount).toBe(0);
		const reports = h.getReports();
		expect(reports).toHaveLength(2);
		const newReport = reports[1]!;
		expect(h.ancestorsOf(newReport).has(h.oldReportId!)).toBe(true);
		expect(h.navigations.some((n) => n.targetId === h.originId)).toBe(true);
		expect(h.notifications.some((n) => n.message.includes('未自动返回'))).toBe(false);
		expect(allLogText()).toContain('not compacting');
	}, 15000);

	it('落点判定空闲后、导航入口被并发压缩拒绝：等待/取消旁支压缩并重试导航，报告仍落主线', async () => {
		let busy = false;
		let navBlocked = true;
		let abortCount = 0;
		let h: Awaited<ReturnType<typeof createLoopHarness>>;
		h = await createLoopHarness({
			sessionId: 'landing-nav-busy-retry-session',
			seedOldReport: true,
			replies: [{ text: '审查失败', stopReason: 'error', errorMessage: 'boom' }],
			isIdle: () => !busy,
			navigateError: (targetId) => {
				if (!navBlocked || targetId !== h.originId) return undefined;
				// 模拟判定空闲后、真正导航前压缩启动：pi navigateTree 入口拒绝并抛错
				navBlocked = false;
				busy = true;
				h.piEvents.emit('custom-compaction:state', { active: true, reason: 'threshold' });
				return 'Wait for the current compaction or tree navigation to finish before navigating the session tree.';
			},
			onAbort: () => {
				abortCount++;
				busy = false;
				h.piEvents.emit('custom-compaction:state', { active: false });
				h.emitEvent('session_compact_failed', {
					reason: 'threshold',
					aborted: true,
					errorMessage: undefined,
				});
			},
		});

		await h.runReview();

		expect(abortCount).toBe(1);
		const reports = h.getReports();
		expect(reports).toHaveLength(2);
		const newReport = reports[1]!;
		expect(newReport.data).toMatchObject({ outcome: 'infra-error' });
		expect(h.ancestorsOf(newReport).has(h.oldReportId!)).toBe(true);
		expect(h.navigations.some((n) => n.targetId === h.originId)).toBe(true);
		expect(h.notifications.some((n) => n.message.includes('未自动返回'))).toBe(false);
		expect(allLogText()).toContain('navigation refused while session busy');
	}, 15000);

	it('导航被拒后等待期间用户写入草稿：不得重试导航，提示检测到草稿', async () => {
		let busy = false;
		let draft = '';
		let navBlocked = true;
		let abortCount = 0;
		let h: Awaited<ReturnType<typeof createLoopHarness>>;
		h = await createLoopHarness({
			sessionId: 'landing-nav-busy-draft-session',
			seedOldReport: true,
			replies: [{ text: '审查失败', stopReason: 'error', errorMessage: 'boom' }],
			isIdle: () => !busy,
			getEditorText: () => draft,
			navigateError: (targetId) => {
				if (!navBlocked || targetId !== h.originId) return undefined;
				navBlocked = false;
				busy = true;
				// 等待期间用户开始在输入框写草稿（ADR-0147 D2：不得导航打断）
				draft = '用户正在写的草稿';
				h.piEvents.emit('custom-compaction:state', { active: true, reason: 'threshold' });
				return 'Wait for the current compaction or tree navigation to finish before navigating the session tree.';
			},
			onAbort: () => {
				abortCount++;
				busy = false;
				h.piEvents.emit('custom-compaction:state', { active: false });
				h.emitEvent('session_compact_failed', {
					reason: 'threshold',
					aborted: true,
					errorMessage: undefined,
				});
			},
		});

		await h.runReview();

		expect(abortCount).toBe(1);
		expect(h.navigations.some((n) => n.targetId === h.originId)).toBe(false);
		expect(draft).toBe('用户正在写的草稿');
		const reports = h.getReports();
		expect(reports).toHaveLength(2);
		expect(h.notifications.some((n) => n.message.includes('检测到输入草稿'))).toBe(true);
	}, 15000);

	it('审查输出截断（length）：自动一次续写后继续完成审查并收敛', async () => {
		const h = await createLoopHarness({
			sessionId: 'length-review-continuation-session',
			seedOldReport: true,
			replies: [
				{ text: '半截审查报告……', stopReason: 'length' },
				{ text: '## 结论\ncorrect' },
			],
			isIdle: () => true,
		});

		await h.runReview();

		const reports = h.getReports();
		expect(reports).toHaveLength(2);
		expect((reports[1]!.data as { outcome?: string }).outcome).toBe('converged');
		expect(h.prompts).toHaveLength(2);
		expect(h.prompts[1]!.text).toContain('因达到模型输出上限被截断');
		const logs = allLogText();
		expect(logs).toContain('attempting one-shot continuation');
		expect(logs).toContain('continuation completed');
	}, 15000);

	it('修复输出截断（length）：自动一次续写后继续下一轮审查并收敛', async () => {
		const h = await createLoopHarness({
			sessionId: 'length-fix-continuation-session',
			seedOldReport: true,
			replies: [
				{ text: blockingReplyText() },
				{ text: '修复过程被截断……', stopReason: 'length' },
				{ text: '已修复（精简确认）。' },
				{ text: '## 结论\ncorrect' },
			],
			isIdle: () => true,
		});

		await h.runReview();

		const reports = h.getReports();
		expect(reports).toHaveLength(2);
		expect((reports[1]!.data as { outcome?: string }).outcome).toBe('converged');
		// review p1 + fix + fix continuation + review p2
		expect(h.prompts).toHaveLength(4);
		expect(h.prompts[2]!.text).toContain('用简短文字确认修复结果与剩余问题');
		expect(allLogText()).toContain('Loop %s pass %d: continuation completed');
	}, 15000);

	it('续写后仍被截断：标记 output-truncated、不可原样 resume、写 finished 恢复点并提示换模型/缩范围', async () => {
		const h = await createLoopHarness({
			sessionId: 'length-still-truncated-session',
			seedOldReport: true,
			replies: [
				{ text: '半截审查……', stopReason: 'length' },
				{ text: '仍然半截……', stopReason: 'length' },
			],
			isIdle: () => true,
		});

		await h.runReview();

		const reports = h.getReports();
		expect(reports).toHaveLength(2);
		const data = reports[1]!.data as {
			outcome?: string;
			resumable?: boolean;
			failureDetail?: string;
		};
		expect(data.outcome).toBe('output-truncated');
		expect(data.resumable).toBe(false);
		expect(data.failureDetail).toContain('续写后仍超限');
		expect(h.prompts).toHaveLength(2);
		expect(
			h.notifications.some(
				(n) =>
					n.message.includes('建议换用输出上限更大的模型') &&
					!n.message.includes('/review resume'),
			),
		).toBe(true);
		expect(h.ancestorsOf(reports[1]!).has(h.oldReportId!)).toBe(true);
		const finished = h.session.entries
			.filter((e) => e.customType === 'review-loop-state')
			.map((e) => e.data as { status?: string; finishReason?: string })
			.filter((d) => d.status === 'finished');
		expect(finished.some((d) => d.finishReason === 'output-truncated')).toBe(true);
	}, 15000);
});

describe('review 同分支模型报错退避原地重试与原旁支 resume', () => {
	const prevRetryDelays = process.env.PI_REVIEW_ERROR_RETRY_DELAYS_MS;

	beforeEach(async () => {
		process.env.PI_REVIEW_ERROR_RETRY_DELAYS_MS = '30,60';
		(globalThis as { __reviewLogs?: unknown[] }).__reviewLogs = [];
		const compaction = await import('../../../extensions/verification/review/compaction.js');
		compaction.resetCompactionTracking();
	});

	afterEach(() => {
		if (prevRetryDelays === undefined) delete process.env.PI_REVIEW_ERROR_RETRY_DELAYS_MS;
		else process.env.PI_REVIEW_ERROR_RETRY_DELAYS_MS = prevRetryDelays;
	});

	it('审查轮遇 stopReason=error：留在原审查旁支冷却后原地重试成功，不重起新旁支', async () => {
		const h = await createLoopHarness({
			sessionId: 'error-retry-review-success',
			seedOldReport: true,
			replies: [
				{ text: '', stopReason: 'error', errorMessage: 'provider 503 circuit open' },
				{ text: '## 结论\ncorrect' },
			],
		});

		await h.runReview();

		// 首次审查 + 同分支续跑共 2 条 prompt，且都在同一条审查旁支上（没有第二次导航回首条用户消息）
		expect(h.prompts).toHaveLength(2);
		expect(h.prompts[1]!.text).toContain('继续完成本次审查');
		const navToFirstUser = h.navigations.filter((n) => n.targetId === 'e1');
		expect(navToFirstUser).toHaveLength(1);
		// 收敛落回主线，旧报告仍在祖先链上
		const reports = h.getReports();
		expect(reports).toHaveLength(2);
		expect((reports[1]!.data as { outcome?: string }).outcome).toBe('converged');
		expect(h.ancestorsOf(reports[1]!).has(h.oldReportId!)).toBe(true);
		expect(
			h.statusHistory.some(
				(text) => typeof text === 'string' && text.includes('后原地重试 (1/2)'),
			),
		).toBe(true);
		expect(h.notifications.some((n) => n.message.includes('原地重试（1/2'))).toBe(true);
		expect(allLogText()).toContain('same-branch error retry succeeded');
	}, 15000);

	it('修复轮遇 stopReason=error：留在当前分支冷却后原地重试成功并进入下一轮审查收敛', async () => {
		const h = await createLoopHarness({
			sessionId: 'error-retry-fix-success',
			seedOldReport: true,
			replies: [
				{ text: blockingReplyText() },
				{ text: '', stopReason: 'error', errorMessage: 'rate limited 429' },
				{ text: '已继续完成修复。' },
				{ text: '## 结论\ncorrect' },
			],
		});

		await h.runReview();

		// review p1 + fix p1 + fix retry + review p2
		expect(h.prompts).toHaveLength(4);
		expect(h.prompts[2]!.text).toContain('继续完成剩余阻塞问题的修复');
		const reports = h.getReports();
		expect(reports).toHaveLength(2);
		expect((reports[1]!.data as { outcome?: string }).outcome).toBe('converged');
		expect(allLogText()).toContain('same-branch error retry succeeded');
	}, 15000);

	it('冷却等待期间按 Esc：立即中止，按 aborted 留在原旁支且不再发重试提示词', async () => {
		process.env.PI_REVIEW_ERROR_RETRY_DELAYS_MS = '5000,10000';
		const h = await createLoopHarness({
			sessionId: 'error-retry-esc-abort',
			seedOldReport: true,
			replies: [
				{ text: '', stopReason: 'error', errorMessage: 'provider 503' },
				{ text: '## 结论\ncorrect' },
			],
		});

		const runPromise = h.runReview();
		// 等进入冷却倒计时状态栏后再触发 Esc
		const deadline = Date.now() + 2000;
		while (
			Date.now() < deadline &&
			!h.statusHistory.some((s) => typeof s === 'string' && s.includes('[Esc中止]'))
		) {
			await new Promise((r) => setTimeout(r, 20));
		}
		h.emitTerminalInput('\x1b');
		await runPromise;

		expect(h.prompts).toHaveLength(1);
		const reports = h.getReports();
		expect(reports).toHaveLength(2);
		const data = reports[1]!.data as { outcome?: string; failureDetail?: string };
		expect(data.outcome).toBe('aborted');
		expect(data.failureDetail).toContain('报错退避重试被中止');
		// 未自动导航回主线
		expect(h.navigations.some((n) => n.targetId === h.originId)).toBe(false);
		expect(allLogText()).toContain('Retry cooldown aborted by Esc');
	}, 10000);

	it('2 次原地重试仍报错：回主线记 infra-error + branchLeafId，/review resume 跳回原旁支继续并收敛', async () => {
		const h = await createLoopHarness({
			sessionId: 'error-retry-exhaust-then-resume-branch',
			seedOldReport: true,
			replies: [
				{ text: '', stopReason: 'error', errorMessage: 'upstream 503 #1' },
				{ text: '', stopReason: 'error', errorMessage: 'upstream 503 #2' },
				{ text: '', stopReason: 'error', errorMessage: 'upstream 503 #3' },
				{ text: '## 结论\ncorrect' },
			],
		});

		await h.runReview();

		// 首次审查 + 2 次同分支重试 = 3 次发送；全部失败后自动回主线
		expect(h.prompts).toHaveLength(3);
		const firstReport = h.getReports()[1]!;
		expect(firstReport.data).toMatchObject({
			outcome: 'infra-error',
			resumable: true,
		});
		expect((firstReport.data as { failureDetail?: string }).failureDetail).toContain(
			'已原地重试 2 次',
		);
		// 主线上补写的恢复点必须记录原审查旁支叶子 branchLeafId
		const mainRecovery = [...h.session.getBranch()]
			.reverse()
			.find((e) => e.customType === 'review-loop-state')?.data as
			{ status?: string; branchLeafId?: string; originId?: string } | undefined;
		expect(mainRecovery?.status).toBe('reviewing');
		expect(typeof mainRecovery?.branchLeafId).toBe('string');
		expect(mainRecovery?.branchLeafId).not.toBe(mainRecovery?.originId);

		// /review resume 必须跳回原旁支叶子发续跑提示词，而不是导航回首条 user 新开旁支
		const navCountToFirstBefore = h.navigations.filter((n) => n.targetId === 'e1').length;
		await h.runReview('resume');

		expect(h.prompts).toHaveLength(4);
		expect(h.prompts[3]!.text).toContain('继续完成本次审查');
		expect(h.navigations.some((n) => n.targetId === mainRecovery!.branchLeafId)).toBe(true);
		expect(h.navigations.filter((n) => n.targetId === 'e1')).toHaveLength(
			navCountToFirstBefore,
		);
		const finalReport = h.getReports().at(-1)!;
		expect(finalReport.data).toMatchObject({
			outcome: 'converged',
			passesUsed: 1,
			resumedCount: 1,
		});
		expect(allLogText()).toContain('resumed on original branch leaf=');
	}, 15000);
});
