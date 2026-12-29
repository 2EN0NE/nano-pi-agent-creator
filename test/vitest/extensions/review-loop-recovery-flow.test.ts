/**
 * review — 审查循环恢复点的端到端 headless 流程（ADR-0189）
 *
 * 覆盖：审查轮中止/故障恢复、修复轮中止重审、预算耗尽直接收尾、故障回主线补写、
 * 普通 /review 入口拦路与 --fresh 放弃、跨会话拒绝、session_start 只提示不自动跑。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import reviewExtension from '../../../extensions/verification/review/index.js';
import {
	REVIEW_LOOP_STATE_TYPE,
	parseReviewLoopRecoveryData,
	type ReviewLoopRecoveryData,
} from '../../../extensions/verification/review/recovery.js';
import { repoRootFor } from '../../../extensions/verification/review/config.js';

interface Entry {
	id: string;
	parentId: string | null;
	type: string;
	customType?: string;
	data?: unknown;
	message?: { role?: string; content?: unknown; stopReason?: string; errorMessage?: string };
}

interface Reply {
	text?: string;
	stopReason?: 'aborted' | 'error' | 'length';
	errorMessage?: string;
}

type Mode = 'main' | 'branch' | 'off';

let harnessSeq = 0;

async function makeHarness(
	opts: {
		mode?: Mode;
		sessionId?: string;
		replies?: Reply[];
		branch?: string | null;
		headSha?: string;
	} = {},
) {
	const sessionId = opts.sessionId ?? `recovery-session-${++harnessSeq}`;
	const mode = opts.mode ?? 'main';
	const state = {
		sessionId,
		branch: opts.branch === undefined ? 'main' : opts.branch,
		headSha: opts.headSha ?? 'sha-1',
	};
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
		getSessionId: () => state.sessionId,
		getLabel: () => undefined,
		append: (entry: Entry) => {
			entries.push(entry);
			leafId = entry.id;
		},
		nextId: () => `e${entries.length + 1}`,
	};

	const handlers: Record<string, Array<(...a: any[]) => unknown>> = {};
	const commands: Record<string, { handler: (args: string, ctx: any) => Promise<void> }> = {};
	const notifications: { message: string; type?: string }[] = [];
	const prompts: string[] = [];
	const uiActions: Array<(component: any) => void> = [];
	const statusBar = new Map<string, string | undefined>();
	let widgetActive = false;
	const replies = [...(opts.replies ?? [])];
	let replyIdx = 0;

	const emitSessionTree = () => {
		for (const h of handlers.session_tree ?? []) h({}, ctx);
	};

	const pi: any = {
		on(event: string, handler: (...a: any[]) => unknown) {
			(handlers[event] ??= []).push(handler);
		},
		registerCommand(name: string, def: { handler: (args: string, ctx: any) => Promise<void> }) {
			commands[name] = def;
		},
		registerEntryRenderer() {},
		registerFlag() {},
		getFlag: () => undefined,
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
			prompts.push(text);
			session.append({
				id: session.nextId(),
				parentId: session.getLeafId(),
				type: 'message',
				message: { role: 'user', content: text },
			});
			const reply = replies[replyIdx++] ?? { text: '## 结论\ncorrect' };
			const assistant: Entry = {
				id: session.nextId(),
				parentId: session.getLeafId(),
				type: 'message',
				message: {
					role: 'assistant',
					content: [{ type: 'text', text: reply.text ?? '' }],
					...(reply.stopReason ? { stopReason: reply.stopReason } : {}),
					...(reply.errorMessage ? { errorMessage: reply.errorMessage } : {}),
				},
			};
			// 模拟 pi：模型回合是当前 user 消息的子节点；sendUserMessage 同步落盘后返回
			entries.push(assistant);
			leafId = assistant.id;
		},
		async exec(_cmd: string, args: string[]) {
			const key = args.join(' ');
			if (key === 'rev-parse --git-dir') return { code: 0, stdout: '.git\n', stderr: '' };
			if (key === 'branch --show-current') {
				return state.branch === null
					? { code: 1, stdout: '', stderr: '' }
					: { code: 0, stdout: `${state.branch}\n`, stderr: '' };
			}
			if (key === 'rev-parse HEAD') {
				return state.headSha
					? { code: 0, stdout: `${state.headSha}\n`, stderr: '' }
					: { code: 1, stdout: '', stderr: '' };
			}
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
				if (text === undefined) statusBar.delete(key);
				else statusBar.set(key, text);
			},
			setWidget(key: string, content: unknown) {
				if (key === 'review') widgetActive = content !== undefined;
			},
			setEditorText() {},
			getEditorText: () => '',
			custom(factory: (tui: any, theme: any, kb: any, done: (v: unknown) => void) => any) {
				return new Promise((resolve) => {
					let settled = false;
					const done = (value: unknown) => {
						if (settled) return;
						settled = true;
						resolve(value);
					};
					const tuiStub: any = { requestRender() {} };
					const themeStub: any = {
						fg: (_c: string, text: string) => text,
						bold: (text: string) => text,
					};
					const component = factory(tuiStub, themeStub, {}, done);
					const action = uiActions.shift();
					if (action) {
						queueMicrotask(() => {
							try {
								action(component);
							} finally {
								component?.dispose?.();
							}
						});
					} else {
						done(undefined);
					}
				});
			},
		},
	};

	reviewExtension(pi);

	session.append({
		id: session.nextId(),
		parentId: null,
		type: 'message',
		message: { role: 'user', content: 'hello' },
	});
	const firstUser = entries[0]!.id;
	session.append({
		id: session.nextId(),
		parentId: firstUser,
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
				'code-review': { loopFixingMode: mode, loopFixingModeExplicit: true },
			},
		},
	});
	const settingsId = entries[entries.length - 1]!.id;

	const emitSessionStart = async (reason?: string) => {
		for (const h of handlers.session_start ?? []) {
			await h(reason ? { reason } : {}, ctx);
		}
	};
	await emitSessionStart('startup');

	return {
		session,
		ctx,
		entries,
		notifications,
		prompts,
		uiActions,
		statusBar,
		settingsId,
		getWidgetActive: () => widgetActive,
		state,
		emitSessionStart,
		async review(args = 'uncommitted') {
			await commands['review']!.handler(args, ctx);
		},
		async endReview() {
			await commands['review-end']!.handler('', ctx);
		},
		branchEntries: () => session.getBranch(),
		recoveryOnBranch(): ReviewLoopRecoveryData | undefined {
			const list = session.getBranch();
			for (let i = list.length - 1; i >= 0; i--) {
				const e = list[i]!;
				if (e.type === 'custom' && e.customType === REVIEW_LOOP_STATE_TYPE) {
					return parseReviewLoopRecoveryData(e.data) ?? undefined;
				}
			}
			return undefined;
		},
		recoveryEntries(): ReviewLoopRecoveryData[] {
			return entries
				.filter((e) => e.type === 'custom' && e.customType === REVIEW_LOOP_STATE_TYPE)
				.map((e) => parseReviewLoopRecoveryData(e.data))
				.filter((d): d is ReviewLoopRecoveryData => Boolean(d));
		},
		reports(): any[] {
			return entries
				.filter((e) => e.type === 'custom' && e.customType === 'review-loop-report')
				.map((e) => e.data);
		},
		async commandShow(name: string, args = '') {
			const cmd = commands[name];
			if (!cmd) throw new Error(`missing command ${name}`);
			await cmd.handler(args, ctx);
		},
	};
}

function blockingReply(): Reply {
	return {
		text: ['## 结论', 'needs attention', '', '## 发现项', '- [P1] 未校验读取结果'].join('\n'),
	};
}

/** 手动种一条合法恢复点并把它设为当前叶子（绕过循环，直接测入口守卫） */
function seedRecoveryPoint(
	h: Awaited<ReturnType<typeof makeHarness>>,
	overrides: Partial<ReviewLoopRecoveryData> = {},
): void {
	const cwd = process.cwd();
	const point: ReviewLoopRecoveryData = {
		v: 1,
		runId: `run-${h.entries.length + 1}`,
		status: 'reviewing',
		pass: 1,
		profileId: 'code-review',
		mode: 'main',
		target: { type: 'uncommitted' },
		maxPasses: 10,
		blockingLevels: ['P0', 'P1'],
		originId: h.settingsId,
		sessionId: h.session.getSessionId(),
		cwd,
		...(repoRootFor(cwd) !== undefined ? { repoRoot: repoRootFor(cwd) } : {}),
		branch: 'main',
		headSha: 'sha-1',
		passes: [],
		targetDegrades: [],
		branchLabels: ['code-review p1'],
		remaining: [],
		resumedCount: 0,
		savedAt: '2026-12-27T00:00:00.000Z',
		...overrides,
	};
	h.entries.push({
		id: `manual-${h.entries.length + 1}`,
		parentId: h.session.getLeafId(),
		type: 'custom',
		customType: REVIEW_LOOP_STATE_TYPE,
		data: point,
	});
	h.session.setLeaf(h.entries[h.entries.length - 1]!.id);
}

