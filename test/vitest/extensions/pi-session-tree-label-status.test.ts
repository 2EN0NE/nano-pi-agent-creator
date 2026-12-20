/**
 * ADR-0178 标签状态行与快速打标（D2 / D3 / D4 / D5 / D6）：
 *   - 纯函数：清洗、片段解析、分支带标签节点收集、状态行排版（段数 / `+N` / 宽度 / 位置词）
 *   - 配置：新配置优先、旧 `session-tree-label` 配置兜底
 *   - 集成（fake pi）：`/label` 命令、leader 快捷键、五个触发点的刷新与日志口径
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const { fakeFiles } = vi.hoisted(() => ({ fakeFiles: {} as Record<string, unknown> }));

vi.mock('@zenone/pi-config', () => ({
	createConfigStore: () => ({
		get: () => ({ rules: [] }),
		reload: () => {},
		save: () => {},
	}),
	resolveConfigPaths: (name: string) => ({
		userFile: `/fake/${name}/user.json`,
		projectFile: `/fake/${name}/project.json`,
	}),
	readJsonFile: (path: string) => (path in fakeFiles ? fakeFiles[path] : null),
}));

import { visibleWidth } from '@earendil-works/pi-tui';
import {
	LABEL_STATUS_KEY,
	LABEL_STATUS_MAX_WIDTH,
	cleanLabel,
	collectBranchLabelNodes,
	parseLabelFragments,
	planLabelStatus,
	type LabelNode,
} from '../../../extensions/meta/pi-session-tree/label-status.js';
import {
	DEFAULT_LABEL_MARK_CONFIG,
	resolveLabelMarkConfig,
	buildLabelHint,
} from '../../../extensions/meta/pi-session-tree/label-config.js';
import piSessionTreeExtension from '../../../extensions/meta/pi-session-tree/index.js';

// ── 1. 纯函数 ────────────────────────────────────────────────────────────

describe('cleanLabel / parseLabelFragments（ADR-0178 D7 落盘口径不变）', () => {
	it('剥 ANSI / 控制字符 / 双宽 emoji（含国旗、肤色、键帽）', () => {
		expect(cleanLabel('\x1b[31m阶段\x1b[0m')).toBe('阶段');
		expect(cleanLabel('🚀阶段')).toBe('阶段');
		expect(cleanLabel('🇨🇳阶段')).toBe('阶段');
		expect(cleanLabel('👍🏽阶段')).toBe('阶段');
		// 键帽剥掉 U+20E3 / U+FE0F 伴生码点（基字符 `1` 保留，与 ADR-0155 裁决口径一致）
		expect(cleanLabel('1️⃣阶段')).toBe('1阶段');
		expect(cleanLabel('阶段\u202e')).toBe('阶段');
	});

	it('逗号拆分；`#` 前缀只摘掉、不丢片段（不再按 `#` 过滤）', () => {
		expect(parseLabelFragments('好,#规则')).toEqual(['好', '规则']);
		expect(parseLabelFragments('好, , #不清晰 ')).toEqual(['好', '不清晰']);
		expect(parseLabelFragments('')).toEqual([]);
	});
});

describe('collectBranchLabelNodes：当前分支、离叶子最近的在前、hops 是 entry 跳数', () => {
	it('跳过无标签节点，hops 按 entry 跳数计', () => {
		const labels: Record<string, string> = { a: '好', c: ',#规则' };
		const nodes = collectBranchLabelNodes(['a', 'b', 'c', 'd'], (id) => labels[id]);
		expect(nodes).toEqual([
			{ id: 'c', hops: 1, labels: ['规则'] },
			{ id: 'a', hops: 3, labels: ['好'] },
		]);
	});

	it('一个节点多个标签全部保留（会话标签 + 规则标签）', () => {
		const nodes = collectBranchLabelNodes(['a'], () => '好, #规则');
		expect(nodes).toEqual([{ id: 'a', hops: 0, labels: ['好', '规则'] }]);
	});

	it('无标签 → 空数组', () => {
		expect(collectBranchLabelNodes(['a', 'b'], () => undefined)).toEqual([]);
	});
});

describe('planLabelStatus：0 / 1 / 2 / ≥3 节点、位置词、+N 与宽度上限（D2 / D3）', () => {
	it('无标签 → text = undefined（删条目，不写空串）', () => {
		expect(planLabelStatus([])).toEqual({ text: undefined, nodes: 0, items: 0, shown: 0 });
	});

	it('leaf 自身有标签 → 位置词「当前」', () => {
		const plan = planLabelStatus([{ id: 'a', hops: 0, labels: ['GOOD'] }]);
		expect(plan).toEqual({
			text: '| 会话标签: 当前#GOOD',
			nodes: 1,
			items: 1,
			shown: 1,
		});
	});

	it('leaf 无标签 → 第一段写作 `N轮前`，不写「当前」', () => {
		const plan = planLabelStatus([{ id: 'a', hops: 3, labels: ['GOOD'] }]);
		expect(plan.text).toBe('| 会话标签: 3轮前#GOOD');
	});

	it('两段：`当前#BAD ←3轮前#GOOD`（32 列 ≤ 36）', () => {
		const nodes: LabelNode[] = [
			{ id: 'b', hops: 0, labels: ['BAD'] },
			{ id: 'a', hops: 3, labels: ['GOOD'] },
		];
		const plan = planLabelStatus(nodes);
		expect(plan.text).toBe('| 会话标签: 当前#BAD ←3轮前#GOOD');
		expect(visibleWidth(plan.text!)).toBe(32);
		expect(visibleWidth(plan.text!)).toBeLessThanOrEqual(LABEL_STATUS_MAX_WIDTH);
		expect(plan).toMatchObject({ nodes: 2, items: 2, shown: 2 });
	});

	it('节点带 2 个标签时两个都在同一段（`当前#好#不清晰`）', () => {
		const plan = planLabelStatus([{ id: 'a', hops: 0, labels: ['好', '不清晰'] }]);
		expect(plan.text).toBe('| 会话标签: 当前#好#不清晰');
	});

	it('≥3 个带标签节点：第 3 个起不进显示，其标签计入 `+N`（N 按标签数不是节点数）', () => {
		const nodes: LabelNode[] = [
			{ id: 'c', hops: 0, labels: ['好', '差'] },
			{ id: 'b', hops: 1, labels: ['规'] },
			{ id: 'a', hops: 2, labels: ['远'] },
		];
		const plan = planLabelStatus(nodes);
		expect(plan).toMatchObject({ nodes: 2, items: 4, shown: 3 });
		expect(plan.text).toContain(' +1');
		expect(visibleWidth(plan.text!)).toBeLessThanOrEqual(LABEL_STATUS_MAX_WIDTH);
	});

	it('宽度不够时先砍远端段，再砍段内靠后标签，`+N` 恒完整', () => {
		const long = '这是一个非常非常长的标签文本';
		const nodes: LabelNode[] = [
			{ id: 'b', hops: 0, labels: [long, long] },
			{ id: 'a', hops: 2, labels: [long] },
		];
		const plan = planLabelStatus(nodes);
		expect(visibleWidth(plan.text!)).toBeLessThanOrEqual(LABEL_STATUS_MAX_WIDTH);
		expect(plan.nodes).toBe(1);
		expect(plan.items).toBe(3);
		expect(plan.text).toContain('+2');
	});

	it('单个标签仍超宽才裁本体，保住 `+N`', () => {
		const nodes: LabelNode[] = [{ id: 'a', hops: 0, labels: ['x'.repeat(80), 'y'] }];
		const plan = planLabelStatus(nodes);
		expect(visibleWidth(plan.text!)).toBeLessThanOrEqual(LABEL_STATUS_MAX_WIDTH);
		expect(plan.text).toContain(' +1');
		expect(plan).toMatchObject({ nodes: 1, items: 2, shown: 1 });
	});

	it('标签含双宽 emoji → 剥除后再排版（不撑爆行宽）', () => {
		const plan = planLabelStatus([{ id: 'a', hops: 0, labels: ['🚀阶段'] }]);
		expect(plan.text).toBe('| 会话标签: 当前#阶段');
		expect(plan.text).not.toContain('🚀');
	});

	it('状态栏 key 是字面量 `pi-session-tree-label`', () => {
		expect(LABEL_STATUS_KEY).toBe('pi-session-tree-label');
	});
});

// ── 2. 配置解析（D5） ────────────────────────────────────────────────────

describe('resolveLabelMarkConfig：新配置优先，旧 session-tree-label 配置兜底', () => {
	const third = { key: 'x', label: '第三方', aliases: ['x'] };

	it('两层都没有 → 默认配置，非迁移', () => {
		const r = resolveLabelMarkConfig([null, null], [null, null]);
		expect(r.migratedFromLegacy).toBe(false);
		expect(r.config).toEqual(DEFAULT_LABEL_MARK_CONFIG);
	});

	it('新配置有打标键 → 用新配置，忽略旧配置', () => {
		const r = resolveLabelMarkConfig(
			[{ labels: [...DEFAULT_LABEL_MARK_CONFIG.labels, third] }, null],
			[{ labels: [{ key: 'z', label: '旧' }] }, null],
		);
		expect(r.migratedFromLegacy).toBe(false);
		expect(r.config.labels.map((l) => l.key)).toEqual(['g', 'b', 'x']);
	});

	it('新配置没有打标键但旧配置存在 → 兜底读旧配置并标记迁移', () => {
		const r = resolveLabelMarkConfig(
			[{ rules: [] }, null],
			[{ labels: [...DEFAULT_LABEL_MARK_CONFIG.labels, third], timeout: 5000 }, null],
		);
		expect(r.migratedFromLegacy).toBe(true);
		expect(r.config.labels).toHaveLength(3);
		expect(r.config.timeout).toBe(5000);
	});

	it('project 层覆盖 user 层（labels 数组整体替换）', () => {
		const r = resolveLabelMarkConfig([{ labels: [third] }, { timeout: 3000 }], [null, null]);
		expect(r.config.labels.map((l) => l.key)).toEqual(['x']);
		expect(r.config.timeout).toBe(3000);
	});

	it('buildLabelHint 形如 `g=好 b=差`', () => {
		expect(buildLabelHint(DEFAULT_LABEL_MARK_CONFIG.labels)).toBe('g=好 b=差');
	});
});

// ── 3. 集成（fake pi）：/label、快捷键、五个触发点 ──────────────────────────

interface HarnessOptions {
	/** 新配置（pi-session-tree user 层） */
	nextConfig?: Record<string, unknown>;
	/** 旧配置（session-tree-label user 层） */
	legacyConfig?: Record<string, unknown>;
	/** 是否模拟 TUI（false = -p 下没有展示位） */
	hasUI?: boolean;
}

