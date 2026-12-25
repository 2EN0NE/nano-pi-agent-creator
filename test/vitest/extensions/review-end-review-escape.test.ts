/**
 * review — `/end-review` 总结加载中按 Esc 取消后，必须仍能「仅返回」（回归）
 *
 * ## 为什么有这条契约
 *
 * 「返回并修复发现项」会带一个 BorderedLoader（`正在返回并总结…`）。用户在里面按 Esc 是想
 * 改选「仅返回（不需要模型）」，不是想放弃返回。旧实现里 `loader.onAbort = () => done(null)`
 * 只关掉了 loader 的 UI，`ctx.navigateTree(originId, { summarize: true })` 仍在后台跑：
 *
 *   ① 后台摘要未结束前重试 `/end-review`：pi 的 `isCompacting` 守卫抛
 *      「Wait for the current compaction or tree navigation to finish…」→ 返回失败；
 *   ② 后台摘要跑完后自行切回主线并广播 `session_tree`：`applyReviewState` 扫当前分支
 *      找不到写在审查旁支上的 REVIEW_STATE 条目 → 清掉 reviewOriginId →
 *      `/end-review` 答「当前没有活跃的审查会话」，返回入口彻底消失。
 *
 * ## 为什么这样测
 *
 * `/end-review` 的手柄在扩展工厂闭包里，vitest 里没有真实 pi 会话；但缺陷本身**不在 LLM 或
 * 终端**，而在插件与 pi 导航器的契约：Esc 必须真的中止在途的分支总结（pi 内置 /tree 的做法
 * 就是 `session.abortBranchSummary()`）。这里用最小假 ctx 忠实复刻 pi 导航器的三条语义：
 * 进行中守卫抛错、`summarize` 异步可中止、切换后广播 `session_tree`；驱动的是真实的
 * BorderedLoader / SelectList 组件（发按键，不是替身代选）。
 *
 * @see extensions/verification/review/index.ts 的 navigateWithSummary()
 * @see node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js 的 /tree Esc
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initTheme } from '@earendil-works/pi-coding-agent';
import reviewExtension from '../../../extensions/verification/review/index.js';

// BorderedLoader 的键位提示（keyHint）走全局主题
beforeAll(() => initTheme('dark'));

interface Entry {
	id: string;
	parentId: string | null;
	type: string;
	customType?: string;
	data?: unknown;
	message?: unknown;
}

/** 内存会话树：`getBranch()` 只沿当前 leaf 的祖先链走（与 pi 同义） */
function makeSession() {
	const entries: Entry[] = [];
	let leafId: string | null = null;
	const getEntry = (id: string) => entries.find((e) => e.id === id);
	return {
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
		append: (entry: Entry) => {
			entries.push(entry);
			leafId = entry.id;
		},
	};
}

type Session = ReturnType<typeof makeSession>;

/**
 * 假导航器：复刻 pi `AgentSession.navigateTree()` 的三条关键语义
 *  - 进行中再调 → 抛守卫错（`isCompacting` 含分支总结）；
 *  - `summarize: true` 异步等待，可被 abort（返回 `{cancelled:true, aborted:true}`，不切分支）；
 *  - 完成后切 leaf 并广播 `session_tree`。
 */
function makeNavigator(session: Session, emitSessionTree: () => void) {
	let pending: ((aborted: boolean) => void) | null = null;
	return {
		get isCompacting() {
			return pending !== null;
		},
		abortBranchSummary() {
			pending?.(true);
		},
		async navigateTree(targetId: string, options: { summarize?: boolean } = {}) {
			if (pending) {
				throw new Error(
					'Wait for the current compaction or tree navigation to finish before navigating the session tree.',
				);
			}
			if (!session.getEntry(targetId)) throw new Error(`Entry ${targetId} not found`);
			if (targetId === session.getLeafId()) return { cancelled: false };
			if (options.summarize) {
				const aborted = await new Promise<boolean>((resolve) => {
					pending = resolve;
				});
				pending = null;
				if (aborted) return { cancelled: true, aborted: true };
				const summaryId = `summary-${session.entries.length}`;
				session.append({
					id: summaryId,
					parentId: targetId,
					type: 'message',
					message: { role: 'assistant', content: [{ type: 'text', text: 'summary' }] },
				});
				emitSessionTree();
				return { cancelled: false, summaryEntry: { id: summaryId } };
			}
			session.setLeaf(targetId);
			emitSessionTree();
			return { cancelled: false };
		},
	};
}

type UiAction = (component: any) => void;

/** 在选择面板里按 ↓ 选中第 index 项并回车（0 = 第一项） */
const selectOption =
	(index: number): UiAction =>
	(component) => {
		for (let i = 0; i < index; i++) component.handleInput('\x1b[B');
		component.handleInput('\r');
	};

/** 在总结加载框里按 Esc（BorderedLoader → CancellableLoader 的真实按键路径） */
const escapeLoader: UiAction = (component) => {
	component.handleInput('\x1b');
};