describe('审查循环恢复点 headless 流程', () => {
	const prevRetryDelays = process.env.PI_REVIEW_ERROR_RETRY_DELAYS_MS;

	beforeEach(() => {
		process.env.PI_REVIEW_ERROR_RETRY_DELAYS_MS = '10,20';
	});

	afterEach(() => {
		if (prevRetryDelays === undefined) delete process.env.PI_REVIEW_ERROR_RETRY_DELAYS_MS;
		else process.env.PI_REVIEW_ERROR_RETRY_DELAYS_MS = prevRetryDelays;
	});
	it('main 模式：审查轮中止 → /review resume 重做第 1 轮，不重复计数', async () => {
		const h = await makeHarness({
			replies: [{ text: '残文', stopReason: 'aborted' }, { text: '## 结论\ncorrect' }],
		});
		await h.review('uncommitted');
		expect(h.prompts).toHaveLength(1);
		const abortedPoint = h.recoveryOnBranch();
		expect(abortedPoint?.status).toBe('reviewing');
		expect(abortedPoint?.pass).toBe(1);
		expect(abortedPoint?.passes).toHaveLength(0);
		expect(h.notifications.some((n) => n.message.includes('/review resume'))).toBe(true);
		const runId = abortedPoint!.runId;

		await h.review('resume');
		expect(h.prompts).toHaveLength(2);
		const report = h.reports().at(-1);
		expect(report.outcome).toBe('converged');
		expect(report.passesUsed).toBe(1);
		expect(report.passes).toHaveLength(1);
		expect(report.runId).toBe(runId);
		expect(report.resumedCount).toBe(1);
		expect(h.recoveryOnBranch()?.status).toBe('finished');
		expect(h.recoveryOnBranch()?.finishReason).toBe('converged');
	});

	it('main 模式：修复轮中止 → /review resume 按当前工作区重审为第 2 轮（不重放旧报告）', async () => {
		const h = await makeHarness({
			replies: [
				blockingReply(),
				{ text: '修复中…', stopReason: 'aborted' },
				{ text: '## 结论\ncorrect' },
			],
		});
		await h.review('uncommitted');
		expect(h.prompts).toHaveLength(2);
		const fixingPoint = h.recoveryOnBranch();
		expect(fixingPoint?.status).toBe('fixing');
		expect(fixingPoint?.pass).toBe(1);
		expect(fixingPoint?.passes).toHaveLength(1);
		const runId = fixingPoint!.runId;

		await h.review('resume');
		expect(h.prompts).toHaveLength(3);
		expect(h.prompts[2]).not.toContain('<review-report>');
		const report = h.reports().at(-1);
		expect(report.outcome).toBe('converged');
		expect(report.passesUsed).toBe(2);
		expect(report.passes.map((p: any) => p.pass)).toEqual([1, 2]);
		expect(report.runId).toBe(runId);
		expect(report.resumedCount).toBe(1);
	});

	it('基础设施故障自动回主线后补写带 branchLeafId 的 reviewing 副本，/review resume 跳回原旁支继续', async () => {
		const h = await makeHarness({
			replies: [
				{ text: '模型挂了', stopReason: 'error', errorMessage: 'upstream 503' },
				{ text: '模型仍挂着', stopReason: 'error', errorMessage: 'upstream 503' },
				{ text: '模型还是挂', stopReason: 'error', errorMessage: 'upstream 503' },
				{ text: '## 结论\ncorrect' },
			],
		});
		await h.review('uncommitted');
		// 首次审查 + 2 次同分支冷却重试 = 3 次请求；耗尽后回主线
		expect(h.prompts).toHaveLength(3);
		// 当前已回主线，主线分支能读到 reviewing 副本且带原旁支叶子 branchLeafId
		const copied = h.recoveryOnBranch();
		expect(copied?.status).toBe('reviewing');
		expect(copied?.pass).toBe(1);
		expect(typeof copied?.branchLeafId).toBe('string');
		const report = h.reports().at(-1);
		expect(report.outcome).toBe('infra-error');
		expect(report.resumable).toBe(true);
		expect(h.notifications.some((n) => n.message.includes('/review resume'))).toBe(true);

		await h.review('resume');
		expect(h.prompts).toHaveLength(4);
		expect(h.prompts[3]).toContain('继续完成本次审查');
		expect(h.reports().at(-1).outcome).toBe('converged');
		expect(h.recoveryOnBranch()?.finishReason).toBe('converged');
	});

	it('branchLeafId 节点已不存在时，/review resume 自动降级新起旁支重审当前轮', async () => {
		const h = await makeHarness({
			replies: [{ text: '## 结论\ncorrect' }],
		});
		const cwd = process.cwd();
		const point: ReviewLoopRecoveryData = {
			v: 1,
			runId: 'missing-leaf-run',
			status: 'reviewing',
			pass: 1,
			profileId: 'code-review',
			mode: 'main',
			target: { type: 'uncommitted' },
			maxPasses: 10,
			blockingLevels: ['P0', 'P1'],
			originId: h.settingsId,
			branchLeafId: 'non-existent-leaf',
			sessionId: h.session.getSessionId(),
			cwd,
			...(repoRootFor(cwd) !== undefined ? { repoRoot: repoRootFor(cwd) } : {}),
			branch: 'main',
			headSha: 'sha-1',
			passes: [],
			targetDegrades: [],
			branchLabels: [],
			remaining: [],
			resumedCount: 0,
			savedAt: '2026-12-29T00:00:00.000Z',
		};
		h.entries.push({
			id: `manual-${h.entries.length + 1}`,
			parentId: h.session.getLeafId(),
			type: 'custom',
			customType: REVIEW_LOOP_STATE_TYPE,
			data: point,
		});
		h.session.setLeaf(h.entries[h.entries.length - 1]!.id);

		await h.review('resume');
		expect(h.prompts).toHaveLength(1);
		expect(h.prompts[0]).not.toContain('继续完成本次审查');
		expect(h.notifications.some((n) => n.message.includes('原审查旁支节点已不可达'))).toBe(
			true,
		);
		expect(h.reports().at(-1).outcome).toBe('converged');
	});

	it('fixing(maxPasses) 恢复直接 not-converged，不产生新模型请求', async () => {
		const h = await makeHarness();
		const cwd = process.cwd();
		const point: ReviewLoopRecoveryData = {
			v: 1,
			runId: 'budget-run',
			status: 'fixing',
			pass: 1,
			profileId: 'code-review',
			mode: 'main',
			target: { type: 'uncommitted' },
			maxPasses: 1,
			blockingLevels: ['P0', 'P1'],
			originId: h.settingsId,
			sessionId: 'seed-session',
			cwd,
			...(repoRootFor(cwd) !== undefined ? { repoRoot: repoRootFor(cwd) } : {}),
			branch: 'main',
			headSha: 'sha-1',
			passes: [
				{
					pass: 1,
					blocking: true,
					counts: { P0: 0, P1: 1, P2: 0, P3: 0 },
					basis: 'tag',
					blockingLines: ['- [P1] 未校验读取结果'],
				},
			],
			targetDegrades: [],
			branchLabels: ['code-review p1'],
			remaining: ['- [P1] 未校验读取结果'],
			resumedCount: 0,
			savedAt: '2026-12-27T00:00:00.000Z',
		};
		// 用当前 harness 的 sessionId 重写，保证身份校验通过
		point.sessionId = h.session.getSessionId();
		h.entries.push({
			id: `manual-${h.entries.length + 1}`,
			parentId: h.session.getLeafId(),
			type: 'custom',
			customType: REVIEW_LOOP_STATE_TYPE,
			data: point,
		});
		h.session.setLeaf(h.entries[h.entries.length - 1]!.id);

		await h.review('resume');
		expect(h.prompts).toHaveLength(0);
		const report = h.reports().at(-1);
		expect(report.outcome).toBe('not-converged');
		expect(report.passesUsed).toBe(1);
		expect(report.runId).toBe('budget-run');
		expect(h.recoveryOnBranch()?.status).toBe('finished');
		expect(h.recoveryOnBranch()?.finishReason).toBe('not-converged');
	});

	it('普通 /review 遇有效恢复点拒绝；--fresh 真正启动后才作废旧点', async () => {
		const h = await makeHarness({ replies: [{ text: '## 结论\ncorrect' }] });
		const cwd = process.cwd();
		const point: ReviewLoopRecoveryData = {
			v: 1,
			runId: 'fresh-run',
			status: 'reviewing',
			pass: 1,
			profileId: 'code-review',
			mode: 'main',
			target: { type: 'uncommitted' },
			maxPasses: 10,
			blockingLevels: ['P0', 'P1'],
			originId: h.settingsId,
			sessionId: h.session.getSessionId(),
			cwd,
			...(repoRootFor(cwd) !== undefined ? { repoRoot: repoRootFor(cwd) } : {}),
			branch: 'main',
			headSha: 'sha-1',
			passes: [],
			targetDegrades: [],
			branchLabels: ['code-review p1'],
			remaining: [],
			resumedCount: 0,
			savedAt: '2026-12-27T00:00:00.000Z',
		};
		h.entries.push({
			id: `manual-${h.entries.length + 1}`,
			parentId: h.session.getLeafId(),
			type: 'custom',
			customType: REVIEW_LOOP_STATE_TYPE,
			data: point,
		});
		h.session.setLeaf(h.entries[h.entries.length - 1]!.id);

		await h.review('uncommitted');
		expect(h.prompts).toHaveLength(0);
		expect(h.notifications.some((n) => n.message.includes('/review resume'))).toBe(true);
		expect(h.notifications.some((n) => n.message.includes('--fresh'))).toBe(true);

		await h.review('uncommitted --fresh');
		expect(h.prompts).toHaveLength(1);
		const abandoned = h
			.recoveryEntries()
			.find((p) => p.runId === 'fresh-run' && p.status === 'finished');
		expect(abandoned?.finishReason).toBe('abandoned');
	});

	it('fork/clone 的旧 sessionId 恢复点对普通 /review 忽略，显式 resume 给具体原因', async () => {
		const h = await makeHarness({ sessionId: 'fork-session' });
		const cwd = process.cwd();
		const copied: ReviewLoopRecoveryData = {
			v: 1,
			runId: 'old-run',
			status: 'reviewing',
			pass: 1,
			profileId: 'code-review',
			mode: 'main',
			target: { type: 'uncommitted' },
			maxPasses: 10,
			blockingLevels: ['P0', 'P1'],
			originId: h.settingsId,
			sessionId: 'original-session',
			cwd,
			...(repoRootFor(cwd) !== undefined ? { repoRoot: repoRootFor(cwd) } : {}),
			branch: 'main',
			headSha: 'sha-1',
			passes: [],
			targetDegrades: [],
			branchLabels: ['code-review p1'],
			remaining: [],
			resumedCount: 0,
			savedAt: '2026-12-27T00:00:00.000Z',
		};
		h.entries.push({
			id: `manual-${h.entries.length + 1}`,
			parentId: h.session.getLeafId(),
			type: 'custom',
			customType: REVIEW_LOOP_STATE_TYPE,
			data: copied,
		});
		h.session.setLeaf(h.entries[h.entries.length - 1]!.id);

		await h.review('resume');
		expect(h.prompts).toHaveLength(0);
		expect(h.notifications.some((n) => n.message.includes('另一个会话'))).toBe(true);

		// 对普通 /review 与启动提示视同不存在，不拦路
		await h.emitSessionStart('reload');
		expect(h.notifications.some((n) => n.message.includes('可恢复的审查循环'))).toBe(false);
	});

	it('session_start(reload) 仅提示一行，不自动执行、不设置状态栏', async () => {
		const h = await makeHarness();
		const cwd = process.cwd();
		const point: ReviewLoopRecoveryData = {
			v: 1,
			runId: 'hint-run',
			status: 'reviewing',
			pass: 2,
			profileId: 'code-review',
			mode: 'branch',
			target: { type: 'uncommitted' },
			maxPasses: 10,
			blockingLevels: ['P0', 'P1'],
			originId: h.settingsId,
			sessionId: h.session.getSessionId(),
			cwd,
			...(repoRootFor(cwd) !== undefined ? { repoRoot: repoRootFor(cwd) } : {}),
			branch: 'main',
			headSha: 'sha-1',
			passes: [
				{
					pass: 1,
					blocking: true,
					counts: { P0: 0, P1: 1, P2: 0, P3: 0 },
					basis: 'tag',
					blockingLines: ['- [P1] x'],
				},
			],
			targetDegrades: [],
			branchLabels: ['code-review p1'],
			remaining: ['- [P1] x'],
			resumedCount: 0,
			savedAt: '2026-12-27T00:00:00.000Z',
		};
		h.entries.push({
			id: `manual-${h.entries.length + 1}`,
			parentId: h.session.getLeafId(),
			type: 'custom',
			customType: REVIEW_LOOP_STATE_TYPE,
			data: point,
		});
		h.session.setLeaf(h.entries[h.entries.length - 1]!.id);

		const before = h.notifications.length;
		await h.emitSessionStart('reload');
		const added = h.notifications.slice(before);
		expect(added.some((n) => n.message.includes('可恢复的审查循环'))).toBe(true);
		expect(h.prompts).toHaveLength(0);
		expect(h.statusBar.size).toBe(0);
		expect(h.getWidgetActive()).toBe(false);
	});

	it('branch 模式：修复轮中止后可恢复并重审为第 2 轮', async () => {
		const h = await makeHarness({
			mode: 'branch',
			replies: [
				blockingReply(),
				{ text: '修复中…', stopReason: 'aborted' },
				{ text: '## 结论\ncorrect' },
			],
		});
		await h.review('uncommitted');
		expect(h.prompts).toHaveLength(2);
		const fixingPoint = h.recoveryOnBranch();
		expect(fixingPoint?.status).toBe('fixing');
		expect(fixingPoint?.mode).toBe('branch');
		expect(fixingPoint?.pass).toBe(1);
		expect(fixingPoint?.passes).toHaveLength(1);

		await h.review('resume');
		expect(h.prompts).toHaveLength(3);
		const report = h.reports().at(-1);
		expect(report.outcome).toBe('converged');
		expect(report.passesUsed).toBe(2);
		expect(report.resumedCount).toBe(1);
	});

	it('/review-end 成功退出后写 finished(abandoned)，/tree 回旧分支也无法恢复', async () => {
		const h = await makeHarness({
			replies: [{ text: '残文', stopReason: 'aborted' }],
		});
		await h.review('uncommitted');
		const point = h.recoveryOnBranch();
		expect(point?.status).toBe('reviewing');
		const abortedBranch = h.session.getLeafId();

		// /review-end 选择第一项「仅返回（不需要模型）」
		h.uiActions.push((component) => component.handleInput('\r'));
		await h.endReview();
		const finished = h
			.recoveryEntries()
			.find((p) => p.runId === point!.runId && p.status === 'finished');
		expect(finished?.finishReason).toBe('abandoned');

		// 回到旧旁支（恢复点在旧旁支）后 /review resume 被整会话终态遮蔽拒绝
		if (abortedBranch) h.session.setLeaf(abortedBranch);
		await h.review('resume');
		expect(h.prompts).toHaveLength(1);
		expect(h.notifications.some((n) => n.message.includes('已放弃'))).toBe(true);
	});

	it('fork 副本被拒绝恢复后，普通 /review 不被拦路；resume 多余参数报用法错误', async () => {
		const h = await makeHarness({ sessionId: 'fork-session-2' });
		const cwd = process.cwd();
		const copied: ReviewLoopRecoveryData = {
			v: 1,
			runId: 'old-run-2',
			status: 'reviewing',
			pass: 1,
			profileId: 'code-review',
			mode: 'main',
			target: { type: 'uncommitted' },
			maxPasses: 10,
			blockingLevels: ['P0', 'P1'],
			originId: h.settingsId,
			sessionId: 'original-session-2',
			cwd,
			...(repoRootFor(cwd) !== undefined ? { repoRoot: repoRootFor(cwd) } : {}),
			branch: 'main',
			headSha: 'sha-1',
			passes: [],
			targetDegrades: [],
			branchLabels: ['code-review p1'],
			remaining: [],
			resumedCount: 0,
			savedAt: '2026-12-27T00:00:00.000Z',
		};
		h.entries.push({
			id: `manual-${h.entries.length + 1}`,
			parentId: h.session.getLeafId(),
			type: 'custom',
			customType: REVIEW_LOOP_STATE_TYPE,
			data: copied,
		});
		h.session.setLeaf(h.entries[h.entries.length - 1]!.id);

		await h.review('resume');
		expect(h.prompts).toHaveLength(0);
		expect(h.notifications.some((n) => n.message.includes('另一个会话'))).toBe(true);

		await h.review('resume --fresh');
		expect(h.notifications.some((n) => n.message.includes('不接受额外参数'))).toBe(true);

		await h.review('uncommitted');
		expect(h.prompts).toHaveLength(1);
		expect(h.reports().at(-1).outcome).toBe('converged');
	});

	it('运行期切换会话后模块状态重置，旧恢复点不拦普通 /review', async () => {
		const h = await makeHarness({
			replies: [{ text: '残文', stopReason: 'aborted' }, { text: '## 结论\ncorrect' }],
		});
		await h.review('uncommitted');
		expect(h.prompts).toHaveLength(1);
		expect(h.recoveryOnBranch()?.status).toBe('reviewing');
		expect(h.getWidgetActive()).toBe(true);

		// 模拟会话切换：sessionId 变化 + session_start；模块级 reviewOriginId/reviewLoopInProgress 必须被重置
		h.state.sessionId = 'switched-session';
		await h.emitSessionStart('startup');

		// 旧恢复点 sessionId 不符 → 不拦普通 /review；若 reviewOriginId 未重置会被「已在审查中」挡住
		await h.review('uncommitted');
		expect(h.prompts).toHaveLength(2);
		expect(h.reports().at(-1).outcome).toBe('converged');
	});

	it('--fresh 在分支导航被取消时不作废旧恢复点（未真正开始新审查）', async () => {
		const h = await makeHarness({ mode: 'off' });
		seedRecoveryPoint(h, { runId: 'fresh-cancelled' });
		h.ctx.navigateTree = async () => ({ cancelled: true });
		// 落点面板选第一项「新分支」
		h.uiActions.push((component) => component.handleInput('\r'));

		await h.review('uncommitted --fresh');
		expect(h.prompts).toHaveLength(0);
		expect(
			h
				.recoveryEntries()
				.some((p) => p.runId === 'fresh-cancelled' && p.status === 'finished'),
		).toBe(false);
	});

	it('恢复点引用的方案已不存在时拒绝恢复，不静默回落到默认方案', async () => {
		const h = await makeHarness();
		// 设置里的 lastProfileId 也指向同一个已删档方案（profile 比对会先通过）
		h.entries.push({
			id: `manual-${h.entries.length + 1}`,
			parentId: h.session.getLeafId(),
			type: 'custom',
			customType: 'review-settings',
			data: {
				lastProfileId: 'ghost-profile',
				profiles: {
					'ghost-profile': { loopFixingMode: 'main', loopFixingModeExplicit: true },
				},
			},
		});
		h.session.setLeaf(h.entries[h.entries.length - 1]!.id);
		await h.emitSessionStart('reload');
		seedRecoveryPoint(h, { runId: 'ghost-run', profileId: 'ghost-profile' });

		await h.review('resume');
		expect(h.prompts).toHaveLength(0);
		expect(h.notifications.some((n) => n.message.includes('不存在或已不支持循环修复'))).toBe(
			true,
		);
	});
});