function makeHarness(opts: HarnessOptions = {}) {
	fakeFiles[`/fake/pi-session-tree/user.json`] = opts.nextConfig ?? {};
	fakeFiles[`/fake/session-tree-label/user.json`] = opts.legacyConfig ?? null;

	const state = {
		labels: new Map<string, string>(),
		notified: [] as string[],
		statuses: [] as Array<{ key: string; text: string | undefined }>,
		inputCb: null as null | ((data: string) => { consume: boolean }),
	};

	const sessionManager = {
		getLeafId: () => 'e2',
		getBranch: () => [
			{ id: 'e1', type: 'message', message: { role: 'user' } },
			{ id: 'e2', type: 'message', message: { role: 'assistant' } },
		],
		getLabel: (id: string) => state.labels.get(id),
		appendLabelChange: (id: string, label: string | undefined) => {
			if (label === undefined) state.labels.delete(id);
			else state.labels.set(id, label);
			return id;
		},
		getTree: () => [],
		getEntries: () => [],
		getEntry: () => undefined,
		getCwd: () => '/fake',
		getSessionId: () => 'fake-session',
		getSessionDir: () => '/fake/sessions',
		getSessionFile: () => '/fake/sessions/f.jsonl',
		getLeafEntry: () => undefined,
		getHeader: () => null,
		getSessionName: () => undefined,
		buildContextEntries: () => [],
	};

	const ctx = {
		hasUI: opts.hasUI ?? true,
		sessionManager,
		ui: {
			notify: (msg: string) => state.notified.push(msg),
			setStatus: (key: string, text?: string) => state.statuses.push({ key, text }),
			onTerminalInput: (cb: (data: string) => { consume: boolean }) => {
				state.inputCb = cb;
				return () => {
					state.inputCb = null;
				};
			},
			theme: { fg: (_c: string, s: string) => s },
		},
	};

	const commands = new Map<string, { handler: (args: string, context: unknown) => unknown }>();
	const shortcuts = new Map<string, { handler: (context: unknown) => Promise<void> }>();
	const handlers: Record<string, Array<(event: unknown, context: unknown) => unknown>> = {};

	const pi = {
		on: (name: string, handler: (event: unknown, context: unknown) => unknown) => {
			(handlers[name] ??= []).push(handler);
		},
		registerCommand: (
			name: string,
			def: { handler: (args: string, context: unknown) => unknown },
		) => {
			commands.set(name, def);
		},
		registerShortcut: (key: string, def: { handler: (context: unknown) => Promise<void> }) => {
			shortcuts.set(key, def);
		},
		registerTool: () => {},
	};

	piSessionTreeExtension(pi as never);

	const fire = async (name: string, event: unknown = {}): Promise<void> => {
		for (const handler of handlers[name] ?? []) await handler(event, ctx);
	};
	const runLabel = async (args: string): Promise<void> => {
		await commands.get('label')!.handler(args, ctx);
	};

	return { state, ctx, fire, runLabel, shortcuts, commands };
}

