/**
 * pi-journal — 事实层 / 中央过滤 / 派生归类 的纯函数测试
 *
 * Covers（ADR-0107 / ADR-0108）：
 *   - isInvisibleMarkerMessage / filterInvisibleMarkers：结构判据（空 content + display:false）
 *     只吃掉隐形 marker，不误伤可见延续提示
 *   - collectFacts：触发器事实（custom_message.details）+ 隐形账本（custom）+ 压缩派生
 *   - deriveClass：两轴归类的规则表（含 unknown 与 model）
 *   - isFactRecordingEnabled：PI_JOURNAL 开关只关事实写入
 */
import { describe, it, expect, afterEach } from 'vitest';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import {
	classKey,
	collectFacts,
	currentMode,
	deriveClass,
	filterInvisibleMarkers,
	factDetails,
	hasSpinGuardStop,
	isJournalFact,
	isFactRecordingEnabled,
	isInvisibleMarkerMessage,
	makeFact,
	readFactFromDetails,
	type ReadableEntry,
} from '@zenone/pi-journal';
import { FACT_DETAILS_KEY, FACT_ENTRY_TYPE } from '@zenone/pi-journal/types';

const MODE_KEY = '__pi_journal_mode__';
afterEach(() => {
	delete (globalThis as Record<string, unknown>)[MODE_KEY];
	delete process.env.PI_JOURNAL;
});

it('only stops automatic continuation on a B/C hold after the current run boundary', () => {
	const session = SessionManager.inMemory();
	const appendHold = (shape: string) =>
		session.appendCustomEntry(
			FACT_ENTRY_TYPE,
			makeFact({
				kind: 'hold',
				writer: 'spin-guard',
				channel: 'tool',
				detail: { shape },
			}),
		);
	appendHold('B');
	const start = session.getLeafId();
	appendHold('D');
	expect(hasSpinGuardStop(session, start)).toBe(false);
	appendHold('C');
	expect(hasSpinGuardStop(session, start)).toBe(true);
	expect(hasSpinGuardStop(session, session.getLeafId())).toBe(false);
});

// ── 隐形 marker 中央过滤 ────────────────────────────────────────

describe('isInvisibleMarkerMessage', () => {
	it('吃掉「空 content + display:false」的 custom 消息（continue / custom-compaction 的 marker）', () => {
		expect(isInvisibleMarkerMessage({ role: 'custom', content: [], display: false })).toBe(
			true,
		);
		expect(isInvisibleMarkerMessage({ role: 'custom', content: '', display: false })).toBe(
			true,
		);
		expect(isInvisibleMarkerMessage({ role: 'custom', display: false })).toBe(true);
	});

	it('不误伤可见延续提示（goal-continuation: display:false 但 content 非空）', () => {
		expect(
			isInvisibleMarkerMessage({
				role: 'custom',
				customType: 'goal-continuation',
				content: '继续推进目标',
				display: false,
			}),
		).toBe(false);
	});

	it('不误伤 display:true 的插件消息（org / answer / loop）', () => {
		expect(isInvisibleMarkerMessage({ role: 'custom', content: [], display: true })).toBe(
			false,
		);
	});

	it('不误伤人类 user 消息（它们没有 display 字段）', () => {
		expect(isInvisibleMarkerMessage({ role: 'user', content: [] })).toBe(false);
		expect(
			isInvisibleMarkerMessage({ role: 'user', content: [{ type: 'text', text: 'hi' }] }),
		).toBe(false);
	});

	it('对非对象输入返回 false', () => {
		expect(isInvisibleMarkerMessage(null)).toBe(false);
		expect(isInvisibleMarkerMessage(undefined)).toBe(false);
		expect(isInvisibleMarkerMessage('custom')).toBe(false);
	});
});

describe('filterInvisibleMarkers', () => {
	it('返回过滤后的数组（只在真的删掉东西时）', () => {
		const user = { role: 'user', content: [{ type: 'text', text: 'hi' }] };
		const marker = { role: 'custom', content: [], display: false };
		expect(filterInvisibleMarkers([user, marker])).toEqual({ messages: [user] });
	});

	it('没有 marker 时返回 undefined（保持默认行为，不重建数组）', () => {
		expect(filterInvisibleMarkers([{ role: 'user', content: [] }])).toBeUndefined();
		expect(filterInvisibleMarkers([])).toBeUndefined();
	});

	it('历史会话里的旧 marker 也一并覆盖（结构判据，无需 legacy 映射表）', () => {
		const legacy = {
			role: 'custom',
			customType: 'pi-invisible-continue:resume',
			content: [],
			display: false,
		};
		expect(filterInvisibleMarkers([legacy])).toEqual({ messages: [] });
	});
});

