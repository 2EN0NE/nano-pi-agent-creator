/**
 * review — 循环评审 × 上下文压缩竞态回归（工单 02）
 *
 * 复现线上事故：修复轮结束后 `custom-compaction` 异步发起压缩，循环紧接着进入下一轮审查；
 * 旧实现把压缩中的 `!ctx.isIdle()` 误判成「审查轮已启动」，并因 `prompt()` 在压缩中静默
 * 失败而误报 `infra-error: 读不到本轮审查结果`。
 *
 * 断言口径：
 *   1. 压缩进行中绝不调用 `sendUserMessage`（否则 pi 会静默拒绝）；
 *   2. 等待期间状态栏显示「等待上下文压缩完成…」，结束后恢复；
 *   3. 压缩收尾后审查继续推进并收敛（outcome=converged），不再误报 infra-error；
 *   4. `waitForLoopTurnToStart` 不把压缩中的非空闲态当成轮次已启动；
 *   5. 失败停止点输出结构化现场日志（含 runId/pass/stage/failureDetail/快照字段）。
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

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

function blockingReplyText(): string {
	return ['## 结论', 'needs attention', '', '## 发现项', '- [P1] 未校验读取结果'].join('\n');
}

describe('review × compaction 竞态', () => {
	beforeEach(async () => {
		(globalThis as { __reviewLogs?: unknown[] }).__reviewLogs = [];
		const compaction = await import('../../../extensions/verification/review/compaction.js');
		compaction.resetCompactionTracking();
	});

	it('修复轮结束后压缩进行中：等待压缩收尾，不发送提示词、不误报 infra-error', async () => {
		const compaction = await import('../../../extensions/verification/review/compaction.js');
		const indexMod = await import('../../../extensions/verification/review/index.js');

		const entries: Entry[] = [];
		let leafId: string | null = null;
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
			getSessionId: () => 'compaction-race-session',
			getLabel: () => undefined,
			append: (entry: Entry) => {
				entries.push(entry);
				leafId = entry.id;
			},
			nextId: () => `e${entries.length + 1}`,
		};

		const handlers: Record<string, Array<(...a: any[]) => unknown>> = {};
		const commands: Record<string, { handler: (args: string, ctx: any) => Promise<void> }> = {};
		const prompts: string[] = [];
		const statusHistory: Array<string | undefined> = [];
		const statusBar = new Map<string, string | undefined>();
		const notifications: Array<{ message: string; type?: string }> = [];
		let widgetActive = false;

		let compacting = false;
		let compactionTriggered = false;
		let sentWhileCompacting = false;
		let lastPrompt = '';

		const emitSessionTree = () => {
			for (const h of handlers.session_tree ?? []) h({}, ctx);
		};

		const startCompaction = () => {
			compacting = true;
			for (const h of handlers.session_before_compact ?? []) {
				h(
					{ reason: 'threshold', willRetry: false, signal: new AbortController().signal },
					ctx,
				);
			}
			setTimeout(() => {
				for (const h of handlers.session_compact ?? []) {
					h({ reason: 'threshold', fromExtension: false, compactionEntry: {} }, ctx);
				}
				// 模拟 pi：事件发完后控制器才被清除
				setTimeout(() => {
					compacting = false;
				}, 0);
			}, 20);
		};

		const scriptedReplies = [blockingReplyText(), '已修复 P1。', '## 结论\ncorrect'];
		let replyIdx = 0;

		const pi: any = {
			on(event: string, handler: (...a: any[]) => unknown) {
				(handlers[event] ??= []).push(handler);
			},
			registerCommand(
				name: string,
				def: { handler: (args: string, ctx: any) => Promise<void> },
			) {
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
				if (compacting) {
					sentWhileCompacting = true;
					return; // 模拟 pi 在压缩中静默拒绝 prompt()
				}
				prompts.push(text);
				lastPrompt = text;
				session.append({
					id: session.nextId(),
					parentId: session.getLeafId(),
					type: 'message',
					message: { role: 'user', content: text },
				});
				const reply = scriptedReplies[replyIdx++] ?? '## 结论\ncorrect';
				session.append({
					id: session.nextId(),
					parentId: session.getLeafId(),
					type: 'message',
					message: { role: 'assistant', content: [{ type: 'text', text: reply }] },
				});
			},
			async exec(_cmd: string, args: string[]) {
				const key = args.join(' ');
				if (key === 'rev-parse --git-dir') return { code: 0, stdout: '.git\n', stderr: '' };
				if (key === 'branch --show-current')
					return { code: 0, stdout: 'main\n', stderr: '' };
				if (key === 'rev-parse HEAD') return { code: 0, stdout: 'sha-1\n', stderr: '' };
				return { code: 0, stdout: '', stderr: '' };
			},
		};

		const ctx: any = {
			hasUI: true,
			mode: 'tui',
			cwd: process.cwd(),
			sessionManager: session,
			isIdle: () => !compacting,
			hasPendingMessages: () => false,
			waitForIdle: async () => {
				// 模拟 custom-compaction：修复轮结束（agent_end）后异步发起压缩，而 waitForIdle
				// 在压缩真正挂起之前就返回了 —— 这正是线上竞态窗口。
				if (lastPrompt.includes('<review-report>') && !compactionTriggered) {
					compactionTriggered = true;
					startCompaction();
				}
			},
			abort: () => {},
			navigateTree: async (targetId: string) => {
				const entry = session.getEntry(targetId);
				if (!entry) throw new Error(`Entry ${targetId} not found`);
				const newLeaf =
					entry.type === 'message' && entry.message?.role === 'user'
						? (entry.parentId ?? null)
						: targetId;
				session.setLeaf(newLeaf);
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
				setWidget(key: string, content: unknown) {
					if (key === 'review') widgetActive = content !== undefined;
				},
				setEditorText() {},
				getEditorText: () => '',
			},
		};

		indexMod.default(pi);

		// 种子会话：首条 user + assistant + 循环设置（分支修复）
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
		for (const h of handlers.session_start ?? []) await h({ reason: 'startup' }, ctx);

		await commands['review']!.handler('uncommitted', ctx);

		// 1. 压缩期间从未发送提示词
		expect(sentWhileCompacting).toBe(false);
		// 2. 等待期间状态栏出现过等待提示
		expect(
			statusHistory.some(
				(text) => typeof text === 'string' && text.includes('等待上下文压缩完成'),
			),
		).toBe(true);
		// 3. 循环正常收敛，没有报 infra-error
		const reports = entries
			.filter((e) => e.type === 'custom' && e.customType === 'review-loop-report')
			.map((e) => e.data as { outcome?: string; failureDetail?: string });
		expect(reports).toHaveLength(1);
		expect(reports[0]?.outcome).toBe('converged');
		expect(reports[0]?.failureDetail).toBeUndefined();
		expect(notifications.some((n) => n.message.includes('循环修复失败'))).toBe(false);
		// 4. 状态栏收尾清干净
		expect(statusBar.has('review-loop')).toBe(false);
		// 5. 日志留痕：等待与压缩收尾
		const logText = getLogs()
			.map((l) => l.args.map(String).join(' '))
			.join('\n');
		expect(logText).toContain('Waiting for compaction to settle');
		expect(logText).toContain('Compaction settled');
		expect(widgetActive).toBe(false);
	});

	it('waitForLoopTurnToStart 不把压缩中的非空闲态当成轮次已启动', async () => {
		const compaction = await import('../../../extensions/verification/review/compaction.js');
		const turn = await import('../../../extensions/verification/review/turn.js');

		const handlers: Record<string, Array<(...a: any[]) => unknown>> = {};
		const pi: any = {
			on(name: string, cb: (...a: any[]) => unknown) {
				(handlers[name] ??= []).push(cb);
			},
		};
		compaction.attachCompactionTracker(pi);
		const ctx: any = {
			sessionManager: {
				getEntries: () => [{ id: 'a1', type: 'message', message: { role: 'assistant' } }],
				getBranch: () => [
					{ id: 'a1', type: 'message', message: { role: 'assistant', content: [] } },
				],
			},
			isIdle: () => false, // 压缩中 pi 的 isIdle 为 false
			hasPendingMessages: () => false,
		};

		for (const h of handlers.session_before_compact ?? []) {
			h({ reason: 'threshold', willRetry: false }, ctx);
		}
		expect(compaction.isCompacting()).toBe(true);
		// 压缩中：仅凭 !isIdle 不得判启动
		const started = await turn.waitForLoopTurnToStart(ctx, 'a1', {
			timeoutMs: 60,
			pollMs: 5,
		});
		expect(started).toBe(false);

		// 压缩收尾后仍无新消息 → 依然不算启动
		for (const h of handlers.session_compact ?? []) {
			h({ reason: 'threshold', fromExtension: false }, ctx);
		}
		await new Promise((r) => setTimeout(r, 15));
		expect(compaction.isCompacting()).toBe(false);
		const stillNotStarted = await turn.waitForLoopTurnToStart(ctx, 'a1', {
			timeoutMs: 30,
			pollMs: 5,
		});
		expect(stillNotStarted).toBe(false);

		// 出现本轮新 user 消息（seenEntryIds 之外）→ 判为已启动
		const seen = new Set(['a1']);
		const ctx2: any = {
			sessionManager: {
				getEntries: () => [
					{ id: 'a1', type: 'message', message: { role: 'assistant' } },
					{
						id: 'u2',
						type: 'message',
						message: { role: 'user', content: 'review prompt' },
					},
				],
				getBranch: () => [
					{ id: 'a1', type: 'message', message: { role: 'assistant', content: [] } },
				],
			},
			isIdle: () => false,
			hasPendingMessages: () => false,
		};
		const startedByNewUser = await turn.waitForLoopTurnToStart(ctx2, 'a1', {
			seenEntryIds: seen,
			timeoutMs: 120,
			pollMs: 5,
		});
		expect(startedByNewUser).toBe(true);
	});

	it('本扩展自身追踪点亮压缩态时，跨扩展 active:false 信号不清状态（由 session_compact/failed 收口）', async () => {
		const compaction = await import('../../../extensions/verification/review/compaction.js');
		const handlers: Record<string, Array<(...a: any[]) => unknown>> = {};
		const eventListeners: Record<string, Array<(...a: any[]) => unknown>> = {};
		const pi: any = {
			on(name: string, cb: (...a: any[]) => unknown) {
				(handlers[name] ??= []).push(cb);
			},
			events: {
				on(channel: string, cb: (...a: any[]) => unknown) {
					(eventListeners[channel] ??= []).push(cb);
				},
			},
		};
		compaction.attachCompactionTracker(pi);
		for (const h of handlers.session_before_compact ?? []) {
			h({ reason: 'manual', willRetry: false }, {});
		}
		expect(compaction.isCompacting()).toBe(true);
		// 其它扩展 handler 返回时发的 active:false 不代表压缩结束：own 来源必须忽略
		for (const h of eventListeners['custom-compaction:state'] ?? []) {
			h({ active: false, reason: 'manual' });
		}
		expect(compaction.isCompacting()).toBe(true);
		// 真正的结束仍由 pi 的 session_compact 收口
		for (const h of handlers.session_compact ?? []) {
			h({ reason: 'manual', fromExtension: true });
		}
		await new Promise((r) => setTimeout(r, 15));
		expect(compaction.isCompacting()).toBe(false);
	});

	it('waitForCompactionToSettle：压缩超时给出 timedOut 且回调被调用', async () => {
		const compaction = await import('../../../extensions/verification/review/compaction.js');
		const handlers: Record<string, Array<(...a: any[]) => unknown>> = {};
		const pi: any = {
			on(name: string, cb: (...a: any[]) => unknown) {
				(handlers[name] ??= []).push(cb);
			},
		};
		compaction.attachCompactionTracker(pi);
		for (const h of handlers.session_before_compact ?? []) {
			h({ reason: 'threshold', willRetry: false }, {});
		}
		let started = 0;
		let ended = 0;
		const res = await compaction.waitForCompactionToSettle({
			timeoutMs: 40,
			pollMs: 5,
			onWaitStart: () => {
				started++;
			},
			onWaitEnd: () => {
				ended++;
			},
		});
		expect(res.waited).toBe(true);
		expect(res.timedOut).toBe(true);
		expect(started).toBe(1);
		expect(ended).toBe(1);
	});

	it('失败停止点输出结构化现场日志（runId/pass/stage/failureDetail/快照字段）', async () => {
		const indexMod = await import('../../../extensions/verification/review/index.js');

		const entries: Entry[] = [];
		let leafId: string | null = null;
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
			getSessionId: () => 'compaction-log-session',
			getLabel: () => undefined,
			append: (entry: Entry) => {
				entries.push(entry);
				leafId = entry.id;
			},
			nextId: () => `e${entries.length + 1}`,
		};
		const handlers: Record<string, Array<(...a: any[]) => unknown>> = {};
		const commands: Record<string, { handler: (args: string, ctx: any) => Promise<void> }> = {};

		const pi: any = {
			on(event: string, handler: (...a: any[]) => unknown) {
				(handlers[event] ??= []).push(handler);
			},
			registerCommand(
				name: string,
				def: { handler: (args: string, ctx: any) => Promise<void> },
			) {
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
				// 只落 user 消息，不产出助手回复 → 模拟「读不到本轮审查结果」
				session.append({
					id: session.nextId(),
					parentId: session.getLeafId(),
					type: 'message',
					message: { role: 'user', content: text },
				});
			},
			async exec(_cmd: string, args: string[]) {
				if (args.join(' ') === 'rev-parse --git-dir')
					return { code: 0, stdout: '.git\n', stderr: '' };
				if (args.join(' ') === 'branch --show-current')
					return { code: 0, stdout: 'main\n', stderr: '' };
				if (args.join(' ') === 'rev-parse HEAD')
					return { code: 0, stdout: 'sha-1\n', stderr: '' };
				return { code: 0, stdout: '', stderr: '' };
			},
		};
		const ctx: any = {
			hasUI: true,
			mode: 'tui',
			cwd: process.cwd(),
			sessionManager: session,
			isIdle: () => true,
			hasPendingMessages: () => false,
			waitForIdle: async () => {},
			abort: () => {},
			navigateTree: async (targetId: string) => {
				const entry = session.getEntry(targetId);
				const newLeaf =
					entry && entry.type === 'message' && entry.message?.role === 'user'
						? (entry.parentId ?? null)
						: targetId;
				session.setLeaf(newLeaf);
				for (const h of handlers.session_tree ?? []) h({}, ctx);
				return { cancelled: false };
			},
			ui: {
				notify() {},
				setStatus() {},
				setWidget() {},
				setEditorText() {},
				getEditorText: () => '',
			},
		};
		indexMod.default(pi);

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
			message: {
				role: 'assistant',
				content: [{ type: 'text', text: 'world' }],
				stopReason: 'stop',
			},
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
		for (const h of handlers.session_start ?? []) await h({ reason: 'startup' }, ctx);

		await commands['review']!.handler('uncommitted', ctx);

		const failureLogs = getLogs().filter((l) =>
			l.args.some((a) => String(a).includes('Loop stop [failure]')),
		);
		expect(failureLogs.length).toBeGreaterThan(0);
		const text = failureLogs[0]!.args.map(String).join(' ');
		expect(text).toContain('runId=%s');
		expect(text).toContain('pass=%d');
		expect(text).toContain('stage=%s');
		expect(text).toContain('failureDetail=%s');
		expect(text).toContain('elapsedMs=%d');
		expect(text).toContain('baselineAssistantId=');
		expect(text).toContain('gotAssistantId=');
		expect(text).toContain('stopReason=');
		expect(text).toContain('errorMessage=');
		expect(text).toContain('isIdle=');
		expect(text).toContain('hasPendingMessages=');
		expect(text).toContain('leafType=');
		expect(text).toContain('compacting=');
		expect(text).toContain('读不到本轮审查结果');
	});
});