describe('/label 命令（D5：/label g|b|status|reload 仍可用）', () => {
	beforeEach(() => {
		delete fakeFiles['/fake/pi-session-tree/user.json'];
		delete fakeFiles['/fake/session-tree-label/user.json'];
	});

	it('`/label g` 打到最近的 message 节点（标签值「好」）', async () => {
		const { state, runLabel } = makeHarness();
		await runLabel('g');
		expect(state.labels.get('e2')).toBe('好');
		expect(state.notified.at(-1)).toBe('[完成] 好');
	});

	it('`/label b` 与别名 `/label bad` 打出「差」', async () => {
		const { state, runLabel } = makeHarness();
		await runLabel('bad');
		expect(state.labels.get('e2')).toBe('差');
	});

	it('`/label`（无参）与 `/label status` 查当前标签', async () => {
		const { state, runLabel } = makeHarness();
		await runLabel('');
		expect(state.notified.at(-1)).toBe('当前节点无标签');
		await runLabel('g');
		await runLabel('status');
		expect(state.notified.at(-1)).toBe('当前标签: 好');
	});

	it('未知标签 → 提示可用清单，不写标签', async () => {
		const { state, runLabel } = makeHarness();
		await runLabel('zzz');
		expect(state.notified.at(-1)).toContain('未知标签');
		expect(state.labels.size).toBe(0);
	});
});

