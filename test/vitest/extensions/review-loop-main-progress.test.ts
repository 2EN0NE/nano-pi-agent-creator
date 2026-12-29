/**
 * review — main 模式循环修复的运行期提示不被「回主线」清屏抹掉（回归）
 *
 * ## 为什么有这条契约
 *
 * main 模式的每轮交接都会 `navigateTree(originId)` 回主线；pi 的 interactive-mode 在导航后
 * 会 `chatContainer.clear()`（interactive-mode.js），而 `ctx.ui.notify(..., 'info')` 写在同一
 * 聊天区。旧实现的顺序是「先播报『第 N 轮审查发现阻塞项…开始修复…』→ 再 handoff 导航」，
 * 于是这条提示刚显示就被清掉；同时 `session_tree` 回放 `applyReviewState` 按当前分支
 * （主线，读不到写在审查旁支上的 active 状态）把「循环修复运行中」widget 也清掉。
 *
 * 断言口径：
 *   - 修复轮开始时可见 chat 里必须有「第 N 轮…开始修复…」（等于「提示在清屏之后」）；
 *   - 修复期间 widget 保持 active（不被 session_tree / clearReviewState 中途清掉）；
 *   - 状态栏 `review-loop` 仍含轮次与「修复」阶段；
 *   - 循环收尾后状态栏与 widget 都必须清掉。
 *
 * @see extensions/verification/review/index.ts 的 handoffFindingsToFixPass / applyReviewState
 */

import { describe, it, expect } from 'vitest';
import reviewExtension from '../../../extensions/verification/review/index.js';

interface Entry {
	id: string;
	parentId: string | null;
	type: string;
	customType?: string;
	data?: unknown;
	message?: { role?: string; content?: unknown; stopReason?: string };
}

function makeHarness() {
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
		getSessionId: () => 'loop-main-progress',
		getLabel: () => undefined,
		append: (entry: Entry) => {
			entries.push(entry);
			leafId = entry.id;
		},
		nextId: () => `e${entries.length + 1}`,
	};

	const handlers: Record<string, Array<(...a: any[]) => unknown>> = {};
	const commands: Record<string, { handler: (args: string, ctx: any) => Promise<void> }> = {};
	const events: string[] = [];
	const chat: string[] = [];
	const statusBar = new Map<string, string | undefined>();
	let widgetActive = false;
	let fixTurnWidgetActive: boolean | undefined;
	let fixTurnChat: string[] | undefined;
	let replyIdx = 0;

	const scriptedReplies = [
		[
			'## 结论',
			'needs attention',
			'',
			'## 发现项',
			'- [P1] 未校验读取结果',
			'  - 位置: `a.txt:1`',
			'  - 建议: 读取后判空',
		].join('\n'),
		'已修复 P1。',
		'## 结论\ncorrect',
	];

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
			// 修复提示词带 <review-report>：记录此刻可见 chat 与 widget 状态
			if (text.includes('<review-report>') && fixTurnChat === undefined) {
				fixTurnWidgetActive = widgetActive;
				fixTurnChat = [...chat];
			}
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
		async exec() {
			return { code: 0, stdout: '.git', stderr: '' };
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
			// 复刻 pi interactive-mode：navigateTree 清空聊天区
			chat.length = 0;
			session.setLeaf(newLeaf);
			events.push(`navigateTree(${targetId})`);
			emitSessionTree();
			return { cancelled: false };
		},
		ui: {
			notify(message: string, type?: string) {
				events.push(`notify:${message}`);
				if (type !== 'debug') chat.push(message);
			},
			setStatus(key: string, text: string | undefined) {
				if (text === undefined) statusBar.delete(key);
				else statusBar.set(key, text);
				events.push(`setStatus:${key}=${text ?? '<cleared>'}`);
			},
			setWidget(key: string, content: unknown) {
				if (key !== 'review') return;
				widgetActive = content !== undefined;
				events.push(`setWidget:${key}=${widgetActive ? '<active>' : '<cleared>'}`);
			},
			setEditorText() {},
			getEditorText: () => '',
			custom: async () => undefined,
		},
	};

	// 预置会话：主线一条 user + assistant；循环模式 = main
	session.append({
		id: 'u1',
		parentId: null,
		type: 'message',
		message: { role: 'user', content: 'hello' },
	});
	session.append({
		id: 'a1',
		parentId: 'u1',
		type: 'message',
		message: { role: 'assistant', content: [{ type: 'text', text: 'world' }] },
	});
	session.append({
		id: 's1',
		parentId: 'a1',
		type: 'custom',
		customType: 'review-settings',
		data: {
			lastProfileId: 'code-review',
			profiles: {
				'code-review': { loopFixingMode: 'main', loopFixingModeExplicit: true },
			},
		},
	});

	reviewExtension(pi);
	for (const h of handlers.session_start ?? []) h({}, ctx);
	session.setLeaf('s1');

	return {
		events,
		statusBar,
		getWidgetActive: () => widgetActive,
		getFixTurnWidgetActive: () => fixTurnWidgetActive,
		getFixTurnChat: () => fixTurnChat,
		async runReview() {
			await commands['review']!.handler('uncommitted', ctx);
		},
	};
}

describe('review 循环修复（main 模式）运行期提示', () => {
	it('「第 N 轮…开始修复…」在回主线清屏之后播报，修复期间 widget 保持 active', async () => {
		const h = makeHarness();
		await h.runReview();

		// 修复轮开始时可见 chat 必须含第 1 轮阻塞提示（= 提示在清屏之后）
		const fixTurnChat = h.getFixTurnChat() ?? [];
		expect(
			fixTurnChat.some((line) => line.includes('第 1 轮审查发现阻塞项')),
			`修复轮开始时应可见提示，实际 chat=${JSON.stringify(fixTurnChat)}`,
		).toBe(true);

		// 修复轮开始时 widget 仍 active（不被 session_tree / clearReviewState 中途清掉）
		expect(h.getFixTurnWidgetActive(), '修复轮开始时 widget 应保持 active').toBe(true);

		// 修复期间状态栏仍是第 1 轮「修复」阶段
		const statusSeen = h.events.filter((e) => e.startsWith('setStatus:review-loop='));
		expect(statusSeen.some((e) => /review:1\/\d+ · 修复/.test(e))).toBe(true);

		// 收尾必须清干净
		expect(h.statusBar.size).toBe(0);
		expect(h.getWidgetActive()).toBe(false);
	});
});