// ── 事实的读写 ─────────────────────────────────────────────────

describe('isJournalFact / factDetails / readFactFromDetails', () => {
	it('合法事实通过校验', () => {
		const fact = makeFact({
			kind: 'resume',
			writer: 'continue',
			channel: 'command',
			mode: 'tui',
		});
		expect(isJournalFact(fact)).toBe(true);
	});

	it('缺字段 / 版本不符的对象不合法', () => {
		expect(
			isJournalFact({ v: 2, kind: 'resume', writer: 'x', channel: 'command', mode: 'tui' }),
		).toBe(false);
		expect(isJournalFact({ kind: 'resume' })).toBe(false);
		expect(isJournalFact(null)).toBe(false);
	});

	it('触发型事实能从 details 读回（零额外节点）', () => {
		const fact = makeFact({
			kind: 'resume',
			writer: 'continue',
			channel: 'shortcut',
			mode: 'tui',
		});
		expect(readFactFromDetails(factDetails(fact))).toEqual(fact);
	});

	it('无关 details 返回 undefined', () => {
		expect(readFactFromDetails({ goalId: 'abc' })).toBeUndefined();
		expect(readFactFromDetails(undefined)).toBeUndefined();
	});

	it('FACT_DETAILS_KEY 与 FACT_ENTRY_TYPE 是稳定契约（值保留历史遗留写法）', () => {
		expect(FACT_DETAILS_KEY).toBe('eventlog');
		expect(FACT_ENTRY_TYPE).toBe('eventlog:fact');
	});

	it('PI_JOURNAL=off 时 factDetails 不附带事实（“只关写入”不得漏掉随消息走的形态）', () => {
		const fact = makeFact({ kind: 'inject', writer: 'goal', channel: 'command', mode: 'tui' });
		process.env.PI_JOURNAL = 'off';
		expect(factDetails(fact)).toEqual({});
		expect(readFactFromDetails(factDetails(fact))).toBeUndefined();
	});
});

describe('makeFact 的 mode 默认值', () => {
	it('省略 mode 时取进程级已绑定值（避免把 command 误判成人类）', () => {
		expect(currentMode()).toBe('unknown');
		expect(makeFact({ kind: 'inject', writer: 'x', channel: 'command' }).mode).toBe('unknown');
		(globalThis as Record<string, unknown>)[MODE_KEY] = 'rpc';
		expect(makeFact({ kind: 'inject', writer: 'x', channel: 'command' }).mode).toBe('rpc');
	});
});

describe('isFactRecordingEnabled', () => {
	it('默认开启', () => {
		delete process.env.PI_JOURNAL;
		expect(isFactRecordingEnabled()).toBe(true);
	});

	it('off/0/false/no 关闭事实写入（大小写与空白容忍）', () => {
		for (const value of ['off', '0', 'false', 'no', ' OFF ']) {
			process.env.PI_JOURNAL = value;
			expect(isFactRecordingEnabled()).toBe(false);
		}
	});

	it('其它值（含 on）不关闭', () => {
		process.env.PI_JOURNAL = 'on';
		expect(isFactRecordingEnabled()).toBe(true);
	});
});

// ── collectFacts：journal → 事实流水 ───────────────────────────

describe('collectFacts', () => {
	const fact = makeFact({ kind: 'resume', writer: 'continue', channel: 'command', mode: 'tui' });

	it('读取触发型事实（custom_message.details）', () => {
		const entries: ReadableEntry[] = [
			{
				type: 'custom_message',
				id: 'e1',
				customType: 'continue',
				details: factDetails(fact),
			},
		];
		expect(collectFacts(entries)).toEqual([{ ...fact, entryId: 'e1', source: 'entry' }]);
	});

	it('读取非触发型事实（custom 条目）', () => {
		const entries: ReadableEntry[] = [
			{ type: 'custom', id: 'e2', customType: FACT_ENTRY_TYPE, data: fact },
		];
		expect(collectFacts(entries)).toEqual([{ ...fact, entryId: 'e2', source: 'entry' }]);
	});

	it('压缩条目派生一条 compact，触发者来自 fromHook（单一真相，不重记）', () => {
		const entries: ReadableEntry[] = [
			{ type: 'compaction', id: 'e3', fromHook: true, reason: 'threshold' },
			{ type: 'compaction', id: 'e4', fromHook: false, reason: 'overflow' },
		];
		const facts = collectFacts(entries);
		expect(facts.map((f) => [f.writer, f.source])).toEqual([
			['plugin', 'derived'],
			['harness', 'derived'],
		]);
	});

	it('忽略无关条目（user/assistant/toolResult/其它 custom）', () => {
		const entries: ReadableEntry[] = [
			{ type: 'message', id: 'm1' },
			{ type: 'custom', id: 'c1', customType: 'goal' },
			{ type: 'custom_message', id: 'm2', customType: 'org', details: { route: 'x' } },
		];
		expect(collectFacts(entries)).toEqual([]);
	});
});