function makeHarness() {
	const session = makeSession();
	const notifications: string[] = [];
	const sent: { text: string; opts?: unknown }[] = [];
	const commands: Record<string, { handler: (args: string, ctx: any) => Promise<void> }> = {};
	const handlers: Record<string, Array<(...a: any[]) => unknown>> = {};
	const actions: UiAction[] = [];

	const navigator = makeNavigator(session, () => {
		for (const h of handlers.session_tree ?? []) h({}, ctx);
	});

	const tuiStub: any = { requestRender() {} };
	const themeStub: any = { fg: (_color: string, text: string) => text, bold: (t: string) => t };
	const kbStub: any = {};

	const ctx: any = {
		hasUI: true,
		mode: 'tui',
		cwd: process.cwd(),
		sessionManager: session,
		isIdle: () => true,
		navigateTree: (targetId: string, options?: { summarize?: boolean }) =>
			navigator.navigateTree(targetId, options),
		abort: () => navigator.abortBranchSummary(),
		ui: {
			custom(factory: (tui: any, theme: any, kb: any, done: (v: unknown) => void) => any) {
				return new Promise((resolve) => {
					let settled = false;
					const done = (value: unknown) => {
						if (settled) return;
						settled = true;
						resolve(value);
					};
					const component = factory(tuiStub, themeStub, kbStub, done);
					const action = actions.shift();
					queueMicrotask(() => {
						try {
							action?.(component);
						} finally {
							component?.dispose?.();
						}
					});
				});
			},
			notify: (message: string) => notifications.push(message),
			setWidget() {},
			setStatus() {},
			setEditorText() {},
			getEditorText: () => '',
		},
	};

	const pi: any = {
		on(event: string, handler: (...a: any[]) => unknown) {
			(handlers[event] ??= []).push(handler);
		},
		registerCommand(name: string, def: { handler: (args: string, ctx: any) => Promise<void> }) {
			commands[name] = def;
		},
		registerEntryRenderer() {},
		appendEntry(customType: string, data: unknown) {
			session.append({
				id: `entry-${session.entries.length}`,
				parentId: session.getLeafId(),
				type: 'custom',
				customType,
				data,
			});
		},
		sendUserMessage(text: string, opts?: unknown) {
			sent.push({ text, opts });
		},
		exec: async () => ({ code: 0, stdout: '', stderr: '' }),
	};
	reviewExtension(pi);

	return {
		session,
		navigator,
		ctx,
		notifications,
		sent,
		/** 跑一次 `/end-review`，按脚本驱动弹出面板 */
		async endReview(script: UiAction[]) {
			actions.push(...script);
			await commands['end-review']!.handler('', ctx);
		},
		applySessionStart() {
			for (const h of handlers.session_start ?? []) h({}, ctx);
		},
	};
}

/** 造「正在审查分支上」的初始会话：主线 a1 ← 审查旁支 u2/a2 + active 状态条目 */
function seedReviewBranch(h: ReturnType<typeof makeHarness>) {
	const origin: Entry = {
		id: 'a1',
		parentId: 'u1',
		type: 'message',
		message: { role: 'assistant', content: [{ type: 'text', text: '主线回答' }] },
	};
	h.session.append({ id: 'u1', parentId: null, type: 'message', message: { role: 'user' } });
	h.session.append(origin);
	// 审查旁支（navigateTree(firstUserMessage) 之后从根分叉）
	h.session.append({
		id: 'u2',
		parentId: null,
		type: 'message',
		message: { role: 'user', content: '# 审查指南' },
	});
	h.session.append({
		id: 'a2',
		parentId: 'u2',
		type: 'message',
		message: { role: 'assistant', content: [{ type: 'text', text: '## 发现项\n- [P1] …' }] },
	});
	h.session.append({
		id: 's1',
		parentId: 'a2',
		type: 'custom',
		customType: 'review-session',
		data: { active: true, originId: origin.id, profileId: 'code-review' },
	});
	h.applySessionStart();
	return origin;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('/end-review 总结中按 Esc 取消 → 仍能「仅返回」', () => {
	it('Esc 必须真正中止在途的分支总结（而非只关掉 loader）', async () => {
		const h = makeHarness();
		seedReviewBranch(h);

		// 选 #2「返回并修复发现项」→ 弹出总结 loader → 按 Esc
		await h.endReview([selectOption(1), escapeLoader]);
		await flush();

		expect(h.notifications.join('\n')).toContain('总结已取消');
		// 旧实现只 done(null) 的话，导航器里还挂着一次进行中的分支总结
		expect(h.navigator.isCompacting, 'Esc 后分支总结仍在后台跑').toBe(false);
		// 人仍应在审查旁支上，状态可重试
		expect(h.session.getLeafId()).toBe('s1');
	});

	it('Esc 后重试 /end-review 选「仅返回」能送回主线并清状态', async () => {
		const h = makeHarness();
		const origin = seedReviewBranch(h);

		await h.endReview([selectOption(1), escapeLoader]);
		await flush();

		// 改选 #1「仅返回（不需要模型）」
		await h.endReview([selectOption(0)]);
		await flush();

		expect(h.notifications.join('\n')).not.toContain('返回失败');
		expect(h.notifications.join('\n')).not.toContain('没有活跃的审查会话');
		// 已回到主线：当前分支沿 origin 延伸，不再含审查旁支的条目
		const branchIds = h.session.getBranch().map((e) => e.id);
		expect(branchIds, '应回到主线 origin').toContain(origin.id);
		expect(branchIds, '不应还在审查旁支上').not.toContain('s1');
		expect(branchIds).not.toContain('a2');
		expect(h.notifications.at(-1)).toContain('已返回原位置');
		// 状态必须落成 cleared（否则 /tree 回旁支会复活）
		const states = h.session.entries.filter(
			(e) => e.type === 'custom' && e.customType === 'review-session',
		);
		const state = states[states.length - 1];
		expect((state?.data as { active?: boolean } | undefined)?.active).toBe(false);
	});
});