describe('leader 快捷键标签模式（D5：第三条自定义标签）', () => {
	beforeEach(() => {
		delete fakeFiles['/fake/pi-session-tree/user.json'];
		delete fakeFiles['/fake/session-tree-label/user.json'];
	});

	it('新配置里的第三条自定义标签可直接打出（单测例）', async () => {
		const { state, ctx, fire, shortcuts } = makeHarness({
			nextConfig: {
				leaderKey: 'alt+.',
				timeout: 2000,
				labels: [
					...DEFAULT_LABEL_MARK_CONFIG.labels,
					{ key: 'x', label: '第三方', aliases: ['x'], description: '自定义' },
				],
			},
		});
		await fire('session_start');
		await shortcuts.get('alt+.')!.handler(ctx as never);
		expect(state.inputCb).not.toBeNull();
		state.inputCb!('x');
		expect(state.labels.get('e2')).toBe('第三方');
		expect(state.notified.some((m) => m.includes('x=第三方'))).toBe(true);
	});

	it('旧配置兜底：新配置无打标键时读旧 session-tree-label 配置的自定义标签', async () => {
		const { state, ctx, fire, shortcuts } = makeHarness({
			legacyConfig: {
				leaderKey: 'alt+.',
				timeout: 2000,
				labels: [{ key: 'x', label: '旧路径标签', aliases: ['x'] }],
			},
		});
		await fire('session_start');
		await shortcuts.get('alt+.')!.handler(ctx as never);
		state.inputCb!('x');
		expect(state.labels.get('e2')).toBe('旧路径标签');
	});
});

describe('五个触发点刷新与日志口径（D4 / D6）', () => {
	beforeEach(() => {
		delete fakeFiles['/fake/pi-session-tree/user.json'];
		delete fakeFiles['/fake/session-tree-label/user.json'];
	});

	it('session_start / turn_start / turn_end / session_tree / agent_end 都写 key `pi-session-tree-label`', async () => {
		const h = makeHarness();
		h.state.labels.set('e2', '好');
		await h.fire('session_start');
		await h.fire('turn_start');
		await h.fire('turn_end');
		await h.fire('session_tree');
		await h.fire('agent_end');

		const refresh = h.state.statuses.filter((s) => s.key === LABEL_STATUS_KEY);
		expect(refresh.length).toBeGreaterThanOrEqual(5);
		for (const s of refresh) {
			expect(s.text).toBe('| 会话标签: 当前#好');
		}
		// D6：不再写 `pi-session-tree-tag` 瞬时提醒
		expect(h.state.statuses.some((s) => s.key === 'pi-session-tree-tag')).toBe(false);
	});

	it('无标签写 undefined（删条目），不写空串', async () => {
		const h = makeHarness();
		await h.fire('turn_start');
		const last = h.state.statuses.at(-1)!;
		expect(last.key).toBe(LABEL_STATUS_KEY);
		expect(last.text).toBeUndefined();
	});

	it('hasUI=false 时不写状态栏（-p 下不落屏）', async () => {
		const h = makeHarness({ hasUI: false });
		h.state.labels.set('e2', '好');
		await h.fire('turn_start');
		expect(h.state.statuses.length).toBe(0);
	});
});