// ── deriveClass：两轴归类规则表 ────────────────────────────────

describe('deriveClass', () => {
	const cases: [string, Parameters<typeof makeFact>[0], string][] = [
		[
			'快捷键 → 人发起',
			{ kind: 'resume', writer: 'continue', channel: 'shortcut', mode: 'tui' },
			'human/plugin',
		],
		[
			'tui 命令 → 人发起',
			{ kind: 'resume', writer: 'continue', channel: 'command', mode: 'tui' },
			'human/plugin',
		],
		[
			'rpc 命令 → 不可判定',
			{ kind: 'resume', writer: 'continue', channel: 'command', mode: 'rpc' },
			'unknown/plugin',
		],
		[
			'工具调用 → 模型发起',
			{ kind: 'inject', writer: 'goal', channel: 'tool', mode: 'tui' },
			'model/plugin',
		],
		[
			'定时器 → 插件发起',
			{ kind: 'recover', writer: 'pi-rate-limiter', channel: 'timer', mode: 'tui' },
			'plugin/plugin',
		],
		[
			'pi 事件 → 插件发起',
			{ kind: 'inject', writer: 'goal', channel: 'event:agent_end', mode: 'tui' },
			'plugin/plugin',
		],
		[
			'外部注入 → 不可判定',
			{ kind: 'inject', writer: 'org', channel: 'injected', mode: 'tui' },
			'unknown/plugin',
		],
		[
			'启动期装配 → 不可判定',
			{ kind: 'inject', writer: 'preset', channel: 'startup', mode: 'tui' },
			'unknown/plugin',
		],
		[
			'harness 恢复 → harness',
			{ kind: 'recover', writer: 'harness', channel: 'event:agent_settled', mode: 'tui' },
			'harness/harness',
		],
		// ESC 与插件 abort 在事件层无法区分 → 发起方必须 unknown，不得猜 human
		[
			'中止 → 发起方不可判定',
			{ kind: 'abort', writer: 'harness', channel: 'event:agent_settled', mode: 'tui' },
			'unknown/harness',
		],
	];

	for (const [name, input, expected] of cases) {
		it(name, () => {
			expect(classKey(deriveClass(makeFact(input)))).toBe(expected);
		});
	}
});

// ── 埋点 writer 的归类钉住（ticket 06）────────────────────────
//
// 只测「channel=command 会派生成 human/plugin」不够：真正要钉住的是**本仓库这批埋点**
// 都走 command 通道 —— 一旦有人给某个插件换成别的 channel，格子就会悄悄从 human 变 unknown。

describe('deriveClass 对本仓埋点 writer 的归类', () => {
	// 与 extensions/ 下的实际埋点一一对应（`grep -rn "writer: '" extensions/`）
	const WRITERS = [
		'continue',
		'goal',
		'loop',
		'file-trigger',
		'pi-rate-limiter',
		'custom-compaction',
		'org',
		'control',
		'btw',
		'answer',
		'preset',
		'todos',
		'review',
		'doc-review',
		'worktree',
		'ci-watch',
		'session-analytics',
	];

	for (const writer of WRITERS) {
		it(`${writer}: 命令触发 → human/plugin`, () => {
			expect(
				classKey(
					deriveClass(
						makeFact({ kind: 'inject', writer, channel: 'command', mode: 'tui' }),
					),
				),
			).toBe('human/plugin');
		});
	}
});

// ── 扩展行为：续会话基线与 abort（ticket 02）──────────────────
//
// 这两个是**遗漏生产者**的回归：首版 harness 翻译既没读 `agent_settled.aborted`，
// 也没给 `countedEdits` 建基线 —— 前者让 abort 恒为 0，后者让 `-c` 续会话写出假 recover。

type Handler = (event: unknown, ctx: unknown) => unknown;

function makeFakePi() {
	const handlers = new Map<string, Handler[]>();
	const appended: { type: string; data: unknown }[] = [];
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const pi = {
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		appendEntry(type: string, data: unknown) {
			appended.push({ type, data });
		},
		registerCommand(
			name: string,
			def: { handler: (args: string, ctx: unknown) => Promise<void> },
		) {
			commands.set(name, def.handler);
		},
		registerFlag() {},
	};
	return { pi, handlers, appended, commands };
}

function makeCtx(entries: ReadableEntry[]) {
	return { mode: 'tui', sessionManager: { getEntries: () => entries } };
}

function fire(handlers: Map<string, Handler[]>, event: string, payload: unknown, ctx: unknown) {
	for (const handler of handlers.get(event) ?? []) handler(payload, ctx);
}

describe('pi-journal 扩展：harness 痕迹翻译', () => {
	it('续会话不把历史重试重算（session_start 建基线）', async () => {
		process.env.PI_JOURNAL = 'on';
		const { default: journalExtension } =
			await import('../../../extensions/meta/pi-journal/index.js');
		const { pi, handlers, appended } = makeFakePi();
		journalExtension(pi as never);

		// 历史：上一次运行留下的失败尝试（assistant + 它的 omit 编辑）
		const history: ReadableEntry[] = [
			{ type: 'message', id: 'a1', message: { role: 'assistant' } },
			{ type: 'context_edit', id: 'e1', targetId: 'a1', replacement: null },
		];
		fire(handlers, 'session_start', {}, makeCtx(history));

		// 续会话第一轮正常结束：不该冒出 recover
		fire(
			handlers,
			'agent_settled',
			{ type: 'agent_settled', aborted: false },
			makeCtx(history),
		);
		expect(appended).toEqual([]);

		// 本轮真的重试一次 → 只算新出现的那条
		const withRetry: ReadableEntry[] = [
			...history,
			{ type: 'message', id: 'a2', message: { role: 'assistant' } },
			{ type: 'context_edit', id: 'e2', targetId: 'a2', replacement: null },
		];
		fire(
			handlers,
			'agent_settled',
			{ type: 'agent_settled', aborted: false },
			makeCtx(withRetry),
		);
		expect(appended).toHaveLength(1);
		expect(appended[0].type).toBe(FACT_ENTRY_TYPE);
		expect(appended[0].data).toMatchObject({
			kind: 'recover',
			writer: 'harness',
			detail: { attempts: 1, strategy: 'auto-retry' },
		});
	});

	it('aborted=true 落一条 abort（发起方留给派生层判 unknown）', async () => {
		process.env.PI_JOURNAL = 'on';
		const { default: journalExtension } =
			await import('../../../extensions/meta/pi-journal/index.js');
		const { pi, handlers, appended } = makeFakePi();
		journalExtension(pi as never);
		fire(handlers, 'session_start', {}, makeCtx([]));

		fire(handlers, 'agent_settled', { type: 'agent_settled', aborted: true }, makeCtx([]));

		expect(appended).toHaveLength(1);
		expect(appended[0].data).toMatchObject({
			kind: 'abort',
			writer: 'harness',
			channel: 'event:agent_settled',
			mode: 'tui',
		});
		expect(classKey(deriveClass(appended[0].data as never))).toBe('unknown/harness');
	});
});

describe('pi-journal /journal：动作计数覆盖全部 kind', () => {
	// 计数表按 index.ts 的 KINDS 顺序渲染；新增枚举值忘了加进 KINDS，该 kind 的事实会
	// 静默从 `/journal` 的动作计数里消失（`rebuild` 正是这么来的：ADR-0159 D3）。
	it('rebuild 事实出现在 /journal 的动作计数里', async () => {
		const { default: journalExtension } =
			await import('../../../extensions/meta/pi-journal/index.js');
		const { pi, commands } = makeFakePi();
		journalExtension(pi as never);

		const entries: ReadableEntry[] = [
			{
				type: 'custom',
				id: 'b1',
				customType: FACT_ENTRY_TYPE,
				data: {
					v: 1,
					kind: 'rebuild',
					writer: 'btw',
					channel: 'command',
					mode: 'tui',
					detail: { route: 'btw-rebuild', targetKey: 'post' },
				},
			},
		];
		const notified: string[] = [];
		await commands.get('journal')?.('', {
			...makeCtx(entries),
			ui: { notify: (message: string) => notified.push(message) },
		});

		expect(notified[0]).toContain('rebuild 1');
	});
});
